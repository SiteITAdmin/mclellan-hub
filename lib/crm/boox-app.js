'use strict';

const { timingSafeEqual } = require('node:crypto');
const { crm, now } = require('./db');
const planner = require('./planner');

const SPACES = ['work', 'personal'];
// As far back and ahead as the calendar sync keeps appointments and the plan.
const BACK_DAYS = 7;
// The tablet keeps its own two weeks: the Hub plans further ahead than the diary needs offline.
const AHEAD_DAYS = 14;

function secretOk(header) {
  const token = process.env.HUB_BOOX_TOKEN;
  const match = /^Bearer [ \t]*([^\s]+)$/i.exec(header || '');
  if (!token || !match) return false;
  const expected = Buffer.from(token);
  const supplied = Buffer.from(match[1]);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

const clockFmt = new Intl.DateTimeFormat('en-GB', { timeZone: planner.TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const longDayFmt = new Intl.DateTimeFormat('en-IE', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });
const shortWeekdayFmt = new Intl.DateTimeFormat('en-IE', { timeZone: 'UTC', weekday: 'short' });
const fullDateFmt = new Intl.DateTimeFormat('en-IE', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const clock = ts => clockFmt.format(new Date(ts * 1000));
const sentence = s => s.charAt(0).toUpperCase() + s.slice(1);

function promiseLine(p) {
  const mine = p.direction === 'mine';
  const who = p.person_name || p.who || '';
  return {
    text: mine ? sentence(p.action) : p.is_request ? `Asked ${who || 'them'} to ${p.action} — awaiting response` : `${who || 'They'} will ${p.action}`,
    to: mine ? who : '',
    when: p.due ? `Due ${p.due_label || p.due}` : p.days === undefined ? '' : mine
      ? (p.days === 0 ? 'Said today' : `Said ${p.days} ${p.days === 1 ? 'day' : 'days'} ago`)
      : (p.days === 0 ? 'Since today' : `Waiting ${p.days} ${p.days === 1 ? 'day' : 'days'}`),
    taskId: p.task_id || null, overdue: !!p.overdue, unsure: p.certainty === 'unsure', personId: p.person_id || null,
  };
}

function spaceDetails(space, t, tasks) {
  const db = crm();
  const ledger = require('./promises').ledger(space);
  const promiseTasks = new Set([...ledger.mine, ...ledger.owed].map(p => p.task_id).filter(Boolean));
  const today = planner.local(t).date;
  const openTasks = tasks.filter(x => !promiseTasks.has(x.id));
  const plannedByTask = openTasks.length
    ? new Map(db.prepare(`SELECT task_id, MIN(start_at) AS at FROM plan_blocks WHERE task_id IN (${openTasks.map(() => '?').join(',')}) GROUP BY task_id`).all(...openTasks.map(x => x.id)).map(r => [r.task_id, r.at]))
    : new Map();
  return {
    tasks: openTasks.map(x => {
      const at = plannedByTask.get(x.id);
      return { id: x.id, title: x.title, due: x.due || '', dueLabel: x.due ? planner.shortDateFromDay(x.due) : '',
        overdue: !!x.due && x.due < today, planned: at ? `${planner.shortDateFromDay(planner.local(at).date)} ${clock(at)}` : '',
        people: x.people.map(p => p.name) };
    }),
    owe: ledger.mine.map(promiseLine),
    owed: ledger.owed.map(promiseLine),
    drifting: require('./keepintouch').drifting(space, t).map(d => ({ id: d.person.id, name: d.person.name, sinceDays: d.sinceDays, every: d.every })),
    dates: require('./dates').upcoming(space, 7, t).map(d => ({ text: d.statement, on: d.on, label: planner.shortDateFromDay(d.on), inDays: d.inDays })),
  };
}

function sync({ t = now() } = {}) {
  const calendar = require('./calendar'), meetings = require('./meetings');
  const today = planner.local(t).date;
  const prep = new Map();
  for (const space of SPACES) for (const m of meetings.today(space, t)) prep.set(space + ":" + m.id, m.lines.map(l => l.text));
  const people = new Map();
  const seen = p => { if (!people.has(p.id)) people.set(p.id, p); return p.id; };

  const event = (e, detail) => ({
    people: detail.people.filter(x => x.space === e.space).map(seen), guests: detail.guests.map(g => g.name || g.email).filter(Boolean),
    prep: prep.get(e.space + ":" + e.id) || [],
    happened: detail.happened.filter(x => x.source_space === e.space).slice(0, 8).map(f => f.statement),
    tasks: detail.tasks.filter(x => x.space === e.space).map(x => ({ id: x.id, title: x.title, done: x.status === 'completed', due: x.due || '' })),
    promises: detail.promises.filter(x => x.space === e.space).map(promiseLine),
  });
  const days = [];
  for (let n = -BACK_DAYS; n < AHEAD_DAYS; n += 1) {
    const date = planner.addDays(today, n);
    const d = calendar.day('personal', date, { details: true });
    const mid = new Date(`${date}T12:00:00Z`);
    days.push({
      date, weekend: d.weekend,
      label: longDayFmt.format(mid),
      short: shortWeekdayFmt.format(mid), dayNumber: Number(date.slice(8)),
      allDay: d.banners.map(b => ({ id: b.id, space: b.space, title: b.title, ...event(b, b.detail) })),
      items: d.items.map(i => ({ type: i.type, id: i.id, space: i.space, title: i.title, from: clock(i.start), until: clock(i.end), start: i.start, end: i.end,
        ...(i.type === 'event' ? event(i, i.detail) : { late: !!i.late, due: i.due || '' }) })),
    });
  }

  const jobs = Object.create(null);
  const taskDetails = {};
  function jobFor(task) {
    if (!task.job_id) return null;
    const id = task.job_id;
    if (jobs[id]) return jobs[id].space === task.space ? id : null;
    const j = require('./task-jobs').forJob(id, task.space);
    if (!j) return null;
    const related = rows => rows.filter(r => r.space === j.space).map(({ id, title, due }) => ({ id, title, due }));
    jobs[id] = { id, space: j.space, title: j.title, goal: j.goal || '',
      background: j.help ? { text: j.help.behind.text, sources: j.help.behind.sources } : null,
      recommendation: j.help?.recommend || '', open: related(j.open), done: related(j.done),
      suggested: j.suggested.map(({ text, why, sources }) => ({ text, why, sources })) };
    return id;
  }
  const spaces = {};
  const linkedEvents = new Map();
  for (const day of days) for (const e of [...day.allDay, ...day.items]) {
    if (e.type === 'task') continue;
    const key = e.space + ':' + e.id;
    if (!linkedEvents.has(key)) linkedEvents.set(key, []);
    linkedEvents.get(key).push(e);
  }
  const taskHelp = require('./task-help');
  for (const space of SPACES) {
    const tasks = require('./tasks').list(space);
    spaces[space] = spaceDetails(space, t, tasks);
    for (const task of tasks) {
      if (task.meeting?.state === 'linked') {
        for (const e of linkedEvents.get(space + ':' + task.meeting.eventId) || []) {
          if (!e.tasks.some(x => x.id === task.id)) e.tasks.unshift({ id: task.id, title: task.title, done: false, due: task.due || '' });
        }
      }
      taskDetails[task.id] = { id: task.id, space, title: task.title, due: task.due || '',
        jobId: jobFor(task), guidance: taskHelp.forTask(task.id) };
    }
  }
  for (const task of Object.values(taskDetails)) {
    const help = task.guidance?.help;
    if (Array.isArray(help?.with)) help.with = help.with.filter(t => taskDetails[t.id]?.space === task.space);
  }
  for (const space of SPACES) for (const p of [...spaces[space].owe, ...spaces[space].owed]) if (p.personId) seen({ id: p.personId, space });
  const db = crm();
  const personIds = [...people.keys()];
  const directory = {};
  if (personIds.length) {
    const marks = personIds.map(() => '?').join(',');
    const personRows = db.prepare(`SELECT * FROM people_v WHERE id IN (${marks})`).all(...personIds);
    const lastByPerson = new Map(db.prepare(`
      SELECT i.person_id, s.space, MAX(s.occurred_at) AS last
        FROM identifiers i
        JOIN source_addresses a ON a.kind = i.kind AND a.value = i.value
        JOIN sources s ON s.id = a.source_id
       WHERE i.person_id IN (${marks}) AND i.status = 'linked' AND s.kind IN ('email','whatsapp','imessage','meeting')
       GROUP BY i.person_id, s.space
    `).all(...personIds).map(r => [`${r.person_id}:${r.space}`, r.last]));
    const standingByPerson = new Map(db.prepare(`
      SELECT entity_id, lines FROM standings WHERE entity_type = 'person' AND entity_id IN (${marks}) AND written_at IS NOT NULL
    `).all(...personIds).map(r => [r.entity_id, r.lines]));
    for (const p of personRows) {
      const last = lastByPerson.get(`${p.id}:${p.space}`) || null;
      let lines = [];
      const rawLines = standingByPerson.get(p.id);
      if (rawLines) { try { lines = JSON.parse(rawLines).map(l => l.text).filter(Boolean); } catch {} }
      directory[p.id] = { name: p.name, space: p.space, role: p.role || '', org: p.org || '',
        lastContact: last ? fullDateFmt.format(new Date(`${planner.local(last).date}T12:00:00Z`)) : '',
        standing: lines,
        owe: spaces[p.space].owe.filter(x => x.personId === p.id), owed: spaces[p.space].owed.filter(x => x.personId === p.id) };
    }
  }

  return { ok: true, serverTime: t, today, days, spaces, jobs, taskDetails, people: directory,
    calendarSyncedAt: require('./runs').all().calendar_sync?.last_ok || null };
}

module.exports = { secretOk, sync };
