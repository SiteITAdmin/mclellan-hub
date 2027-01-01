'use strict';

// Scoped, bounded, space-isolated MCP tools for McLellan Hub.
// Every tool enforces key scope, allowed space(s), runtime JSON Schema
// validation, and channel provenance isolation before returning data.

const { crm, now } = require('./db');
const hubDb = require('../db');
const views = require('./views');
const calendar = require('./calendar');
const tasks = require('./tasks');
const promises = require('./promises');
const dates = require('./dates');
const keepintouch = require('./keepintouch');
const sources = require('./sources');
const planner = require('./planner');
const currentBrief = require('./current-brief');
const reports = require('./reports');
const boox = require('./boox');
const booxApp = require('./boox-app');
const whatsapp = require('./whatsapp');
const museWhatsapp = require('./muse-whatsapp');
const house = require('./house');
const meetings = require('./meetings');
const review = require('./review');
const runs = require('./runs');
const briefing = require('./briefing');
const { ftsQuery } = require('./atoms');
const money = require('./money');
const moneyCommon = require('./money/common');
const moneySubscriptions = require('./money/subscriptions');
const moneyLedger = require('./money/ledger');
const moneyReceipts = require('./money/receipts');

const VALID_SPACES = ['personal', 'work'];
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const READ_ONLY_MONEY_SUMMARY_MODULES = ['ledger', 'receipts', 'orders', 'subscriptions', 'offers', 'deals', 'prices', 'insights'];
const MONTH_LONG_FMT = new Intl.DateTimeFormat('en-IE', { month: 'long', timeZone: 'UTC' });

function toolError(code, message) {
  return Object.assign(new Error(message), { code, isToolError: true });
}

function isoTime(ts) {
  if (!ts) return null;
  if (typeof ts === 'string') return ts;
  return new Date(Number(ts) * 1000).toISOString();
}

function clip(value, max = 400) {
  if (value == null) return '';
  const s = String(value).trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function parseLimit(value, def = 20, max = 50) {
  if (value === undefined || value === null || value === '') return def;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw toolError('invalid_argument', `limit must be an integer between 1 and ${max}`);
  }
  return n;
}

function requireString(value, field, maxLen = 500) {
  if (typeof value !== 'string' || !value.trim()) {
    throw toolError('invalid_argument', `${field} is required`);
  }
  const clean = value.trim();
  if (clean.length > maxLen) {
    throw toolError('invalid_argument', `${field} must be at most ${maxLen} characters`);
  }
  return clean;
}

function optionalDate(value, field = 'date') {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw toolError('invalid_argument', `${field} must be YYYY-MM-DD`);
  }
  const parsed = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw toolError('invalid_argument', `${field} is not a valid calendar date`);
  }
  return value;
}

function requireAllowedSpace(space, allowedSpaces) {
  if (typeof space !== 'string' || !VALID_SPACES.includes(space)) {
    throw toolError('invalid_space', `space must be one of: ${allowedSpaces.join(', ')}`);
  }
  if (!allowedSpaces.includes(space)) {
    throw toolError('forbidden_space', `This API key is not permitted to access the "${space}" space`);
  }
  return space;
}

function spaceSchema(allowedSpaces) {
  return {
    type: 'string',
    enum: [...allowedSpaces],
    description: 'Hub space to access.',
  };
}

// ── Runtime JSON Schema validator (M7) ─────────────────────────────────────

function matchesJsonType(value, type) {
  if (type === 'null') return value === null;
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  return false;
}

