'use strict';

// The promise ledger: what Douglas owes, and what others owe him. Atoms hold
// what was said. This table holds who owes whom and what became of it. A clear
// promise of his from fresh mail becomes a Google Task once; a clear promise
// owed to him becomes a chase task if it is still open after a week.

const { actionText, courtesyOnly, normName } = require('./text');
const { bind } = require('./action-binding');
const { crm, now } = require('./db');
const { uuid } = require('../id');
const identity = require('./identity');
const runs = require('./runs');
const planner = require('./planner');
const workdays = require('./workdays');
const review = require('./promise-review');
const decisions = require('./promise-decisions');
const citations = require('./promise-citations');

const DAY = 86400;
const FRESH_DAYS = 7;
const CHASE_DAYS = 7;
const CHECK_LOOKBEHIND_DAYS = 3;
const FINAL_CHECK_HOURS = 6;
const CHECK_MAX_EMAILS = 12;
const CHECK_EMAIL_CHARS = 2000;
const CHECK_MAX_STRIKES = 12;
const CLASSIFY_BATCH = 20;
const CLASSIFY_MAX_FAILS = 3;
const DIRECTIONS = ['mine', 'owed_to_me', 'other'];

const CHECK_PROMPT = `You check whether a promise has already been kept, using only the emails you are given. Douglas McLellan is the owner of this system.

verdict:
- "done": one email's own words plainly show the promised thing has happened or been delivered ("Quote attached", "I've moved it to Tuesday at 5pm"). It still counts if the email also asks a follow-up question.
- "looks_done": an email seems to cover the promise but you can't be sure ("that should be sorted now"). Use this rather than not_done when in doubt: Douglas gets asked, nothing closes.
- "not_done": no email bears on it. Restating the promise, reminding, asking for it or thanking someone in advance is not_done.
What was promised must have reached the person it was promised to: mail between other people doesn't count. The promise may have been made earlier than its date if its wording says so, so an earlier email can be the promised thing itself. Never guess from silence.

quote: the exact words from that one email, 3 to 40 words. source_id: the id of that email.

Reply with JSON only:
{"verdict":"not_done","source_id":null,"quote":null}`;

const CLASSIFY_PROMPT = `You sort statements tagged as promises into who owes what. Douglas McLellan is the owner of this system.

For each item decide:
- not_a_promise: true when nobody committed to anything. Telling, asking or recommending that someone else does something is not a promise, and neither is something already done. Exceptions: something Douglas himself is directly asked to do is direction mine and certainty unsure. A specific action or answer Douglas directly asks another person for in an outgoing message is direction owed_to_me, is_request true, certainty unsure. It is a request, not their agreement.
- Read the quote from its author's perspective. If Douglas asks for the work, use owed_to_me and is_request true. If Douglas commits to doing it, use mine. Someone asking Douglas is mine and unsure. Someone committing to Douglas is owed_to_me. Ignore banter, social check-ins, hypothetical offers and questions requiring no follow-up. Do not assign a promise just from who wrote the message.
- is_request: true only for an unaccepted request from Douglas; false for commitments.
- direction: "mine" when Douglas owes it, "owed_to_me" when someone owes it to Douglas, "other" when it is between other people.
- who: the other party as written: who Douglas owes, or who owes Douglas. null if nobody is named.
- action: what will be done, starting with a verb, 3 to 12 words, without the name of the person doing it.
- due: YYYY-MM-DD only when a date is stated; otherwise null.
- certainty: "clear" when the person's own words commit them to a specific action. "unsure" when it is conditional, implied, vague ("I'll be in touch", "keep you posted"), said on someone's behalf, or asked of Douglas but not yet accepted.

Reply with JSON only:
{"promises":[{"id":"","not_a_promise":false,"is_request":false,"direction":"mine","who":null,"action":"","due":null,"certainty":"clear"}]}`;

const get = atomId => crm().prepare('SELECT * FROM promises WHERE atom_id = ?').get(atomId) || null;

function isFresh(saidAt, isHistory) {
  return !isHistory && saidAt >= now() - FRESH_DAYS * DAY;
}

