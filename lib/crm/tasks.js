'use strict';

const { crm, now, SPACES } = require('./db');
const { uuid } = require('../id');
const { createHash } = require('crypto');
const sources = require('./sources');

const TABLES = { personId: 'people', orgId: 'organisations', projectId: 'projects', sourceId: 'sources' };
const baseUrl = () => (process.env.CRM_PUBLIC_URL || 'https://douglas.mclellan.scot').replace(/\/$/, '');
const url = t => `${baseUrl()}/crm/${t.space}/tasks/${t.id}`;
const get = id => crm().prepare('SELECT * FROM tasks WHERE id = ?').get(id) || null;

function validateContext(space, value = {}) {
  const context = {};
  for (const [key, table] of Object.entries(TABLES)) {
    if (!value[key]) continue;
    const row = crm().prepare(`SELECT id FROM ${table} WHERE id = ? AND space = ?`).get(String(value[key]), space);
    if (!row) throw new Error('Task context must belong to the same space');
    context[key] = row.id;
  }
  return context;
}

function dateField(value, label) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-') ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error(`Choose a valid ${label} date`);
  }
  return value;
}

function fields(input, maxNotes = 7000) {
  const title = String(input.title || '').trim();
  const notes = String(input.notes || '').trim();
  if (!title || title.length > 1024) throw new Error('Use a task title between 1 and 1,024 characters');
  if (notes.length > maxNotes) throw new Error(`Keep task notes under ${maxNotes.toLocaleString()} characters`);
  const due = dateField(input.due, 'due');
  const start_date = dateField(input.start_date, 'start');
  const status = input.status || 'needsAction';
  if (!['needsAction', 'completed', 'deleted'].includes(status)) throw new Error('Invalid task status');
  return { title, notes, due, start_date, status };
}

function snapshot(id) {
  const t = get(id);
  const context = JSON.parse(t.context);
  const lines = [t.title, t.notes, `Task state: ${t.status}`, t.due ? `Due date: ${t.due}` : ''];
  for (const [key, table] of Object.entries(TABLES)) {
    if (!context[key]) continue;
    const r = crm().prepare(`SELECT * FROM ${table} WHERE id = ? AND space = ?`).get(context[key], t.space);
    if (r) lines.push(`Context ${t.origin === 'promise' ? 'from the promise' : 'chosen by Douglas'} (${key}): ${r.name || r.title}`);
  }
  const text = lines.filter(Boolean).join('\n\n');
  const hash = createHash('sha256').update(JSON.stringify([text, context])).digest('hex');
  const s = sources.admitSource({ space: t.space, kind: 'task', origin: 'crm_task', externalId: `${id}:${hash}`,
    title: t.title, text, occurredAt: now(), rawRef: url(t), isHistory: t.status !== 'needsAction' }).source;
  crm().prepare('UPDATE tasks SET source_id = ? WHERE id = ?').run(s.id, id);
  // A promise's task says what its email already said; reading it again would
  // only add a second copy of the same fact.
  if (t.origin === 'promise') crm().prepare("UPDATE sources SET atomise_status = 'ignored' WHERE id = ? AND atomise_status = 'pending'").run(s.id);
}

// Stamped when a task becomes finished, kept while it stays finished, cleared if reopened.
function completedAt(t, status) {
  if (status !== 'completed') return null;
  return t.status === 'completed' ? t.completed_at : now();
}