function validateAgainstSchema(value, schema, path = 'arguments') {
  if (!schema || typeof schema !== 'object') return;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(t => matchesJsonType(value, t))) {
      throw toolError('invalid_argument', `${path} must be of type ${types.join(' or ')}`);
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    throw toolError('invalid_argument', `${path} must be one of: ${schema.enum.join(', ')}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      throw toolError('invalid_argument', `${path} must be >= ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      throw toolError('invalid_argument', `${path} must be <= ${schema.maximum}`);
    }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      throw toolError('invalid_argument', `${path} must be at least ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      throw toolError('invalid_argument', `${path} must be at most ${schema.maxLength} characters`);
    }
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      validateAgainstSchema(value[i], schema.items, `${path}[${i}]`);
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties || {};
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
          throw toolError('invalid_argument', `Missing required argument: ${reqKey}`);
        }
      }
    }
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (!Object.prototype.hasOwnProperty.call(props, k)) {
        if (schema.additionalProperties === false) {
          throw toolError('invalid_argument', `Unknown argument: ${k}`);
        }
        continue;
      }
      validateAgainstSchema(v, props[k], k);
    }
  }
}

// ── Channel & space provenance filtering (H1) ──────────────────────────────

function canAccessBoox(keyRecord) {
  return Array.isArray(keyRecord?.scopes) && keyRecord.scopes.includes('notes_projects') &&
    Array.isArray(keyRecord?.spaces) && keyRecord.spaces.includes('work');
}

function findTaskForTaskSource(db, src) {
  if (!src) return null;
  const bySourceId = db.prepare('SELECT * FROM tasks WHERE source_id = ?').get(src.id);
  if (bySourceId) return bySourceId;
  const ext = String(src.external_id || '');
  const idx = ext.indexOf(':');
  const taskId = idx > 0 ? ext.slice(0, idx) : '';
  if (!taskId) return null;
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) || null;
}

function isSourceAllowedForGenericMcp(src, space, keyRecord, visitedTasks = null) {
  if (!src) return false;
  if (src.space && src.space !== space) return false;
  const origin = String(src.origin || '').toLowerCase();
  const kind = String(src.kind || '').toLowerCase();
  // WhatsApp (including self-chat notes) is NEVER exposed outside hub_whatsapp_search.
  if (origin === 'whatsapp' || kind === 'whatsapp') return false;
  // BOOX sources require notes_projects scope + work space.
  if (origin === 'boox' && !canAccessBoox(keyRecord)) return false;
  if (src.readable !== undefined && Number(src.readable) === 0) return false;
  if (src.atomise_status === 'held' || src.atomise_status === 'ignored') return false;
  // Task snapshot sources (origin='crm_task' / kind='task') inherit their task's provenance.
  if (origin === 'crm_task' || kind === 'task') {
    const db = crm();
    const ownerTask = findTaskForTaskSource(db, src);
    if (ownerTask && !isTaskAllowedForMcp(db, ownerTask, keyRecord, visitedTasks)) return false;
  }
  return true;
}

function loadSourceMetaMap(sourceIds) {
  const ids = [...new Set((sourceIds || []).filter(Boolean).map(String))];
  if (!ids.length) return new Map();
  const marks = ids.map(() => '?').join(',');
  const rows = crm().prepare(`
    SELECT id, space, origin, kind, external_id, readable, atomise_status
      FROM sources
     WHERE id IN (${marks})
  `).all(...ids);
  return new Map(rows.map(r => [r.id, r]));
}

function allowedSourceIdSet(sourceIds, space, keyRecord, visitedTasks = null) {
  const meta = loadSourceMetaMap(sourceIds);
  const allowed = new Set();
  for (const [id, src] of meta.entries()) {
    if (isSourceAllowedForGenericMcp(src, space, keyRecord, visitedTasks)) allowed.add(id);
  }
  return allowed;
}

// Fail closed: an atom is eligible for generic MCP views only if it lives in
// `space` and EVERY source backing it in atom_sources is allowed (so merged
// WhatsApp / unauthorized BOOX / cross-space provenance cannot leak).
function allowedAtomIdSet(atomIds, space, keyRecord, visitedTasks = null) {
  const ids = [...new Set((atomIds || []).filter(Boolean).map(String))];
  if (!ids.length) return new Set();
  const db = crm();
  const marks = ids.map(() => '?').join(',');
  const atomRows = db.prepare(`SELECT id, space FROM atoms WHERE id IN (${marks})`).all(...ids);
  const validAtoms = new Set(atomRows.filter(a => a.space === space).map(a => a.id));
  if (!validAtoms.size) return new Set();

  const srcRows = db.prepare(`
    SELECT x.atom_id, s.id, s.space, s.origin, s.kind, s.external_id, s.readable, s.atomise_status
      FROM atom_sources x
      LEFT JOIN sources s ON s.id = x.source_id
     WHERE x.atom_id IN (${marks})
  `).all(...ids);

  const blocked = new Set();
  for (const r of srcRows) {
    if (!validAtoms.has(r.atom_id)) continue;
    if (!r.id || !isSourceAllowedForGenericMcp(r, space, keyRecord, visitedTasks)) {
      blocked.add(r.atom_id);
    }
  }
  const out = new Set();
  for (const id of validAtoms) {
    if (!blocked.has(id)) out.add(id);
  }
  return out;
}

// Fail closed: exclude any task that originates from or embeds a blocked
// source/atom (WhatsApp self-chat, WhatsApp promise, unauthorized BOOX, or
// cross-space source).
function isTaskAllowedForMcp(db, task, keyRecord, visitedTasks = null) {
  if (!task || !task.id || !task.space) return false;
  if (!Array.isArray(keyRecord?.spaces) || !keyRecord.spaces.includes(task.space)) return false;

  const seen = visitedTasks ? new Set(visitedTasks) : new Set();
  if (seen.has(task.id)) return true;
  seen.add(task.id);

  const origin = String(task.origin || '').toLowerCase();
  if (origin === 'whatsapp') return false;
  if (origin === 'boox' && !canAccessBoox(keyRecord)) return false;

  let ctxObj = {};
  if (task.context && typeof task.context === 'object') {
    ctxObj = task.context;
  } else if (typeof task.context === 'string' && task.context.trim()) {
    try { ctxObj = JSON.parse(task.context) || {}; } catch { ctxObj = {}; }
  }

  const originSourceIds = [];
  if (ctxObj.sourceId) originSourceIds.push(String(ctxObj.sourceId));
  if (task.evidence?.id && String(task.evidence.id) !== String(ctxObj.sourceId || '')) {
    originSourceIds.push(String(task.evidence.id));
  }
  if (originSourceIds.length) {
    const meta = loadSourceMetaMap(originSourceIds);
    for (const sid of originSourceIds) {
      const src = meta.get(sid);
      if (!src || !isSourceAllowedForGenericMcp(src, task.space, keyRecord, seen)) return false;
    }
  }

  const promiseRows = db.prepare('SELECT atom_id, space FROM promises WHERE task_id = ?').all(task.id);
  if (promiseRows.length) {
    if (promiseRows.some(p => p.space !== task.space)) return false;
    const allowedPromiseAtoms = allowedAtomIdSet(promiseRows.map(p => p.atom_id), task.space, keyRecord, seen);
    if (promiseRows.some(p => !allowedPromiseAtoms.has(p.atom_id))) return false;
  }

  if (task.source_id) {
    const src = db.prepare('SELECT id, space, origin, kind, external_id, readable, atomise_status FROM sources WHERE id = ?').get(task.source_id);
    if (src) {
      if (src.space !== task.space) return false;
      const sOrigin = String(src.origin || '').toLowerCase();
      const sKind = String(src.kind || '').toLowerCase();
      if (sOrigin === 'whatsapp' || sKind === 'whatsapp') return false;
      if (sOrigin === 'boox' && !canAccessBoox(keyRecord)) return false;
    }
  }

  if (origin === 'meeting') {
    const waitingRows = db.prepare('SELECT t.* FROM task_meetings m JOIN tasks t ON t.id = m.task_id WHERE m.arrange_task_id = ?').all(task.id);
    for (const wt of waitingRows) {
      if (!isTaskAllowedForMcp(db, wt, keyRecord, seen)) return false;
    }
  }

  return true;
}

function filterAllowedAtoms(atomRows, space, keyRecord) {
  if (!Array.isArray(atomRows) || !atomRows.length) return [];
  const allowedAtoms = allowedAtomIdSet(atomRows.map(a => a.id), space, keyRecord);
  const kept = atomRows.filter(a => allowedAtoms.has(a.id));
  if (!kept.length) return [];
  const allSrcIds = kept.flatMap(a => (a.sources || []).map(s => s.id));
  const allowedSrcs = allowedSourceIdSet(allSrcIds, space, keyRecord);
  return kept.map(a => ({
    ...a,
    sources: (a.sources || []).filter(s => allowedSrcs.has(s.id)),
  }));
}

function filterStandingLines(entityType, entityId, space, keyRecord) {
  const db = crm();
  const row = db.prepare('SELECT lines, written_at FROM standings WHERE entity_type = ? AND entity_id = ?').get(entityType, entityId);
  if (!row?.written_at || !row.lines) return [];
  let parsed = [];
  try { parsed = JSON.parse(row.lines); } catch { return []; }
  if (!Array.isArray(parsed) || !parsed.length) return [];
  const allFactIds = parsed.flatMap(l => (Array.isArray(l?.facts) ? l.facts : []));
  const allowedFacts = allowedAtomIdSet(allFactIds, space, keyRecord);
  return parsed
    .filter(l => l && l.text && Array.isArray(l.facts) && l.facts.length > 0 && l.facts.every(fid => allowedFacts.has(fid)))
    .slice(0, 8)
    .map(l => clip(l.text, 260));
}

function flattenRelationGroup(group, allowedFromFactIds = null) {
  if (Array.isArray(group)) return group;
  if (!group || typeof group !== 'object') return [];
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(group.added) ? group.added : []) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  for (const item of Array.isArray(group.fromFacts) ? group.fromFacts : []) {
    if (!item || seen.has(item.id)) continue;
    if (allowedFromFactIds && !allowedFromFactIds.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

// ── Sanitizers & compactors (H1, H2, L3, L5) ───────────────────────────────

function collectHelpNodeRefs(helpObj, refs = null) {
  const factIds = [];
  const sourceIds = [];
  const linkedTaskIds = [];
  const linkedJobIds = [];
  let hasDirectBlockedSource = false;

  const resolveTaskRef = v => {
    const s = String(v || '').trim();
    if (!s) return null;
    if (/^T\d+$/.test(s)) return refs?.tasks?.[s] ? String(refs.tasks[s]) : s;
    return s;
  };
  const resolveFactRef = v => {
    const s = String(v || '').trim();
    if (!s) return null;
    if (/^F\d+$/.test(s)) return refs?.facts?.[s] ? String(refs.facts[s]) : s;
    if (/^P\d+$/.test(s)) return refs?.promises?.[s] ? String(refs.promises[s]) : s;
    return s;
  };
  const resolveSourceRef = v => {
    const s = String(v || '').trim();
    if (!s) return null;
    if (/^S\d+$/.test(s)) return refs?.sources?.[s] ? String(refs.sources[s]) : s;
    return s;
  };
  const resolveJobRef = v => {
    const s = String(v || '').trim();
    if (!s || s === 'new') return null;
    if (/^J\d+$/.test(s)) return refs?.jobs?.[s] ? String(refs.jobs[s]) : s;
    return s;
  };

  const inspectNode = node => {
    if (!node || typeof node !== 'object') return;
    for (const r of node.refs || []) {
      if (typeof r === 'string') {
        const key = r.trim();
        if (/^T\d+$/.test(key)) linkedTaskIds.push(resolveTaskRef(key));
        else if (/^[FP]\d+$/.test(key)) factIds.push(resolveFactRef(key));
        else if (/^S\d+$/.test(key)) sourceIds.push(resolveSourceRef(key));
        else if (/^J\d+$/.test(key)) {
          const jid = resolveJobRef(key);
          if (jid) linkedJobIds.push(jid);
        }
        continue;
      }
      if (r?.fact) factIds.push(resolveFactRef(r.fact));
      if (r?.source) sourceIds.push(resolveSourceRef(r.source));
      if (r?.task) linkedTaskIds.push(resolveTaskRef(r.task));
      if (r?.job) {
        const jid = resolveJobRef(r.job);
        if (jid) linkedJobIds.push(jid);
      }
    }
    for (const s of node.sources || []) {
      const origin = String(s?.origin || '').toLowerCase();
      const kind = String(s?.kind || '').toLowerCase();
      if (origin === 'whatsapp' || kind === 'whatsapp') hasDirectBlockedSource = true;
      if (s?.id) sourceIds.push(String(s.id));
    }
  };

  if (helpObj && typeof helpObj === 'object') {
    inspectNode(helpObj.should);
    inspectNode(helpObj.behind);
    inspectNode(helpObj.draft);
    for (const opt of Array.isArray(helpObj.options) ? helpObj.options : []) inspectNode(opt);
    for (const hv of Array.isArray(helpObj.have) ? helpObj.have : []) inspectNode(hv);
    for (const st of Array.isArray(helpObj.steps) ? helpObj.steps : []) inspectNode(st);
    const jobId = resolveJobRef(helpObj.job?.id);
    if (jobId) linkedJobIds.push(jobId);
    for (const tid of Array.isArray(helpObj.job?.with) ? helpObj.job.with : []) {
      const resolved = resolveTaskRef(tid);
      if (resolved) linkedTaskIds.push(resolved);
    }
    for (const pid of Array.isArray(helpObj.covers) ? helpObj.covers : []) {
      const resolved = resolveFactRef(pid);
      if (resolved) factIds.push(resolved);
    }
  }

  return { factIds, sourceIds, linkedTaskIds, linkedJobIds, hasDirectBlockedSource };
}

function isTaskHelpSafe(db, taskId, space, keyRecord, extraHelpObj = null) {
  const taskRow = tasks.get(taskId);
  if (!taskRow || taskRow.space !== space || !isTaskAllowedForMcp(db, taskRow, keyRecord)) return false;

  const helpRow = db.prepare('SELECT task_id, space, refs, help FROM task_help WHERE task_id = ? AND written_at IS NOT NULL').get(taskId);
  if (!helpRow || helpRow.space !== space) return false;

  let refs = {};
  try { refs = JSON.parse(helpRow.refs || '{}') || {}; } catch { refs = {}; }
  let storedHelp = null;
  try { storedHelp = JSON.parse(helpRow.help || 'null'); } catch { storedHelp = null; }

  const factIds = [
    ...Object.values(refs.facts || {}),
    ...Object.values(refs.promises || {}),
  ].filter(Boolean).map(String);
  const sourceIds = [
    ...Object.values(refs.sources || {}),
  ].filter(Boolean).map(String);
  const linkedTaskIds = [
    ...Object.values(refs.tasks || {}),
  ].filter(Boolean).map(String);
  const linkedJobIds = [
    ...Object.values(refs.jobs || {}),
  ].filter(Boolean).map(String);
  const eventIds = [
    ...Object.values(refs.events || {}),
    ...Object.values(refs.meetings || {}),
  ].filter(Boolean).map(String);

  for (const hObj of [storedHelp, extraHelpObj]) {
    if (!hObj) continue;
    const collected = collectHelpNodeRefs(hObj, refs);
    if (collected.hasDirectBlockedSource) return false;
    factIds.push(...collected.factIds);
    sourceIds.push(...collected.sourceIds);
    linkedTaskIds.push(...collected.linkedTaskIds);
    linkedJobIds.push(...collected.linkedJobIds);
  }

  // Also include the task's own context sourceId and any task_email_evidence sources.
  let ctxObj = {};
  try { ctxObj = JSON.parse(taskRow.context || '{}') || {}; } catch { ctxObj = {}; }
  if (ctxObj.sourceId) sourceIds.push(String(ctxObj.sourceId));
  for (const ev of db.prepare("SELECT source_id FROM task_email_evidence WHERE task_id = ? AND verdict != 'rejected'").all(taskId)) {
    if (ev.source_id) sourceIds.push(String(ev.source_id));
  }

  if (factIds.length) {
    const allowedFacts = allowedAtomIdSet(factIds, space, keyRecord);
    if (factIds.some(id => !allowedFacts.has(id))) return false;
  }
  if (sourceIds.length) {
    const allowedSources = allowedSourceIdSet(sourceIds, space, keyRecord);
    if (sourceIds.some(id => !allowedSources.has(id))) return false;
  }
  if (linkedTaskIds.length) {
    for (const tid of new Set(linkedTaskIds)) {
      const other = tasks.get(tid);
      if (!other || other.space !== space || !isTaskAllowedForMcp(db, other, keyRecord)) return false;
    }
  }
  if (linkedJobIds.length) {
    for (const jid of new Set(linkedJobIds)) {
      const jobRow = db.prepare('SELECT id, space FROM task_jobs WHERE id = ?').get(jid);
      if (!jobRow || jobRow.space !== space || !isJobAllowedForMcp(db, jid, keyRecord)) return false;
    }
  }
  if (eventIds.length) {
    const allowedSpaces = keyRecord?.spaces || [];
    for (const eid of new Set(eventIds)) {
      const ev = db.prepare('SELECT id, space FROM calendar_events WHERE id = ?').get(eid);
      if (!ev || ev.space !== space || !allowedSpaces.includes(ev.space)) return false;
    }
  }
  return true;
}

function resolveTaskMeetings(taskRows, allowedSpaces) {
  const eventIds = [...new Set(taskRows.map(t => t.meeting?.state === 'linked' ? t.meeting.eventId : null).filter(Boolean))];
  if (!eventIds.length) return new Map();
  const marks = eventIds.map(() => '?').join(',');
  const rows = crm().prepare(`SELECT id, space FROM calendar_events WHERE id IN (${marks})`).all(...eventIds);
  const map = new Map();
  for (const r of rows) {
    if (allowedSpaces.includes(r.space)) map.set(r.id, r.space);
  }
  return map;
}

function safeTaskHelpSet(taskRows, keyRecord) {
  const db = crm();
  const safe = new Set();
  for (const t of taskRows) {
    if (!t?.help) continue;
    if (isTaskHelpSafe(db, t.id, t.space, keyRecord)) safe.add(t.id);
  }
  return safe;
}

function isJobAllowedForMcp(db, jobId, keyRecord) {
  if (!jobId) return true;
  const members = db.prepare("SELECT * FROM tasks WHERE job_id = ? AND status != 'deleted'").all(jobId);
  return members.every(m => isTaskAllowedForMcp(db, m, keyRecord));
}

function sanitizeMeetingForTask(meeting, allowedEventSpaceMap) {
  if (!meeting) return null;
  if (meeting.state === 'linked') {
    const eventSpace = meeting.eventId ? allowedEventSpaceMap.get(meeting.eventId) : null;
    if (!eventSpace) return null;
    return {
      state: 'linked',
      event_id: meeting.eventId,
      space: eventSpace,
      title: meeting.title || null,
      start: isoTime(meeting.start),
      end: isoTime(meeting.end),
      when: meeting.when || null,
      past: !!meeting.past,
    };
  }
  if (meeting.state === 'needs') {
    // Do not expose event_title on lost/unlinked meetings because the original
    // calendar event may have belonged to a disallowed space.
    return {
      state: 'needs',
      lost: !!meeting.lost,
      arrange: meeting.arrange ? {
        id: meeting.arrange.id,
        title: meeting.arrange.title,
        status: meeting.arrange.status,
      } : null,
    };
  }
  return null;
}

function compactTask(t, keyRecord, precomputed = null) {
  const db = crm();
  const allowedSpaces = keyRecord?.spaces || [];
  const meetingMap = precomputed?.meetingMap || resolveTaskMeetings([t], allowedSpaces);
  const safeHelp = precomputed?.safeHelp || safeTaskHelpSet([t], keyRecord);
  const showHelp = !!(t.help && safeHelp.has(t.id));
  const showJob = !!(t.job && isJobAllowedForMcp(db, t.job.id, keyRecord));
  return {
    id: t.id,
    space: t.space,
    title: t.title,
    status: t.status,
    due: t.due || null,
    start_date: t.start_date || null,
    minutes: t.minutes || null,
    notes: clip(t.notes, 500),
    people: (t.people || []).map(p => ({ id: p.id, name: p.name })),
    projects: (t.projects || []).map(p => ({ id: p.id, name: p.name })),
    job: showJob ? { id: t.job.id, title: t.job.title } : null,
    meeting: sanitizeMeetingForTask(t.meeting, meetingMap),
    help_next: showHelp && t.help?.next ? clip(t.help.next, 200) : null,
    help_verdict: showHelp ? (t.help?.verdict || null) : null,
  };
}

function compactTasks(list, keyRecord) {
  if (!Array.isArray(list) || !list.length) return [];
  const precomputed = {
    meetingMap: resolveTaskMeetings(list, keyRecord?.spaces || []),
    safeHelp: safeTaskHelpSet(list, keyRecord),
  };
  return list.map(t => compactTask(t, keyRecord, precomputed));
}

function filterAndCompactPromises(list, space, keyRecord) {
  if (!Array.isArray(list) || !list.length) return [];
  const allowedAtoms = allowedAtomIdSet(list.map(p => p.atom_id), space, keyRecord);
  const kept = list.filter(p => allowedAtoms.has(p.atom_id));
  if (!kept.length) return [];

  const looksDoneSrcIds = [];
  for (const p of kept) {
    if (p.looks_done_source_id) looksDoneSrcIds.push(p.looks_done_source_id);
    if (p.looks_done_parts) {
      try {
        const parts = Array.isArray(p.looks_done_parts) ? p.looks_done_parts : JSON.parse(p.looks_done_parts);
        for (const part of parts) if (part?.sourceId) looksDoneSrcIds.push(part.sourceId);
      } catch { /* ignore */ }
    }
  }
  const allowedLooksDone = allowedSourceIdSet(looksDoneSrcIds, space, keyRecord);

  return kept.map(p => {
    let showLooksDone = false;
    if (p.looks_done_source_id && allowedLooksDone.has(p.looks_done_source_id)) {
      showLooksDone = true;
      if (p.looks_done_parts) {
        try {
          const parts = Array.isArray(p.looks_done_parts) ? p.looks_done_parts : JSON.parse(p.looks_done_parts);
          if (Array.isArray(parts) && parts.some(part => part?.sourceId && !allowedLooksDone.has(part.sourceId))) {
            showLooksDone = false;
          }
        } catch { /* ignore */ }
      }
    }
    return {
      id: p.atom_id,
      space: p.space,
      direction: p.direction,
      action: p.action,
      who: p.person_name || p.who || null,
      person_id: p.person_id || null,
      due: p.due || null,
      overdue: !!p.overdue,
      certainty: p.certainty,
      is_request: !!p.is_request,
      days_open: p.days ?? null,
      task_id: p.task_id || null,
      quote: clip(p.quote, 260) || null,
      looks_done: showLooksDone ? {
        source_id: p.looks_done_source_id,
        quote: clip(p.looks_done_quote, 260),
      } : null,
    };
  });
}

function compactAtom(a) {
  return {
    id: a.id,
    statement: clip(a.statement, 400),
    kind: a.kind,
    confidence: a.confidence,
    said_at: isoTime(a.said_at),
    valid_from: a.valid_from || null,
    valid_until: a.valid_until || null,
    people: (a.mentions || []).filter(m => m.person_id).map(m => ({ id: m.person_id, name: m.person_name || m.name })),
    projects: (a.projects || []).map(p => ({ id: p.id, name: p.name })),
    sources: (a.sources || []).slice(0, 3).map(s => ({
      id: s.id,
      title: clip(s.title, 140),
      kind: s.kind,
      occurred_at: isoTime(s.occurred_at),
      quote: s.quote_verified ? clip(s.quote, 240) : null,
    })),
  };
}

function compactDay(d, requestedSpace, keyRecord = null) {
  const db = crm();
  const items = [];
  for (const i of d.items || []) {
    // H2: Opaque "Busy" blocks for the other space MUST NOT expose cross-space
    // event_id/id, title, or other-space identifiers.
    if (i.type === 'busy' || (requestedSpace && i.space !== requestedSpace)) {
      items.push({
        type: 'busy',
        title: 'Busy',
        start: isoTime(i.start),
        end: isoTime(i.end),
      });
      continue;
    }
    if (i.type === 'task' && keyRecord) {
      const taskRow = tasks.get(i.id);
      if (!taskRow || !isTaskAllowedForMcp(db, taskRow, keyRecord)) continue;
      if (i.job && !isJobAllowedForMcp(db, i.job, keyRecord)) continue;
    }
    items.push({
      type: i.type,
      id: i.id,
      space: i.space,
      title: i.title,
      start: isoTime(i.start),
      end: isoTime(i.end),
      ...(i.type === 'task' ? { due: i.due || null, late: !!i.late, pinned: !!i.pinned } : { free: !!i.free }),
    });
  }
  return {
    date: d.date,
    weekday: d.weekday,
    weekend: !!d.weekend,
    banners: (d.banners || [])
      .filter(b => !requestedSpace || b.space === requestedSpace)
      .map(b => ({
        id: b.id,
        space: b.space,
        title: b.title,
      })),
    items,
  };
}

function sanitizeHouseTracking(tr) {
  if (!tr || typeof tr !== 'object') return null;
  return {
    assess_status: tr.assess_status || null,
    listing_state: tr.listing_state || null,
    tracking_paused: !!tr.tracking_paused,
    first_seen_at: isoTime(tr.first_seen_at),
    last_checked_at: isoTime(tr.last_checked_at),
    removed_at: isoTime(tr.removed_at),
    removed_reason: tr.removed_reason || null,
    sold_status: tr.sold_status || null,
    sold_price: tr.sold_price ?? null,
    sold_date: tr.sold_date || null,
    sold_source: tr.sold_source || null,
    sold_url: tr.sold_url || null,
    sold_found_at: isoTime(tr.sold_found_at),
  };
}

function sanitizeHouseCommute(commute) {
  if (!commute || typeof commute !== 'object') return null;
  const out = {};
  for (const key of ['summary', 'drive_minutes', 'transit_minutes', 'walk_minutes', 'cycle_minutes', 'distance_km', 'destination', 'status']) {
    if (commute[key] !== undefined) out[key] = commute[key];
  }
  return Object.keys(out).length ? out : null;
}

function sanitizeHouseBroadband(broadband) {
  if (!broadband || typeof broadband !== 'object') return null;
  const out = {};
  for (const key of ['eircode', 'status', 'fibre_available', 'max_download_mbps', 'max_upload_mbps', 'providers', 'summary']) {
    if (broadband[key] !== undefined) out[key] = broadband[key];
  }
  return Object.keys(out).length ? out : null;
}

// ── Read-only Personal Money budget helper (H5 & M2, zero DB writes) ───────

function readOnlyBudgetView(requestedMonth = null, t = now()) {
  const db = crm();
  const today = moneyCommon.dublinDay(t);
  const currentMonth = moneyCommon.monthOf(today);
  const month = requestedMonth || currentMonth;
  const isCurrent = month === currentMonth;
  const end = moneyCommon.monthEnd(month);
  const days = moneyCommon.daysIn(month);
  const bills = moneyCommon.billCategories();
  const cats = moneyCommon.categories();

  const budgetRows = db.prepare('SELECT * FROM money_budgets WHERE month = ?').all(month);
  const spendRows = db.prepare(`
    SELECT category, SUM(-amount_cents) AS cents, COUNT(*) AS n
      FROM money_transactions
     WHERE ${moneyCommon.SPEND_SQL} AND posted_on >= ? AND posted_on <= ?
     GROUP BY category
  `).all(`${month}-01`, end);
  const spendMap = new Map(spendRows.map(r => [r.category, r]));

  const newest = db.prepare(
    "SELECT MAX(posted_on) AS d FROM money_transactions WHERE status != 'ignored' AND posted_on <= ?"
  ).get(isCurrent ? today : end).d || '';
  const elapsed = !isCurrent ? days : newest >= `${month}-01` ? Number(newest.slice(8, 10)) : 0;

  const PACE_MIN_DAYS = 5;
  const PACE_MIN_PURCHASES = 2;
  const PACE_MARGIN = 1.15;

  const rows = budgetRows.map(l => {
    const spent = spendMap.get(l.category)?.cents || 0;
    const n = spendMap.get(l.category)?.n || 0;
    const planned = Number(l.planned_cents) || 0;
    const left = planned - spent;
    const bill = bills.has(l.category);
    const projected = !bill && isCurrent && elapsed >= PACE_MIN_DAYS && n >= PACE_MIN_PURCHASES
      ? Math.round(spent * days / elapsed)
      : null;
    const state = left < 0
      ? 'over'
      : !isCurrent
        ? 'kept'
        : bill
          ? 'bill'
          : projected !== null && projected > planned * PACE_MARGIN
            ? 'ahead'
            : 'ok';
    return {
      category: l.category,
      planned_cents: planned,
      spent_cents: spent,
      left_cents: left,
      state,
      source: l.source || null,
    };
  }).sort((a, b) =>
    ({ over: 0, ahead: 1 }[a.state] ?? 2) - ({ over: 0, ahead: 1 }[b.state] ?? 2) ||
    b.planned_cents - a.planned_cents ||
    cats.indexOf(a.category) - cats.indexOf(b.category)
  );

  const plannedSet = new Set(rows.map(r => r.category));
  const unplanned = cats
    .filter(c => !plannedSet.has(c) && spendMap.has(c))
    .map(c => ({ category: c, spent_cents: spendMap.get(c).cents, count: spendMap.get(c).n }));

  const plannedTotal = rows.reduce((s, r) => s + r.planned_cents, 0);
  const spentTotal = rows.reduce((s, r) => s + r.spent_cents, 0) + unplanned.reduce((s, r) => s + r.spent_cents, 0);
  const leftTotal = plannedTotal - spentTotal;
  const pct = plannedTotal ? Math.min(100, Math.round(spentTotal * 100 / plannedTotal)) : 0;
  const short = MONTH_LONG_FMT.format(new Date(`${month}-01T12:00:00Z`));

  return {
    month,
    is_current_month: isCurrent,
    label: short,
    total: {
      planned_cents: plannedTotal,
      spent_cents: spentTotal,
      left_cents: leftTotal,
      pct,
    },
    over: rows.filter(r => r.state === 'over').map(r => ({
      category: r.category,
      spent_cents: r.spent_cents,
      planned_cents: r.planned_cents,
    })),
    ahead: rows.filter(r => r.state === 'ahead').map(r => ({
      category: r.category,
      spent_cents: r.spent_cents,
      planned_cents: r.planned_cents,
    })),
    rows: rows.slice(0, 30),
    unplanned,
  };
}

function readOnlyMoneySummaries(t = now()) {
  const out = [];
  for (const name of READ_ONLY_MONEY_SUMMARY_MODULES) {
    try {
      const m = require(`./money/${name}`);
      if (!m.summary) continue;
      const s = m.summary();
      if (s) {
        let hasError = false;
        const lines = (s.lines || []).slice(0, 6).map(l => {
          const str = String(l || '');
          // Never expose raw provider/model error text embedded in insights summary lines.
          if (/^The last reading failed:/i.test(str)) {
            hasError = true;
            return 'The last reading failed';
          }
          return clip(str, 260);
        });
        out.push({ module: name, title: s.title, lines, ...(hasError ? { ok: false, has_error: true } : {}) });
      }
    } catch {
      out.push({ module: name, title: name, ok: false, has_error: true, lines: ['Summary temporarily unavailable'] });
    }
  }
  const currentBudget = readOnlyBudgetView(null, t);
  if (currentBudget.rows.length) {
    const lines = [
      `${moneyCommon.eur(currentBudget.total.spent_cents)} of the ${moneyCommon.eur(currentBudget.total.planned_cents)} planned for ${currentBudget.label} is spent; ${currentBudget.total.left_cents < 0 ? `${moneyCommon.eur(-currentBudget.total.left_cents)} over` : `${moneyCommon.eur(currentBudget.total.left_cents)} left`}`,
    ];
    if (currentBudget.over.length) lines.push(`Over plan: ${currentBudget.over.map(r => r.category).join(', ')}`);
    if (currentBudget.ahead.length) lines.push(`Running ahead: ${currentBudget.ahead.map(r => r.category).join(', ')}`);
    out.push({ module: 'budget', title: 'Budget', lines });
  }
  return out;
}

// ── Scope-aware Today & health projections (H1, H2, H5, L3, L5) ────────────
// Raw provider error strings are NEVER passed through to MCP clients; only
// fixed status codes, booleans, and safe counts are exposed.

function mcpCalendarHealth(space, at) {
  const out = [];
  const r = runs.all().calendar_sync;
  if (!r?.last_started) {
    out.push({ source: 'calendar', level: 'warn', ok: false, has_error: false, code: 'calendar_not_planned' });
  } else if (r.last_error && (!r.last_ok || r.last_error_at >= r.last_ok)) {
    out.push({ source: 'calendar', level: 'bad', ok: false, has_error: true, code: 'calendar_sync_error' });
  } else if (!r.last_ok || r.last_ok < at - 30 * 60) {
    out.push({ source: 'calendar', level: 'bad', ok: false, has_error: false, code: 'calendar_sync_stale' });
  }
  const s = calendar.state(space);
  if (s.late.length) {
    out.push({ source: 'calendar', level: 'warn', ok: false, has_error: false, code: 'tasks_late', count: s.late.length });
  }
  if (s.unplanned.length) {
    out.push({ source: 'calendar', level: 'warn', ok: false, has_error: false, code: 'tasks_unplanned', count: s.unplanned.length });
  }
  const unsized = require('./task-length').failedCount(space);
  if (unsized) {
    out.push({ source: 'calendar', level: 'warn', ok: false, has_error: false, code: 'tasks_unsized', count: unsized });
  }
  return out;
}

function mcpBooxHealth(at) {
  const db = crm();
  const out = [];
  const retryAt = boox.readerWait(at);
  if (retryAt) {
    out.push({ source: 'boox', level: 'warn', ok: false, has_error: false, code: 'boox_reader_waiting' });
  }
  const pending = db.prepare('SELECT COUNT(*) AS n FROM notebooks WHERE space IS NULL').get().n;
  if (pending) {
    out.push({ source: 'boox', level: 'warn', ok: false, has_error: false, code: 'boox_notebooks_unclassified', count: pending });
  }
  const issues = db.prepare("SELECT COUNT(*) AS n FROM notebook_pages p JOIN notebooks n ON n.id = p.notebook_id WHERE n.space = 'work' AND p.status IN ('review','failed')").get().n;
  if (issues) {
    out.push({ source: 'boox', level: 'warn', ok: false, has_error: false, code: 'boox_pages_need_review', count: issues });
  }
  const runInfo = runs.all().boox_capture;
  if (runInfo?.last_error && (!runInfo.last_ok || runInfo.last_error_at >= runInfo.last_ok)) {
    out.push({ source: 'boox', level: 'bad', ok: false, has_error: true, code: 'boox_capture_error' });
  } else if (runInfo?.last_ok && runInfo.last_ok < at - 3600) {
    out.push({ source: 'boox', level: 'bad', ok: false, has_error: false, code: 'boox_sync_stale' });
  }
  // booxApp.health emits only safe missing-note date notices (zero raw error strings).
  for (const h of booxApp.health('work', at)) {
    out.push({ source: 'boox', level: h.level, ok: false, has_error: false, code: 'boox_note_missing', text: clip(h.text, 260) });
  }
  return out;
}

function mcpWhatsappHealth(at) {
  const out = [];
  const selfFailed = crm().prepare("SELECT COUNT(*) AS n FROM whatsapp_outbox WHERE status = 'failed' OR (status = 'claimed' AND created_at < ?)").get(at - 600).n;
  if (selfFailed) {
    out.push({ source: 'whatsapp', level: 'bad', ok: false, has_error: true, code: 'whatsapp_delivery_failed', count: selfFailed });
  }
  const hb = whatsapp.lastHeartbeat();
  if (whatsapp.isPaused()) {
    out.push({ source: 'whatsapp', level: 'warn', ok: false, has_error: false, code: 'whatsapp_paused' });
  } else if (!hb) {
    out.push({ source: 'whatsapp', level: 'warn', ok: false, has_error: false, code: 'whatsapp_no_heartbeat' });
  } else if (hb.at < at - 30 * 60) {
    out.push({ source: 'whatsapp', level: 'bad', ok: false, has_error: false, code: 'whatsapp_heartbeat_stale' });
  } else {
    if (hb.whatsapp !== 'connected') {
      out.push({ source: 'whatsapp', level: 'bad', ok: false, has_error: true, code: 'whatsapp_disconnected' });
    }
    if (hb.blocked_private) {
      out.push({ source: 'whatsapp', level: 'bad', ok: false, has_error: true, code: 'whatsapp_private_list_error' });
    }
    if (hb.last_error && hb.last_error_at && hb.last_error_at > at - 30 * 60) {
      out.push({ source: 'whatsapp', level: 'warn', ok: false, has_error: true, code: 'whatsapp_bridge_error' });
    }
  }
  const waiting = whatsapp.waitingCount();
  if (waiting) {
    out.push({ source: 'whatsapp', level: 'warn', ok: false, has_error: false, code: 'whatsapp_chats_waiting', count: waiting });
  }
  return out;
}

function mcpMoneyHealth(at) {
  const db = crm();
  const out = [];
  const failedUploads = db.prepare("SELECT COUNT(*) AS n FROM money_uploads WHERE status = 'failed' AND source != 'receipt'").get().n;
  const unchecked = db.prepare("SELECT COUNT(*) AS n FROM money_transactions WHERE status = 'new'").get().n;
  if (failedUploads) {
    out.push({ source: 'money_ledger', level: 'warn', ok: false, has_error: true, code: 'money_uploads_failed', count: failedUploads });
  }
  if (unchecked) {
    out.push({ source: 'money_ledger', level: 'warn', ok: false, has_error: false, code: 'money_transactions_unchecked', count: unchecked });
  }
  const receiptStanding = moneyReceipts.standing(at);
  const failedReceipts = db.prepare("SELECT COUNT(*) AS n FROM money_uploads WHERE source = 'receipt' AND status = 'failed'").get().n;
  if (receiptStanding.missingCount) {
    out.push({ source: 'money_receipts', level: 'warn', ok: false, has_error: false, code: 'money_receipts_missing', count: receiptStanding.missingCount });
  }
  if (failedReceipts) {
    out.push({ source: 'money_receipts', level: 'warn', ok: false, has_error: true, code: 'money_receipts_failed', count: failedReceipts });
  }
  return out;
}

function mcpTodayHealth(space, keyRecord, meetingsToday, at) {
  const db = crm();
  const r = runs.all();
  const out = [];

  if (r.promises?.last_error && (!r.promises.last_ok || r.promises.last_error_at > r.promises.last_ok)) {
    out.push({ source: 'promises', level: 'bad', ok: false, has_error: true, code: 'promises_error' });
  }
  const stuckPromises = promises.classifyStuck(space);
  if (stuckPromises) {
    out.push({ source: 'promises', level: 'bad', ok: false, has_error: true, code: 'promises_unsorted', count: stuckPromises });
  }
  const conflicts = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE space = ? AND conflict != ''").get(space).n;
  if (conflicts) {
    out.push({ source: 'tasks', level: 'warn', ok: false, has_error: false, code: 'task_sync_conflicts', count: conflicts });
  }
  out.push(...mcpCalendarHealth(space, at));
  for (const m of meetingsToday || []) {
    if (m.status === 'failed') {
      out.push({ source: 'meetings', level: 'bad', ok: false, has_error: true, code: 'meeting_prep_failed' });
    }
  }
  if (space === 'work' && keyRecord.scopes.includes('notes_projects')) {
    out.push(...mcpBooxHealth(at));
  }
  if (space === 'personal' && keyRecord.scopes.includes('whatsapp')) {
    out.push(...mcpWhatsappHealth(at));
  }
  if (space === 'personal' && keyRecord.scopes.includes('money')) {
    out.push(...mcpMoneyHealth(at));
  }

  const booxClause = canAccessBoox(keyRecord) ? '' : " AND origin != 'boox'";
  const srcErrs = db.prepare(`
    SELECT SUM(CASE WHEN atomise_status = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN atomise_status = 'pending' AND atomise_attempts > 0 THEN 1 ELSE 0 END) AS retrying
      FROM sources
     WHERE space = ? AND origin != 'whatsapp' AND kind != 'whatsapp'${booxClause}
       AND atomise_status IN ('failed','pending')
  `).get(space);
  if (srcErrs?.failed) {
    out.push({ source: 'sources', level: 'bad', ok: false, has_error: true, code: 'sources_read_failed', count: srcErrs.failed });
  }
  if (srcErrs?.retrying) {
    out.push({ source: 'sources', level: 'warn', ok: false, has_error: false, code: 'sources_read_retrying', count: srcErrs.retrying });
  }
  return out.slice(0, 10);
}

function mcpPersonalTools(keyRecord, at) {
  const items = [];
  if (keyRecord.scopes.includes('life')) {
    try {
      const db = crm();
      const today = planner.local(at).date;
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
      if (counts?.viewings) items.push({ tool: 'House hunting', text: `${counts.viewings} viewing${counts.viewings === 1 ? '' : 's'} in the next 48 hours` });
      if (counts?.overdue) items.push({ tool: 'House hunting', text: `${counts.overdue} overdue purchase step${counts.overdue === 1 ? '' : 's'}` });
      if (counts?.suggestions) items.push({ tool: 'House hunting', text: `${counts.suggestions} email update${counts.suggestions === 1 ? '' : 's'} to review` });
    } catch { /* ignore */ }
  }
  if (keyRecord.scopes.includes('money')) {
    try {
      const b = readOnlyBudgetView(null, at);
      if (b.over.length) {
        items.push({ tool: 'Money', text: `Over budget on ${b.over.slice(0, 3).map(r => r.category).join(', ')}` });
      }
    } catch { /* ignore */ }
  }
  return items;
}

function filterUpcomingDates(list, space, keyRecord) {
  if (!Array.isArray(list) || !list.length) return [];
  const allowedAtoms = allowedAtomIdSet(list.map(d => d.atom_id), space, keyRecord);
  const allowedSources = allowedSourceIdSet(list.map(d => d.source_id), space, keyRecord);
  return list.filter(d => allowedAtoms.has(d.atom_id) && (!d.source_id || allowedSources.has(d.source_id)));
}

function filterMeetingPrepLines(meetingsList, space, keyRecord) {
  if (!Array.isArray(meetingsList) || !meetingsList.length) return [];
  const allFactIds = [];
  const allSourceIds = [];
  for (const m of meetingsList) {
    for (const l of m.lines || []) {
      for (const fid of l.facts || []) allFactIds.push(fid);
      for (const s of l.sources || []) if (s?.id) allSourceIds.push(s.id);
    }
  }
  const allowedFacts = allowedAtomIdSet(allFactIds, space, keyRecord);
  const allowedSources = allowedSourceIdSet(allSourceIds, space, keyRecord);
  return meetingsList.slice(0, 15).map(m => ({
    id: m.id,
    title: m.title,
    start: isoTime(m.start_at || m.start),
    end: isoTime(m.end_at || m.end),
    status: m.status || null,
    prep: (m.lines || [])
      .filter(l => {
        const facts = Array.isArray(l?.facts) ? l.facts : [];
        const srcs = Array.isArray(l?.sources) ? l.sources : [];
        if (facts.length && !facts.every(fid => allowedFacts.has(fid))) return false;
        if (srcs.length && !srcs.every(s => s?.id && allowedSources.has(s.id))) return false;
        return true;
      })
      .slice(0, 6)
      .map(l => clip(l.text || l, 240)),
  }));
}

function filterTaskGuidance(taskId, help, space, keyRecord) {
  if (!help?.help) return null;
  const db = crm();
  // Fail closed: if ANY ref in the task_help packet, guidance nodes, or task
  // evidence touches a blocked source/atom/task, omit guidance completely so
  // blocked WhatsApp/BOOX evidence cannot surface through generated prose.
  if (!isTaskHelpSafe(db, taskId, space, keyRecord, help.help)) return null;

  const h = help.help;
  const safeSteps = (Array.isArray(h.steps) ? h.steps : [])
    .slice(0, 8)
    .map(s => clip(typeof s === 'string' ? s : s?.text, 300))
    .filter(Boolean);

  const gist = clip(h.gist, 300) || null;
  const verdict = h.should?.verdict || null;
  const why = clip(h.should?.text, 400) || null;
  if (!verdict && !why && !safeSteps.length && !gist) return null;

  return {
    verdict,
    why,
    gist,
    next: safeSteps[0] || gist || null,
    steps: safeSteps,
  };
}

// ── Tool definitions ───────────────────────────────────────────────────────

const TOOLS = [
  // ── Scope: core ──────────────────────────────────────────────────────────
  {
    name: 'hub_today',
    scope: 'core',
    hasSpaceArg: true,
    readOnly: true,
    description: 'Get the Today overview for a Hub space: meetings, day schedule, open tasks, promises, upcoming dates, drifting contacts, recent facts, and health notices.',
    inputSchema: spaces => ({
      type: 'object',
      properties: { space: spaceSchema(spaces) },
      required: ['space'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const db = crm();
      const space = args.space;
      const at = now();
      const midnight = views.dublinMidnight(at);
      const todayDate = planner.local(at).date;
      const booxOk = canAccessBoox(ctx.keyRecord);
      const booxFilter = booxOk ? '' : " AND s.origin != 'boox'";

      const rawLedger = promises.ledger(space);
      const minePromises = filterAndCompactPromises(rawLedger.mine, space, ctx.keyRecord);
      const owedPromises = filterAndCompactPromises(rawLedger.owed, space, ctx.keyRecord);
      const promiseTaskIds = new Set([...rawLedger.mine, ...rawLedger.owed].map(p => p.task_id).filter(Boolean));
      const openTasks = tasks.list(space).filter(t => isTaskAllowedForMcp(db, t, ctx.keyRecord));
      const ready = t => !t.start_date || t.start_date <= todayDate;
      const visibleTasks = openTasks.filter(t => ready(t) && !promiseTaskIds.has(t.id));

      const meetingsToday = meetings.today(space, at);
      const dayData = calendar.day(space, todayDate, { details: false });
      const upcomingDates = filterUpcomingDates(dates.upcoming(space, 7, at), space, ctx.keyRecord);
      const drifting = keepintouch.drifting(space, at);

      // Recent facts filtered by H1 provenance rules.
      const recentRaw = views.withDetail(db.prepare(`
        SELECT * FROM atoms
         WHERE space = ? AND status = 'active' AND is_history = 0
         ORDER BY created_at DESC LIMIT 30
      `).all(space));
      const recentFacts = filterAllowedAtoms(recentRaw, space, ctx.keyRecord).slice(0, 6);

      const allowedAtomSubquery = `
        NOT EXISTS (
          SELECT 1 FROM atom_sources x LEFT JOIN sources s ON s.id = x.source_id
           WHERE x.atom_id = a.id
             AND (s.id IS NULL OR s.space != a.space OR s.origin = 'whatsapp' OR s.kind = 'whatsapp'
                  OR s.readable = 0 OR s.atomise_status IN ('held','ignored')${booxOk ? '' : " OR s.origin = 'boox'"})
        )
      `;
      const counts = db.prepare(`
        SELECT
          (SELECT COUNT(*) FROM sources s WHERE s.space = ? AND s.created_at >= ?
            AND s.origin != 'whatsapp' AND s.kind != 'whatsapp' AND s.readable = 1
            AND s.atomise_status NOT IN ('held','ignored')${booxFilter}) AS capturedToday,
          (SELECT COUNT(*) FROM sources s WHERE s.space = ? AND s.atomise_status IN ('pending','queued')
            AND s.origin != 'whatsapp' AND s.kind != 'whatsapp'${booxFilter}) AS reading,
          (SELECT COUNT(*) FROM sources s WHERE s.space = ? AND s.atomise_status = 'held'
            AND s.origin != 'whatsapp' AND s.kind != 'whatsapp'${booxFilter}) AS held,
          (SELECT COUNT(*) FROM atoms a WHERE a.space = ? AND a.created_at >= ? AND a.is_history = 0
            AND ${allowedAtomSubquery}) AS factsToday,
          (SELECT COUNT(*) FROM atoms a WHERE a.space = ? AND a.status = 'active'
            AND ${allowedAtomSubquery}) AS totalFacts,
          (SELECT COUNT(*) FROM people WHERE space = ?) AS peopleCount
      `).get(space, midnight, space, space, space, midnight, space, space);

      const result = {
        space,
        date: todayDate,
        counts: {
          captured_today: counts.capturedToday,
          facts_today: counts.factsToday,
          total_facts: counts.totalFacts,
          people: counts.peopleCount,
          waiting_review: review.openCount(space),
          reading: counts.reading,
          held: counts.held,
          open_tasks: visibleTasks.length,
          promises_mine: minePromises.length,
          promises_owed: owedPromises.length,
        },
        day: compactDay(dayData, space, ctx.keyRecord),
        meetings: filterMeetingPrepLines(meetingsToday, space, ctx.keyRecord),
        tasks: compactTasks(visibleTasks.slice(0, 25), ctx.keyRecord),
        promises: {
          mine: minePromises.slice(0, 20),
          owed: owedPromises.slice(0, 20),
        },
        upcoming_dates: upcomingDates.slice(0, 15),
        drifting_contacts: drifting.slice(0, 15).map(d => ({
          id: d.person.id,
          name: d.person.name,
          since_days: d.sinceDays,
          cadence_days: d.every,
          overdue_days: d.overDays,
        })),
        recent_facts: recentFacts.map(compactAtom),
        health: mcpTodayHealth(space, ctx.keyRecord, meetingsToday, at),
      };

      if (space === 'personal') {
        result.personal_tools = mcpPersonalTools(ctx.keyRecord, at);
      }
      if (space === 'work') {
        const briefingToday = briefing.today(at);
        const headlines = briefingToday ? briefing.headlines(at, 5, briefingToday) : [];
        if (briefingToday) {
          result.briefing_headlines = headlines.slice(0, 5).map(h => ({
            theme: h.themeName || h.theme || null,
            headline: h.headline || null,
            summary: clip(h.summary, 240),
            url: h.url || null,
          }));
        }
      }
      return result;
    },
  },
  {
    name: 'hub_search',
    scope: 'core',
    hasSpaceArg: true,
    readOnly: true,
    description: 'Search compiled facts, sources, people, and organisations in a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        query: { type: 'string', description: 'Search query (1-200 characters).' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Max results per category (default 10, max 30).' },
      },
      required: ['space', 'query'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const space = args.space;
      const query = requireString(args.query, 'query', 200);
      const limit = parseLimit(args.limit, 10, 30);
      const db = crm();
      const fts = ftsQuery(query, 8) || `"${query.replace(/"/g, '')}"`;
      const booxOk = canAccessBoox(ctx.keyRecord);
      const booxSql = booxOk ? '' : " AND s.origin != 'boox'";

      let atomRows = [];
      let sourceRows = [];
      try {
        // Fetch extra atom rows before provenance filtering so excluded
        // WhatsApp/BOOX rows cannot crowd out permitted results.
        atomRows = db.prepare(`
          SELECT a.* FROM atoms_fts f JOIN atoms a ON a.id = f.atom_id
           WHERE atoms_fts MATCH ? AND f.space = ? AND a.space = ? AND a.status = 'active'
           ORDER BY bm25(atoms_fts) LIMIT ?
        `).all(fts, space, space, Math.max(limit * 4, 60));

        sourceRows = db.prepare(`
          SELECT s.id, s.space, s.origin, s.title, s.kind, s.external_id, s.occurred_at, s.readable, s.atomise_status,
                 snippet(sources_fts, 3, '', '', ' … ', 18) AS snip
            FROM sources_fts f JOIN sources s ON s.id = f.source_id
           WHERE sources_fts MATCH ? AND f.space = ? AND s.space = ?
             AND s.readable = 1 AND s.atomise_status NOT IN ('held','ignored')
             AND s.origin != 'whatsapp' AND s.kind != 'whatsapp'${booxSql}
           ORDER BY bm25(sources_fts) LIMIT ?
        `).all(fts, space, space, Math.max(limit * 4, 60));
      } catch { /* unparseable FTS query returns empty */ }

      const detailedAtoms = filterAllowedAtoms(views.withDetail(atomRows), space, ctx.keyRecord).slice(0, limit);
      const orgs = db.prepare('SELECT * FROM organisations WHERE space = ? ORDER BY name COLLATE NOCASE').all(space)
        .filter(o => o.name.toLowerCase().includes(query.toLowerCase())).slice(0, limit);
      const peopleList = views.people(space, query).slice(0, limit);

      return {
        space,
        query,
        facts: detailedAtoms.map(compactAtom),
        sources: sourceRows
          .filter(s => isSourceAllowedForGenericMcp(s, space, ctx.keyRecord))
          .slice(0, limit)
          .map(s => ({
            id: s.id,
            title: clip(s.title, 180),
            kind: s.kind,
            occurred_at: isoTime(s.occurred_at),
            snippet: clip(s.snip, 280),
          })),
        people: peopleList.map(p => ({
          id: p.id,
          name: p.name,
          org: p.org || null,
          role: p.role || null,
          last_contact: isoTime(p.last),
          facts: p.facts,
        })),
        organisations: orgs.map(o => ({ id: o.id, name: o.name })),
      };
    },
  },
  {
    name: 'hub_calendar',
    scope: 'core',
    hasSpaceArg: true,
    readOnly: true,
    description: 'View calendar events and planned task blocks for a Hub space for a day, the next 3 days (soon), or a 7-day week.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        range: { type: 'string', enum: ['day', 'week', 'soon'], description: 'day (1 day), soon (3 days), or week (7 days).' },
        date: { type: 'string', description: 'Optional start date YYYY-MM-DD (Europe/Dublin). Defaults to today.' },
      },
      required: ['space', 'range'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const range = String(args.range || '');
      if (!['day', 'week', 'soon'].includes(range)) {
        throw toolError('invalid_argument', 'range must be one of: day, week, soon');
      }
      const start = optionalDate(args.date, 'date') || planner.dublinDate();
      const count = range === 'day' ? 1 : range === 'soon' ? 3 : 7;
      // details: false + compactDay(day, args.space, ctx.keyRecord) ensures the
      // other space's events show only as opaque "Busy" blocks and blocked tasks are omitted.
      const days = Array.from({ length: count }, (_, i) =>
        compactDay(calendar.day(args.space, planner.addDays(start, i), { details: false }), args.space, ctx.keyRecord)
      );
      return {
        space: args.space,
        range,
        start_date: start,
        timezone: planner.TZ,
        days,
      };
    },
  },
  {
    name: 'hub_tasks_list',
    scope: 'core',
    hasSpaceArg: true,
    readOnly: true,
    description: 'List tasks in a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        status: { type: 'string', enum: ['needsAction', 'completed'], description: 'Task status (default needsAction).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max tasks to return (default 25, max 50).' },
      },
      required: ['space'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const status = args.status === undefined ? 'needsAction' : String(args.status);
      if (!['needsAction', 'completed'].includes(status)) {
        throw toolError('invalid_argument', 'status must be needsAction or completed');
      }
      const limit = parseLimit(args.limit, 25, 50);
      const db = crm();
      const list = tasks.list(args.space, { status }).filter(t => isTaskAllowedForMcp(db, t, ctx.keyRecord));
      return {
        space: args.space,
        status,
        total: list.length,
        tasks: compactTasks(list.slice(0, limit), ctx.keyRecord),
      };
    },
  },
  {
    name: 'hub_task_get',
    scope: 'core',
    hasSpaceArg: true,
    readOnly: true,
    description: 'Get full details, help guidance, and planned calendar blocks for a single task by ID in a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        id: { type: 'string', description: 'Task ID.' },
      },
      required: ['space', 'id'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const id = requireString(args.id, 'id', 120);
      const db = crm();
      const raw = tasks.get(id);
      if (!raw || raw.space !== args.space || !ctx.keyRecord.spaces.includes(raw.space) || !isTaskAllowedForMcp(db, raw, ctx.keyRecord)) {
        throw toolError('not_found', 'Task not found in this space');
      }
      const d = tasks.detail(raw);
      const blocks = calendar.blocksFor(raw.id);
      const help = require('./task-help').forTask(raw.id);
      let safeEvidence = null;
      if (d.evidence?.id) {
        const meta = loadSourceMetaMap([d.evidence.id]).get(d.evidence.id);
        if (isSourceAllowedForGenericMcp(meta, args.space, ctx.keyRecord)) {
          safeEvidence = { id: d.evidence.id, title: d.evidence.title, kind: d.evidence.kind };
        }
      }
      return {
        ...compactTask(d, ctx.keyRecord),
        notes: clip(d.notes, 2000),
        origin: d.origin,
        created_at: isoTime(d.created_at),
        updated_at: isoTime(d.updated_at),
        completed_at: isoTime(d.completed_at),
        evidence: safeEvidence,
        planned_blocks: blocks.map(b => ({
          start: isoTime(b.start_at),
          end: isoTime(b.end_at),
          pinned: !!b.pinned,
          late: !!b.late,
        })),
        guidance: filterTaskGuidance(raw.id, help, args.space, ctx.keyRecord),
      };
    },
  },
  {
    name: 'hub_promises_list',
    scope: 'core',
    hasSpaceArg: true,
    readOnly: true,
    description: 'List open, overdue, and waiting promises (what Douglas owes and what others owe Douglas) in a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max promises per lane (default 25, max 50).' },
      },
      required: ['space'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const limit = parseLimit(args.limit, 25, 50);
      const ledger = promises.ledger(args.space);
      const mine = filterAndCompactPromises(ledger.mine, args.space, ctx.keyRecord);
      const owed = filterAndCompactPromises(ledger.owed, args.space, ctx.keyRecord);
      return {
        space: args.space,
        counts: {
          mine: mine.length,
          owed: owed.length,
          overdue: [...mine, ...owed].filter(p => p.overdue).length,
          looks_done: [...mine, ...owed].filter(p => p.looks_done).length,
        },
        mine: mine.slice(0, limit),
        owed: owed.slice(0, limit),
      };
    },
  },
  {
    name: 'hub_people_list',
    scope: 'core',
    hasSpaceArg: true,
    readOnly: true,
    description: 'List or filter known people in a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        query: { type: 'string', description: 'Optional name or organisation filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max people to return (default 25, max 50).' },
      },
      required: ['space'],
      additionalProperties: false,
    }),
    handler(args) {
      const query = args.query === undefined ? '' : String(args.query).trim().slice(0, 120);
      const limit = parseLimit(args.limit, 25, 50);
      const list = views.people(args.space, query);
      return {
        space: args.space,
        query: query || null,
        total: list.length,
        people: list.slice(0, limit).map(p => ({
          id: p.id,
          name: p.name,
          org: p.org || null,
          dept: p.dept || null,
          team: p.team || null,
          role: p.role || null,
          last_contact: isoTime(p.last),
          sources: p.sources,
          facts: p.facts,
          cadence_days: p.cadence_days ?? null,
        })),
      };
    },
  },
  {
    name: 'hub_person_get',
    scope: 'core',
    hasSpaceArg: true,
    readOnly: true,
    description: 'Get details, standing summary, open tasks, recent facts, and recent interactions for a person in a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        id: { type: 'string', description: 'Person ID.' },
      },
      required: ['space', 'id'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const id = requireString(args.id, 'id', 120);
      const p = views.person(id);
      if (!p || p.space !== args.space || !ctx.keyRecord.spaces.includes(p.space)) {
        throw toolError('not_found', 'Person not found in this space');
      }
      const db = crm();
      const allowedAtoms = filterAllowedAtoms(p.atoms || [], args.space, ctx.keyRecord);
      const allowedAtomIds = new Set(allowedAtoms.map(a => a.id));

      // Filter fromFacts projects so a WhatsApp/unauthorized-BOOX fact cannot
      // reveal a project association, while preserving manually added projects.
      const allowedFromFactProjectIds = new Set();
      if (p.projects && typeof p.projects === 'object' && Array.isArray(p.projects.fromFacts) && p.projects.fromFacts.length) {
        const mentionAtoms = db.prepare(`
          SELECT DISTINCT ap.project_id, m.atom_id
            FROM atom_mentions m
            JOIN atom_projects ap ON ap.atom_id = m.atom_id
            JOIN atoms a ON a.id = m.atom_id
           WHERE m.person_id = ? AND m.status = 'resolved' AND a.space = ? AND a.status = 'active'
        `).all(id, args.space);
        const permittedMentionAtoms = allowedAtomIdSet(mentionAtoms.map(r => r.atom_id), args.space, ctx.keyRecord);
        for (const r of mentionAtoms) {
          if (permittedMentionAtoms.has(r.atom_id)) allowedFromFactProjectIds.add(r.project_id);
        }
      }
      const combinedProjects = flattenRelationGroup(p.projects, allowedFromFactProjectIds);

      // Query recent sources directly with H1 provenance filtering so excluded
      // WhatsApp/BOOX sources do not displace permitted recent interactions.
      const booxSql = canAccessBoox(ctx.keyRecord) ? '' : " AND s.origin != 'boox'";
      const recentSources = db.prepare(`
        SELECT DISTINCT s.id, s.space, s.origin, s.title, s.kind, s.occurred_at, s.direction, s.readable, s.atomise_status
          FROM identifiers i
          JOIN source_addresses a ON a.kind = i.kind AND a.value = i.value
          JOIN sources s ON s.id = a.source_id
         WHERE i.person_id = ? AND i.status = 'linked' AND s.space = ?
           AND s.readable = 1 AND s.atomise_status NOT IN ('held','ignored')
           AND s.origin != 'whatsapp' AND s.kind != 'whatsapp'${booxSql}
         ORDER BY s.occurred_at DESC LIMIT 10
      `).all(id, args.space);

      return {
        id: p.id,
        space: p.space,
        name: p.name,
        org: p.org || null,
        dept: p.dept || null,
        team: p.team || null,
        role: p.role || null,
        last_contact: isoTime(p.last),
        cadence_days: p.cadence_days ?? null,
        identifiers: (p.identifiers || []).map(i => ({ kind: i.kind, value: i.value, label: i.label || null })),
        standing: filterStandingLines('person', p.id, args.space, ctx.keyRecord),
        projects: combinedProjects.map(pr => ({ id: pr.id, name: pr.name })),
        open_tasks: compactTasks((p.tasks || []).filter(t => isTaskAllowedForMcp(db, t, ctx.keyRecord)).slice(0, 15), ctx.keyRecord),
        recent_facts: allowedAtoms.filter(a => allowedAtomIds.has(a.id)).slice(0, 20).map(compactAtom),
        recent_sources: recentSources.map(s => ({
          id: s.id,
          title: clip(s.title, 160),
          kind: s.kind,
          occurred_at: isoTime(s.occurred_at),
          direction: s.direction || null,
        })),
      };
    },
  },
  {
    name: 'hub_upcoming_dates',
    scope: 'core',
    hasSpaceArg: true,
    readOnly: true,
    description: 'List upcoming key dates (birthdays, renewals, deadlines) derived from date facts in a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        days: { type: 'integer', minimum: 1, maximum: 60, description: 'Lookahead window in days (default 14, max 60).' },
      },
      required: ['space'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const days = parseLimit(args.days, 14, 60);
      const upcoming = filterUpcomingDates(dates.upcoming(args.space, days), args.space, ctx.keyRecord);
      return {
        space: args.space,
        days,
        dates: upcoming.slice(0, 30),
      };
    },
  },
  {
    name: 'hub_keep_in_touch',
    scope: 'core',
    hasSpaceArg: true,
    readOnly: true,
    description: 'List people who have drifted past their keep-in-touch cadence and suggested cadences in a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: { space: spaceSchema(spaces) },
      required: ['space'],
      additionalProperties: false,
    }),
    handler(args) {
      const drifting = keepintouch.drifting(args.space).slice(0, 25).map(d => ({
        person_id: d.person.id,
        name: d.person.name,
        org: d.person.org || null,
        last_contact: isoTime(d.last),
        since_days: d.sinceDays,
        cadence_days: d.every,
        overdue_days: d.overDays,
      }));
      const suggestions = keepintouch.suggestions(args.space, 5).map(s => ({
        person_id: s.person.id,
        name: s.person.name,
        suggested_days: s.days,
        usual_gap_days: s.usual,
        contacts: s.contacts,
      }));
      return { space: args.space, drifting, suggestions };
    },
  },

  // ── Scope: whatsapp (Personal-only) ──────────────────────────────────────
  {
    name: 'hub_whatsapp_search',
    scope: 'whatsapp',
    requiredSpace: 'personal',
    hasSpaceArg: false,
    readOnly: true,
    description: 'Search settled messages, approved Personal WhatsApp chats, or verified single-source knowledge quotes. Enforces approved Personal chats and the WhatsApp pause switch.',
    inputSchema: () => ({
      type: 'object',
      properties: {
        view: { type: 'string', enum: ['chats', 'messages', 'knowledge'], description: 'chats, messages, or knowledge.' },
        chat_id: { type: 'string', description: 'Optional opaque 24-hex chat ID returned by view="chats".' },
        query: { type: 'string', description: 'Optional literal phrase filter (up to 150 chars).' },
        since: { type: 'string', description: 'Optional inclusive ISO-8601 timestamp with seconds and timezone.' },
        until: { type: 'string', description: 'Optional exclusive ISO-8601 timestamp with seconds and timezone.' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Max results (default 15, max 30).' },
        offset: { type: 'integer', minimum: 0, description: 'Pagination offset (default 0).' },
      },
      required: ['view'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      if (whatsapp.isPaused()) {
        throw toolError('whatsapp_paused', 'WhatsApp access is currently paused');
      }
      const body = { view: args.view };
      if (args.chat_id !== undefined && args.chat_id !== '') body.chat = args.chat_id;
      if (args.query !== undefined) body.query = args.query;
      if (args.since !== undefined) body.since = args.since;
      if (args.until !== undefined) body.until = args.until;
      if (args.limit !== undefined) body.limit = args.limit;
      if (args.offset !== undefined) body.offset = args.offset;
      try {
        return museWhatsapp.search(body, ctx.rawKey);
      } catch (err) {
        if (err.status === 400) throw toolError('invalid_argument', err.message);
        throw err;
      }
    },
  },

  // ── Scope: notes_projects ────────────────────────────────────────────────
  {
    name: 'hub_projects_list',
    scope: 'notes_projects',
    hasSpaceArg: true,
    readOnly: true,
    description: 'List CRM projects in a Hub space with active fact counts and last activity.',
    inputSchema: spaces => ({
      type: 'object',
      properties: { space: spaceSchema(spaces) },
      required: ['space'],
      additionalProperties: false,
    }),
    handler(args) {
      const list = views.projects(args.space);
      return {
        space: args.space,
        projects: list.slice(0, 50).map(p => ({
          id: p.id,
          name: p.name,
          about: clip(p.about, 300) || null,
          facts: p.facts,
          last_activity: isoTime(p.last),
        })),
      };
    },
  },
  {
    name: 'hub_project_get',
    scope: 'notes_projects',
    hasSpaceArg: true,
    readOnly: true,
    description: 'Get details, standing summary, people, open tasks, and recent facts for a project in a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        id: { type: 'string', description: 'Project ID.' },
      },
      required: ['space', 'id'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const id = requireString(args.id, 'id', 120);
      const p = views.project(id);
      if (!p || p.space !== args.space || !ctx.keyRecord.spaces.includes(p.space)) {
        throw toolError('not_found', 'Project not found in this space');
      }
      const db = crm();
      const allowedAtoms = filterAllowedAtoms(p.atoms || [], args.space, ctx.keyRecord);

      // Filter fromFacts people by allowed atom provenance, keeping manually added members.
      const allowedFromFactPersonIds = new Set();
      if (p.people && typeof p.people === 'object' && Array.isArray(p.people.fromFacts) && p.people.fromFacts.length) {
        const mentionAtoms = db.prepare(`
          SELECT DISTINCT m.person_id, ap.atom_id
            FROM atom_projects ap
            JOIN atom_mentions m ON m.atom_id = ap.atom_id
            JOIN atoms a ON a.id = ap.atom_id
           WHERE ap.project_id = ? AND m.status = 'resolved' AND m.person_id IS NOT NULL
             AND a.space = ? AND a.status = 'active'
        `).all(id, args.space);
        const permittedAtoms = allowedAtomIdSet(mentionAtoms.map(r => r.atom_id), args.space, ctx.keyRecord);
        for (const r of mentionAtoms) {
          if (permittedAtoms.has(r.atom_id)) allowedFromFactPersonIds.add(r.person_id);
        }
      }
      const combinedPeople = flattenRelationGroup(p.people, allowedFromFactPersonIds);

      // Filter project topics so any topic backed only by blocked atoms/sources
      // (WhatsApp, self-chat, unauthorized BOOX, cross-space) is excluded.
      const topicRows = db.prepare(`
        SELECT t.id, t.name, ap.atom_id
          FROM atom_projects ap
          JOIN atoms a ON a.id = ap.atom_id
          JOIN atom_topics at ON at.atom_id = ap.atom_id
          JOIN topics t ON t.id = at.topic_id
         WHERE ap.project_id = ? AND a.space = ? AND a.status = 'active'
      `).all(id, args.space);
      const allowedTopicAtoms = allowedAtomIdSet(topicRows.map(r => r.atom_id), args.space, ctx.keyRecord);
      const topicCounts = new Map();
      for (const r of topicRows) {
        if (!allowedTopicAtoms.has(r.atom_id)) continue;
        const entry = topicCounts.get(r.id) || { id: r.id, name: r.name, n: 0 };
        entry.n += 1;
        topicCounts.set(r.id, entry);
      }
      const safeTopics = [...topicCounts.values()]
        .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
        .slice(0, 12);

      return {
        id: p.id,
        space: p.space,
        name: p.name,
        about: clip(p.about, 800) || null,
        person: p.person || null,
        people: combinedPeople.map(x => ({ id: x.id, name: x.name })),
        standing: filterStandingLines('project', p.id, args.space, ctx.keyRecord),
        topics: safeTopics,
        open_tasks: compactTasks((p.tasks || []).filter(t => isTaskAllowedForMcp(db, t, ctx.keyRecord)).slice(0, 20), ctx.keyRecord),
        recent_facts: allowedAtoms.slice(0, 25).map(compactAtom),
      };
    },
  },
  {
    name: 'hub_brief_get',
    scope: 'notes_projects',
    hasSpaceArg: true,
    readOnly: true,
    description: 'Get Douglas’s current brief (priorities, decisions that stay his, and dated deferrals) for a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: { space: spaceSchema(spaces) },
      required: ['space'],
      additionalProperties: false,
    }),
    handler(args) {
      const brief = currentBrief.get(args.space);
      return {
        space: args.space,
        priorities: brief.priorities,
        decisions_that_stay_mine: brief.mine,
        deferred: brief.deferred,
        updated_at: isoTime(brief.updated_at),
        active_for_draft: currentBrief.forDraft(args.space),
      };
    },
  },
  {
    name: 'hub_reports_list',
    scope: 'notes_projects',
    hasSpaceArg: true,
    readOnly: true,
    description: 'List saved reports in a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max reports to return (default 20, max 50).' },
      },
      required: ['space'],
      additionalProperties: false,
    }),
    handler(args) {
      const limit = parseLimit(args.limit, 20, 50);
      const list = reports.list(args.space);
      return {
        space: args.space,
        total: list.length,
        reports: list.slice(0, limit).map(r => ({
          id: r.id,
          title: r.title,
          kind: r.kind,
          date_from: r.date_from || null,
          date_to: r.date_to || null,
          status: r.status,
          created_at: isoTime(r.created_at),
        })),
      };
    },
  },
  {
    name: 'hub_report_get',
    scope: 'notes_projects',
    hasSpaceArg: true,
    readOnly: true,
    description: 'Get a saved report’s sections, gaps, and coverage in a Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        id: { type: 'string', description: 'Report ID.' },
      },
      required: ['space', 'id'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const id = requireString(args.id, 'id', 120);
      const row = reports.get(id, args.space);
      if (!row || row.space !== args.space || !ctx.keyRecord.spaces.includes(row.space)) {
        throw toolError('not_found', 'Report not found in this space');
      }
      const db = crm();
      const r = reports.shown(row);
      // H1: inspect EVERY evidence item and paragraph citation (facts, sources, tasks)
      // so blocked WhatsApp / unauthorized BOOX / cross-space provenance cannot leak
      // via report sections OR plain-text gaps.
      const allFactIds = [];
      const allSourceIds = [];
      const allTaskIds = [];
      const collectCitation = c => {
        if (!c || typeof c !== 'object') return;
        if (c.type === 'fact' && c.id) allFactIds.push(String(c.id));
        if (c.type === 'task' && c.id) allTaskIds.push(String(c.id));
        for (const src of c.sources || []) {
          if (src?.id) allSourceIds.push(String(src.id));
        }
      };
      for (const e of r.evidence || []) collectCitation(e);
      for (const s of r.sections || []) {
        for (const p of s.paragraphs || []) {
          for (const c of p.citations || []) collectCitation(c);
        }
      }
      const allowedFacts = allowedAtomIdSet(allFactIds, args.space, ctx.keyRecord);
      const allowedSources = allowedSourceIdSet(allSourceIds, args.space, ctx.keyRecord);
      const allowedTasks = new Set();
      for (const tid of new Set(allTaskIds)) {
        const tRow = tasks.get(tid);
        if (tRow && isTaskAllowedForMcp(db, tRow, ctx.keyRecord)) allowedTasks.add(tid);
      }

      const citationAllowed = c => {
        if (!c || typeof c !== 'object') return true;
        if (c.type === 'fact' && (!c.id || !allowedFacts.has(String(c.id)))) return false;
        if (c.type === 'task' && (!c.id || !allowedTasks.has(String(c.id)))) return false;
        for (const src of c.sources || []) {
          const origin = String(src?.origin || '').toLowerCase();
          const kind = String(src?.kind || '').toLowerCase();
          if (origin === 'whatsapp' || kind === 'whatsapp') return false;
          if (origin === 'boox' && !canAccessBoox(ctx.keyRecord)) return false;
          if (src?.id && !allowedSources.has(String(src.id))) return false;
        }
        return true;
      };

      const safeSections = (r.sections || []).map(s => {
        const paragraphs = (s.paragraphs || [])
          .filter(p => (p.citations || []).every(citationAllowed))
          .map(p => ({
            kind: p.kind,
            text: clip(p.text, 2400),
          }));
        return { heading: s.heading, paragraphs };
      }).filter(s => s.paragraphs.length > 0);

      // Check report & space provenance for plain-text gaps (which carry no per-gap refs).
      const evidenceList = Array.isArray(r.evidence) ? r.evidence : [];
      const evidenceHasBlocked = evidenceList.some(e => !citationAllowed(e));
      let projectHasBlocked = false;
      if (row.project_id) {
        const projAtomIds = db.prepare(`
          SELECT ap.atom_id FROM atom_projects ap JOIN atoms a ON a.id = ap.atom_id
           WHERE ap.project_id = ? AND a.space = ? AND a.status = 'active'
        `).all(row.project_id, args.space).map(x => x.atom_id);
        if (projAtomIds.length) {
          const allowedProjAtoms = allowedAtomIdSet(projAtomIds, args.space, ctx.keyRecord);
          projectHasBlocked = projAtomIds.some(aid => !allowedProjAtoms.has(aid));
        }
      }
      const booxBlockedSql = canAccessBoox(ctx.keyRecord) ? '' : " OR origin = 'boox'";
      const spaceHasBlocked = !!db.prepare(`
        SELECT 1 FROM sources
         WHERE space = ? AND (origin = 'whatsapp' OR kind = 'whatsapp'${booxBlockedSql})
         LIMIT 1
      `).get(args.space);
      const omitPlainGaps = evidenceHasBlocked || projectHasBlocked || (!evidenceList.length && spaceHasBlocked);

      const safeGaps = [];
      for (const g of r.gaps || []) {
        if (typeof g === 'string') {
          if (!omitPlainGaps) safeGaps.push(g);
          continue;
        }
        if (g && typeof g === 'object') {
          const gRefs = Array.isArray(g.citations) ? g.citations : Array.isArray(g.refs) ? g.refs : [];
          if (g.fact_id && !allowedFacts.has(String(g.fact_id))) continue;
          if (g.source_id && !allowedSources.has(String(g.source_id))) continue;
          if (g.task_id && !allowedTasks.has(String(g.task_id))) continue;
          if (gRefs.length && !gRefs.every(citationAllowed)) continue;
          if (!gRefs.length && !g.fact_id && !g.source_id && !g.task_id && omitPlainGaps) continue;
          safeGaps.push(g);
        }
      }

      return {
        id: r.id,
        space: r.space,
        title: r.title,
        kind: r.kind,
        question: r.question || null,
        date_from: r.date_from || null,
        date_to: r.date_to || null,
        status: r.status,
        has_error: !!r.error,
        created_at: isoTime(r.created_at),
        finished_at: isoTime(r.finished_at),
        coverage: r.coverage,
        sections: safeSections,
        gaps: safeGaps,
      };
    },
  },
  {
    name: 'hub_boox_summary',
    scope: 'notes_projects',
    requiredSpace: 'work',
    hasSpaceArg: false,
    readOnly: true,
    description: 'Get a summary of Work BOOX notebooks, recent daily notes, opened/missing tablet notes, and pages awaiting review (Work space only).',
    inputSchema: () => ({
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 1, maximum: 30, description: 'Lookback days for daily/opened notes (default 7, max 30).' },
      },
      additionalProperties: false,
    }),
    handler(args) {
      const days = parseLimit(args.days, 7, 30);
      const today = planner.dublinDate();
      // L4: inclusive window of exactly `days` days (e.g. days=7 -> today-6 .. today).
      const from = planner.addDays(today, -(days - 1));
      const notebooks = boox.list()
        .filter(n => n.space === 'work')
        .slice(0, 20)
        .map(n => ({
          id: n.id,
          name: n.name,
          kind: n.kind,
          day: n.day || null,
          page_count: n.page_count,
          waiting: n.waiting,
          reviewing: n.reviewing,
          failed: n.failed,
          modified_at: isoTime(n.modified_at),
        }));
      const reviewPages = boox.reviewPages('work').slice(0, 20).map(p => ({
        id: p.id,
        notebook_id: p.notebook_id,
        notebook_name: p.notebook_name || p.name || null,
        page_no: p.page_no,
        status: p.status,
        occurred_at: isoTime(p.occurred_at),
        uncertainty: clip(p.uncertainty, 240) || null,
        has_error: !!p.error,
        text_preview: clip(p.text, 400),
      }));
      const rawDayNotes = boox.dayNotes(from, today);
      const dayNotes = Object.entries(rawDayNotes)
        .filter(([, entry]) => entry && entry.work)
        .map(([day, entry]) => ({
          day,
          title: entry.work.title,
          pages: (entry.work.pages || []).length,
          waiting: entry.work.waiting || 0,
          checking: entry.work.checking || 0,
          failed: entry.work.failed || 0,
          synced_at: isoTime(entry.work.syncedAt),
        }));
      const rawOpened = booxApp.openedNotes(from, today);
      const opened = Object.entries(rawOpened)
        .filter(([k]) => k.endsWith(':work'))
        .map(([k, ts]) => ({ day: k.split(':')[0], opened_at: isoTime(ts) }));
      const missing = booxApp.missingNotes()
        .filter(m => m.space === 'work' && m.day >= from && m.day <= today)
        .map(m => ({ day: m.day, title: m.title, opened_at: isoTime(m.first) }));
      const healthItems = mcpBooxHealth(now());
      return {
        space: 'work',
        window: { from, to: today },
        notebooks,
        day_notes: dayNotes,
        opened_notes: opened,
        missing_notes: missing,
        review_pages: reviewPages,
        health: healthItems,
      };
    },
  },

  // ── Scope: life ──────────────────────────────────────────────────────────
  {
    name: 'hub_house_dashboard',
    scope: 'life',
    requiredSpace: 'personal',
    hasSpaceArg: false,
    readOnly: true,
    description: 'Get the Personal house hunting dashboard: saved properties, upcoming viewings/events, tracker stats, and pending mail count (Personal space only).',
    inputSchema: () => ({
      type: 'object',
      properties: {},
      additionalProperties: false,
    }),
    handler() {
      const d = house.dashboard();
      return {
        space: 'personal',
        counts: {
          properties: d.properties.length,
          confirmed_events: d.events.length,
          pending_mail_suggestions: d.suggestions.length,
          // M9: map real house/tracker.js summaryStats fields.
          tracker: {
            total: d.tracker?.total ?? 0,
            active: d.tracker?.activeTracked ?? 0,
            sale_agreed: d.tracker?.saleAgreed ?? 0,
            removed: d.tracker?.removedWatching ?? 0,
            sold: d.tracker?.soldFound ?? 0,
          },
        },
        properties: d.properties.slice(0, 30).map(p => ({
          id: p.id,
          title: p.title,
          address: p.address || null,
          eircode: p.eircode || null,
          status: p.status || null,
          asking_price: p.asking_price ?? null,
          beds: p.beds ?? null,
          baths: p.confirmed_baths ?? p.baths ?? null,
          area: p.area ?? null,
          seller_agency: p.seller_agency || null,
          url: p.url || null,
          updated_at: isoTime(p.updated_at),
        })),
        events: d.events.slice(0, 25).map(e => ({
          id: e.id,
          property_id: e.property_id || null,
          kind: e.kind,
          status: e.status,
          day: e.day || null,
          time: e.time || null,
          title: clip(e.title, 180),
          amount: e.amount ?? null,
          person: e.person || null,
          details: clip(e.details, 240) || null,
        })),
        recent_changes: (d.tracker?.recentChanges || []).slice(0, 10).map(c => ({
          property_id: c.property_id,
          kind: c.kind,
          old_value: c.old_value ?? null,
          new_value: c.new_value ?? null,
          detected_at: isoTime(c.detected_at),
        })),
        mail: {
          waiting: d.mail.waiting,
          reading: d.mail.reading,
          failed: d.mail.failed,
          review: d.mail.review,
          has_error: !!d.mail.error,
        },
      };
    },
  },
  {
    name: 'hub_house_property',
    scope: 'life',
    requiredSpace: 'personal',
    hasSpaceArg: false,
    readOnly: true,
    description: 'Get details and confirmed events for a saved house hunting property by ID (Personal space only).',
    inputSchema: () => ({
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Property ID.' },
      },
      required: ['id'],
      additionalProperties: false,
    }),
    handler(args) {
      const id = requireString(args.id, 'id', 120);
      const db = crm();
      const p = db.prepare(`
        SELECT p.*, COALESCE(p.baths, a.baths) AS baths,
               COALESCE(NULLIF(p.eircode, ''), NULLIF(a.eircode, ''), '') AS eircode,
               COALESCE(NULLIF(p.seller_agency, ''), NULLIF(a.seller_agency, ''), '') AS seller_agency
          FROM house_properties p
          LEFT JOIN house_listing_analysis a ON a.property_id = p.id
         WHERE p.id = ?
      `).get(id);
      if (!p) throw toolError('not_found', 'Property not found');
      let commute = null;
      let broadband = null;
      try { commute = p.commute_json ? JSON.parse(p.commute_json) : null; } catch { commute = null; }
      try { broadband = p.broadband_json ? JSON.parse(p.broadband_json) : null; } catch { broadband = null; }
      const trackingRow = db.prepare('SELECT * FROM house_listing_tracking WHERE property_id = ?').get(p.id) || null;
      const events = db.prepare(`
        SELECT id, kind, status, day, time, title, amount, person, details, occurred_at
          FROM house_events
         WHERE property_id = ? AND state = 'confirmed' AND superseded_at IS NULL
         ORDER BY occurred_at DESC LIMIT 25
      `).all(p.id);
      return {
        space: 'personal',
        property: {
          id: p.id,
          title: p.title,
          address: p.address || null,
          eircode: p.eircode || null,
          status: p.status || null,
          asking_price: p.asking_price ?? null,
          beds: p.beds ?? null,
          baths: p.confirmed_baths ?? p.baths ?? null,
          area: p.area ?? null,
          seller_agency: p.seller_agency || null,
          url: p.url || null,
          notes: clip(p.notes, 1000) || null,
          commute: sanitizeHouseCommute(commute),
          broadband: sanitizeHouseBroadband(broadband),
          tracking: sanitizeHouseTracking(trackingRow),
          updated_at: isoTime(p.updated_at),
        },
        events: events.map(e => ({
          id: e.id,
          kind: e.kind,
          status: e.status,
          day: e.day || null,
          time: e.time || null,
          title: clip(e.title, 180),
          amount: e.amount ?? null,
          person: e.person || null,
          details: clip(e.details, 280) || null,
          occurred_at: isoTime(e.occurred_at),
        })),
      };
    },
  },
  {
    name: 'hub_flights_list',
    scope: 'life',
    requiredSpace: 'personal',
    hasSpaceArg: false,
    readOnly: true,
    description: 'List Douglas’s logged and upcoming flights from the Hub flight tracker (Personal space only).',
    inputSchema: () => ({
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max flights to return (default 20, max 50).' },
      },
      additionalProperties: false,
    }),
    handler(args) {
      const limit = parseLimit(args.limit, 20, 50);
      const rows = hubDb.hub().prepare(`
        SELECT id, flight_number, airline, direction, flight_date,
               scheduled_dep, actual_dep, scheduled_arr, actual_arr, status, notes
          FROM flights
         WHERE user = 'douglas'
         ORDER BY flight_date DESC, created_at DESC
         LIMIT ?
      `).all(limit);
      return {
        space: 'personal',
        total_returned: rows.length,
        flights: rows.map(f => ({
          id: f.id,
          flight_number: f.flight_number || null,
          airline: f.airline || null,
          direction: f.direction,
          flight_date: f.flight_date,
          scheduled_dep: f.scheduled_dep || null,
          actual_dep: f.actual_dep || null,
          scheduled_arr: f.scheduled_arr || null,
          actual_arr: f.actual_arr || null,
          status: f.status,
          notes: clip(f.notes, 200) || null,
        })),
      };
    },
  },

  // ── Scope: money (Personal-only, opt-in) ─────────────────────────────────
  {
    name: 'hub_money_summary',
    scope: 'money',
    requiredSpace: 'personal',
    hasSpaceArg: false,
    readOnly: true,
    description: 'Read-only Personal money overview: monthly budget, subscriptions, spending summary, and any capture problems (no bank credentials, zero DB writes).',
    inputSchema: () => ({
      type: 'object',
      properties: {
        month: { type: 'string', description: 'Optional YYYY-MM calendar month (defaults to current month).' },
      },
      additionalProperties: false,
    }),
    handler(args) {
      const at = now();
      const currentMonth = moneyCommon.monthOf(moneyCommon.dublinDay(at));
      let requestedMonth = null;
      if (args.month !== undefined && args.month !== '') {
        if (typeof args.month !== 'string' || !MONTH_RE.test(args.month)) {
          throw toolError('invalid_argument', 'month must be a valid YYYY-MM calendar month');
        }
        const year = Number(args.month.slice(0, 4));
        if (year < 2000 || year > 2100) {
          throw toolError('invalid_argument', 'month year must be between 2000 and 2100');
        }
        requestedMonth = args.month;
      }

      const summaries = readOnlyMoneySummaries(at);
      const budget = readOnlyBudgetView(requestedMonth, at);
      const subs = moneySubscriptions.screen();
      const ledger = moneyLedger.overview(at);
      const problems = money.problems().slice(0, 10).map(p => {
        const mod = String(p.module || 'money');
        return {
          module: mod,
          ok: false,
          has_error: true,
          code: `${mod.replace(/[^a-z0-9_]/gi, '_').toLowerCase()}_error`,
          level: p.level || 'warn',
        };
      });

      const ledgerOut = {
        current_month: currentMonth,
        month_total_cents: ledger.month?.total_cents ?? 0,
        prev_same_day_cents: ledger.lastMonthSameDays?.total_cents ?? 0,
        unchecked_transactions: ledger.unchecked ?? 0,
        by_month: (ledger.months || []).slice(0, 6),
      };
      if (requestedMonth && requestedMonth !== currentMonth) {
        const histSpend = moneyLedger.spendBetween(`${requestedMonth}-01`, moneyCommon.monthEnd(requestedMonth));
        ledgerOut.requested_month = {
          month: requestedMonth,
          total_cents: histSpend.total || 0,
          count: histSpend.n || 0,
        };
      }

      return {
        space: 'personal',
        summaries,
        budget,
        subscriptions: {
          proven_count: (subs.proven || []).length,
          yearly_cents: subs.yearly_cents ?? 0,
          upcoming_renewals: (subs.renewals || []).slice(0, 10).map(r => ({
            merchant: r.merchant,
            next_due: r.next_due || null,
            amount_cents: r.amount_cents ?? null,
            cadence: r.cadence || null,
          })),
          items: (subs.proven || []).slice(0, 25).map(r => ({
            merchant: r.merchant,
            cadence: r.cadence || null,
            amount_cents: r.amount_cents ?? null,
            annual_cents: r.annual_cents ?? null,
            status: r.status,
          })),
        },
        ledger: ledgerOut,
        problems,
      };
    },
  },

  // ── Scope: write (opt-in, safe non-destructive writes only) ──────────────
  {
    name: 'hub_task_create',
    scope: 'write',
    hasSpaceArg: true,
    readOnly: false,
    description: 'Create a new task in an allowed Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        title: { type: 'string', description: 'Task title (1-1024 characters).' },
        due_date: { type: 'string', description: 'Optional due date YYYY-MM-DD.' },
        notes: { type: 'string', description: 'Optional task notes.' },
        project_id: { type: 'string', description: 'Optional project ID in the same space.' },
        minutes: { type: 'integer', minimum: 5, maximum: 480, description: 'Optional duration estimate in minutes (5-480).' },
      },
      required: ['space', 'title'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const title = requireString(args.title, 'title', 1024);
      const due = optionalDate(args.due_date, 'due_date');
      const notes = args.notes === undefined ? '' : args.notes;
      if (notes.length > 7000) {
        throw toolError('invalid_argument', 'notes must be at most 7000 characters');
      }
      const projectId = args.project_id ? requireString(args.project_id, 'project_id', 120) : undefined;
      if (projectId) {
        const proj = crm().prepare('SELECT id FROM projects WHERE id = ? AND space = ?').get(projectId, args.space);
        if (!proj) throw toolError('not_found', 'Project not found in this space');
      }
      const created = tasks.create(args.space, {
        title,
        notes,
        due,
        context: projectId ? { projectId } : {},
      }, 'mcp');
      if (args.minutes !== undefined && args.minutes !== null) {
        tasks.setMinutes(created.id, Number(args.minutes));
      }
      // M3: write-only keys (without core scope) receive only a minimal ack
      // so project_name, title, or task metadata cannot be read back.
      if (!ctx.keyRecord.scopes.includes('core')) {
        return { ok: true, id: created.id, space: args.space };
      }
      return { ok: true, task: compactTask(tasks.detail(tasks.get(created.id)), ctx.keyRecord) };
    },
  },
  {
    name: 'hub_task_update',
    scope: 'write',
    hasSpaceArg: true,
    readOnly: false,
    description: 'Update an existing task’s title, status (needsAction or completed), due date, notes, or minutes in an allowed Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        id: { type: 'string', description: 'Task ID.' },
        title: { type: 'string', description: 'Optional new title.' },
        status: { type: 'string', enum: ['needsAction', 'completed'], description: 'Optional new status (non-destructive).' },
        due_date: { type: ['string', 'null'], description: 'Optional due date YYYY-MM-DD, or null to clear.' },
        notes: { type: 'string', description: 'Optional new notes.' },
        minutes: { type: ['integer', 'null'], minimum: 5, maximum: 480, description: 'Optional duration in minutes (5-480), or null to clear.' },
      },
      required: ['space', 'id'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const id = requireString(args.id, 'id', 120);
      const providedFields = [];
      let nextTitle;
      let nextStatus;
      let nextDue;
      let nextNotes;

      if (args.title !== undefined) {
        nextTitle = requireString(args.title, 'title', 1024);
        providedFields.push('title');
      }
      if (args.status !== undefined) {
        if (!['needsAction', 'completed'].includes(args.status)) {
          throw toolError('invalid_argument', 'status must be needsAction or completed');
        }
        nextStatus = args.status;
        providedFields.push('status');
      }
      if (args.due_date !== undefined) {
        nextDue = args.due_date === null || args.due_date === '' ? null : optionalDate(args.due_date, 'due_date');
        providedFields.push('due_date');
      }
      if (args.notes !== undefined) {
        if (args.notes.length > 7000) {
          throw toolError('invalid_argument', 'notes must be at most 7000 characters');
        }
        nextNotes = args.notes.trim();
        providedFields.push('notes');
      }
      if (args.minutes !== undefined) {
        providedFields.push('minutes');
      }

      // M3: reject updates with no fields supplied so write-only keys cannot probe/read tasks.
      if (!providedFields.length) {
        throw toolError('invalid_argument', 'Provide at least one field to update (title, status, due_date, notes, or minutes)');
      }

      const db = crm();
      const existing = tasks.get(id);
      if (!existing || existing.space !== args.space || !ctx.keyRecord.spaces.includes(existing.space) ||
          existing.status === 'deleted' || !isTaskAllowedForMcp(db, existing, ctx.keyRecord)) {
        throw toolError('not_found', 'Task not found in this space');
      }

      const patch = {};
      const updatedFields = [];
      if (args.title !== undefined && nextTitle !== existing.title) {
        patch.title = nextTitle;
        updatedFields.push('title');
      }
      if (args.status !== undefined && nextStatus !== existing.status) {
        patch.status = nextStatus;
        updatedFields.push('status');
      }
      if (args.due_date !== undefined && nextDue !== (existing.due || null)) {
        patch.due = nextDue;
        updatedFields.push('due_date');
      }
      if (args.notes !== undefined && nextNotes !== (existing.notes || '')) {
        patch.notes = nextNotes;
        updatedFields.push('notes');
      }
      const minutesChanged = args.minutes !== undefined && (
        args.minutes === null
          ? existing.minutes_by === 'you'
          : Number(args.minutes) !== existing.minutes
      );
      if (minutesChanged) {
        updatedFields.push('minutes');
      }

      // M3: reject no-op updates without touching DB or incrementing task revision.
      if (!updatedFields.length) {
        throw toolError('no_changes', 'No fields would change');
      }

      if (Object.keys(patch).length) tasks.edit(id, patch);
      if (minutesChanged) tasks.setMinutes(id, args.minutes === null ? '' : Number(args.minutes));

      const result = {
        ok: true,
        id,
        space: args.space,
        updated_fields: updatedFields,
      };
      // M3: only include task payload when the key also holds `core` scope.
      if (ctx.keyRecord.scopes.includes('core')) {
        result.task = compactTask(tasks.detail(tasks.get(id)), ctx.keyRecord);
      }
      return result;
    },
  },
  {
    name: 'hub_note_add',
    scope: 'write',
    hasSpaceArg: true,
    readOnly: false,
    description: 'Add a raw note into an allowed Hub space so the Hub synthesis pipeline reads and compiles it into knowledge.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        title: { type: 'string', description: 'Optional short heading for the note.' },
        text: { type: 'string', description: 'Note content (1-20000 characters).' },
        person_id: { type: 'string', description: 'Optional person ID in the same space for context.' },
        project_id: { type: 'string', description: 'Optional project ID in the same space for context.' },
      },
      required: ['space', 'text'],
      additionalProperties: false,
    }),
    handler(args) {
      const text = requireString(args.text, 'text', 20000);
      const title = args.title !== undefined && args.title !== '' ? requireString(args.title, 'title', 120) : '';
      const db = crm();
      const contextLines = [];
      if (args.person_id) {
        const pid = requireString(args.person_id, 'person_id', 120);
        const person = db.prepare('SELECT id, name FROM people WHERE id = ? AND space = ?').get(pid, args.space);
        if (!person) throw toolError('not_found', 'Person not found in this space');
        contextLines.push(`Person: ${person.name}`);
      }
      if (args.project_id) {
        const prid = requireString(args.project_id, 'project_id', 120);
        const project = db.prepare('SELECT id, name FROM projects WHERE id = ? AND space = ?').get(prid, args.space);
        if (!project) throw toolError('not_found', 'Project not found in this space');
        contextLines.push(`Project: ${project.name}`);
      }
      const parts = [];
      if (title) parts.push(title);
      parts.push(text);
      if (contextLines.length) parts.push(contextLines.join('\n'));
      const src = sources.addNote({ space: args.space, text: parts.join('\n\n') });
      return {
        ok: true,
        source: {
          id: src.id,
          space: src.space,
          title: src.title,
          occurred_at: isoTime(src.occurred_at),
          atomise_status: src.atomise_status,
        },
      };
    },
  },
  {
    name: 'hub_promise_decide',
    scope: 'write',
    hasSpaceArg: true,
    readOnly: false,
    description: 'Mark an open promise as done (kept) or explicitly keep it open (clearing any suggested completion evidence) in an allowed Hub space.',
    inputSchema: spaces => ({
      type: 'object',
      properties: {
        space: spaceSchema(spaces),
        id: { type: 'string', description: 'Promise atom ID.' },
        action: { type: 'string', enum: ['done', 'keep'], description: '"done" marks the promise kept; "keep" keeps it open and rejects any suggested completion evidence.' },
      },
      required: ['space', 'id', 'action'],
      additionalProperties: false,
    }),
    handler(args, ctx) {
      const id = requireString(args.id, 'id', 120);
      const action = String(args.action || '');
      if (!['done', 'keep'].includes(action)) {
        throw toolError('invalid_argument', 'action must be done or keep');
      }
      const p = promises.get(id);
      if (!p || p.space !== args.space || !ctx.keyRecord.spaces.includes(p.space)) {
        throw toolError('not_found', 'Promise not found in this space');
      }
      // H1: do not allow interacting with promises derived from disallowed sources.
      if (!allowedAtomIdSet([id], args.space, ctx.keyRecord).has(id)) {
        throw toolError('not_found', 'Promise not found in this space');
      }
      // M8: validate against openAtomIds(space) rather than just p.state === 'open'.
      const openIds = promises.openAtomIds(args.space);
      if (!openIds.has(id)) {
        throw toolError('invalid_state', 'Promise is no longer open');
      }

      if (action === 'keep') {
        // M3: require pending completion evidence so 'keep' is never a silent no-op.
        if (!p.looks_done_source_id) {
          throw toolError('no_pending_evidence', 'Promise has no pending completion evidence to reject');
        }
        try {
          promises.decideEvidence(id, p.looks_done_source_id, false);
        } catch (err) {
          throw toolError('stale_evidence', err.message || 'Completion evidence has changed or is no longer valid');
        }
      } else if (p.looks_done_source_id) {
        // M8: use validated decideEvidence for 'done' when pending evidence exists;
        // never fall back blindly to unconditional promises.close().
        try {
          promises.decideEvidence(id, p.looks_done_source_id, true);
        } catch (err) {
          throw toolError('stale_evidence', err.message || 'Completion evidence has changed or is no longer valid');
        }
      } else {
        promises.close(id, 'kept', 'mcp');
      }

      const updated = promises.get(id);
      const result = {
        ok: true,
        id: updated.atom_id,
        space: updated.space,
        action,
        state: updated.state,
      };
      // M3: only include promise details when the key also holds `core` scope.
      if (ctx.keyRecord.scopes.includes('core')) {
        const showLooksDone = !!(updated.looks_done_source_id &&
          allowedSourceIdSet([updated.looks_done_source_id], args.space, ctx.keyRecord).has(updated.looks_done_source_id));
        result.promise = {
          id: updated.atom_id,
          space: updated.space,
          action: updated.action,
          state: updated.state,
          looks_done_source_id: showLooksDone ? updated.looks_done_source_id : null,
        };
      }
      return result;
    },
  },
];

