'use strict';

// Read models for the CRM screens. Every view reads sources and atoms; people
// links, last contact and project membership are derived here, not stored.

const { crm, now, setting } = require('./db');
const runs = require('./runs');
const review = require('./review');
const tasks = require('./tasks');
const promises = require('./promises');
const standings = require('./standings');
const gmail = require('./gmail');
const { ftsQuery } = require('./atoms');

const DAY = 86400;
const DUBLIN_PARTS_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const DUBLIN_HOUR_FMT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', hour: '2-digit', hour12: false });
const DUBLIN_WEEKDAY_FMT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', weekday: 'short' });

function dublinMidnight(ts = now()) {
  let hour = 0, minute = 0, second = 0;
  for (const p of DUBLIN_PARTS_FMT.formatToParts(new Date(ts * 1000))) {
    if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
  }
  return ts - (hour * 3600 + minute * 60 + second);
}

function personSources(personId, space, limit = 50) {
  return crm().prepare(`
    SELECT DISTINCT s.* FROM identifiers i
      JOIN source_addresses a ON a.kind = i.kind AND a.value = i.value
      JOIN sources s ON s.id = a.source_id
     WHERE i.person_id = ? AND i.status = 'linked' AND s.space = ?
     ORDER BY s.occurred_at DESC LIMIT ?
  `).all(personId, space, limit);
}

function personSourceCount(personId, space) {
  return crm().prepare(`
    SELECT COUNT(DISTINCT s.id) AS n FROM identifiers i
      JOIN source_addresses a ON a.kind = i.kind AND a.value = i.value
      JOIN sources s ON s.id = a.source_id
     WHERE i.person_id = ? AND i.status = 'linked' AND s.space = ?
  `).get(personId, space).n;
}

function lastContact(personId, space) {
  return crm().prepare(`
    SELECT MAX(s.occurred_at) AS t FROM identifiers i
      JOIN source_addresses a ON a.kind = i.kind AND a.value = i.value
      JOIN sources s ON s.id = a.source_id
     WHERE i.person_id = ? AND i.status = 'linked' AND s.space = ? AND s.kind IN ('email','whatsapp','imessage','meeting')
  `).get(personId, space).t || null;
}

function people(space, q = '') {
  const db = crm();
  const rows = db.prepare('SELECT * FROM people_v WHERE space = ? ORDER BY name COLLATE NOCASE').all(space);
  const needle = String(q || '').trim().toLowerCase();
  const filtered = needle
    ? rows.filter(p => p.name.toLowerCase().includes(needle) || p.org.toLowerCase().includes(needle))
    : rows;
  if (!filtered.length) return [];
  const narrow = needle && filtered.length < rows.length;
  const ids = narrow ? filtered.map(p => p.id) : null;
  const inClause = ids ? `AND i.person_id IN (${ids.map(() => '?').join(',')})` : 'AND i.person_id IS NOT NULL';
  const mInClause = ids ? `AND m.person_id IN (${ids.map(() => '?').join(',')})` : 'AND m.person_id IS NOT NULL';
  const srcStats = new Map(db.prepare(`
    SELECT i.person_id,
           MAX(CASE WHEN s.kind IN ('email','whatsapp','imessage','meeting') THEN s.occurred_at END) AS last,
           COUNT(DISTINCT s.id) AS sources
      FROM identifiers i
      JOIN source_addresses a ON a.kind = i.kind AND a.value = i.value
      JOIN sources s ON s.id = a.source_id
     WHERE i.status = 'linked' ${inClause} AND s.space = ?
     GROUP BY i.person_id
  `).all(...(ids ? [...ids, space] : [space])).map(r => [r.person_id, r]));
  const factsByPerson = new Map(db.prepare(`
    SELECT m.person_id, COUNT(DISTINCT m.atom_id) AS n
      FROM atom_mentions m
      JOIN atoms a ON a.id = m.atom_id
     WHERE a.space = ? AND a.status = 'active' ${mInClause}
     GROUP BY m.person_id
  `).all(...(ids ? [space, ...ids] : [space])).map(r => [r.person_id, r.n]));
  return filtered.map(p => {
    const st = srcStats.get(p.id);
    return {
      ...p,
      last: st?.last || null,
      sources: st?.sources || 0,
      facts: factsByPerson.get(p.id) || 0,
    };
  });
}