function isoDate(v) {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

function squash(s) {
  return normName(s).replace(/\s+/g, ' ');
}

// The model's "clear" is only believed when the source itself bears it out:
// the words are really there, in the new part of the email, and the email came
// from the person who owes. Minutes saying "Douglas will..." stay unsure.
function certaintyFor(spec, source, { verified, quote }) {
  if (spec.certainty !== 'clear' || !verified) return 'unsure';
  if (courtesyOnly(quote) || !require('./atoms').quoteVerified(quote, actionText(source))) return 'unsure';
  // A real quote must also be about this action, not just be in the email.
  if (bind(quote, spec.action, source.title, spec.who) !== 'supported') return 'unsure';
  if (source.space === 'personal' && spec.direction === 'owed_to_me' && ['imessage','whatsapp'].includes(source.kind)) {
    return citations.incomingCommitment(source, quote, spec) ? 'clear' : 'unsure';
  }
  if (spec.direction === 'mine') return source.direction === 'out' || source.kind === 'note' ? 'clear' : 'unsure';
  if (spec.direction === 'owed_to_me') return source.direction === 'in' ? 'clear' : 'unsure';
  return 'unsure';
}

/** Record who owes what for a promise atom. Without a usable spec the atom waits for the sorter. */
function register(atomId, spec, source, evidence) {
  if (!spec || !DIRECTIONS.includes(spec.direction) || !String(spec.action || '').trim()) return null;
  const db = crm();
  const atom = db.prepare('SELECT said_at, is_history, confidence FROM atoms WHERE id = ?').get(atomId);
  const tracked = spec.direction !== 'other' && isFresh(atom.said_at, atom.is_history);
  const isRequest = spec.is_request === true && spec.direction === 'owed_to_me'
    && review.quoteDirection(source, evidence.quote) === 'out';
  const certainty = spec.is_request !== true && atom.confidence === 'high' ? certaintyFor(spec, source, evidence) : 'unsure';
  db.prepare(`
    INSERT OR IGNORE INTO promises (atom_id, space, direction, who, action, due, certainty, state, said_at, is_request)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(atomId, source.space, spec.direction, String(spec.who || '').trim().slice(0, 120), String(spec.action).trim().slice(0, 240),
    isoDate(spec.due), certainty, tracked ? 'open' : 'untracked', atom.said_at, isRequest ? 1 : 0);
  return get(atomId);
}

function confirmRequest(atomId, spec, source, evidence) {
  const p = get(atomId);
  if (!p?.is_request || p.state !== 'open' || source.space !== p.space || source.occurred_at < p.said_at
      || !spec || spec.is_request === true || spec.direction !== 'owed_to_me'
      || certaintyFor(spec, source, evidence) !== 'clear') return;
  crm().prepare(`UPDATE promises SET is_request = 0, certainty = 'clear', said_at = ?,
    looked_back_at = NULL, final_checked_at = NULL WHERE atom_id = ?`).run(source.occurred_at, atomId);
}

// Still open: not closed here, and any linked task has not been ticked or deleted.
const OPEN_SQL = `p.state = 'open' AND EXISTS (SELECT 1 FROM atoms a WHERE a.id = p.atom_id AND a.status = 'active') AND (p.task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = p.task_id AND t.status = 'needsAction'))`;

function openAtomIds(space) {
  return new Set(crm().prepare(`
    SELECT p.atom_id FROM promises p WHERE p.space = ? AND p.direction != 'other' AND ${OPEN_SQL}
  `).all(space).map(r => r.atom_id));
}

function dueToday(space, date) {
  return crm().prepare(`
    SELECT p.atom_id, p.action FROM promises p
     WHERE p.space = ? AND p.direction = 'mine' AND p.due = ? AND ${OPEN_SQL}
     ORDER BY p.said_at
  `).all(space, date);
}

function looksDoneList() {
  const rows = crm().prepare(`
    SELECT p.atom_id, p.space, p.action, p.said_at, p.looks_done_source_id, p.looks_done_quote, p.looks_done_parts,
           p.direction, p.is_request, p.who, p.task_id, s.kind, s.direction AS source_direction
      FROM promises p JOIN sources s ON s.id=p.looks_done_source_id AND s.space=p.space AND s.readable
     WHERE p.direction != 'other' AND p.looks_done_source_id IS NOT NULL AND ${OPEN_SQL}
     ORDER BY p.due IS NULL, p.due, p.said_at
  `).all();
  const original = evidenceMany(rows.map(p => p.atom_id));
  return rows.map(p => {
    const ev = original.get(p.atom_id);
    const author = review.quoteDirection({ space: p.space, kind: p.kind, id: p.looks_done_source_id, direction: p.source_direction }, p.looks_done_quote);
    return { ...citations.visible(p), author, original: ev?.quote_verified ? ev : null };
  }).filter(p=>p.looks_done_source_id);
}

function openForPacket(space, limit = 30) {
  return crm().prepare(`
    SELECT p.atom_id, a.statement FROM promises p JOIN atoms a ON a.id = p.atom_id
     WHERE p.space = ? AND p.direction != 'other' AND ${OPEN_SQL} ORDER BY p.said_at DESC LIMIT ?
  `).all(space, limit);
}

// A changed promise ("Friday" becomes "Monday") keeps its one task, on the new date.
function supersede(oldAtomId, newAtomId) {
  const old = get(oldAtomId);
  if (!old) return;
  const db = crm();
  db.prepare("UPDATE promises SET state = 'untracked', task_id = NULL, closed_at = ?, closed_by = 'superseded' WHERE atom_id = ?").run(now(), oldAtomId);
  const fresh = get(newAtomId);
  if (!old.task_id || !fresh) return;
  db.prepare('UPDATE promises SET task_id = ? WHERE atom_id = ?').run(old.task_id, newAtomId);
  const t = db.prepare('SELECT status FROM tasks WHERE id = ?').get(old.task_id);
  if (t?.status === 'needsAction' && fresh.direction === 'mine' && fresh.due) require('./tasks').edit(old.task_id, { due: fresh.due });
}

function close(atomId, state, by, evidence) {
  const p = get(atomId);
  if (!p) throw new Error('No such promise');
  crm().transaction(() => {
    const at = now();
    if (evidence && by.startsWith('source:')) decisions.record(p, by.slice(7), evidence.decision, evidence.quote, at, null, evidence.parts);
    crm().prepare("UPDATE promises SET state = ?, closed_at = ?, closed_by = ?, looks_done_source_id = NULL, looks_done_quote = '', looks_done_parts = NULL WHERE atom_id = ?").run(state, at, by, atomId);
    if (!p.task_id) return;
    const t = crm().prepare('SELECT status FROM tasks WHERE id = ?').get(p.task_id);
    if (t?.status === 'needsAction') require('./tasks').edit(p.task_id, { status: state === 'kept' ? 'completed' : 'deleted' });
  })();
}

function rejected(p) {
  return new Set(JSON.parse(p.not_done_sources || '[]'));
}

function rejectSource(atomId, sourceId, parts) {
  const list = [...rejected(get(atomId)), sourceId];
  if (parts) for (const part of JSON.parse(parts)) list.push(part.sourceId);
  crm().prepare('UPDATE promises SET not_done_sources = ? WHERE atom_id = ?').run(JSON.stringify([...new Set(list)]), atomId);
}

function markLooksDone(atomId, sourceId, quote, parts = null) {
  crm().prepare('UPDATE promises SET looks_done_source_id = ?, looks_done_quote = ?, looks_done_parts = ? WHERE atom_id = ?').run(sourceId, String(quote).slice(0, 600), parts, atomId);
}

function notDone(atomId) {
  const p = get(atomId);
  if (!p) throw new Error('No such promise');
  if (!p.looks_done_source_id) return;
  crm().transaction(() => {
    decisions.record(p, p.looks_done_source_id, 'kept_open', p.looks_done_quote, now(), null, p.looks_done_parts);
    rejectSource(atomId, p.looks_done_source_id, p.looks_done_parts);
    crm().prepare("UPDATE promises SET looks_done_source_id = NULL, looks_done_quote = '', looks_done_parts = NULL WHERE atom_id = ?").run(atomId);
  })();
}

function decideEvidence(atomId, sourceId, confirmed) {
  const p = crm().prepare(`SELECT p.* FROM promises p JOIN sources s ON s.id=p.looks_done_source_id
    WHERE p.atom_id=? AND s.id=? AND s.space=p.space AND s.readable AND ${OPEN_SQL}`).get(atomId, sourceId);
  if (!p || !citations.visible(p).looks_done_source_id) throw new Error('This suggestion has changed. Refresh to see the current evidence.');
  if (confirmed) close(atomId, 'kept', `source:${sourceId}`, { decision: 'confirmed', quote: p.looks_done_quote, parts:p.looks_done_parts });
  else notDone(atomId);
}

function reopen(atomId) {
  const p = get(atomId);
  if (!p) throw new Error('No such promise');
  crm().transaction(() => {
    crm().prepare("UPDATE promises SET state = 'open', closed_at = NULL, closed_by = '' WHERE atom_id = ?").run(atomId);
    // A reopening rules out the same evidence without assuming why it was rejected.
    if (String(p.closed_by).startsWith('source:')) {
      const parts = decisions.reopened(p, p.closed_by.slice(7), now());
      rejectSource(atomId, p.closed_by.slice(7), parts);
    } else if (/^(?:job|task):/.test(String(p.closed_by))) rejectSource(atomId, p.closed_by);
    if (!p.task_id) return;
    const t = crm().prepare('SELECT status FROM tasks WHERE id = ?').get(p.task_id);
    if (t?.status === 'completed') require('./tasks').edit(p.task_id, { status: 'needsAction' });
    if (t?.status === 'deleted') throw new Error('Its task was deleted. Add a new task if this still needs doing.');
  })();
}

// A later email can show a promise was kept. The ids are limited to those shown
// to the model, the words must be in this email, and the email must be newer.
function applyFulfilled(source, fulfilled, allowed) {
  if (source.kind === 'task') return 0;
  const { quoteVerified } = require('./atoms');
  let closed = 0;
  for (const f of Array.isArray(fulfilled) ? fulfilled : []) {
    if (!f?.id || !allowed.has(f.id)) continue;
    const p = crm().prepare(`SELECT p.* FROM promises p WHERE p.atom_id = ? AND p.space = ? AND ${OPEN_SQL}`).get(f.id, source.space);
    if (!p || source.occurred_at < p.said_at || rejected(p).has(source.id)) continue;
    let quote = f.quote, parts = null;
    if (f.quotes !== undefined) {
      if (!Array.isArray(f.quotes) || f.quotes.length > 4) continue;
      const excerpts = f.quotes.map(q => ({sourceId:source.id,quote:q}));
      if (!citations.verify(excerpts,p,source)) continue;
      quote = f.quotes.at(-1);
      parts = JSON.stringify(excerpts);
    } else if (courtesyOnly(quote) || !quoteVerified(quote, actionText(source))) continue;
    const bound = bind(parts ? f.quotes.join(' ') : quote, p.action, source.title, p.who);
    if (bound === 'unrelated') continue;
    if (f.certainty === 'clear' && bound === 'supported') {
      close(p.atom_id, 'kept', `source:${source.id}`, { decision: 'reader', quote, parts });
      closed += 1;
    } else if (!p.looks_done_source_id) {
      markLooksDone(p.atom_id, source.id, quote, parts);
    }
  }
  return closed;
}

function atomEvidence(atomId) {
  return crm().prepare(`
    SELECT s.id AS source_id, s.title AS source_title, s.kind AS source_kind, x.quote, x.quote_verified
      FROM atom_sources x JOIN sources s ON s.id = x.source_id
     WHERE x.atom_id = ? ORDER BY x.quote_verified DESC, s.occurred_at LIMIT 1
  `).get(atomId) || {};
}

// The model only ever supplies a name. The matcher decides whether it is someone.
function personFor(p) {
  if (!p.who) return null;
  const db = crm();
  const sourceIds = db.prepare('SELECT source_id FROM atom_sources WHERE atom_id = ?').all(p.atom_id).map(r => r.source_id);
  const participantIds = [...new Set(sourceIds.flatMap(id => require('./sources').sourcePeople(id).map(x => x.id)))];
  const projectIds = db.prepare('SELECT project_id FROM atom_projects WHERE atom_id = ?').all(p.atom_id).map(r => r.project_id);
  const r = identity.resolveName(p.space, p.who, { participantIds, projectIds, sourceIds });
  return r.status === 'resolved' ? r.personId : null;
}

function chaseAt(p) {
  const afterDue = p.due ? Math.floor(Date.parse(`${p.due}T23:59:59Z`) / 1000) + 1 : 0;
  return Math.max(p.said_at + CHASE_DAYS * DAY, afterDue);
}

function dublinDate(ts = now()) {
  return planner.dublinDate(ts);
}

function capitalise(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function makeTask(atomId, t = now()) {
  const db = crm();
  const tasks = require('./tasks');
  return db.transaction(() => {
    const p = get(atomId);
    if (!p) throw new Error('No such promise');
    // A promise makes one task, ever. Deleting it in Google doesn't invite another.
    if (p.task_id) return tasks.get(p.task_id);
    if (p.state !== 'open') throw new Error('This promise is closed');
    if (p.direction === 'other') throw new Error('This promise is between other people');
    const atom = db.prepare('SELECT statement FROM atoms WHERE id = ?').get(atomId);
    const ev = atomEvidence(atomId);
    const chase = p.direction === 'owed_to_me';
    const chaseDue = chase ? workdays.nextWorkingDay(dublinDate(t), p.space) : null;
    const title = chase ? `Chase ${p.who || 'them'}: ${p.action}` : capitalise(p.action);
    const quote = ev.quote && ev.quote_verified ? `\n\n“${ev.quote}”` : '';
    const project = db.prepare('SELECT project_id FROM atom_projects WHERE atom_id = ? LIMIT 1').get(atomId);
    const task = tasks.create(p.space, {
      title: title.slice(0, 1024),
      notes: `${atom.statement}${quote}`.slice(0, 6000),
      due: chase ? chaseDue : p.due,
      context: { personId: personFor(p), projectId: project?.project_id, sourceId: ev.source_id },
    }, 'promise');
    db.prepare('UPDATE promises SET task_id = ? WHERE atom_id = ?').run(task.id, atomId);
    db.prepare("INSERT INTO effects (id, module, entity_id, operation, request, status, finished_at) VALUES (?, 'crm_promises', ?, 'task.create', ?, 'done', ?)")
      .run(uuid(), task.id, JSON.stringify({ atomId, direction: p.direction, chaseDue }), now());
    return task;
  })();
}

// A clear promise recorded before quotes had to bind to the action is checked
// again before it makes a task. No recorded quote leaves it as it was.
function supported(p) {
  const ev = atomEvidence(p.atom_id);
  return !ev.quote || bind(ev.quote, p.action, ev.source_title, p.who) === 'supported';
}

// The first replan after deploying 360e49e moved the Christmas batch without
// recording a reflow receipt. Recover only that batch's recorded change.
function wasChristmasChaseReflow(task) {
  if (task.space !== 'work' || task.revision !== 2 || task.chase_due ||
      task.updated_at !== Date.parse('2026-12-25T12:45:57Z') / 1000 || dublinDate(task.created_at) !== '2026-12-25') return false;
  return !!crm().prepare(`
    SELECT 1 FROM sources original JOIN sources current ON current.id = ?
    WHERE original.origin = 'crm_task' AND current.origin = 'crm_task'
      AND original.external_id LIKE ? || ':%' AND current.external_id LIKE ? || ':%'
      AND original.occurred_at = ? AND current.occurred_at = ? AND original.text != current.text
      AND replace(char(10) || original.text || char(10), char(10) || 'Due date: 2026-12-25' || char(10),
        char(10) || 'Due date: 2026-12-28' || char(10)) = char(10) || current.text || char(10)
    LIMIT 1
  `).get(task.source_id, task.id, task.id, task.created_at, task.updated_at);
}

function rescheduleChases(day) {
  const db = crm(), tasks = require('./tasks');
  const rows = db.prepare(`
    SELECT t.id, t.space, t.due, t.revision, t.created_at, t.updated_at, t.source_id, p.atom_id,
      json_extract(e.request, '$.chaseDue') AS chase_due,
      EXISTS (SELECT 1 FROM effects r WHERE r.entity_id = t.id AND r.module = 'crm_promises'
        AND r.operation = 'task.reschedule' AND r.status = 'done' AND json_extract(r.request, '$.to') = t.due
        AND json_extract(r.result, '$.revision') = t.revision) AS reflowed
    FROM tasks t JOIN promises p ON p.task_id = t.id
    JOIN effects e ON e.entity_id = t.id AND e.module = 'crm_promises' AND e.operation = 'task.create'
      AND e.status = 'done' AND json_extract(e.request, '$.direction') = 'owed_to_me'
    WHERE t.origin = 'promise' AND t.status = 'needsAction' AND t.due >= ? AND t.conflict IN ('', '{}')
      AND p.direction = 'owed_to_me' AND p.state = 'open'
  `).all(day);
  const recordReflow = db.transaction((task, due, legacy) => {
    const current = tasks.get(task.id);
    if (!current || current.revision !== task.revision || current.due !== task.due) return;
    const updated = tasks.edit(task.id, { due, revision: task.revision });
    db.prepare(`INSERT INTO effects (id, module, entity_id, operation, request, status, result, finished_at)
      VALUES (?, 'crm_promises', ?, 'task.reschedule', ?, 'done', ?, ?)`)
      .run(uuid(), task.id, JSON.stringify({ atomId: task.atom_id, from: task.due, to: due, legacy }),
        JSON.stringify({ revision: updated.revision }), now());
  });
  for (const task of rows) {
    const original = task.revision === 1 && task.due === (task.chase_due || dublinDate(task.created_at));
    const legacy = !original && !task.reflowed && task.due === '2026-12-28' && wasChristmasChaseReflow(task);
    if (!original && !task.reflowed && !legacy) continue;
    const due = workdays.nextWorkingDay(task.due, task.space);
    if (due !== task.due) recordReflow.immediate(task, due, legacy);
  }
}

// Runs every 15 minutes, just ahead of the Google sync. A week-old promise with
// nothing done retires rather than appearing out of nowhere after an outage.
function run({ t = now() } = {}) {
  return runs.track('promises', async () => {
    const db = crm();
    settleWithNoMail();
    rescheduleChases(dublinDate(t));
    const open = db.prepare(`SELECT p.* FROM promises p WHERE ${OPEN_SQL} AND p.task_id IS NULL AND p.direction != 'other'`).all();
    const counts = { tasks: 0, chases: 0, retired: 0 };
    const errors = [];
    for (const p of open) {
      const chaseTime = chaseAt(p);
      try {
        if (p.looks_done_source_id) continue;
        if (!p.is_request && t >= chaseTime + CHASE_DAYS * DAY) {
          db.prepare("UPDATE promises SET state = 'stale', closed_at = ?, closed_by = 'time' WHERE atom_id = ?").run(t, p.atom_id);
          counts.retired += 1;
        } else if (p.certainty === 'clear' && !supported(p)) {
          db.prepare("UPDATE promises SET certainty = 'unsure' WHERE atom_id = ?").run(p.atom_id);
        } else if (p.certainty === 'clear' && p.direction === 'mine' && p.said_at >= t - FRESH_DAYS * DAY && (p.looked_back_at || t >= p.said_at + DAY)) {
          makeTask(p.atom_id, t);
          counts.tasks += 1;
        } else if (p.certainty === 'clear' && p.direction === 'owed_to_me' && t >= chaseTime && (p.final_checked_at || t >= chaseTime + DAY)) {
          makeTask(p.atom_id, t);
          counts.chases += 1;
        }
      } catch (err) {
        errors.push(err.message);
      }
    }
    if (errors.length) throw new Error(`${errors.length} promise(s) couldn't become tasks. ${errors[0]}`);
    return counts;
  });
}

