'use strict';

// "Your turn": the decisions only Douglas can make, across both spaces, as one
// queue that can reach zero (agreed 10 Dec 2026). A refresh every two minutes
// keeps a snapshot of the queue; an item that leaves it is logged as cleared,
// which drives the weekly score. One reminder a working day goes to the work inbox
// carrying counts only: no titles, names or spaces ever leave in it.

const { crm, now, setting, setSetting } = require('./db');
const planner = require('./planner');
const workdays = require('./workdays');

const SCHEMA = `
  -- What is waiting on Douglas right now. A disposable snapshot, rebuilt each refresh.
  CREATE TABLE IF NOT EXISTS turn_items (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    space TEXT,
    ref TEXT NOT NULL DEFAULT '',
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );
  -- Each item that left the queue, and when: the record the score is counted from.
  CREATE TABLE IF NOT EXISTS turn_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    space TEXT,
    ref TEXT NOT NULL DEFAULT '',
    day TEXT NOT NULL,
    cleared_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_turn_log_day ON turn_log(day);
  -- A Dublin day Douglas looked at the queue, and when it reached zero.
  CREATE TABLE IF NOT EXISTS turn_days (
    day TEXT PRIMARY KEY,
    opened_at INTEGER,
    cleared_at INTEGER
  );
`;

const TARGET_DEFAULT = 4;
// Rough seconds per card, for "about N min": a one-tap answer, a screen to open, a recording to name.
const EFFORT = { tap: 20, open: 90, recording: 180 };
const NAME = { work: 'Work', personal: 'Personal' };
const ORDER = ['rec', 'done', 'taskmail', 'fu', 'late', 'who', 'wa', 'boox', 'house', 'money'];
const NUDGE = { from: 10 * 60, anyway: 15 * 60, until: 17 * 60 };
const REMINDER_SUBJECT = /\b\d+ to clear\b.*\babout \d+ min\b/i;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const post = (label, action, fields = {}, primary = false) => ({ label, action, fields, primary });
const open = (label, href, primary = true) => ({ label, href, primary });

// ---------- The queue ----------

function recordings() {
  return crm().prepare("SELECT id, title, origin, occurred_at, received_at FROM krisp_intake WHERE status = 'pending' ORDER BY COALESCE(occurred_at, received_at)").all()
    .map(r => ({ key: `rec:${r.id}`, kind: 'rec', space: null, ref: r.id, effort: EFFORT.recording, at: r.occurred_at || r.received_at,
      label: 'Recording to release', title: r.title || 'Untitled recording', detail: 'Name who spoke and choose Work or Personal.',
      actions: [open('Name the speakers', `/crm/work/meetings#m-${r.id}`)] }));
}

function looksDone() {
  return require('./promises').looksDoneList().map(p => {
    const url = `/crm/${p.space}/promises/${p.atom_id}`;
    const fields = { sourceId: p.looks_done_source_id };
    const other = p.who || 'someone';
    const label = p.is_request ? `Did ${other} answer your request?` : p.direction === 'mine' ? 'Have you done this?' : `Has ${other} done this?`;
    const original = p.original && { quote: p.original.quote, href: `/crm/${p.space}/sources/${p.original.source_id}` };
    return { key: `done:${p.atom_id}`, kind: 'done', space: p.space, ref: p.atom_id, effort: EFFORT.tap, at: p.said_at,
      label, title: p.action, original, quote: p.looks_done_quote, citations:p.citations, link: p.citations ? null : { label: 'Read the evidence', href: `/crm/${p.space}/sources/${p.looks_done_source_id}` },
      evidenceLabel: p.author === 'out' ? 'You wrote' : p.author === 'in' ? 'Incoming message' : 'Possible evidence',
      detail: p.task_id ? 'Confirming also completes the linked task.' : '',
      actions: [post(p.is_request ? 'Yes, answered' : "Yes, it's done", `${url}/confirm`, fields, true), post('Keep open', `${url}/notdone`, fields)] };
  });
}