function atomCountForPerson(personId) {
  return crm().prepare("SELECT COUNT(DISTINCT m.atom_id) AS n FROM atom_mentions m JOIN atoms a ON a.id = m.atom_id WHERE m.person_id = ? AND a.status = 'active'").get(personId).n;
}

function atomsForPerson(personId, limit = 30) {
  return withDetail(crm().prepare(`
    SELECT DISTINCT a.* FROM atom_mentions m JOIN atoms a ON a.id = m.atom_id
     WHERE m.person_id = ? AND a.status = 'active' ORDER BY a.said_at DESC LIMIT ?
  `).all(personId, limit));
}

function withDetail(atomRows) {
  if (!atomRows.length) return [];
  const db = crm();
  const ids = atomRows.map(a => a.id);
  const marks = ids.map(() => '?').join(',');
  const group = (rows, key = 'atom_id') => {
    const map = new Map();
    for (const r of rows) {
      const k = r[key];
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(r);
    }
    return map;
  };
  const sourcesByAtom = group(db.prepare(`
    SELECT x.atom_id, s.id, s.title, s.kind, s.occurred_at, x.quote, x.quote_verified
      FROM atom_sources x JOIN sources s ON s.id = x.source_id
     WHERE x.atom_id IN (${marks}) ORDER BY s.occurred_at DESC
  `).all(...ids));
  const topicsByAtom = group(db.prepare(`
    SELECT x.atom_id, t.id, t.name FROM atom_topics x JOIN topics t ON t.id = x.topic_id
     WHERE x.atom_id IN (${marks})
  `).all(...ids));
  const projectsByAtom = group(db.prepare(`
    SELECT x.atom_id, p.id, p.name FROM atom_projects x JOIN projects p ON p.id = x.project_id
     WHERE x.atom_id IN (${marks})
  `).all(...ids));
  const mentionsByAtom = group(db.prepare(`
    SELECT m.atom_id, m.name, m.status, m.person_id, p.name AS person_name
      FROM atom_mentions m LEFT JOIN people p ON p.id = m.person_id
     WHERE m.atom_id IN (${marks})
  `).all(...ids));
  return atomRows.map(a => ({
    ...a,
    sources: sourcesByAtom.get(a.id) || [],
    topics: topicsByAtom.get(a.id) || [],
    projects: projectsByAtom.get(a.id) || [],
    mentions: mentionsByAtom.get(a.id) || [],
  }));
}

function person(id) {
  const db = crm();
  const p = db.prepare('SELECT * FROM people_v WHERE id = ?').get(id);
  if (!p) return null;
  return {
    ...p,
    identifiers: db.prepare(`
      SELECT i.*, (SELECT COUNT(DISTINCT a.source_id) FROM source_addresses a JOIN sources s ON s.id = a.source_id
                    WHERE a.kind = i.kind AND a.value = i.value AND s.space = ?) AS sources
        FROM identifiers i WHERE i.person_id = ? AND i.status = 'linked' ORDER BY i.created_at
    `).all(p.space, id),
    aliases: db.prepare('SELECT * FROM aliases WHERE person_id = ? ORDER BY alias').all(id),
    distinct: db.prepare('SELECT p.* FROM distinct_pairs d JOIN people_v p ON p.id = d.other_id WHERE d.person_id = ?').all(id),
    tasks: tasks.list(p.space, { personId: id }),
    standing: standings.forEntity('person', id),
    connections: require('./connections').forPerson(p),
    timeline: personSources(id, p.space, 30),
    sourceCount: personSourceCount(id, p.space),
    atoms: atomsForPerson(id),
    last: lastContact(id, p.space),
    cadence: { suggestion: require('./keepintouch').suggestion(p), weeks: require('./keepintouch').weeks },
    projects: require('./facts').personProjects(id),
    projectChoices: db.prepare('SELECT id, name FROM projects WHERE space = ? ORDER BY name COLLATE NOCASE').all(p.space),
  };
}