function evidenceMany(atomIds) {
  const map = new Map();
  if (!atomIds.length) return map;
  const marks = atomIds.map(() => '?').join(',');
  for (const r of crm().prepare(`
    SELECT x.atom_id, s.id AS source_id, s.title AS source_title, s.kind AS source_kind,
           s.direction AS source_direction, s.origin AS source_origin, x.quote, x.quote_verified
      FROM atom_sources x JOIN sources s ON s.id = x.source_id JOIN atoms a ON a.id=x.atom_id AND a.space=s.space
     WHERE x.atom_id IN (${marks})
     ORDER BY x.atom_id, x.quote_verified DESC, s.occurred_at, s.id
  `).all(...atomIds)) {
    if (!map.has(r.atom_id)) {
      const { atom_id: _, ...ev } = r;
      map.set(r.atom_id, ev);
    }
  }
  return map;
}

function decorateMany(rows) {
  if (!rows.length) return [];
  const db = crm();
  const atomIds = rows.map(p => p.atom_id);
  const taskIds = [...new Set(rows.map(p => p.task_id).filter(Boolean))];
  const evMap = evidenceMany(atomIds);
  const helpMap = require('./task-help').briefMany(taskIds);

  const taskJobByTask = new Map();
  if (taskIds.length) {
    const tRows = db.prepare(`SELECT id, job_id FROM tasks WHERE id IN (${taskIds.map(() => '?').join(',')}) AND status = 'needsAction' AND job_id IS NOT NULL`).all(...taskIds);
    const jobMap = require('./task-jobs').briefMany(tRows.map(r => r.job_id));
    for (const r of tRows) {
      const jb = jobMap.get(r.job_id);
      if (jb) taskJobByTask.set(r.id, jb);
    }
  }

  // Resolve who -> person_id using preloaded source participants & projects.
  const whoRows = rows.filter(p => p.who);
  const sourcesByAtom = new Map();
  const projectsByAtom = new Map();
  const peopleBySource = new Map();
  if (whoRows.length) {
    const wIds = whoRows.map(p => p.atom_id);
    const wMarks = wIds.map(() => '?').join(',');
    const srcIds = new Set();
    for (const r of db.prepare(`SELECT atom_id, source_id FROM atom_sources WHERE atom_id IN (${wMarks})`).all(...wIds)) {
      let list = sourcesByAtom.get(r.atom_id);
      if (!list) { list = []; sourcesByAtom.set(r.atom_id, list); }
      list.push(r.source_id);
      srcIds.add(r.source_id);
    }
    for (const r of db.prepare(`SELECT atom_id, project_id FROM atom_projects WHERE atom_id IN (${wMarks})`).all(...wIds)) {
      let list = projectsByAtom.get(r.atom_id);
      if (!list) { list = []; projectsByAtom.set(r.atom_id, list); }
      list.push(r.project_id);
    }
    if (srcIds.size) {
      const sArr = [...srcIds];
      for (const r of db.prepare(`
        SELECT DISTINCT a.source_id, i.person_id
          FROM source_addresses a
          JOIN identifiers i ON i.kind = a.kind AND i.value = a.value AND i.status = 'linked'
         WHERE a.source_id IN (${sArr.map(() => '?').join(',')}) AND i.person_id IS NOT NULL
      `).all(...sArr)) {
        let list = peopleBySource.get(r.source_id);
        if (!list) { list = []; peopleBySource.set(r.source_id, list); }
        list.push(r.person_id);
      }
    }
  }

  const resolvedPerson = new Map();
  const personIds = new Set();
  for (const p of whoRows) {
    const sIds = sourcesByAtom.get(p.atom_id) || [];
    const participantIds = [...new Set(sIds.flatMap(id => peopleBySource.get(id) || []))];
    const projectIds = projectsByAtom.get(p.atom_id) || [];
    const r = identity.resolveName(p.space, p.who, { participantIds, projectIds, sourceIds: sIds });
    if (r.status === 'resolved') {
      resolvedPerson.set(p.atom_id, r.personId);
      personIds.add(r.personId);
    }
  }
  const personNames = personIds.size
    ? new Map(db.prepare(`SELECT id, name FROM people WHERE id IN (${[...personIds].map(() => '?').join(',')})`).all(...personIds).map(r => [r.id, r.name]))
    : new Map();

  const at = now();
  const todayDate = dublinDate(at);
  return rows.map(p => {
    const person = resolvedPerson.get(p.atom_id) || null;
    const ev = evMap.get(p.atom_id) || {};
    return {
      ...citations.visible(p), ...ev,
      help: p.task_id ? (helpMap.get(p.task_id) || null) : null,
      job: p.task_id ? (taskJobByTask.get(p.task_id) || null) : null,
      quote: ev.quote_verified ? ev.quote : '',
      person_id: person,
      person_name: person ? (personNames.get(person) || null) : null,
      days: Math.max(0, Math.floor((at - p.said_at) / DAY)),
      overdue: !!p.due && p.due < todayDate,
      due_label: p.due ? planner.shortDateFromDay(p.due) : '',
      chase_on: planner.shortDate(chaseAt(p)),
    };
  });
}