function taskMail() {
  return crm().prepare(`
    SELECT e.task_id, e.source_id, e.quote, t.title, t.space, t.revision, s.title AS source_title, e.checked_at
      FROM task_email_evidence e JOIN tasks t ON t.id = e.task_id JOIN sources s ON s.id = e.source_id
     WHERE t.status = 'needsAction' AND e.verdict = 'likely' ORDER BY e.checked_at`).all()
    .map(r => ({ key: `taskmail:${r.task_id}:${r.source_id}`, kind: 'taskmail', space: r.space, ref: r.task_id, effort: EFFORT.tap, at: r.checked_at,
      label: 'Task that looks finished', title: r.title, quote: r.quote, link: { label: r.source_title || 'Read the email', href: `/crm/${r.space}/sources/${r.source_id}` },
      actions: [post('Tick it off', `/crm/${r.space}/tasks/${r.task_id}/complete`, { revision: r.revision }, true),
        post('Still open', `/crm/${r.space}/tasks/${r.task_id}/reject-email`, { source: r.source_id })] }));
}

function followups() {
  const out = [];
  for (const space of ['work', 'personal']) {
    for (const f of require('./task-followups').suggested(space, { withPerson: false })) {
      const owed = f.direction === 'owed_to_me';
      out.push({ key: `fu:${f.id}`, kind: 'fu', space, ref: f.id, effort: EFFORT.tap, at: f.completed_at,
        label: owed ? 'Follow-up: owed to you' : 'Follow-up: your next move', title: owed ? `${f.who || 'Someone'} will ${f.action}` : f.action,
        detail: `After “${f.task_title}”.${f.chaseNote ? ` ${f.chaseNote}.` : ''}`,
        actions: [post(owed ? 'Add to Owed to you' : 'Add to You owe', `/crm/${space}/followups/${f.id}/accept`, f.due ? { due: f.due } : {}, true),
          post('Not needed', `/crm/${space}/followups/${f.id}/dismiss`)] });
    }
  }
  return out;
}

function lateSteps(t) {
  const today = planner.local(t).date;
  return crm().prepare("SELECT id, space, title, due, revision FROM tasks WHERE status = 'needsAction' AND due IS NOT NULL AND due < ? ORDER BY due, created_at").all(today)
    .map(task => {
      const f = d => ({ task: task.id, revision: task.revision, do: d });
      const action = `/crm/${task.space}/tasks/review`;
      return { key: `late:${task.id}`, kind: 'late', space: task.space, ref: task.id, effort: EFFORT.tap, at: planner.epoch(task.due),
        label: 'Late step', title: task.title, detail: `Was due ${require('./task-review').label(task.due)}. Pick a new day, or finish or drop it.`,
        link: { label: 'Open the task', href: `/crm/${task.space}/tasks/${task.id}` },
        actions: [post('Today', action, f('today'), true), post('Tomorrow', action, f('tomorrow')), post('Next week', action, f('nextweek')),
          post('Done', action, f('done')), post('Drop', action, f('drop'))] };
    });
}

function whoIsThis() {
  const review = require('./review');
  const openList = review.openItems();
  const counts = review.evidenceCounts(openList);
  return openList.map(it => {
    const p = it.payload || {};
    const base = { key: `who:${it.id}`, kind: 'who', space: it.space || null, ref: it.id, at: it.created_at };
    const later = post('Later', `/crm/review/${it.id}`, { action: 'later' });
    const look = open('Decide', `/crm/review?item=${encodeURIComponent(it.id)}`);
    if (it.kind === 'person') {
      const held = counts.get(`${p.kind}:${p.value}`) || 0;
      return { ...base, effort: EFFORT.open, label: 'Who is this?', title: p.name || p.value, detail: `${p.value || ''}${held ? ` · ${plural(held, 'message')} waiting on this` : ''}`,
        actions: [look, post('Vendor', `/crm/review/${it.id}`, { action: 'vendor' }), post('Nobody I know', `/crm/review/${it.id}`, { action: 'ignore' }), later] };
    }
    if (it.kind === 'mention') return { ...base, effort: EFFORT.open, label: 'Which person is meant?', title: `“${p.name}” in a fact`, actions: [look, later] };
    return { ...base, effort: EFFORT.open, label: 'New project?', title: p.name, detail: `${plural((p.atomIds || []).length, 'fact')} would go in it.`,
      actions: [look, post('Not a project', `/crm/review/${it.id}`, { action: 'ignore' }), later] };
  });
}