// An organisation's knowledge is derived: its people's facts, facts that name
// it, and mail from its domains. Narrowed to a department or team, it is that
// unit's people only.
function organisation(id, unitId = null) {
  const db = crm();
  const orgs = require('./orgs');
  const o = db.prepare('SELECT * FROM organisations WHERE id = ?').get(id);
  if (!o) return null;
  const unit = unitId ? orgs.getUnit(unitId) : null;
  if (unitId && (!unit || unit.org_id !== id)) return null;
  const parent = unit && unit.parent_id ? orgs.getUnit(unit.parent_id) : null;
  const memberIds = unit ? orgs.unitMemberIds(unit.id) : null;

  const rawMembers = unit
    ? (memberIds.length ? db.prepare(`SELECT * FROM people_v WHERE id IN (${memberIds.map(() => '?').join(',')}) ORDER BY name COLLATE NOCASE`).all(...memberIds) : [])
    : db.prepare('SELECT * FROM people_v WHERE org_id = ? ORDER BY name COLLATE NOCASE').all(id);
  const ids = rawMembers.map(m => m.id);
  const lastByMember = ids.length
    ? new Map(db.prepare(`
        SELECT i.person_id, MAX(s.occurred_at) AS t
          FROM identifiers i
          JOIN source_addresses a ON a.kind = i.kind AND a.value = i.value
          JOIN sources s ON s.id = a.source_id
         WHERE i.person_id IN (${ids.map(() => '?').join(',')}) AND i.status = 'linked' AND s.space = ? AND s.kind IN ('email','whatsapp','imessage','meeting')
         GROUP BY i.person_id
      `).all(...ids, o.space).map(r => [r.person_id, r.t]))
    : new Map();
  const factsByMember = ids.length
    ? new Map(db.prepare(`
        SELECT m.person_id, COUNT(DISTINCT m.atom_id) AS n
          FROM atom_mentions m JOIN atoms a ON a.id = m.atom_id
         WHERE m.person_id IN (${ids.map(() => '?').join(',')}) AND a.status = 'active'
         GROUP BY m.person_id
      `).all(...ids).map(r => [r.person_id, r.n]))
    : new Map();
  const members = rawMembers.map(p => ({ ...p, last: lastByMember.get(p.id) || null, facts: factsByMember.get(p.id) || 0 }));
  const domains = db.prepare('SELECT domain FROM org_domains WHERE org_id = ? ORDER BY domain').all(id).map(r => r.domain);

  const atomIds = !unit ? standings.orgFactIds(o) : new Set(ids.length ? db.prepare(`
    SELECT DISTINCT atom_id FROM atom_mentions WHERE person_id IN (${ids.map(() => '?').join(',')})
  `).all(...ids).map(r => r.atom_id) : []);
  const atomRows = atomIds.size ? db.prepare(`
    SELECT * FROM atoms WHERE id IN (${[...atomIds].map(() => '?').join(',')}) AND status = 'active' ORDER BY said_at DESC LIMIT 40
  `).all(...atomIds) : [];

  const domainClause = !unit && domains.length ? ` OR ${domains.map(() => 'a.value LIKE ?').join(' OR ')}` : '';
  const timeline = ids.length || domainClause ? db.prepare(`
    SELECT DISTINCT s.* FROM sources s JOIN source_addresses a ON a.source_id = s.id
      LEFT JOIN identifiers i ON i.kind = a.kind AND i.value = a.value AND i.status = 'linked'
     WHERE s.space = ? AND (i.person_id IN (${ids.map(() => '?').join(',') || "''"})${domainClause})
     ORDER BY s.occurred_at DESC LIMIT 20
  `).all(o.space, ...ids, ...(domainClause ? domains.map(d => `%@${d}`) : [])) : [];

  return { ...o, standing: unit ? null : standings.forEntity('organisation', id), unit, parent, members, domains, tasks: tasks.list(o.space, { orgId: id, unitId }), units: orgs.units(id), atoms: withDetail(atomRows), timeline };
}

function source(id) {
  const db = crm();
  const s = db.prepare('SELECT * FROM sources WHERE id = ?').get(id);
  if (!s) return null;
  const addresses = db.prepare(`
    SELECT a.*, i.person_id, i.status AS id_status, p.name AS person_name, p.space AS person_space
      FROM source_addresses a LEFT JOIN identifiers i ON i.kind = a.kind AND i.value = a.value
      LEFT JOIN people p ON p.id = i.person_id
     WHERE a.source_id = ? ORDER BY CASE a.role WHEN 'from' THEN 0 WHEN 'to' THEN 1 ELSE 2 END
  `).all(id);
  const atomRows = db.prepare(`
    SELECT a.* FROM atom_sources x JOIN atoms a ON a.id = x.atom_id WHERE x.source_id = ? ORDER BY a.created_at
  `).all(id);
  return { ...s, addresses, atoms: withDetail(atomRows) };
}