function ledger(space) {
  const rows = decorateMany(crm().prepare(`
    SELECT p.* FROM promises p WHERE p.space = ? AND p.direction != 'other' AND ${OPEN_SQL}
     ORDER BY p.due IS NULL, p.due, p.said_at
  `).all(space));
  review.inspect(space, rows);
  return { mine: rows.filter(p => p.direction === 'mine'), owed: rows.filter(p => p.direction === 'owed_to_me') };
}

function untaskedMine(space, { excludeBy = '', limit = 30 } = {}) {
  const rows = crm().prepare(`
    SELECT p.atom_id, p.space, p.who, p.action, p.due, p.certainty, p.said_at, p.not_done_sources, a.statement
      FROM promises p JOIN atoms a ON a.id = p.atom_id
     WHERE p.space = ? AND p.direction = 'mine' AND p.task_id IS NULL AND p.is_request = 0 AND ${OPEN_SQL}
     ORDER BY p.said_at DESC LIMIT ?
  `).all(space, limit * 2);
  const kept = excludeBy ? rows.filter(r => !rejected(r).has(excludeBy)).slice(0, limit) : rows.slice(0, limit);
  const evMap = evidenceMany(kept.map(r => r.atom_id));
  return kept.map(r => ({ ...r, ...(evMap.get(r.atom_id) || {}) }));
}