function create(space, input, origin = 'hub') {
  if (!SPACES.includes(space)) throw new Error('Invalid space');
  const f = fields(input), context = validateContext(space, input.context || input);
  const id = uuid();
  crm().transaction(() => {
    crm().prepare('INSERT INTO tasks (id, space, title, notes, due, start_date, status, context, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, space, f.title, f.notes, f.due, f.start_date, f.status, JSON.stringify(context), origin);
    snapshot(id);
  })();
  require('./tasks-sync').pushSoon();
  return get(id);
}

function edit(id, input) {
  const db = crm();
  let push = false;
  const result = db.transaction(() => {
    const t = get(id);
    if (!t) throw new Error('Task not found');
    if (t.status === 'deleted') throw new Error('This task was deleted');
    if (input.revision != null && Number(input.revision) !== t.revision) throw new Error('This task changed. Reload it before saving.');
    if (input.original_start_date != null && input.original_start_date !== (t.start_date || '')) throw new Error('The start date changed. Reload the task before saving.');
    const f = fields({ ...t, ...input }, t.google_id ? 8192 : 7000);
    const oldContext = JSON.parse(t.context || '{}');
    const nextContextObj = input.context ? validateContext(t.space, input.context) : oldContext;
    const context = JSON.stringify(nextContextObj);
    let projectUnfiled = t.project_unfiled ? 1 : 0;
    if (input.context) {
      if (nextContextObj.projectId) projectUnfiled = 0;
      else if (oldContext.projectId) projectUnfiled = 1;
    }
    // Scheduling is local, so a start-date-only edit leaves the Google revision and task evidence alone.
    const taskChanged = context !== t.context || ['title', 'notes', 'due', 'status'].some(key => input[key] !== undefined && f[key] !== t[key]);
    if (input.start_date !== undefined && !taskChanged) {
      if (f.start_date !== t.start_date) db.prepare('UPDATE tasks SET start_date = ? WHERE id = ?').run(f.start_date, id);
      return get(id);
    }
    db.prepare(`UPDATE tasks SET title = ?, notes = ?, due = ?, start_date = ?, status = ?, context = ?, project_unfiled = ?, revision = revision + 1,
      updated_at = ?, sync_error = '', conflict = '', completed_at = ? WHERE id = ?`)
      .run(f.title, f.notes, f.due, f.start_date, f.status, context, projectUnfiled, now(), completedAt(t, f.status), id);
    snapshot(id);
    push = true;
    return get(id);
  }).immediate();
  if (push) require('./tasks-sync').pushSoon();
  return result;
}

// Douglas's own figure for how long a task takes. It never goes to Google, so
// it leaves the sync revision alone. Empty hands the question back to the Hub.
function setMinutes(id, value) {
  const t = get(id);
  if (!t) throw new Error('Task not found');
  if (value === '' || value == null) {
    if (t.minutes_by === 'you') crm().prepare("UPDATE tasks SET minutes = NULL, minutes_by = '', minutes_tries = 0 WHERE id = ?").run(id);
    return get(id);
  }
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 480) throw new Error('Choose a length between 5 minutes and 8 hours');
  if (minutes !== t.minutes) crm().prepare("UPDATE tasks SET minutes = ?, minutes_by = 'you' WHERE id = ?").run(minutes, id);
  return get(id);
}