const TOOLS_BY_NAME = new Map(TOOLS.map(t => [t.name, t]));
const TOOL_NAMES = new Set(TOOLS.map(t => t.name));

function hasTool(name) {
  return TOOLS_BY_NAME.has(name);
}

function isToolPermitted(tool, keyRecord) {
  if (!keyRecord.scopes.includes(tool.scope)) return false;
  if (tool.requiredSpace && !keyRecord.spaces.includes(tool.requiredSpace)) return false;
  return true;
}

function listToolsForKey(keyRecord) {
  const allowedSpaces = keyRecord.spaces;
  return TOOLS
    .filter(tool => isToolPermitted(tool, keyRecord))
    .map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema(allowedSpaces),
      annotations: {
        readOnlyHint: !!tool.readOnly,
        destructiveHint: false,
      },
    }));
}

function callTool(name, rawArgs, ctx) {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) throw toolError('unknown_tool', `Unknown tool: ${name}`);

  if (!ctx.keyRecord.scopes.includes(tool.scope)) {
    throw toolError('forbidden_scope', `This API key does not have the "${tool.scope}" scope required for ${tool.name}`);
  }
  if (tool.requiredSpace && !ctx.keyRecord.spaces.includes(tool.requiredSpace)) {
    throw toolError('forbidden_space', `This API key does not have access to the "${tool.requiredSpace}" space required for ${tool.name}`);
  }

  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

  // Check space authorization before schema validation so a known space outside
  // the key's allowed spaces consistently returns `forbidden_space`.
  if (tool.hasSpaceArg && typeof args.space === 'string' && VALID_SPACES.includes(args.space)) {
    requireAllowedSpace(args.space, ctx.keyRecord.spaces);
  }

  // M7: enforce the advertised JSON Schema at runtime before invoking handlers.
  validateAgainstSchema(args, tool.inputSchema(ctx.keyRecord.spaces));

  let auditSpace = tool.requiredSpace || null;
  if (tool.hasSpaceArg) {
    auditSpace = requireAllowedSpace(args.space, ctx.keyRecord.spaces);
  }

  const data = tool.handler(args, ctx);
  return { data, space: auditSpace };
}

module.exports = {
  TOOLS,
  TOOL_NAMES,
  hasTool,
  listToolsForKey,
  callTool,
  isTaskAllowedForMcp,
};