// Dismiss untasked 'mine' promises that a job or task already covers. Respects
// Douglas reopening one (recorded in not_done_sources under 'job:<id>' / 'task:<id>').
function coverMany(atomIds, by, space, t = now()) {
  const list = [...new Set((Array.isArray(atomIds) ? atomIds : []).filter(Boolean))];
  if (!list.length || !by) return 0;
  const db = crm();
  const upd = db.prepare(`UPDATE promises SET state = 'dismissed', closed_at = ?, closed_by = ?, looks_done_source_id = NULL, looks_done_quote = '', looks_done_parts = NULL
    WHERE atom_id = ? AND space = ? AND direction = 'mine' AND state = 'open' AND task_id IS NULL AND is_request = 0`);
  let count = 0;
  for (const atomId of list) {
    const p = get(atomId);
    if (!p || p.space !== space || p.direction !== 'mine' || p.state !== 'open' || p.task_id || p.is_request) continue;
    if (rejected(p).has(by)) continue;
    count += upd.run(t, by, atomId, space).changes;
  }
  return count;
}

function closed(space, limit = 50) {
  const db = crm();
  const rows = db.prepare(`
    SELECT p.*, t.status AS task_status FROM promises p LEFT JOIN tasks t ON t.id = p.task_id
     WHERE p.space = ? AND p.direction != 'other' AND p.state != 'untracked' AND NOT (${OPEN_SQL})
     ORDER BY COALESCE(p.closed_at, p.said_at) DESC LIMIT ?
  `).all(space, limit);
  const evMap = evidenceMany(rows.map(p => p.atom_id));
  const words = { kept: 'Done', dismissed: 'Taken off the list', stale: 'Retired after two weeks with no task' };
  const jobTitle = db.prepare('SELECT title FROM task_jobs WHERE id = ?');
  const taskTitle = db.prepare('SELECT title FROM tasks WHERE id = ?');
  return rows.map(p => {
    const byTask = p.state === 'open';
    const by = String(p.closed_by || '');
    const closing = by.startsWith('source:') ? by.slice(7) : null;
    const byJobId = by.startsWith('job:') ? by.slice(4) : null;
    const byTaskId = by.startsWith('task:') ? by.slice(5) : null;
    let why = words[p.state];
    if (byTask) why = p.task_status === 'completed' ? 'Task ticked off' : 'Task deleted';
    else if (closing) why = 'An email showed it was done';
    else if (byJobId) { const j = jobTitle.get(byJobId); why = j ? `Covered by job: ${j.title}` : 'Covered by a job'; }
    else if (byTaskId) { const tk = taskTitle.get(byTaskId); why = tk ? `Covered by task: ${tk.title}` : 'Covered by a task'; }
    return { ...p, ...(evMap.get(p.atom_id) || {}),
      why,
      closing_source_id: closing,
      reopenable: !byTask && p.task_status !== 'deleted' };
  });
}