function detailMany(taskRows) {
  if (!taskRows.length) return [];
  const db = crm();
  const taskIds = taskRows.map(t => t.id);
  const contexts = taskRows.map(t => JSON.parse(t.context || '{}'));
  const sourceIds = [...new Set(taskRows.map(t => t.source_id).filter(Boolean))];
  const evidenceIds = [...new Set(contexts.map(c => c.sourceId).filter(Boolean))];
  const allSourceIds = [...new Set([...sourceIds, ...evidenceIds])];
  const jobIds = [...new Set(taskRows.map(t => t.job_id).filter(Boolean))];
  const listIds = [...new Set(taskRows.map(t => t.google_list_id).filter(Boolean))];

  // 1. Batch-load linked active atoms for task sources and linked promises
  const atomsBySource = new Map();
  const promiseAtomByTask = new Map();
  const allAtomIds = [];
  if (sourceIds.length) {
    const marks = sourceIds.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT DISTINCT x.source_id, a.id AS atom_id, a.space FROM atom_sources x JOIN atoms a ON a.id = x.atom_id
      WHERE x.source_id IN (${marks}) AND x.quote_verified = 1 AND a.status = 'active'`).all(...sourceIds)) {
      let list = atomsBySource.get(r.source_id);
      if (!list) { list = []; atomsBySource.set(r.source_id, list); }
      list.push(r);
      allAtomIds.push(r.atom_id);
    }
  }
  if (taskIds.length) {
    const marks = taskIds.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT p.task_id, a.id AS atom_id, a.space FROM promises p JOIN atoms a ON a.id = p.atom_id
      WHERE p.task_id IN (${marks}) AND a.status = 'active'`).all(...taskIds)) {
      promiseAtomByTask.set(r.task_id, r);
      allAtomIds.push(r.atom_id);
    }
  }
  const uniqAtomIds = [...new Set(allAtomIds)];

  // 2. Batch-load mentions & projects for linked atoms
  const mentionsByAtom = new Map();
  const projectsByAtom = new Map();
  const personIds = new Set(contexts.map(c => c.personId).filter(Boolean));
  const projectIds = new Set(contexts.map(c => c.projectId).filter(Boolean));
  const orgIds = new Set(contexts.map(c => c.orgId).filter(Boolean));

  if (uniqAtomIds.length) {
    const marks = uniqAtomIds.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT atom_id, person_id FROM atom_mentions WHERE atom_id IN (${marks}) AND status = 'resolved' AND person_id IS NOT NULL`).all(...uniqAtomIds)) {
      let list = mentionsByAtom.get(r.atom_id);
      if (!list) { list = []; mentionsByAtom.set(r.atom_id, list); }
      list.push(r.person_id);
      personIds.add(r.person_id);
    }
    for (const r of db.prepare(`SELECT atom_id, project_id FROM atom_projects WHERE atom_id IN (${marks})`).all(...uniqAtomIds)) {
      let list = projectsByAtom.get(r.atom_id);
      if (!list) { list = []; projectsByAtom.set(r.atom_id, list); }
      list.push(r.project_id);
      projectIds.add(r.project_id);
    }
  }

  // 3. Batch-load people, projects, organisations, sources
  const peopleById = personIds.size
    ? new Map(db.prepare(`SELECT * FROM people WHERE id IN (${[...personIds].map(() => '?').join(',')})`).all(...personIds).map(r => [r.id, r]))
    : new Map();
  for (const p of peopleById.values()) if (p.org_id) orgIds.add(p.org_id);

  const projectsById = projectIds.size
    ? new Map(db.prepare(`SELECT * FROM projects WHERE id IN (${[...projectIds].map(() => '?').join(',')})`).all(...projectIds).map(r => [r.id, r]))
    : new Map();
  const orgsById = orgIds.size
    ? new Map(db.prepare(`SELECT * FROM organisations WHERE id IN (${[...orgIds].map(() => '?').join(',')})`).all(...orgIds).map(r => [r.id, r]))
    : new Map();
  const sourcesById = allSourceIds.length
    ? new Map(db.prepare(`SELECT id, space, title, kind, origin, external_id, raw_ref, atomise_status FROM sources WHERE id IN (${allSourceIds.map(() => '?').join(',')})`).all(...allSourceIds).map(r => [r.id, r]))
    : new Map();

  // 4. Batch-load Google list labels, email evidence, help, jobs, meetings
  const listLabels = new Map();
  if (listIds.length) {
    for (const p of db.prepare(`SELECT google_list_id, name, google_list_title FROM projects WHERE google_list_id IN (${listIds.map(() => '?').join(',')})`).all(...listIds)) {
      listLabels.set(p.google_list_id, p.google_list_title || p.name);
    }
    const { setting } = require('./db');
    const workList = setting('tasks_list:work');
    const personalList = setting('tasks_list:personal');
    if (workList && !listLabels.has(workList)) listLabels.set(workList, 'Work');
    if (personalList && !listLabels.has(personalList)) listLabels.set(personalList, 'Personal');
  }
  const emailEvidenceMap = require('./task-email-evidence').forTasks(taskIds);
  const helpMap = require('./task-help').briefMany(taskIds);
  const jobMap = require('./task-jobs').briefMany(jobIds);
  const meetingMap = require('./task-meetings').briefMany(taskIds);

  return taskRows.map((t, idx) => {
    const context = contexts[idx];
    const people = new Map(), projects = new Map(), organisations = new Map();
    const addFrom = (sourceMap, id, targetMap, via) => {
      const r = id && sourceMap.get(id);
      if (r && r.space === t.space) targetMap.set(id, { ...r, via });
    };
    const linked = (t.source_id && atomsBySource.get(t.source_id)) || [];
    for (const a of linked) {
      if (a.space !== t.space) continue;
      for (const pid of mentionsByAtom.get(a.atom_id) || []) addFrom(peopleById, pid, people, 'From task text');
      for (const prid of projectsByAtom.get(a.atom_id) || []) addFrom(projectsById, prid, projects, 'From task text');
    }
    const pAtom = promiseAtomByTask.get(t.id);
    if (pAtom && pAtom.space === t.space) {
      for (const pid of mentionsByAtom.get(pAtom.atom_id) || []) if (!people.has(pid)) addFrom(peopleById, pid, people, 'From the promise');
      for (const prid of projectsByAtom.get(pAtom.atom_id) || []) if (!projects.has(prid)) addFrom(projectsById, prid, projects, 'From the promise');
    }
    addFrom(peopleById, context.personId, people, 'Chosen by you');
    addFrom(projectsById, context.projectId, projects, 'Chosen by you');
    for (const p of people.values()) addFrom(orgsById, p.org_id, organisations, `Through ${p.name}`);
    addFrom(orgsById, context.orgId, organisations, 'Chosen by you');
    const evRow = context.sourceId ? sourcesById.get(context.sourceId) : null;
    const evidence = evRow && evRow.space === t.space
      ? { id: evRow.id, title: evRow.title, kind: evRow.kind, origin: evRow.origin, external_id: evRow.external_id, raw_ref: evRow.raw_ref }
      : (context.sourceId ? undefined : '');
    const source = t.source_id ? sourcesById.get(t.source_id) : null;
    const googleList = t.google_list_id ? (listLabels.get(t.google_list_id) || '') : '';
    return {
      ...t,
      emailEvidence: emailEvidenceMap.get(t.id) || [],
      context,
      people: [...people.values()],
      projects: [...projects.values()],
      organisations: [...organisations.values()],
      evidence: context.sourceId ? (evidence || undefined) : undefined,
      reading: source?.atomise_status,
      help: helpMap.get(t.id) || null,
      job: t.job_id ? (jobMap.get(t.job_id) || null) : null,
      meeting: meetingMap.get(t.id) || null,
      googleList,
      pending: t.revision !== t.synced_revision || !!t.sync_error,
    };
  });
}

function detail(t) {
  if (!t) return null;
  return detailMany([t])[0];
}

function googleListLabel(t) {
  if (!t?.google_list_id) return '';
  const proj = crm().prepare('SELECT name, google_list_title FROM projects WHERE google_list_id = ?').get(t.google_list_id);
  if (proj) return proj.google_list_title || proj.name;
  const { setting } = require('./db');
  if (t.google_list_id === setting('tasks_list:work')) return 'Work';
  if (t.google_list_id === setting('tasks_list:personal')) return 'Personal';
  return '';
}

function primaryProject(t, d = detail(t)) {
  if (!d) return null;
  if (d.context?.projectId) return d.projects.find(p => p.id === d.context.projectId) || null;
  if (t.project_unfiled) return null;
  return d.projects.length === 1 ? d.projects[0] : null;
}

function oneLine(s, max = 280) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function managedBlock(t, d = detail(t)) {
  const lines = [];
  if (d.help) {
    if (d.help.verdict === 'skip' && d.help.why) lines.push(`Skip?: ${oneLine(d.help.why)}`);
    else if (d.help.verdict === 'check' && d.help.why) lines.push(`Check: ${oneLine(d.help.why)}`);
    if (d.help.next) lines.push(`Next: ${oneLine(d.help.next)}`);
  }
  if (d.meeting) {
    if (d.meeting.state === 'needs') lines.push('Waiting: Needs a meeting booked first');
    else if (d.meeting.state === 'linked') lines.push(`Waiting: After "${oneLine(d.meeting.title, 120)}"${d.meeting.when ? ` (${d.meeting.when})` : ''}`);
  }
  if (d.job) lines.push(`Job: ${oneLine(d.job.title, 160)}`);
  if (d.people.length) lines.push(`People: ${d.people.slice(0, 5).map(p => p.name).join(', ')}`);
  if (d.projects.length) lines.push(`${d.projects.length === 1 ? 'Project' : 'Projects'}: ${d.projects.slice(0, 4).map(p => p.name).join(', ')}`);
  lines.push(`Hub: ${url(t)}`);
  if (d.job) lines.push(`Job link: ${baseUrl()}/crm/${t.space}/jobs/${d.job.id}`);
  if (d.evidence) {
    lines.push(`Source: ${baseUrl()}/crm/${t.space}/sources/${d.evidence.id}`);
    const mail = require('./gmail').mailLink(d.evidence);
    if (mail) lines.push(`Email: ${mail}`);
  }
  return `[Hub task ${t.id}]\n${lines.join('\n')}\n[/Hub task]`;
}

function hasRichContext(d) {
  return !!(d?.help || d?.meeting || d?.job || d?.people?.length || d?.projects?.length);
}

function metaHash(t, d = detail(t)) {
  return createHash('sha256').update(managedBlock(t, d)).digest('hex').slice(0, 16);
}

function list(space, { status = 'needsAction', personId, orgId, projectId, unitId, filter = '', q = '' } = {}) {
  const unitMembers = unitId ? new Set(require('./orgs').unitMemberIds(unitId)) : null;
  const needle = String(q || '').trim().toLowerCase();
  const todayDate = require('./planner').dublinDate();
  const raw = crm().prepare(`SELECT * FROM tasks WHERE space = ? AND status = ? ORDER BY due IS NULL, due, created_at DESC`).all(space, status)
    .filter(t => {
      if (filter === 'overdue' && !(t.due && t.due <= todayDate)) return false;
      if (filter === 'undated' && t.due) return false;
      const deferred = t.start_date > todayDate;
      if (filter === 'deferred') return deferred;
      if (filter === 'current') return !deferred;
      return true;
    });
  return detailMany(raw).filter(t => {
    if (personId && !t.people.some(p => p.id === personId)) return false;
    if (orgId && !t.organisations.some(o => o.id === orgId)) return false;
    if (projectId && !t.projects.some(p => p.id === projectId)) return false;
    if (unitId && !t.people.some(p => unitMembers.has(p.id))) return false;
    if (filter === 'meeting' && !t.meeting) return false;
    if (needle) {
      const hay = [t.title, t.notes, ...t.people.map(x => x.name), ...t.projects.map(x => x.name), ...t.organisations.map(x => x.name), t.job?.title || ''].join(' ').toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

function choices(space) {
  return Object.fromEntries(Object.entries(TABLES).filter(([key]) => key !== 'sourceId').map(([key, table]) =>
    [key, crm().prepare(`SELECT id, name FROM ${table} WHERE space = ? ORDER BY name`).all(space)]));
}

function remoteFields(r, t) {
  let notes = r.notes || '';
  if (t) notes = notes.replace(new RegExp(`\\n?\\n?\\[Hub task ${t.id}\\][\\s\\S]*?\\[/Hub task\\]`, 'g'), '').trim();
  return { title: r.title || '(Untitled task)', notes, due: r.due ? r.due.slice(0, 10) : null,
    status: r.deleted ? 'deleted' : r.status === 'completed' ? 'completed' : 'needsAction' };
}

function payload(t, d = detail(t)) {
  const block = managedBlock(t, d);
  let notes = `${t.notes}${t.notes ? '\n\n' : ''}${block}`;
  if (notes.length > 8192) {
    const minimal = `[Hub task ${t.id}]\nHub: ${url(t)}\n[/Hub task]`;
    notes = `${t.notes}${t.notes ? '\n\n' : ''}${minimal}`;
  }
  // Existing Google notes must survive even when there is no room for our link.
  if (notes.length > 8192 && t.google_id) notes = t.notes;
  if (notes.length > 8192) throw new Error('Task notes are too long for Google Tasks');
  return { title: t.title, notes, status: t.status === 'deleted' ? 'needsAction' : t.status,
    due: t.due ? `${t.due}T00:00:00.000Z` : null, ...(t.status === 'needsAction' ? { completed: null } : {}) };
}

module.exports = { get, create, edit, completedAt, setMinutes, list, detail, detailMany, choices, snapshot, fields, remoteFields, payload, url, baseUrl, primaryProject, managedBlock, metaHash, hasRichContext, googleListLabel };