function whatsappChats() {
  return require('./whatsapp').list().waiting.map(c => {
    const url = `/crm/whatsapp/chats/${encodeURIComponent(c.chat_id)}`;
    return { key: `wa:${c.chat_id}`, kind: 'wa', space: null, ref: c.chat_id, effort: EFFORT.tap, at: c.last_seen,
      label: 'WhatsApp chat to approve', title: c.is_self ? 'Your own chat' : (c.name || c.peer_phone || 'A chat'), detail: `${plural(c.stored || 0, 'message')} so far. Keep it, and where?`,
      actions: [post('Keep in Work', url, { action: 'approve', space: 'work' }), post('Keep in Personal', url, { action: 'approve', space: 'personal' }), post('Ignore', url, { action: 'ignore' })] };
  });
}

function booxPages() {
  return require('./boox').reviewPages('work').map(r => ({
    key: `boox:${r.id}`,
    kind: 'boox',
    space: 'work',
    ref: r.id,
    effort: EFFORT.open,
    at: r.occurred_at,
    label: 'BOOX handwriting to check',
    title: `${r.notebook_name} · Page ${r.page_no}`,
    detail: r.uncertainty || 'Some words were unclear in the transcription.',
    actions: [open('Review handwriting', `/crm/work/boox#review-${r.id}`)],
  }));
}

function houseMail() {
  const n = require('./house').pendingReviewCount();
  if (!n) return [];
  return [{ key: 'house:mail', kind: 'house', space: 'personal', ref: '', effort: EFFORT.open, label: 'House hunting', title: `${plural(n, 'email update')} to confirm`,
    detail: 'Confirm or dismiss the suggested updates in Mail review.', actions: [open(n === 1 ? 'Review update' : 'Review updates', '/house/mail?from=turn#house-review')] }];
}

function moneyLines() {
  const n = crm().prepare("SELECT COUNT(*) AS n FROM money_transactions WHERE status = 'new'").get().n;
  if (!n) return [];
  return [{ key: 'money:check', kind: 'money', space: 'personal', ref: '', effort: EFFORT.open, label: 'Money', title: `${plural(n, 'bank line')} to check`,
    detail: 'Check the amounts and categories against your upload.', actions: [open('Check them', '/money')] }];
}

const KINDS = { rec: recordings, done: looksDone, taskmail: taskMail, fu: followups, late: lateSteps, who: whoIsThis, wa: whatsappChats, boox: booxPages, house: houseMail, money: moneyLines };

// Every kind is read on its own, so one broken module shows as an error and
// never hides the rest, and never makes its items look cleared.
function items(t = now()) {
  const list = [], errors = [];
  for (const kind of ORDER) {
    try { list.push(...KINDS[kind](t)); } catch (err) { errors.push({ kind, error: String(err.message || err).slice(0, 200) }); }
  }
  return { items: list, errors };
}

const minutes = list => Math.max(1, Math.round(list.reduce((s, i) => s + i.effort, 0) / 60));

// ---------- Score ----------

const dayOf = t => planner.local(t).date;
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function weekStart(date) {
  const wd = planner.local(planner.epoch(date, 12 * 60)).weekday;
  return planner.addDays(date, -WEEKDAYS.indexOf(wd));
}

function target() {
  const n = Number(setting('turn_target'));
  return Number.isInteger(n) && n >= 1 && n <= 7 ? n : TARGET_DEFAULT;
}