function captured(space, { limit = 50, filter = '' } = {}) {
  const where = ['space = ?'];
  const args = [space];
  if (filter === 'attention') where.push("(atomise_status IN ('failed','held') OR readable = 0)");
  return crm().prepare(`SELECT * FROM sources WHERE ${where.join(' AND ')} ORDER BY occurred_at DESC LIMIT ?`).all(...args, limit);
}

function projects(space) {
  return crm().prepare(`
    SELECT p.*, COUNT(DISTINCT ap.atom_id) AS facts, MAX(a.said_at) AS last
      FROM projects p LEFT JOIN atom_projects ap ON ap.project_id = p.id LEFT JOIN atoms a ON a.id = ap.atom_id AND a.status = 'active'
     WHERE p.space = ? GROUP BY p.id ORDER BY p.name COLLATE NOCASE
  `).all(space);
}

function project(id) {
  const db = crm();
  const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!p) return null;
  const atomRows = db.prepare(`
    SELECT a.* FROM atom_projects ap JOIN atoms a ON a.id = ap.atom_id
     WHERE ap.project_id = ? AND a.status = 'active' ORDER BY a.said_at DESC LIMIT 60
  `).all(id);
  return {
    ...p,
    standing: standings.forEntity('project', id),
    tasks: tasks.list(p.space, { projectId: id }),
    removed: require('./project-check').removed(id),
    projectChoices: db.prepare('SELECT id, name FROM projects WHERE space = ? ORDER BY name COLLATE NOCASE').all(p.space),
    checkWaiting: require('./project-check').waiting(id),
    person: p.person_id ? db.prepare('SELECT id, name FROM people WHERE id = ?').get(p.person_id) : null,
    choices: db.prepare('SELECT id, name FROM people WHERE space = ? ORDER BY name COLLATE NOCASE').all(p.space),
    atoms: withDetail(atomRows),
    people: require('./facts').projectPeople(id),
    topics: db.prepare(`
      SELECT t.id, t.name, COUNT(*) AS n FROM atom_projects ap JOIN atom_topics at ON at.atom_id = ap.atom_id
        JOIN topics t ON t.id = at.topic_id WHERE ap.project_id = ? GROUP BY t.id ORDER BY n DESC LIMIT 12
    `).all(id),
  };
}

function topic(id) {
  const db = crm();
  const t = db.prepare('SELECT * FROM topics WHERE id = ?').get(id);
  if (!t) return null;
  const atomRows = db.prepare(`
    SELECT a.* FROM atom_topics x JOIN atoms a ON a.id = x.atom_id WHERE x.topic_id = ? AND a.status = 'active' ORDER BY a.said_at DESC LIMIT 60
  `).all(id);
  return { ...t, atoms: withDetail(atomRows) };
}

function search(space, q) {
  const query = String(q || '').trim();
  if (!query) return { atoms: [], sources: [], people: [], orgs: [] };
  const fts = ftsQuery(query, 8) || `"${query.replace(/"/g, '')}"`;
  const db = crm();
  let atomRows = [];
  let sourceRows = [];
  try {
    atomRows = db.prepare(`
      SELECT a.* FROM atoms_fts f JOIN atoms a ON a.id = f.atom_id
       WHERE atoms_fts MATCH ? AND f.space = ? AND a.status = 'active' ORDER BY bm25(atoms_fts) LIMIT 30
    `).all(fts, space);
    sourceRows = db.prepare(`
      SELECT s.id, s.title, s.kind, s.occurred_at, snippet(sources_fts, 3, '', '', ' … ', 18) AS snip FROM sources_fts f JOIN sources s ON s.id = f.source_id
       WHERE sources_fts MATCH ? AND f.space = ? ORDER BY bm25(sources_fts) LIMIT 20
    `).all(fts, space);
  } catch (_) { /* a query FTS can't parse returns nothing rather than an error page */ }
  const orgs = db.prepare('SELECT * FROM organisations WHERE space = ? ORDER BY name COLLATE NOCASE').all(space)
    .filter(o => o.name.toLowerCase().includes(query.toLowerCase())).slice(0, 8);
  return { atoms: withDetail(atomRows), sources: sourceRows, people: people(space, query).slice(0, 8), orgs };
}

