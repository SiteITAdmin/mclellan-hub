'use strict';

const { crm } = require('./db');
const planner = require('./planner');
const workdays = require('./workdays');
const { actionText, quoteChecker } = require('./text');
const { isSelf } = require('./identity');

const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const sourcePath = (space, id) => `/crm/${space}/sources/${encodeURIComponent(id)}`;

// Intervals are internal. Only a yes/no opportunity to prepare crosses the
// space boundary, never the name or time of the other space's appointments.
function openings(space, t, today, end, earliest) {
  const sync = require('./runs').all().calendar_sync;
  if (!sync?.last_ok || sync.last_error || t - sync.last_ok > 1800) return [];
  const hours = require('./calendar').hours();
  const off = workdays.nonWorkingDays(today, end, space);
  const untilDay = planner.epoch(end);
  const db = crm();
  const busy = db.prepare(`
    SELECT * FROM calendar_events WHERE busy AND NOT flexible
      AND event_status != 'cancelled' AND end_at > ? AND start_at < ?
  `).all(t, untilDay).filter(e => workdays.calendarDayOff(e) !== 'work');
  busy.push(...db.prepare('SELECT start_at, end_at FROM plan_blocks WHERE pinned AND end_at > ? AND start_at < ?').all(t, untilDay));
  busy.sort((a, b) => a.start_at - b.start_at);
  const slots = [];
  for (let day = today; day < end; day = planner.addDays(day, 1)) {
    if (off.has(day)) continue;
    const [from, to] = planner.windowFor(space, day, hours, true);
    let at = Math.max(earliest, planner.epoch(day, from));
    const until = planner.epoch(day, to);
    for (const b of busy) {
      if (b.start_at >= until) break;
      if (b.end_at <= at) continue;
      if (b.start_at > at) slots.push({ day, start: at, end: b.start_at });
      at = Math.max(at, b.end_at);
    }
    if (until > at) slots.push({ day, start: at, end: until });
  }
  return slots;
}