function setTarget(n) {
  const v = Number(n);
  if (!Number.isInteger(v) || v < 1 || v > 7) throw new Error('Choose between 1 and 7 days');
  setSetting('turn_target', String(v));
  return v;
}

function score(t = now()) {
  const db = crm();
  const today = dayOf(t);
  const mon = weekStart(today);
  const goal = target();
  const days = db.prepare('SELECT day FROM turn_days WHERE cleared_at IS NOT NULL').all().map(r => r.day);
  const daySet = new Set(days);
  const daysByWeek = {};
  for (const d of days) { const w = weekStart(d); daysByWeek[w] = (daysByWeek[w] || 0) + 1; }
  const clearsByWeek = {};
  for (const r of db.prepare('SELECT day, COUNT(*) AS n FROM turn_log GROUP BY day').all()) {
    const w = weekStart(r.day); clearsByWeek[w] = (clearsByWeek[w] || 0) + r.n;
  }
  const first = Object.keys({ ...daysByWeek, ...clearsByWeek }).sort()[0] || mon;
  let run = 0;
  for (let w = planner.addDays(mon, -7); w >= first; w = planner.addDays(w, -7)) {
    if ((daysByWeek[w] || 0) >= goal) run += 1; else break;
  }
  const thisWeek = daysByWeek[mon] || 0;
  if (thisWeek >= goal) run += 1;
  return {
    target: goal,
    days: thisWeek,
    clearedToday: daySet.has(today),
    cleared: clearsByWeek[mon] || 0,
    best: Math.max(0, ...Object.entries(clearsByWeek).filter(([w]) => w < mon).map(([, n]) => n)),
    weeksOnTarget: run,
    weekDays: WEEKDAYS.map((name, i) => { const d = planner.addDays(mon, i); return { name, day: d, cleared: daySet.has(d), today: d === today, future: d > today }; }),
  };
}

function bar(s) {
  return `${'▮'.repeat(Math.min(s.days, s.target))}${'▯'.repeat(Math.max(0, s.target - s.days))}${s.days > s.target ? ` +${s.days - s.target}` : ''}`;
}