function topicsThisWeek(space, limit = 8) {
  return crm().prepare(`
    SELECT t.id, t.name, COUNT(DISTINCT a.id) AS n FROM atoms a JOIN atom_topics x ON x.atom_id = a.id JOIN topics t ON t.id = x.topic_id
     WHERE a.space = ? AND a.created_at > ? AND a.status = 'active' GROUP BY t.id ORDER BY n DESC, t.name LIMIT ?
  `).all(space, now() - 7 * DAY, limit);
}

function recentAtoms(space, limit = 6) {
  return withDetail(crm().prepare(`
    SELECT * FROM atoms WHERE space = ? AND status = 'active' AND is_history = 0 ORDER BY created_at DESC LIMIT ?
  `).all(space, limit));
}

// What could be silently wrong right now, in words.
function health(space, { allRuns = null, meetingsToday = null } = {}) {
  const db = crm();
  const r = allRuns || runs.all();
  const out = [];
  const t = now();
  const captures = space === 'work'
    ? [{ label: 'Outlook mail', run: r.outlook_capture }]
    : gmail.accounts().map(a => ({ label: a.label, run: r[`gmail_capture${a.suffix}`], account: a }));
  for (const { label, run: capture, account } of captures) {
    const reconnect = account?.extra ? `/crm/personal/mailboxes/connect?account=${encodeURIComponent(account.email)}` : undefined;
    if (account && !gmail.isConnected(account)) { out.push({ level: 'warn', text: `${account.email} isn't connected yet. Connect it`, href: reconnect }); continue; }
    if (!capture || !capture.last_started) out.push({ level: 'warn', text: `${label} capture hasn't run yet` });
    else if (capture.last_error && (!capture.last_ok || capture.last_error_at >= capture.last_ok)) out.push({ level: 'bad', text: `${label} capture failed: ${capture.last_error}`, href: /invalid_grant|not connected/i.test(capture.last_error) ? reconnect : undefined });
    else if (capture.last_ok < t - 45 * 60) out.push({ level: 'bad', text: `${label} capture last worked ${ago(capture.last_ok)}` });
  }
  if (space === 'personal') {
    for (const a of gmail.accounts().filter(x => x.extra)) {
      const b = r[`gmail_bootstrap${a.suffix}`];
      if (b?.last_error && (!b.last_ok || b.last_error_at >= b.last_ok)) out.push({ level: 'bad', text: `Looking back over ${a.email} failed: ${b.last_error}. Tries again hourly` });
    }
  }
  if (space === 'work') {
    const lastFile = setting('outlook_last_file_at');
    const lastTs = lastFile ? Math.floor(Date.parse(lastFile) / 1000) : null;
    const dow = DUBLIN_WEEKDAY_FMT.format(new Date(t * 1000));
    if (lastTs && lastTs < t - 30 * 3600 && !['Sat', 'Sun', 'Mon'].includes(dow)) {
      out.push({ level: 'bad', text: `No work email has arrived from the Outlook flow since ${ago(lastTs)}` });
    }
  }
  if (r.promises?.last_error && (!r.promises.last_ok || r.promises.last_error_at > r.promises.last_ok)) out.push({ level: 'bad', text: `Promises: ${r.promises.last_error}`, href: `/crm/${space}/promises` });
  const stuckPromises = promises.classifyStuck(space);
  if (stuckPromises) out.push({ level: 'bad', text: `${stuckPromises} promise${stuckPromises === 1 ? "" : "s"} couldn't be sorted into who owes what`, href: `/crm/${space}/promises` });
  const taskSync = r.tasks_sync;
  if (!taskSync?.last_started) out.push({ level: 'warn', text: 'Google Tasks sync has not run yet', href: `/crm/${space}/tasks` });
  else if (taskSync.last_error) out.push({ level: 'bad', text: `Google Tasks: ${taskSync.last_error}`, href: `/crm/${space}/tasks` });
  else if (!taskSync.last_ok || taskSync.last_ok < t - 45 * 60) out.push({ level: 'bad', text: 'Google Tasks sync is behind', href: `/crm/${space}/tasks` });
  const conflicts = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE space = ? AND conflict != ''").get(space).n;
  if (conflicts) out.push({ level: 'warn', triage: true, text: `${conflicts} task sync conflict${conflicts === 1 ? '' : 's'} to check`, href: `/crm/${space}/tasks` });
  try { out.push(...require('./turn').health(t)); } catch (err) { out.push({ level: 'bad', text: `Your turn: ${err.message}`, href: '/crm/turn' }); }
  const a = r.atomise;
  if (a && a.last_error && (!a.last_ok || a.last_error_at > a.last_ok)) out.push({ level: 'bad', text: `Reading sources failed: ${a.last_error}` });
  const joining = r.transcript_merge;
  if (joining && joining.last_error && (!joining.last_ok || joining.last_error_at > joining.last_ok)) out.push({ level: 'bad', text: `Joining a transcript’s parts into one failed: ${joining.last_error}`, href: `/crm/${space}/meetings` });
  const queued = db.prepare("SELECT atomise_job_id FROM sources WHERE atomise_status = 'queued' LIMIT 1").get();
  if (queued) {
    const job = require('../subscription-agent-jobs').getJob(queued.atomise_job_id);
    if (job && job.status === 'pending' && job.created_at < t - 20 * 60) {
      out.push({ level: 'bad', text: `The Mac worker hasn't picked up a job since ${ago(job.created_at)}. Check com.mclellan.hub.subscription-agent-worker` });
    }
  }
  const unchecked = promises.checkFailed(space);
  if (space === 'personal' && require('./promise-recheck').failedCount()) {
    out.push({ level: 'warn', text: 'Some later replies could not be checked. The Hub will retry after a day.', href: '/crm/personal/promises' });
  }
  if (unchecked) out.push({ level: 'warn', text: `${unchecked} promise${unchecked === 1 ? "" : "s"} couldn't be checked against your mail, so ${unchecked === 1 ? "it" : "they"} may already be done`, href: `/crm/${space}/promises` });
  const unwritten = standings.failedCount(space);
  if (unwritten) out.push({ level: 'warn', text: `${unwritten} "Where things stand" ${unwritten === 1 ? 'summary' : 'summaries'} couldn't be updated. Tries again tomorrow` });
  for (const key of ['promise_classify_job', 'promise_check_job', 'standing_job', ...(space === 'personal' ? ['promise_recheck_job'] : [])]) {
    const waiting = setting(key);
    const job = waiting && require('../subscription-agent-jobs').getJob(JSON.parse(waiting).jobId);
    if (job && job.status === 'pending' && job.created_at < t - 20 * 60) out.push({ level: 'bad', text: `The Mac worker hasn't picked up a job since ${ago(job.created_at)}. Check com.mclellan.hub.subscription-agent-worker` });
  }
  const unhelped = require('./task-help').failedCount(space);
  if (unhelped) out.push({ level: 'warn', text: `Help couldn't be written for ${unhelped} task${unhelped === 1 ? '' : 's'}. Tries again tomorrow`, href: `/crm/${space}/tasks` });
  for (const j of require('./task-jobs').failed(space)) out.push({ level: 'warn', text: `The job "${j.title}" couldn't be read. Tries again tomorrow`, href: `/crm/${space}/jobs/${j.id}` });
  out.push(...standIn(t));
  for (const p of require('./project-check').failed(space)) out.push({ level: 'warn', text: `The facts filed under ${p.name} couldn't be re-checked. It tries again when you change what the project covers`, href: `/crm/${space}/projects/${p.id}` });
  out.push(...require('./calendar').health(space));
  out.push(...(meetingsToday
    ? meetingsToday.filter(e => e.status === 'failed').map(e => ({ level: 'bad', text: `Meeting prep for ${e.title}: ${e.error}`, href: `/crm/${space}/meetings` }))
    : require('./meetings').health(space)));
  out.push(...require('./wispr-capture').health(space));
  if (space === 'work') out.push(...require('./boox').health('work'));
  out.push(...require('./briefing').health(space));
  out.push(...require('./digest-narrative').health(space));
  if (space === 'personal') out.push(...require('./money/ledger').health(), ...require('./money/receipts').health());
  if (setting(`connections_error:${space}`)) out.push({ level: 'bad', text: `Connections between people: ${setting(`connections_error:${space}`)}` });
  if (r.contacts_sync?.last_error) out.push({ level: 'bad', text: `Google Contacts: ${r.contacts_sync.last_error}`, href: '/crm/imports' });
  const imports = db.prepare("SELECT COUNT(*) n FROM identity_imports WHERE status IN ('pending','conflict')").get().n;
  if (imports) out.push({ level: 'warn', triage: true, text: `${imports} imported contacts need review`, href: '/crm/imports' });
  const pushErrors = db.prepare("SELECT COUNT(*) n FROM push_subscriptions WHERE error != ''").get().n;
  if (pushErrors) out.push({ level: 'bad', text: `Notifications failed on ${pushErrors} device(s)`, href: '/crm/notifications' });
  const inbox = r.agentmail_capture;
  if (inbox?.last_error && (!inbox.last_ok || inbox.last_error_at >= inbox.last_ok)) out.push({ level: 'bad', text: `Forwarding inbox: ${inbox.last_error}` });
  else if (inbox?.last_ok && inbox.last_ok < t - 45 * 60) out.push({ level: 'bad', text: `The forwarding inbox was last checked ${ago(inbox.last_ok)}` });
  out.push(...require('./whatsapp').health());
  out.push(...require('./imessage').health());
  const ws = r.whatsapp_settle;
  if (ws?.last_error && (!ws.last_ok || ws.last_error_at >= ws.last_ok)) out.push({ level: 'bad', text: `Turning WhatsApp messages into sources failed: ${ws.last_error}`, href: '/crm/whatsapp' });
  const meetingsError = require('./wispr').status(space).error;
  if (meetingsError) out.push({ level: 'bad', text: `Wispr Flow meetings: ${meetingsError}`, href: `/crm/${space}/meetings` });
  const srcErrs = db.prepare(`
    SELECT SUM(CASE WHEN atomise_status = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN atomise_status = 'pending' AND atomise_attempts > 0 THEN 1 ELSE 0 END) AS retrying
      FROM sources WHERE space = ? AND atomise_status IN ('failed','pending')
  `).get(space);
  if (srcErrs.failed) out.push({ level: 'bad', text: `${srcErrs.failed} source${srcErrs.failed === 1 ? '' : 's'} couldn't be read into facts`, href: `/crm/${space}/captured?filter=attention` });
  if (srcErrs.retrying) out.push({ level: 'warn', text: `${srcErrs.retrying} source${srcErrs.retrying === 1 ? '' : 's'} waiting for the model lane; it will try again by itself`, href: `/crm/${space}/captured?filter=attention` });
  return out;
}