// ── Has it already been done? ──────────────────────────────────────────────
// New mail is checked as it is read. These checks cover what that can't: mail
// read before the promise was recorded (once per promise), and everything from
// that person just before a chase. If the checks can't run, a chase still goes
// out a day late: a needless chase is better than a forgotten promise.

function normTitle(s) {
  return squash(String(s || '').replace(/^\s*((re|fw|fwd|aw)\s*:\s*)+/i, ''));
}

function checkEmails(p) {
  const db = crm();
  const own = db.prepare('SELECT s.* FROM atom_sources x JOIN sources s ON s.id = x.source_id WHERE x.atom_id = ?').all(p.atom_id);
  const ownIds = new Set(own.map(s => s.id));
  const skip = rejected(p);
  const addresses = new Set();
  const addressesOf = db.prepare('SELECT value FROM source_addresses WHERE source_id = ?');
  for (const s of own) for (const a of addressesOf.all(s.id)) if (!identity.isSelf(a.value)) addresses.add(a.value);
  const person = personFor(p);
  if (person) for (const i of db.prepare("SELECT value FROM identifiers WHERE person_id = ? AND status = 'linked'").all(person)) addresses.add(i.value);
  const threads = new Set(own.map(s => normTitle(s.title)).filter(Boolean));
  const { isGmailOrigin } = require('./gmail');
  const refs = new Set(own.filter(s => isGmailOrigin(s.origin)).map(s => `${s.origin}|${s.raw_ref}`).filter(r => !r.endsWith('|')));
  const since = p.said_at - CHECK_LOOKBEHIND_DAYS * DAY;
  // Held mail stays unread until Douglas decides who sent it.
  // Select lightweight metadata first; load full text only for the <= CHECK_MAX_EMAILS matches.
  const rows = db.prepare(`
    SELECT id, origin, raw_ref, title FROM sources
     WHERE space = ? AND occurred_at >= ? AND kind != 'task' AND readable = 1
       AND atomise_status NOT IN ('held','ignored','skipped')
     ORDER BY occurred_at DESC
  `).all(p.space, since);
  const matchedIds = [];
  for (const s of rows) {
    if (ownIds.has(s.id) || skip.has(s.id)) continue;
    const related = refs.has(`${s.origin}|${s.raw_ref}`) || threads.has(normTitle(s.title))
      || (addresses.size > 0 && addressesOf.all(s.id).some(a => addresses.has(a.value)));
    if (related) matchedIds.push(s.id);
    if (matchedIds.length >= CHECK_MAX_EMAILS) break;
  }
  if (!matchedIds.length) return [];
  const byId = new Map(db.prepare(`SELECT * FROM sources WHERE id IN (${matchedIds.map(() => '?').join(',')})`).all(...matchedIds).map(r => [r.id, r]));
  return matchedIds.map(id => byId.get(id)).filter(Boolean);
}