// What Douglas's answers led to, from the records they changed. Counts only.
function caused(from, to = now()) {
  const db = crm();
  const rows = db.prepare('SELECT * FROM turn_log WHERE cleared_at >= ? AND cleared_at < ?').all(from, to);
  const n = { recordings: 0, facts: 0, people: 0, released: 0, promises: 0, tasksDone: 0, redated: 0, followups: 0, chats: 0 };
  const atomsOf = ids => ids.length ? db.prepare(`SELECT COALESCE(SUM(atom_count), 0) AS n FROM sources WHERE id IN (${ids.map(() => '?').join(',')})`).get(...ids).n : 0;
  const getRec = db.prepare('SELECT status, source_ids FROM krisp_intake WHERE id = ?');
  const getWho = db.prepare('SELECT payload, decision, decided_at FROM review_items WHERE id = ?');
  const getReleased = db.prepare(`SELECT DISTINCT s.id FROM source_addresses a JOIN sources s ON s.id = a.source_id
    WHERE a.value = ? AND s.atomise_status = 'done' AND s.atomised_at >= ?`);
  const getPromiseClosed = db.prepare("SELECT 1 FROM promises WHERE atom_id = ? AND state != 'open'");
  const getTask = db.prepare('SELECT status, due FROM tasks WHERE id = ?');
  const getFu = db.prepare("SELECT 1 FROM followup_suggestions WHERE id = ? AND state = 'accepted'");
  const getWa = db.prepare("SELECT 1 FROM whatsapp_chats WHERE chat_id = ? AND status = 'approved'");
  for (const r of rows) {
    if (r.kind === 'rec') {
      const it = getRec.get(r.ref);
      if (it?.status !== 'classified') continue;
      n.recordings += 1;
      try { n.facts += atomsOf(JSON.parse(it.source_ids || '[]')); } catch { /* an unreadable list adds nothing */ }
    } else if (r.kind === 'who') {
      const it = getWho.get(r.ref);
      let decision = {}, payload = {};
      try { decision = JSON.parse(it?.decision || '{}'); payload = JSON.parse(it?.payload || '{}'); } catch { /* treated as undecided */ }
      if (!['new', 'same', 'choose'].includes(decision.action)) continue;
      n.people += 1;
      if (!payload.value) continue;
      const ids = getReleased.all(payload.value, it.decided_at || r.cleared_at).map(x => x.id);
      n.released += ids.length;
      n.facts += atomsOf(ids);
    } else if (r.kind === 'done') {
      if (getPromiseClosed.get(r.ref)) n.promises += 1;
    } else if (r.kind === 'taskmail' || r.kind === 'late') {
      const task = getTask.get(r.ref);
      if (task?.status === 'completed') n.tasksDone += 1;
      else if (r.kind === 'late' && task?.status === 'needsAction') n.redated += 1;
    } else if (r.kind === 'fu') {
      if (getFu.get(r.ref)) n.followups += 1;
    } else if (r.kind === 'wa') {
      if (getWa.get(r.ref)) n.chats += 1;
    }
  }
  const out = [];
  if (n.facts) out.push(`${plural(n.facts, 'fact')} learned`);
  if (n.recordings) out.push(`${plural(n.recordings, 'recording')} released`);
  if (n.people) out.push(`${plural(n.people, 'person', 'people')} recognised${n.released ? ` (${plural(n.released, 'message')} read)` : ''}`);
  if (n.tasksDone) out.push(`${plural(n.tasksDone, 'task')} ticked off`);
  if (n.redated) out.push(`${plural(n.redated, 'late step')} given a new day`);
  if (n.promises) out.push(`${plural(n.promises, 'promise')} closed`);
  if (n.followups) out.push(`${plural(n.followups, 'follow-up')} added`);
  if (n.chats) out.push(`${plural(n.chats, 'chat')} now kept`);
  return { lines: out, answers: rows.length };
}

// ---------- Refresh ----------

// Compares the queue with the last snapshot. A key that has gone counts as
// cleared; kinds that failed to read are left exactly as they were.
function refresh(t = now(), { opened = false } = {}) {
  const db = crm();
  const { items: list, errors } = items(t);
  const failed = new Set(errors.map(e => e.kind));
  const day = dayOf(t);
  db.transaction(() => {
    const seen = new Set(list.map(i => i.key));
    const insLog = db.prepare('INSERT INTO turn_log (key, kind, space, ref, day, cleared_at) VALUES (?, ?, ?, ?, ?, ?)');
    const delItem = db.prepare('DELETE FROM turn_items WHERE key = ?');
    for (const row of db.prepare('SELECT * FROM turn_items').all()) {
      if (seen.has(row.key) || failed.has(row.kind)) continue;
      insLog.run(row.key, row.kind, row.space, row.ref, day, t);
      delItem.run(row.key);
    }
    const up = db.prepare(`INSERT INTO turn_items (key, kind, space, ref, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET last_seen = excluded.last_seen`);
    for (const i of list) up.run(i.key, i.kind, i.space, i.ref || '', t, t);
    if (opened) db.prepare('INSERT INTO turn_days (day, opened_at) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET opened_at = COALESCE(opened_at, excluded.opened_at)').run(day, t);
    // A day counts once the queue is empty and Douglas looked or answered something that day.
    const row = db.prepare('SELECT * FROM turn_days WHERE day = ?').get(day);
    const answered = db.prepare('SELECT 1 FROM turn_log WHERE day = ? LIMIT 1').get(day);
    if (!list.length && !errors.length && !row?.cleared_at && (row?.opened_at || answered)) {
      db.prepare('INSERT INTO turn_days (day, cleared_at) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET cleared_at = excluded.cleared_at').run(day, t);
    }
  })();
  const firstSeen = Object.fromEntries(db.prepare('SELECT key, first_seen FROM turn_items').all().map(r => [r.key, r.first_seen]));
  return { items: list.map(i => ({ ...i, waitingSince: firstSeen[i.key] || t })), errors, minutes: list.length ? minutes(list) : 0 };
}