// Says when one subscription is down and the other is doing its work, so a
// quiet switch of model never goes unnoticed.
function standIn(t = now()) {
  const rows = require('../db').hub().prepare(`
    SELECT json_extract(result_json, '$.meta.fallbackFrom') AS was, json_extract(result_json, '$.meta.runner') AS did, COUNT(*) AS n
      FROM subscription_agent_jobs WHERE status = 'completed' AND completed_at > ? AND json_extract(result_json, '$.meta.fallbackFrom') IS NOT NULL GROUP BY 1, 2
  `).all(t - 3600);
  const name = r => (String(r).startsWith('codex') ? 'ChatGPT' : String(r).startsWith('claude') ? 'Claude' : String(r).startsWith('grok') ? 'Grok' : String(r).startsWith('antigravity') ? 'Gemini' : String(r));
  return rows.map(r => ({ level: 'warn', text: `${name(r.was)} was unavailable, so ${name(r.did)} did ${r.n} ${r.n === 1 ? 'job' : 'jobs'} in the last hour` }));
}

function ago(ts) {
  if (!ts) return 'never';
  const d = now() - ts;
  if (d < 90) return 'just now';
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < DAY) return `${Math.round(d / 3600)} h ago`;
  return `${Math.round(d / DAY)} days ago`;
}

