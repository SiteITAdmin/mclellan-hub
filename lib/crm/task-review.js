'use strict';

// The quick review of open steps: every open task in a space on one page, each
// with one-tap dates, Done (with an optional word on what happened, which the
// follow-up guess reads) and Drop.

const { crm, now } = require('./db');
const planner = require('./planner');
const tasks = require('./tasks');

function quickDates(ts = now()) {
  const today = planner.local(ts).date;
  const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
  return { today, tomorrow: planner.addDays(today, 1), nextWeek: planner.addDays(today, (8 - weekday) % 7 || 7) };
}

// Late first, then undated (the ones that most need a decision), then by date.
function list(space, ts = now()) {
  const { today } = quickDates(ts);
  const rank = t => (t.due && t.due < today ? 0 : t.due ? 2 : 1);
  return tasks.list(space).sort((a, b) => rank(a) - rank(b) || String(a.due || '').localeCompare(String(b.due || '')) || a.created_at - b.created_at);
}

function counts(rows, ts = now()) {
  const { today } = quickDates(ts);
  let undated = 0, late = 0;
  for (const t of rows) {
    if (!t.due) undated += 1;
    else if (t.due < today) late += 1;
  }
  return { open: rows.length, undated, late };
}

function countsForSpace(space, ts = now()) {
  const { today } = quickDates(ts);
  const row = crm().prepare(`
    SELECT COUNT(*) AS open,
           SUM(CASE WHEN due IS NULL OR due = '' THEN 1 ELSE 0 END) AS undated,
           SUM(CASE WHEN due IS NOT NULL AND due != '' AND due < ? THEN 1 ELSE 0 END) AS late
      FROM tasks WHERE space = ? AND status = 'needsAction'
  `).get(today, space);
  return { open: row.open || 0, undated: row.undated || 0, late: row.late || 0 };
}

const label = date => planner.shortDateFromDay(date);

function act(space, input, ts = now()) {
  const t = tasks.get(String(input.task || ''));
  if (!t || t.space !== space) throw new Error('Task not found');
  if (t.status !== 'needsAction') throw new Error('That task is no longer open');
  const revision = input.revision;
  if (input.do === 'start' || input.do === 'clear-start') {
    if (input.do === 'start' && !input.start_date) throw new Error('Choose a start date first');
    const updated = tasks.edit(t.id, { start_date: input.do === 'start' ? input.start_date : null, original_start_date: input.original_start_date, revision });
    return updated.start_date ? `“${t.title}” can start from ${label(updated.start_date)}.` : `Cleared the start date for “${t.title}”.`;
  }
  const d = quickDates(ts);
  const due = { today: d.today, tomorrow: d.tomorrow, nextweek: d.nextWeek, date: input.due || null, clear: null };
  if (input.do in due) {
    if (input.do === 'date' && !input.due) throw new Error('Choose a date first');
    tasks.edit(t.id, { due: due[input.do], revision });
    return due[input.do] ? `“${t.title}” is now due ${label(due[input.do])}.` : `“${t.title}” has no due date now.`;
  }
  if (input.do === 'done') {
    tasks.edit(t.id, { status: 'completed', revision });
    const recorded = require('./task-followups').record(t.id, input.said);
    return `Done: “${t.title}”.${recorded ? ' The Hub will check for follow-ups in a few minutes.' : ''}`;
  }
  if (input.do === 'drop') {
    tasks.edit(t.id, { status: 'deleted', revision });
    return `Dropped “${t.title}”. It is deleted in Google Tasks at the next sync.`;
  }
  throw new Error('Choose what to do with the task');
}

module.exports = { quickDates, list, counts, countsForSpace, act, label };