// For the navigation badge: the last snapshot, so no screen pays for a full read.
function cachedCount() {
  return crm().prepare('SELECT COUNT(*) AS n FROM turn_items').get().n;
}

function view(t = now()) {
  const r = refresh(t, { opened: true });
  const s = score(t);
  return { ...r, score: s, bar: bar(s), caused: caused(planner.epoch(weekStart(dayOf(t))), t + 1) };
}

// ---------- The work-inbox reminder ----------

const baseUrl = () => (process.env.CRM_PUBLIC_URL || 'https://douglas.mclellan.scot').replace(/\/$/, '');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Counts only. The work mailbox is indexed by Microsoft 365, so nothing here
// may say what the items are, whose they are, or which space they belong to.
function reminder(count, mins, s) {
  const subject = `${count} to clear · about ${mins} min`;
  const link = `${baseUrl()}/go`;
  const lines = [
    `${count === 1 ? '1 thing is' : `${count} things are`} waiting for you.`,
    `This week ${bar(s)} ${s.days} of ${s.target} days · ${s.cleared} cleared`,
    [s.best ? `Best week: ${s.best} cleared` : '', s.weeksOnTarget ? `${plural(s.weeksOnTarget, 'week')} in a row on target` : ''].filter(Boolean).join(' · '),
  ].filter(Boolean);
  const text = [lines[0], '', `Clear them: ${link}`, '', ...lines.slice(1)].join('\n');
  const html = `<div style="font:15px/23px system-ui,-apple-system,sans-serif;color:#1f201d;max-width:480px">
<p style="margin:0 0 16px">${esc(lines[0])}</p>
<p style="margin:0 0 20px"><a href="${esc(link)}" style="display:inline-block;padding:10px 18px;border-radius:8px;background:#1f3a5f;color:#fff;text-decoration:none;font-weight:600">Clear them</a></p>
${lines.slice(1).map(l => `<p style="margin:0 0 6px;font-size:14px;color:#5c5d57">${esc(l)}</p>`).join('\n')}
</div>`;
  return { subject, text, html };
}

function inMeeting(t) {
  return !!crm().prepare('SELECT 1 FROM calendar_events WHERE all_day = 0 AND busy = 1 AND start_at <= ? AND end_at > ? LIMIT 1').get(t, t);
}

function outcome() {
  try { return JSON.parse(setting('turn_nudge_outcome') || '{}'); } catch { return {}; }
}
function record(day, status, detail = '', t = now()) { setSetting('turn_nudge_outcome', JSON.stringify({ day, status, detail, at: t })); }

async function deliver(message, { mail } = {}) {
  const { mime } = require('./digest');
  const from = require('./config').personalAddresses()[0];
  const to = require('./config').workAddresses()[0];
  const id = require('../id').uuid();
  crm().prepare("INSERT INTO effects (id, module, entity_id, operation, request, status) VALUES (?, 'crm_turn_nudge', ?, 'email.send', ?, 'started')")
    .run(id, dayOf(now()), JSON.stringify({ to, subject: message.subject }));
  try {
    const send = mail || (async raw => {
      const { data } = await require('./google').gmail().users.messages.send({ userId: 'me', requestBody: { raw } }, { timeout: 30000, retry: false });
      return data.id;
    });
    const messageId = await send(Buffer.from(mime({ from: `"Your turn" <${from}>`, to, ...message }), 'utf8').toString('base64url'), { from, to, ...message });
    crm().prepare("UPDATE effects SET status = 'done', result = ?, finished_at = ? WHERE id = ?").run(JSON.stringify({ messageId: messageId || '' }), now(), id);
  } catch (err) {
    crm().prepare("UPDATE effects SET status = 'uncertain', result = ?, finished_at = ? WHERE id = ?").run(String(err.message).slice(0, 500), now(), id);
    throw err;
  }
}

