'use strict';

// The calendar: reads Google Calendar, plans open tasks into the free time
// around it (lib/crm/planner.js), and writes each planned block back to Google
// so it is on Douglas's phone. Planning works on the current 30 days only and
// replaces the whole plan, so nothing queues up behind an outage.

const { crm, now, setting, setSetting } = require('./db');
const { uuid } = require('../id');
const config = require('./config');
const planner = require('./planner');
const runs = require('./runs');
const workdays = require('./workdays');

const options = { timeout: 30000, retry: false };
const code = e => Number(e.response?.status || e.code);
const HISTORY_DAYS = 31;
const COLOUR = { work: '9', personal: '2' };

function hours() {
  try { return planner.normaliseHours(JSON.parse(setting('plan_hours', '{}'))); }
  catch (_) { return { ...planner.DEFAULT_HOURS }; }
}

function saveHours(input) {
  const value = planner.normaliseHours(input);
  setSetting('plan_hours', JSON.stringify(value));
  replan();
  return value;
}

// The open tasks of one job are planned as a single sitting under the job's
// first task, so related steps are done together rather than as separate blocks.
function openTasks(at) {
  const out = [], leads = new Map();
  const waits = require('./task-meetings').constraints(at);
  for (const t of crm().prepare("SELECT id, space, title, minutes, due, start_date, created_at, job_id FROM tasks WHERE status = 'needsAction' ORDER BY created_at, rowid").all()) {
    const task = { id: t.id, space: t.space, title: t.title, minutes: t.minutes || planner.DEFAULT_MINUTES, due: t.due, startDate: t.start_date, createdAt: t.created_at };
    // A step with its own start constraint must not delay the rest of the job.
    const wait = waits.get(t.id);
    if (wait?.held) continue;
    if (wait || t.start_date) { out.push({ ...task, notBefore: wait?.notBefore }); continue; }
    const lead = t.job_id && leads.get(t.job_id);
    if (lead) {
      lead.minutes += task.minutes;
      if (task.due && (!lead.due || task.due < lead.due)) lead.due = task.due;
      continue;
    }
    if (t.job_id) leads.set(t.job_id, task);
    out.push(task);
  }
  return out;
}

// Rebuilds the plan from what the Hub already holds. No Google call, so a
// change made on a CRM screen shows straight away; the next run carries it out.
function replan(t = now()) {
  const db = crm();
  require('./task-meetings').settle(t);
  const tasks = openTasks(t);
  const events = db.prepare('SELECT * FROM calendar_events WHERE end_at > ? AND busy = 1').all(t)
    .filter(e => workdays.calendarDayOff(e) !== 'work');
  const existing = db.prepare('SELECT * FROM plan_blocks').all();
  const today = planner.local(t).date;
  const horizon = planner.addDays(today, planner.HORIZON_DAYS);
  const result = planner.plan({
    now: t, tasks, hours: hours(),
    nonWorkingDays: {
      work: workdays.nonWorkingDays(today, horizon, 'work'),
      personal: workdays.nonWorkingDays(today, horizon, 'personal'),
    },
    busy: events.filter(e => !e.flexible).map(e => ({ start: e.start_at, end: e.end_at })),
    flexible: events.filter(e => e.flexible).map(e => ({ id: e.id, start: e.start_at, end: e.end_at })),
    existing: existing.map(b => ({ id: b.id, taskId: b.task_id, start: b.start_at, end: b.end_at, pinned: b.pinned })),
  });
  db.transaction(() => {
    const keep = new Set(result.blocks.map(b => b.id));
    const del = db.prepare('DELETE FROM plan_blocks WHERE id = ?');
    const upsert = db.prepare(`INSERT INTO plan_blocks (id, task_id, space, start_at, end_at, pinned, late) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET task_id = excluded.task_id, space = excluded.space, start_at = excluded.start_at,
        end_at = excluded.end_at, pinned = excluded.pinned, late = excluded.late`);
    for (const b of existing) if (!keep.has(b.id)) del.run(b.id);
    for (const b of result.blocks) upsert.run(b.id, b.taskId, b.space, b.start, b.end, b.pinned, b.late);
    setSetting('plan_state', JSON.stringify({ at: t, unplanned: result.unplanned }));
  })();
  return result;
}

