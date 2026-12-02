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

const clock = ts => new Date(ts * 1000).toLocaleTimeString('en-GB', { timeZone: planner.TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const dayText = (date, options) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-IE', { timeZone: 'UTC', ...options });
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
  const planned = db.prepare('SELECT MIN(start_at) AS at FROM plan_blocks WHERE task_id = ?');
  return {
    tasks: tasks.filter(x => !promiseTasks.has(x.id)).map(x => {
      const at = planned.get(x.id).at;
      return { id: x.id, title: x.title, due: x.due || '', dueLabel: x.due ? dayText(x.due, { weekday: 'short', day: 'numeric', month: 'short' }) : '',
        overdue: !!x.due && x.due < today, planned: at ? `${dayText(planner.local(at).date, { weekday: 'short', day: 'numeric', month: 'short' })} ${clock(at)}` : '',
        people: x.people.map(p => p.name) };
    }),
    owe: ledger.mine.map(promiseLine),
    owed: ledger.owed.map(promiseLine),
    drifting: require('./keepintouch').drifting(space, t).map(d => ({ id: d.person.id, name: d.person.name, sinceDays: d.sinceDays, every: d.every })),
    dates: require('./dates').upcoming(space, 7, t).map(d => ({ text: d.statement, on: d.on, label: dayText(d.on, { weekday: 'short', day: 'numeric', month: 'short' }), inDays: d.inDays })),
  };
}

function sync({ t = now() } = {}) {
  const calendar = require('./calendar'), meetings = require('./meetings');
  const today = planner.local(t).date;
  const prep = new Map();
  for (const space of SPACES) for (const m of meetings.today(space, t)) prep.set(m.id, m.lines.map(l => l.text));
  const people = new Map();
  const seen = p => { if (!people.has(p.id)) people.set(p.id, p); return p.id; };

  const event = (e, detail) => ({
    people: detail.people.map(seen), guests: detail.guests.map(g => g.name || g.email).filter(Boolean),
    prep: prep.get(e.id) || [],
    happened: detail.happened.slice(0, 8).map(f => f.statement),
    tasks: detail.tasks.map(x => ({ id: x.id, title: x.title, done: x.status === 'completed', due: x.due || '' })),
    promises: detail.promises.map(promiseLine),
  });
  const days = [];
  for (let n = -BACK_DAYS; n < AHEAD_DAYS; n += 1) {
    const date = planner.addDays(today, n);
    const d = calendar.day('personal', date, { details: true });
    days.push({
      date, weekend: d.weekend,
      label: dayText(date, { weekday: 'long', day: 'numeric', month: 'long' }),
      short: dayText(date, { weekday: 'short' }), dayNumber: Number(date.slice(8)),
      allDay: d.banners.map(b => ({ id: b.id, space: b.space, title: b.title, ...event(b, b.detail) })),
      items: d.items.map(i => ({ type: i.type, id: i.id, space: i.space, title: i.title, from: clock(i.start), until: clock(i.end), start: i.start, end: i.end,
        ...(i.type === 'event' ? event(i, i.detail) : { late: !!i.late, due: i.due || '' }) })),
    });
  }

  const taskDetails = {};
  const spaces = {};
  for (const space of SPACES) {
    const tasks = require('./tasks').list(space);
    spaces[space] = spaceDetails(space, t, tasks);
    for (const task of tasks) {
      taskDetails[task.id] = { id: task.id, space, title: task.title, due: task.due || '',
        guidance: require('./task-help').forTask(task.id) };
    }
  }
  for (const space of SPACES) for (const p of [...spaces[space].owe, ...spaces[space].owed]) if (p.personId) seen({ id: p.personId, space });
  const standings = require('./standings'), views = require('./views');
  const directory = {};
  for (const { id } of people.values()) {
    const p = crm().prepare('SELECT * FROM people_v WHERE id = ?').get(id);
    if (!p) continue;
    const last = views.lastContact(p.id, p.space);
    directory[id] = { name: p.name, space: p.space, role: p.role || '', org: p.org || '',
      lastContact: last ? dayText(planner.local(last).date, { day: 'numeric', month: 'short', year: 'numeric' }) : '',
      standing: (standings.forEntity('person', p.id)?.lines || []).map(l => l.text),
      owe: spaces[p.space].owe.filter(x => x.personId === id), owed: spaces[p.space].owed.filter(x => x.personId === id) };
  }

  return { ok: true, serverTime: t, today, days, spaces, taskDetails, people: directory,
    calendarSyncedAt: require('./runs').all().calendar_sync?.last_ok || null };
}

module.exports = { secretOk, sync };