// Concise 1-line reminders for standalone Personal tools (Money & House) when
// something actually needs attention, so nothing is silently forgotten.
function personalTools(t = now()) {
  const items = [];
  try {
    const db = crm();
    const planner = require('./planner');
    const today = planner.local(t).date;
    const soon = planner.addDays(today, 2);
    const counts = db.prepare(`
      SELECT
        SUM(CASE WHEN state = 'confirmed' AND superseded_at IS NULL AND kind = 'viewing'
                  AND status NOT IN ('cancelled','completed','declined','withdrawn','expired')
                  AND day >= ? AND day <= ? THEN 1 ELSE 0 END) AS viewings,
        SUM(CASE WHEN state = 'confirmed' AND superseded_at IS NULL AND kind IN ('task','milestone','legal','mortgage')
                  AND status NOT IN ('cancelled','completed','declined','withdrawn','expired')
                  AND day != '' AND day < ? THEN 1 ELSE 0 END) AS overdue,
        SUM(CASE WHEN state = 'suggested' THEN 1 ELSE 0 END) AS suggestions
        FROM house_events
    `).get(today, soon, today);
    if (counts?.viewings) items.push({ tool: 'House hunting', text: `${counts.viewings} viewing${counts.viewings === 1 ? '' : 's'} in the next 48 hours`, href: '/house/viewings-offers' });
    if (counts?.overdue) items.push({ tool: 'House hunting', text: `${counts.overdue} overdue purchase step${counts.overdue === 1 ? '' : 's'}`, href: '/house/purchase' });
    if (counts?.suggestions) items.push({ tool: 'House hunting', text: `${counts.suggestions} email update${counts.suggestions === 1 ? '' : 's'} to review`, href: '/house/mail' });
  } catch (_) {}
  try {
    const budget = require('./money/budget').view({ t, includeLinks: false, includeHistory: false });
    if (budget.over?.length) items.push({ tool: 'Money', text: `Over budget on ${budget.over.slice(0, 3).map(r => r.category).join(', ')}`, href: '/money/budget' });
  } catch (_) {}
  return items;
}