function preparation(space, t, today, refs, sent, mine, dates, earliest) {
  const end = planner.addDays(today, 8);
  const slots = openings(space, t, today, end, earliest);
  const calendar = `/crm/${space}/calendar`;
  const targets = [];
  function add(id, day, title, path, { start, minutes = 15, due = false } = {}) {
    if (!day || day <= today || day >= end || sent.has(id)) return;
    // A date-only event can need preparation beforehand. A task may also
    // be worked on during its due day unless the source says otherwise.
    const cutoff = start || planner.epoch(due ? planner.addDays(day, 1) : day);
    const last = slots.findLast(s => Math.min(s.end, cutoff) - s.start >= minutes * 60);
    const key = 'A' + (targets.length + 1);
    const lastToday = last?.day === today;
    targets.push({ key, on: day, title: clip(title, 130), ...(due ? { due: true } : {}),
      ...(start ? { starts: planner.shortDateTime(start) } : {}),
      ...(lastToday ? { last_planning_day_today_for_minutes: minutes } : {}) });
    refs[key] = { path, label: title, check: id, lastToday, calendar };
  }
  const db = crm();
  const waits = require('./task-meetings').constraints(t);
  const tasks = db.prepare(`SELECT t.id, t.title, t.due, t.minutes FROM tasks t
    WHERE t.space = @space AND t.status = 'needsAction' AND t.due > @today AND t.due < @end
      AND (t.start_date IS NULL OR t.start_date <= @today)
      AND NOT EXISTS (SELECT 1 FROM plan_blocks b WHERE b.task_id=t.id AND b.pinned AND b.end_at > @now
        AND date(b.start_at,'unixepoch') <= t.due)
      AND NOT EXISTS (SELECT 1 FROM task_email_evidence e WHERE e.task_id=t.id AND e.verdict='likely')
      AND NOT EXISTS (SELECT 1 FROM promises p WHERE p.task_id=t.id AND p.looks_done_source_id IS NOT NULL)
    ORDER BY t.due, t.id LIMIT 20`).all({ space, today, end, now: t });
  for (const task of tasks) {
    if (waits.has(task.id)) continue;
    add(`task:${task.id}:${task.due}`, task.due, task.title, `/crm/${space}/tasks/${encodeURIComponent(task.id)}`,
      { minutes: planner.pieces(task.minutes || planner.DEFAULT_MINUTES)[0], due: true });
  }
  for (const p of mine) {
    if (!p.task_id && !p.review && !p.looks_done_source_id && p.certainty === 'clear') {
      add(`promise:${p.atom_id}:${p.due}`, p.due, p.action, `/crm/${space}/facts/${encodeURIComponent(p.atom_id)}`, { due: true });
    }
  }
  const events = db.prepare(`SELECT *, json_array_length(attendees) AS other_attendees FROM calendar_events
    WHERE space = ? AND start_at >= ? AND start_at < ? AND event_status NOT IN ('cancelled', 'tentative')
    ORDER BY start_at LIMIT 24`).all(space, planner.epoch(planner.addDays(today, 1)), planner.epoch(end))
    .filter(e => !workdays.calendarDayOff(e));
  for (const e of events) add(`event:${e.id}:${e.start_at}`, planner.dublinDate(e.start_at), e.title, calendar,
    { start: e.all_day ? null : e.start_at });
  const readableDate = db.prepare(`SELECT 1 FROM atom_sources x JOIN sources s ON s.id=x.source_id
    WHERE x.atom_id=? AND s.space=? AND s.readable AND s.atomise_status='done' AND x.quote_verified`);
  for (const d of dates) {
    if (readableDate.get(d.atom_id, space)) add(`date:${d.atom_id}:${d.on}`, d.on, d.statement, `/crm/${space}/facts/${encodeURIComponent(d.atom_id)}`);
  }
  if (space === 'personal') {
    for (const f of require('../db').hub().prepare(`SELECT id, flight_number, direction, flight_date, scheduled_dep
      FROM flights WHERE user='douglas' AND status!='cancelled' AND flight_date > ? AND flight_date < ?
      ORDER BY flight_date LIMIT 6`).all(today, end)) {
      add(`flight:${f.id}:${f.flight_date}`, f.flight_date, `${f.flight_number} ${f.direction} ${f.scheduled_dep || ''}`, '/flights');
    }
    for (const v of db.prepare(`SELECT id, title, day, time FROM house_events WHERE kind='viewing'
      AND state='confirmed' AND status IN ('scheduled','confirmed') AND superseded_at IS NULL AND day > ? AND day < ?
      ORDER BY day LIMIT 6`).all(today, end)) {
      add(`viewing:${v.id}:${v.day}`, v.day, v.title, '/house/viewings-offers',
        { start: v.time ? planner.epoch(v.day, planner.minutesOf(v.time)) : null });
    }
  }
  return targets.sort((a, b) => Number(!!b.last_planning_day_today_for_minutes) - Number(!!a.last_planning_day_today_for_minutes) || a.on.localeCompare(b.on));
}