function checkDue(t = now()) {
  return crm().prepare(`SELECT p.* FROM promises p WHERE p.direction != 'other' AND ${OPEN_SQL} AND p.looks_done_source_id IS NULL ORDER BY p.said_at`).all()
    .map(p => ({ p, final: p.direction === 'owed_to_me' && p.certainty === 'clear' && !p.task_id && !p.final_checked_at && t >= chaseAt(p) - FINAL_CHECK_HOURS * 3600 }))
    .filter(({ p, final }) => final || !p.looked_back_at);
}

function markChecked(p, final) {
  crm().prepare('UPDATE promises SET looked_back_at = COALESCE(looked_back_at, ?), final_checked_at = CASE WHEN ? THEN ? ELSE final_checked_at END WHERE atom_id = ?')
    .run(now(), final ? 1 : 0, now(), p.atom_id);
}

// No related mail means nothing to ask, and nothing to spend allowance on.
function settleWithNoMail() {
  const due = checkDue();
  if (!due.length) return [];
  const withMail = [];
  const toMark = [];
  for (const item of due) {
    const emails = checkEmails(item.p);
    if (!emails.length) toMark.push(item);
    else withMail.push({ ...item, emails });
  }
  if (toMark.length) {
    crm().transaction(() => {
      for (const { p, final } of toMark) markChecked(p, final);
    })();
  }
  return withMail;
}

function checking() {
  return !!require('./db').setting('promise_check_job');
}

function enqueueCheck(jobs) {
  if (checking()) return false;
  const due = settleWithNoMail().sort((a, b) => Number(b.final) - Number(a.final))[0];
  if (!due) return false;
  const { p, final, emails } = due;
  const atom = crm().prepare('SELECT statement FROM atoms WHERE id = ?').get(p.atom_id);
  const addressesOf = crm().prepare("SELECT value FROM source_addresses WHERE source_id = ? AND role = 'from'");
  const lines = [
    `Promise, said ${dublinDate(p.said_at)}: ${atom.statement}`,
    `What will be done: ${p.action}`,
    p.due ? `Due: ${p.due}` : '',
    '',
    ...emails.flatMap(s => [
      `--- EMAIL id=${s.id} date=${dublinDate(s.occurred_at)} from=${addressesOf.get(s.id)?.value || 'unknown'} ${s.direction === 'out' ? '(sent by Douglas)' : ''}`,
      `Subject: ${s.title}`, String(actionText(s)).slice(0, CHECK_EMAIL_CHARS), '',
    ]),
  ].filter(l => l !== null);
  const atoms = require('./atoms');
  const runner = require('../feature-runners').resolveFeatureRunner(atoms.FEATURE);
  const res = jobs.enqueue({
    feature: atoms.FEATURE,
    dedupeKey: `crm:promise-check:${p.atom_id}:${final ? 'final' : 'back'}:${p.check_attempts}`,
    payload: { systemPrompt: p.space === 'personal' ? CHECK_PROMPT + '\n' + decisions.completionCheck + ' Return not_done for partial progress.' : CHECK_PROMPT,
      userPrompt: lines.join('\n'), runner: runner.runner, model: runner.model, effort: runner.effort, meta: { promise: p.atom_id } },
    mode: 'raw_output',
  });
  require('./db').setSetting('promise_check_job', JSON.stringify({ jobId: res.jobId, atomId: p.atom_id, final, emailIds: emails.map(s => s.id) }));
  return true;
}

function applyCheck(p, reply, emailIds, final) {
  const atoms = require('./atoms');
  const source = emailIds.includes(reply.source_id) && !rejected(p).has(reply.source_id)
    ? crm().prepare("SELECT * FROM sources WHERE id=? AND space=? AND readable AND atomise_status NOT IN ('held','ignored','skipped')").get(reply.source_id,p.space) : null;
  const shown = source ? String(actionText(source)).slice(0, CHECK_EMAIL_CHARS) : '';
  const proven = source && !courtesyOnly(reply.quote) && atoms.quoteVerified(reply.quote, shown);
  const bound = proven ? bind(reply.quote, p.action, source.title, p.who) : 'unrelated';
  crm().transaction(() => {
    markChecked(p, final);
    if (bound === 'unrelated') return;
    if (reply.verdict === 'done' && bound === 'supported') close(p.atom_id, 'kept', `source:${source.id}`, { decision: 'check', quote: reply.quote });
    else if (reply.verdict === 'done' || reply.verdict === 'looks_done') markLooksDone(p.atom_id, source.id, reply.quote);
  })();
  return reply.verdict;
}

function collectCheck(jobs, parse) {
  const { setting } = require('./db');
  const db = crm();
  const raw = setting('promise_check_job');
  if (!raw) return null;
  const { jobId, atomId, final, emailIds } = JSON.parse(raw);
  const job = jobs.getJob(jobId);
  if (job && !['completed', 'failed'].includes(job.status)) return null;
  db.prepare("DELETE FROM settings WHERE key = 'promise_check_job'").run();
  const p = db.prepare(`SELECT p.* FROM promises p WHERE p.atom_id=? AND p.looks_done_source_id IS NULL AND ${OPEN_SQL}`).get(atomId);
  if (!job || !p) return null;
  // A busy lane earns one strike and a tick's rest. An unusable reply is the
  // check's own fault, so it uses up the allowance three times as fast.
  const strike = (n, error) => {
    const attempts = p.check_attempts + n;
    db.prepare('UPDATE promises SET check_attempts = ? WHERE atom_id = ?').run(attempts, atomId);
    if (attempts >= CHECK_MAX_STRIKES) {
      markChecked(p, final);
      db.prepare('UPDATE promises SET check_failed = 1 WHERE atom_id = ?').run(atomId);
    }
    return { error };
  };
  if (job.status === 'failed') {
    const transient = require('./atoms').transientError(job.error);
    return { ...strike(transient ? 1 : 4, job.error), retrying: transient };
  }
  try {
    const reply = parse(job.result?.output);
    if (!['done', 'looks_done', 'not_done'].includes(reply.verdict)) throw new Error('no verdict');
    return { verdict: applyCheck(p, reply, emailIds, final) };
  } catch (err) {
    return strike(4, err.message);
  }
}