async function effect(entityId, operation, request, fn) {
  const id = uuid();
  crm().prepare("INSERT INTO effects (id, module, entity_id, operation, request, status) VALUES (?, 'crm_calendar', ?, ?, ?, 'started')")
    .run(id, entityId, operation, JSON.stringify(request));
  try {
    const result = await fn();
    crm().prepare("UPDATE effects SET status = 'done', result = ?, finished_at = ? WHERE id = ?")
      .run(JSON.stringify({ id: result?.data?.id || '' }), now(), id);
    return result?.data || {};
  } catch (err) {
    const definite = code(err) >= 400 && code(err) < 500 && code(err) !== 408;
    crm().prepare('UPDATE effects SET status = ?, result = ?, finished_at = ? WHERE id = ?')
      .run(definite ? 'failed' : 'uncertain', String(err.message).slice(0, 500), now(), id);
    throw err;
  }
}

const at = v => (v?.dateTime ? Math.floor(Date.parse(v.dateTime) / 1000) : planner.epoch(v.date));
const when = ts => ({ dateTime: new Date(ts * 1000).toISOString(), timeZone: planner.TZ });

async function fetchEvents(api, calendarId, from, to) {
  const items = [];
  let pageToken;
  do {
    const { data } = await api.events.list({
      calendarId, singleEvents: true, showDeleted: false, maxResults: 250, pageToken,
      timeMin: new Date(from * 1000).toISOString(), timeMax: new Date(to * 1000).toISOString(),
    }, options);
    items.push(...(data.items || []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return items;
}

function storeEvents(calendar, items, t, { from = t, to = Infinity } = {}) {
  const db = crm();
  const meetings = require('./meetings');
  const upsert = db.prepare(`INSERT INTO calendar_events (id, calendar_id, space, title, start_at, end_at, all_day, busy, solo, link, seen_at, description, attendees, event_type, event_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, start_at = excluded.start_at, end_at = excluded.end_at, all_day = excluded.all_day,
      busy = excluded.busy, solo = excluded.solo, link = excluded.link, seen_at = excluded.seen_at, description = excluded.description, attendees = excluded.attendees,
      event_type = excluded.event_type, event_status = excluded.event_status,
      flexible = CASE WHEN excluded.solo = 1 THEN flexible ELSE 0 END`);
  const getEv = db.prepare('SELECT * FROM calendar_events WHERE id = ?');
  let n = 0;
  db.transaction(() => {
    for (const e of items) {
      if (e.status === 'cancelled' || e.eventType === 'workingLocation' || !e.start) continue;
      const mine = (e.attendees || []).find(a => a.self);
      if (mine?.responseStatus === 'declined') continue;
      const others = (e.attendees || []).filter(a => !a.self && !a.resource).length;
      // Only something Douglas made for himself alone may ever be moved.
      const solo = (e.organizer?.self || e.creator?.self) && !others ? 1 : 0;
      upsert.run(e.id, calendar.id, calendar.space, e.summary || '(No title)', at(e.start), at(e.end || e.start), e.start.date ? 1 : 0,
        e.transparency === 'transparent' ? 0 : 1, solo, e.htmlLink || '', t, String(e.description || '').slice(0, 20000), JSON.stringify((e.attendees || []).filter(a => !a.self && !a.resource && a.responseStatus !== 'declined').map(a => ({ email: a.email, name: a.displayName || '' }))),
        e.eventType || '', e.status || '');
      meetings.captureEvent(getEv.get(e.id), t);
      n += 1;
    }
    // An absent past appointment remains a record; only the refreshed future window is authoritative.
    db.prepare('DELETE FROM calendar_events WHERE calendar_id = ? AND seen_at < ? AND end_at > ? AND start_at < ? AND end_at > ?')
      .run(calendar.id, t, t, to, from);
  })();
  return n;
}

// A block whose Google event no longer sits where the Hub put it was dragged
// by Douglas: that is his choice of time, so it stays there.
function noticeMoves(hubEvents) {
  const db = crm();
  const byId = new Map(hubEvents.map(e => [e.id, e]));
  const rows = db.prepare('SELECT * FROM plan_blocks WHERE google_event_id IS NOT NULL').all();
  if (!rows.length) return 0;
  const clear = db.prepare('UPDATE plan_blocks SET google_event_id = NULL, pushed_start = NULL, pushed_end = NULL, pushed_title = NULL, pinned = 0 WHERE id = ?');
  const pin = db.prepare('UPDATE plan_blocks SET start_at = ?, end_at = ?, pushed_start = ?, pushed_end = ?, pinned = 1 WHERE id = ?');
  let pinned = 0;
  db.transaction(() => {
    for (const b of rows) {
      const g = byId.get(b.google_event_id);
      if (!g) { clear.run(b.id); continue; }
      const s = at(g.start), e = at(g.end);
      if (b.pushed_start !== null && (s !== b.pushed_start || e !== b.pushed_end)) {
        pin.run(s, e, s, e, b.id);
        pinned += 1;
      }
    }
  })();
  return pinned;
}

function eventBody(block, task, at, waits = null) {
  const jobs = require('./task-jobs');
  const sitting = task.job_id ? jobs.sitting(task.job_id, at, waits) : [];
  let title = task.title;
  let steps = [];
  if (sitting.length >= 2 && sitting.some(o => o.id === task.id)) {
    title = jobs.blockTitle(task, at, waits);
    if (title !== task.title) steps = sitting;
  }
  const taskUrl = require('./tasks').url(task);
  const link = steps.length ? taskUrl.replace(/\/tasks\/[^/]+$/, `/jobs/${task.job_id}`) : taskUrl;
  return {
    summary: title,
    description: `Planned by the Hub. It moves by itself as your diary changes; drag it to keep it at a time you choose.\n${steps.length ? `\nSteps:\n${steps.map(s => `- ${s.title}`).join('\n')}\n\n` : ''}${link}`,
    start: when(block.start_at), end: when(block.end_at),
    colorId: COLOUR[block.space],
    extendedProperties: { private: { hubBlock: block.id, hubTask: block.task_id } },
  };
}

async function push(api, calendarId, hubEvents, moved, t) {
  const db = crm();
  const detail = { created: 0, changed: 0, removed: 0, appointmentsMoved: 0 };
  const errors = [];
  const byId = new Map(hubEvents.map(e => [e.id, e]));
  const attempt = async fn => { try { await fn(); } catch (err) { errors.push(err.message); } };

  // An event the Hub made but lost track of (a reply that never arrived) is
  // taken back rather than made twice.
  const claimed = new Set(db.prepare('SELECT google_event_id FROM plan_blocks WHERE google_event_id IS NOT NULL').all().map(r => r.google_event_id));
  for (const b of db.prepare('SELECT * FROM plan_blocks WHERE google_event_id IS NULL').all()) {
    const g = hubEvents.find(e => e.extendedProperties.private.hubBlock === b.id && !claimed.has(e.id));
    if (!g) continue;
    db.prepare('UPDATE plan_blocks SET google_event_id = ?, pushed_start = ?, pushed_end = ?, pushed_title = ? WHERE id = ?').run(g.id, at(g.start), at(g.end), g.summary || '', b.id);
    claimed.add(g.id);
  }
  // Blocks no longer in the plan. One already started is left as a record of the work.
  for (const g of hubEvents) {
    if (claimed.has(g.id) || at(g.start) < t) continue;
    await attempt(async () => {
      await effect(g.extendedProperties.private.hubTask || g.id, 'event.delete', { eventId: g.id },
        () => api.events.delete({ calendarId, eventId: g.id }, options)).catch(err => { if (![404, 410].includes(code(err))) throw err; });
      detail.removed += 1;
    });
  }

  const waits = require('./task-meetings').constraints(t);
  const doneStmt = db.prepare('UPDATE plan_blocks SET google_event_id = ?, pushed_start = ?, pushed_end = ?, pushed_title = ? WHERE id = ?');
  const clearStmt = db.prepare('UPDATE plan_blocks SET google_event_id = NULL, pushed_start = NULL, pushed_end = NULL WHERE id = ?');
  const blocksWithTasks = db.prepare('SELECT b.*, t.title AS t_title, t.job_id AS t_job_id, t.space AS t_space FROM plan_blocks b JOIN tasks t ON t.id = b.task_id ORDER BY b.start_at').all();
  for (const b of blocksWithTasks) {
    const task = { id: b.task_id, title: b.t_title, job_id: b.t_job_id, space: b.t_space };
    const body = eventBody(b, task, t, waits);
    const google = byId.get(b.google_event_id);
    const descriptionChanged = task.job_id && google && google.description !== body.description;
    const done = id => doneStmt.run(id, b.start_at, b.end_at, body.summary, b.id);
    if (!b.google_event_id) {
      await attempt(async () => {
        const made = await effect(b.task_id, 'event.insert', { block: b.id, start: b.start_at, end: b.end_at }, () => api.events.insert({ calendarId, requestBody: body }, options));
        done(made.id);
        detail.created += 1;
      });
    } else if (b.pushed_start !== b.start_at || b.pushed_end !== b.end_at || b.pushed_title !== body.summary || descriptionChanged) {
      await attempt(async () => {
        try {
          await effect(b.task_id, 'event.patch', { block: b.id, eventId: b.google_event_id, start: b.start_at, end: b.end_at },
            () => api.events.patch({ calendarId, eventId: b.google_event_id, requestBody: { summary: body.summary, start: body.start, end: body.end, ...(descriptionChanged ? { description: body.description } : {}) } }, options));
          done(b.google_event_id);
          detail.changed += 1;
        } catch (err) {
          // Gone from Google: forget it and the next run makes a new one.
          if ([404, 410].includes(code(err))) clearStmt.run(b.id);
          throw err;
        }
      });
    }
  }

  for (const m of moved) {
    const e = db.prepare('SELECT * FROM calendar_events WHERE id = ? AND flexible = 1 AND solo = 1').get(m.id);
    if (!e) continue;
    await attempt(async () => {
      await effect(e.id, 'appointment.move', { eventId: e.id, title: e.title, from: e.start_at, to: m.start },
        () => api.events.patch({ calendarId: e.calendar_id, eventId: e.id, requestBody: { start: when(m.start), end: when(m.end) } }, options));
      db.prepare('UPDATE calendar_events SET start_at = ?, end_at = ? WHERE id = ?').run(m.start, m.end, e.id);
      detail.appointmentsMoved += 1;
    });
  }
  if (errors.length) throw new Error(`Google Calendar: ${[...new Set(errors)].slice(0, 3).join('; ')}`);
  return detail;
}

let running = false;

async function run({ api, at: t = now() } = {}) {
  if (running) return { busy: true };
  running = true;
  try {
    return await runs.track('calendar_sync', async () => {
      api ||= require('./google').calendar();
      require('./spaces').recheckCalendar();
      const from = planner.epoch(planner.addDays(planner.local(t).date, -HISTORY_DAYS));
      const to = planner.epoch(planner.addDays(planner.local(t).date, planner.HORIZON_DAYS));
      const calendars = config.calendars;
      const hubEvents = [];
      let events = 0;
      for (const calendar of calendars) {
        const items = await fetchEvents(api, calendar.id, from, to);
        const ours = items.filter(e => e.extendedProperties?.private?.hubBlock && e.status !== 'cancelled');
        if (calendar.id === calendars[0].id) hubEvents.push(...ours);
        events += storeEvents(calendar, items.filter(e => !e.extendedProperties?.private?.hubBlock), t, { from, to });
      }
      const pinned = noticeMoves(hubEvents);
      const result = replan(t);
      const pushed = await push(api, calendars[0].id, hubEvents, result.moved, t);
      return { events, blocks: result.blocks.length, unplanned: result.unplanned.length, late: result.blocks.filter(b => b.late).length, pinned, ...pushed };
    });
  } finally {
    running = false;
  }
}

function setFlexible(eventId, on) {
  const changed = crm().prepare('UPDATE calendar_events SET flexible = ? WHERE id = ? AND solo = 1 AND all_day = 0').run(on ? 1 : 0, eventId).changes;
  if (changed) replan();
  return changed;
}

function unpin(taskId) {
  const changed = crm().prepare('UPDATE plan_blocks SET pinned = 0 WHERE task_id = ?').run(taskId).changes;
  if (changed) replan();
  return changed;
}

// Brings the next run forward so a change on a CRM screen reaches Google within the minute.
function soon() {
  if (process.env.HUB_DISABLE_JOBS === '1') return;
  const jobs = require('../jobs');
  if (jobs.hasPending('crm_calendar_sync')) require('../db').hub().prepare("UPDATE system_jobs SET run_at = unixepoch() WHERE type = 'crm_calendar_sync' AND status = 'pending'").run();
  else jobs.scheduleJob('crm_calendar_sync', {}, null, 'crm_calendar_ui');
}

// ── Views ──────────────────────────────────────────────────────────────────

// A task in a job shares the job's sitting, which is held under the job's first open task.
function blocksFor(taskId) {
  const t = crm().prepare('SELECT job_id, status, start_date FROM tasks WHERE id = ?').get(taskId);
  const lead = t?.job_id && t.status === 'needsAction' && !t.start_date && !require('./task-meetings').constraints().has(taskId) ? require('./task-jobs').lead(t.job_id) : null;
  return crm().prepare('SELECT * FROM plan_blocks WHERE task_id = ? ORDER BY start_at').all(lead || taskId);
}

// One day's items for a space. On Today the other space's appointments show
// only as "Busy", so the two never mix but the plan still makes sense. The
// Calendar screen asks for details: Douglas chose to see both spaces in full
// there (9 Nov 2026), each item marked with the space it belongs to.
function day(space, date, { details = false } = {}) {
  const db = crm();
  const from = planner.epoch(date), to = planner.epoch(planner.addDays(date, 1));
  const items = [];
  const banners = [];
  for (const e of db.prepare('SELECT * FROM calendar_events WHERE start_at < ? AND end_at > ? ORDER BY start_at').all(to, from)) {
    const shown = e.space === space || details;
    if (e.all_day) { if (shown) banners.push({ ...e, detail: details ? require('./meetings').detail(e) : null }); continue; }
    if (!shown && !e.busy) continue;
    items.push({ type: shown ? 'event' : 'busy', id: e.id, space: e.space, other: e.space !== space, title: shown ? e.title : `Busy (${e.space === 'work' ? 'Work' : 'Personal'})`,
      start: e.start_at, end: e.end_at, link: shown ? e.link : '', flexible: shown && !!e.flexible, solo: shown && !!e.solo, free: !e.busy,
      detail: shown && details ? require('./meetings').detail(e) : null });
  }
  const taskBlocks = db.prepare(`SELECT b.*, t.title, t.due, t.minutes_by, t.job_id FROM plan_blocks b JOIN tasks t ON t.id = b.task_id
      WHERE (b.space = ? OR ?) AND t.status = 'needsAction' AND b.start_at < ? AND b.end_at > ? ORDER BY b.start_at`).all(space, details ? 1 : 0, to, from);
  const waits = taskBlocks.some(b => b.job_id) ? require('./task-meetings').constraints() : null;
  const taskJobs = taskBlocks.length ? require('./task-jobs') : null;
  for (const b of taskBlocks) {
    const title = taskJobs.blockTitle(b, undefined, waits);
    items.push({ type: 'task', id: b.task_id, job: title !== b.title ? b.job_id : null, space: b.space, other: b.space !== space, title, start: b.start_at, end: b.end_at, pinned: !!b.pinned, late: !!b.late, due: b.due });
  }
  items.sort((a, b) => a.start - b.start || a.end - b.end);
  for (const i of items) {
    i.from = Math.max(0, Math.round((Math.max(i.start, from) - from) / 60));
    i.until = Math.min(1440, Math.round((Math.min(i.end, to) - from) / 60));
  }
  const l = planner.local(from + 12 * 3600);
  const window = planner.windowFor(space, date, hours(), workdays.isWorkingDay(date, space));
  return { date, weekday: l.weekday, weekend: l.weekend, items, banners, window };
}

function state(space) {
  const db = crm();
  const plan = JSON.parse(setting('plan_state', '{}'));
  const ids = plan.unplanned || [];
  const unplanned = ids.length ? db.prepare(`SELECT id, title, due, minutes FROM tasks WHERE id IN (${ids.map(() => '?').join(',')}) AND space = ? AND status = 'needsAction'`).all(...ids, space) : [];
  const late = db.prepare(`SELECT t.id, t.title, t.due, MAX(b.end_at) AS ends FROM plan_blocks b JOIN tasks t ON t.id = b.task_id
    WHERE b.space = ? AND b.late = 1 AND t.status = 'needsAction' GROUP BY t.id ORDER BY t.due`).all(space);
  return { plannedAt: plan.at || null, unplanned, late, run: runs.all().calendar_sync || null };
}

function week(space, start, days = 7) {
  return Array.from({ length: days }, (_, i) => day(space, planner.addDays(start, i), { details: true }));
}

function health(space) {
  const out = [];
  const t = now();
  const href = `/crm/${space}/calendar`;
  const r = runs.all().calendar_sync;
  if (!r?.last_started) out.push({ level: 'warn', text: 'The calendar has not been planned yet', href });
  else if (r.last_error && (!r.last_ok || r.last_error_at >= r.last_ok)) out.push({ level: 'bad', text: `Calendar: ${r.last_error}`, href });
  else if (!r.last_ok || r.last_ok < t - 30 * 60) out.push({ level: 'bad', text: `The calendar was last planned ${require('./views').ago(r.last_ok)}`, href });
  const s = state(space);
  if (s.late.length) out.push({ level: 'warn', triage: true, text: `${s.late.length} task${s.late.length === 1 ? " won't" : "s won't"} fit before ${s.late.length === 1 ? 'its' : 'their'} due date`, href });
  if (s.unplanned.length) out.push({ level: 'warn', triage: true, text: `${s.unplanned.length} task${s.unplanned.length === 1 ? '' : 's'} found no free time in the next ${planner.HORIZON_DAYS} days`, href });
  const unsized = require('./task-length').failedCount(space);
  if (unsized) out.push({ level: 'warn', text: `${unsized} task${unsized === 1 ? '' : 's'} couldn't be given a length, so ${unsized === 1 ? 'it is' : 'they are'} planned at 30 minutes`, href });
  return out;
}

module.exports = { HISTORY_DAYS, run, replan, hours, saveHours, setFlexible, unpin, soon, day, week, state, health, blocksFor, storeEvents, noticeMoves };