// Follow replacement links backwards, including an intermediate change that
// was never sent. A project membership or mention cannot establish an audience.
function communication(space, t, today, refs, sent) {
  const db = crm();
  const rows = db.prepare(`
    WITH RECURSIVE changes(current, previous, depth) AS (
      SELECT n.id, o.id, 1 FROM atoms n JOIN atoms o ON o.superseded_by=n.id
      WHERE n.space=@space AND n.status='active' AND n.said_at BETWEEN @since AND @now
        AND o.space=n.space AND o.status='superseded'
      UNION ALL
      SELECT c.current, o.id, c.depth+1 FROM changes c JOIN atoms o ON o.superseded_by=c.previous
      WHERE o.space=@space AND o.status='superseded' AND c.depth < 5
    )
    SELECT n.id, n.statement, n.said_at, old.id AS original, old.title, old.text, old.kind,
      old.occurred_at, x.quote, p.name, p.id AS person, a.value
    FROM changes c JOIN atoms n ON n.id=c.current
      JOIN atom_sources x ON x.atom_id=c.previous AND x.quote_verified
      JOIN sources old ON old.id=x.source_id AND old.space=n.space
      JOIN source_addresses a ON a.source_id=old.id AND a.role IN ('to','cc') AND a.kind='email'
      JOIN identifiers i ON i.kind=a.kind AND i.value=a.value AND i.status='linked'
      JOIN people p ON p.id=i.person_id AND p.space=n.space
    WHERE old.kind='email' AND old.direction='out' AND old.readable AND old.atomise_status='done'
      AND old.occurred_at < n.said_at AND (n.valid_until IS NULL OR n.valid_until >= @today)
    ORDER BY n.said_at DESC, old.occurred_at DESC, p.id LIMIT 48
  `).all({ space, since: planner.epoch(planner.addDays(today, -7)), now: t, today });
  const changed = db.prepare(`SELECT s.id, s.kind, s.direction, s.title, s.text, s.text_fresh, x.quote,
      EXISTS (SELECT 1 FROM source_addresses a JOIN identifiers i ON i.kind=a.kind AND i.value=a.value
        WHERE a.source_id=s.id AND i.status='linked' AND i.person_id=? AND s.kind='email'
        AND ((s.direction='out' AND a.role IN ('to','cc')) OR (s.direction='in' AND a.role='from'))) AS exchanged
    FROM atom_sources x JOIN sources s ON s.id=x.source_id
    WHERE x.atom_id=? AND x.quote_verified AND s.space=? AND s.readable AND s.atomise_status='done'
      AND s.occurred_at BETWEEN ? AND ? ORDER BY exchanged DESC, s.occurred_at LIMIT 8`);
  const contacts = db.prepare(`SELECT DISTINCT s.id, s.direction, s.title, s.kind, s.text, s.occurred_at
    FROM identifiers i JOIN source_addresses a ON a.kind=i.kind AND a.value=i.value
      JOIN sources s ON s.id=a.source_id
    WHERE i.person_id=? AND i.status='linked' AND s.kind='email' AND s.space=?
      AND s.readable AND s.atomise_status='done' AND s.occurred_at BETWEEN ? AND ?
      AND ((s.direction='out' AND a.role IN ('to','cc')) OR (s.direction='in' AND a.role='from'))
    ORDER BY s.occurred_at DESC LIMIT 20`);
  const out = [], seen = new Set(sent);
  for (const r of rows) {
    const id = `change:${r.id}:${r.person}`;
    if (seen.has(id) || isSelf(r.value) || !quoteChecker(actionText(r))(r.quote)) continue;
    seen.add(id);
    const evidence = changed.all(r.person, r.id, space, r.said_at, t)
      .filter(s => quoteChecker(actionText(s))(s.quote));
    // Check linked acknowledgements independently of the short sample, even for busy correspondents.
    if (!evidence.length || evidence.some(e => e.exchanged)) continue;
    const later = contacts.all(r.person, space, r.said_at, t);
    const key = 'G' + (out.length + 1);
    const recent = later.map(m => ({ day: planner.dublinDate(m.occurred_at), direction: m.direction,
      subject: clip(m.title, 80), words: clip(actionText(m), 240) })).filter(m => m.words).slice(0, 3);
    out.push({ key, recipient: clip(r.name, 90), previously_sent: clip(r.quote, 220), sent_on: planner.dublinDate(r.occurred_at),
      changed_on: planner.dublinDate(r.said_at), current: clip(r.statement, 240), change_quote: clip(evidence[0].quote, 220),
      recent_exchange_sample: recent });
    refs[key] = { check: id, label: r.name, current: clip(r.statement, 240), path: sourcePath(space, r.original), change: sourcePath(space, evidence[0].id) };
    if (out.length === 6) break;
  }
  return out;
}

function build(space, t, today, refs, mine, dates, earliest) {
  const delivered = crm().prepare(`SELECT body_json FROM digest_drafts WHERE json_valid(body_json) AND space=? AND sent_at IS NOT NULL
    AND day >= ? AND day < ? AND status='done'`).all(space, planner.addDays(today, -7), today);
  const sent = new Set(delivered.flatMap(r => JSON.parse(r.body_json).delivered_checks || []));
  const prepare = preparation(space, t, today, refs, sent, mine, dates, earliest);
  const verify_update = communication(space, t, today, refs, sent);
  return { prepare, verify_update };
}

module.exports = { build };