// Working days only: from 10:00 at the first moment no meeting is running, and by
// 15:00 regardless. Never after 17:00, so a Hub that was down sends nothing late.
async function nudge(r, t = now(), { mail } = {}) {
  const local = planner.local(t);
  const day = local.date;
  if (local.weekend || local.minutes < NUDGE.from || local.minutes >= NUDGE.until) return { waiting: 'outside hours' };
  if (!workdays.isWorkingDay(day, 'work')) return { waiting: 'day off' };
  if (setting('turn_nudge_day') === day) return { waiting: 'already sent today' };
  const s = score(t);
  if (s.clearedToday) return { waiting: 'cleared today' };
  if (!r.items.length) return { waiting: 'nothing waiting' };
  if (local.minutes < NUDGE.anyway && inMeeting(t)) return { waiting: 'in a meeting' };
  // Marked before sending: a second reminder is worse than a missed one.
  setSetting('turn_nudge_day', day);
  const message = reminder(r.items.length, r.minutes, s);
  try {
    await deliver(message, { mail });
  } catch (err) {
    record(day, 'failed', String(err.message || err).slice(0, 200), t);
    throw new Error(`Work-inbox reminder: ${err.message}`);
  }
  record(day, 'sent', message.subject, t);
  return { sent: message.subject };
}

async function tick({ t = now(), mail } = {}) {
  const r = refresh(t);
  const n = await nudge(r, t, { mail });
  if (r.errors.length) throw new Error(`Your turn couldn't read: ${r.errors.map(e => `${e.kind} (${e.error})`).join('; ')}`);
  return { waiting: r.items.length, ...n };
}

// The Outlook flow copies the work inbox back to the Hub; the reminder must not
// come back in as mail to read or a sender to identify.
function isReminder(parsed) {
  const from = String(parsed?.from?.email || '').trim().toLowerCase();
  return !!from && require('./config').personalAddresses().includes(from) && REMINDER_SUBJECT.test(String(parsed.subject || ''));
}

// For Today's status lists: a failed reminder or a queue that can't be read.
function health(t = now()) {
  const out = [];
  const o = outcome();
  if (o.status === 'failed' && o.day === dayOf(t)) out.push({ level: 'bad', text: `Today's work-inbox reminder couldn't be sent: ${o.detail}`, href: '/crm/turn' });
  const run = require('./runs').all().turn;
  if (run?.last_error && (!run.last_ok || run.last_error_at >= run.last_ok)) out.push({ level: 'bad', text: run.last_error, href: '/crm/turn' });
  else if (run?.last_ok && run.last_ok < t - 30 * 60) out.push({ level: 'bad', text: `Your turn last refreshed ${Math.round((t - run.last_ok) / 60)} minutes ago`, href: '/crm/turn' });
  return out;
}

// One line for Friday's morning email, which goes to Douglas's own mailbox and may name things.
function weekLine(t = now()) {
  const s = score(t);
  const c = caused(planner.epoch(weekStart(dayOf(t))), t + 1);
  const oldest = crm().prepare('SELECT kind, first_seen FROM turn_items ORDER BY first_seen LIMIT 1').get();
  const parts = [`${s.days} of ${s.target} days cleared, ${s.cleared} answered`];
  if (c.lines.length) parts.push(`which led to ${c.lines.slice(0, 3).join(', ')}`);
  let line = `Your turn this week: ${parts.join(', ')}.`;
  if (oldest && oldest.first_seen < t - 3 * 86400) line += ` The oldest thing waiting has been there ${Math.floor((t - oldest.first_seen) / 86400)} days.`;
  return line;
}

module.exports = { SCHEMA, items, refresh, view, score, caused, bar, cachedCount, target, setTarget, reminder, nudge, tick, isReminder, health, weekLine, outcome, weekStart, NAME, REMINDER_SUBJECT };