function today(space) {
  const db = crm();
  const at = now();
  const midnight = dublinMidnight(at);
  const planner = require('./planner');
  const todayDate = planner.local(at).date;
  const r = runs.all();
  const capture = space === 'work' ? r.outlook_capture : r.gmail_capture;
  const ledger = promises.ledger(space);
  const promiseTaskIds = new Set([...ledger.mine, ...ledger.owed].map(p => p.task_id).filter(Boolean));
  const openTasks = tasks.list(space);
  const ready = t => !t.start_date || t.start_date <= todayDate;
  const meetingsToday = require('./meetings').today(space, at);
  const briefingMod = space === 'work' ? require('./briefing') : null;
  const briefingToday = briefingMod ? briefingMod.today(at) : null;
  const counts = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM sources WHERE space = ? AND created_at >= ?) AS capturedToday,
      (SELECT COUNT(*) FROM sources WHERE space = ? AND atomise_status IN ('pending','queued')) AS reading,
      (SELECT COUNT(*) FROM sources WHERE space = ? AND atomise_status = 'held') AS held,
      (SELECT COUNT(*) FROM atoms WHERE space = ? AND created_at >= ? AND is_history = 0) AS factsToday,
      (SELECT COUNT(*) FROM atoms WHERE space = ? AND status = 'active') AS totalFacts,
      (SELECT COUNT(*) FROM people WHERE space = ?) AS peopleCount
  `).get(space, midnight, space, space, space, midnight, space, space);
  const followupsMod = require('./task-followups');
  const kit = require('./keepintouch');
  return {
    meetings: meetingsToday,
    ledger,
    tasks: openTasks.filter(t => ready(t) && !promiseTaskIds.has(t.id)),
    followups: { list: followupsMod.suggested(space), ...followupsMod.state(space, at) },
    reviewCounts: require('./task-review').counts(openTasks.filter(t => ready(t) || t.due), at),
    needMeeting: require('./task-meetings').waiting(space),
    capturedToday: counts.capturedToday,
    factsToday: counts.factsToday,
    waitingReview: review.openCount(space),
    reviewAll: review.openCount(),
    peopleCount: counts.peopleCount,
    reading: counts.reading,
    held: counts.held,
    captured: captured(space, { limit: 6 }),
    facts: recentAtoms(space, 6),
    topics: topicsThisWeek(space),
    projects: projects(space),
    health: health(space, { allRuns: r, meetingsToday }),
    personalTools: space === 'personal' ? personalTools(at) : [],
    briefing: briefingMod ? { today: briefingToday, headlines: briefingMod.headlines(at, 5, briefingToday) } : null,
    drift: kit.drifting(space, at),
    cadenceSuggestions: kit.suggestions(space, 3, at),
    dates: require('./dates').upcoming(space, 7, at),
    day: require('./calendar').day(space, todayDate),
    captureLast: capture?.last_ok || null,
    totalFacts: counts.totalFacts,
  };
}

function greeting() {
  const h = Number(DUBLIN_HOUR_FMT.format(new Date())) % 24;
  if (h < 12) return 'Morning';
  if (h < 18) return 'Afternoon';
  return 'Evening';
}

module.exports = { greeting, withDetail, lastContact, today, personalTools, people, person, organisation, source, captured, projects, project, topic, search, health, ago, dublinMidnight };