// Once: the first look-backs ran on wording that missed John Reilly's
// confirmation and accepted a forward to Douglas as delivery to John.
function recheckOnce() {
  const { setting, setSetting } = require('./db');
  if (setting('promise_recheck_1')) return 0;
  const n = crm().prepare("UPDATE promises SET looked_back_at = NULL, looks_done_source_id = NULL, looks_done_quote = '', looks_done_parts = NULL, check_attempts = 0, check_failed = 0 WHERE state = 'open' AND direction != 'other'").run().changes;
  setSetting('promise_recheck_1', String(now()));
  return n;
}

function checkFailed(space) {
  return crm().prepare(`SELECT COUNT(*) AS n FROM promises p WHERE p.space = ? AND p.check_failed = 1 AND ${OPEN_SQL}`).get(space).n;
}

// ── Sorting promises that have no ledger entry yet ─────────────────────────
// Covers everything read before the ledger existed, and any reply that left
// the promise details out. One batch at a time, in the same queue as reading.

function unsorted(limit = CLASSIFY_BATCH, space = null) {
  return crm().prepare(`
    SELECT a.* FROM atoms a LEFT JOIN promises p ON p.atom_id = a.id
     WHERE a.kind = 'promise' AND a.status = 'active' AND p.atom_id IS NULL ${space ? 'AND a.space = ?' : ''}
     ORDER BY a.said_at DESC LIMIT ?
  `).all(...(space ? [space, limit] : [limit]));
}

function classifying() {
  return !!require('./db').setting('promise_classify_job');
}

function classifyFails() {
  return Number(require('./db').setting('promise_classify_fails') || 0);
}

function classifyStuck(space) {
  return classifyFails() >= CLASSIFY_MAX_FAILS ? unsorted(1000, space).length : 0;
}

function primarySource(atomId) {
  return crm().prepare(`
    SELECT s.*, x.quote, x.quote_verified FROM atom_sources x JOIN sources s ON s.id = x.source_id
     JOIN atoms a ON a.id=x.atom_id AND a.space=s.space WHERE x.atom_id = ? ORDER BY x.quote_verified DESC, s.occurred_at LIMIT 1
  `).get(atomId) || null;
}

function enqueueClassify(jobs) {
  const { setSetting } = require('./db');
  if (classifying() || classifyFails() >= CLASSIFY_MAX_FAILS) return false;
  const db = crm();
  const batch = [];
  for (const a of unsorted(CLASSIFY_BATCH * 3)) {
    if (batch.length && a.space !== batch[0].a.space) continue;
    const s = primarySource(a.id);
    // A task's own text is already tracked as a task, so needs no opinion.
    if (!s || s.kind === 'task') {
      db.prepare("UPDATE atoms SET kind = 'fact', updated_at = ? WHERE id = ?").run(now(), a.id);
      continue;
    }
    if (batch.length < CLASSIFY_BATCH) batch.push({ a, s });
  }
  if (!batch.length) return false;
  const lines = batch.map(({ a, s }) => JSON.stringify({
    id: a.id, statement: a.statement, quote: s.quote, source_title: s.title, source_date: dublinDate(a.said_at),
    source: review.sourceLabel(s),
  }));
  const { resolveFeatureRunner } = require('../feature-runners');
  const runner = resolveFeatureRunner(require('./atoms').FEATURE);
  const res = jobs.enqueue({
    feature: require('./atoms').FEATURE,
    dedupeKey: `crm:promises:${batch[0].a.id}:${classifyFails()}`,
    payload: { systemPrompt: CLASSIFY_PROMPT, userPrompt: lines.join('\n'), runner: runner.runner, model: runner.model, effort: runner.effort, meta: { batch: batch.length } },
    mode: 'raw_output',
  });
  setSetting('promise_classify_job', JSON.stringify({ jobId: res.jobId, ids: batch.map(b => b.a.id) }));
  return true;
}

function applyClassified(ids, replies) {
  const db = crm();
  const byId = new Map(replies.filter(r => r && r.id).map(r => [r.id, r]));
  const { quoteVerified } = require('./atoms');
  let sorted = 0;
  db.transaction(() => {
    for (const id of ids) {
      const r = byId.get(id);
      if (!r) continue;
      const s = primarySource(id);
      if (r.not_a_promise || !s) {
        db.prepare("UPDATE atoms SET kind = 'fact', updated_at = ? WHERE id = ?").run(now(), id);
      } else {
        const done = register(id, r, s, { verified: !!s.quote_verified && quoteVerified(s.quote, actionText(s)), quote: s.quote });
        if (!done) continue;
      }
      sorted += 1;
    }
  })();
  return sorted;
}

function collectClassified(jobs, parse) {
  const { setting, setSetting } = require('./db');
  const db = crm();
  const raw = setting('promise_classify_job');
  if (!raw) return null;
  const { jobId, ids } = JSON.parse(raw);
  const job = jobs.getJob(jobId);
  const finish = () => db.prepare("DELETE FROM settings WHERE key = 'promise_classify_job'").run();
  if (!job) { finish(); return null; }
  if (job.status === 'completed') {
    finish();
    try {
      const reply = parse(job.result?.output);
      const sorted = applyClassified(ids, Array.isArray(reply.promises) ? reply.promises : []);
      setSetting('promise_classify_fails', sorted ? 0 : classifyFails() + 1);
      return { sorted };
    } catch (err) {
      setSetting('promise_classify_fails', classifyFails() + 1);
      return { error: err.message };
    }
  }
  if (job.status === 'failed') {
    finish();
    // The lane being busy says nothing about the batch; ask again next tick.
    if (!require('./atoms').transientError(job.error)) {
      setSetting('promise_classify_fails', classifyFails() + 1);
    }
    return { error: job.error };
  }
  return null;
}

module.exports = {
  get, register, confirmRequest, supersede, openForPacket, openAtomIds, dueToday, looksDoneList, applyFulfilled, close, reopen, makeTask, run, ledger, closed, chaseAt, untaskedMine, coverMany,
  recheckOnce, notDone, decideEvidence, checking, enqueueCheck, collectCheck, checkFailed, checkEmails, settleWithNoMail,
  classifying, classifyStuck, enqueueClassify, collectClassified, applyClassified, unsorted, CLASSIFY_PROMPT,
};
