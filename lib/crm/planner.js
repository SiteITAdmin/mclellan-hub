'use strict';

// Works out when each open task gets done, around what is already in the
// diary. Pure: it is handed the current state and returns a whole new plan, so
// the plan can be thrown away and rebuilt on every run.

const TZ = 'Europe/Dublin';
const GRID = 5 * 60;
const DEFAULT_MINUTES = 30;
const MAX_PIECE = 90;
const WHOLE_UP_TO = 120;
const HORIZON_DAYS = 30;
const DEFAULT_HOURS = Object.freeze({
  workStart: '08:00', workEnd: '16:00',
  eveningStart: '18:30', eveningEnd: '21:00',
});
// A flexible appointment may land anywhere in the waking day, whichever space it is in.
const DAY_START = 8 * 60, DAY_END = 21 * 60;

const partsFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hour12: false,
});
const dublinDateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });
const shortDateFormat = new Intl.DateTimeFormat('en-IE', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' });
const shortDateUtcFormat = new Intl.DateTimeFormat('en-IE', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });
const shortDateTimeFormat = new Intl.DateTimeFormat('en-IE', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function dublinDate(ts = Math.floor(Date.now() / 1000)) {
  return dublinDateFormat.format(new Date(ts * 1000));
}

function shortDate(ts) {
  return shortDateFormat.format(new Date(ts * 1000));
}

function shortDateFromDay(date) {
  return shortDateUtcFormat.format(new Date(`${date}T12:00:00Z`));
}

function shortDateTime(ts) {
  return shortDateTimeFormat.format(new Date(ts * 1000));
}

function local(ts) {
  let year, month, day, hour, minute, weekday;
  for (const part of partsFormat.formatToParts(new Date(ts * 1000))) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'hour') hour = part.value;
    else if (part.type === 'minute') minute = part.value;
    else if (part.type === 'weekday') weekday = part.value;
  }
  return { date: `${year}-${month}-${day}`, minutes: (Number(hour) % 24) * 60 + Number(minute), weekend: weekday === 'Sat' || weekday === 'Sun', weekday };
}

// Dublin wall-clock time to epoch seconds. The offset is read at the guess and
// again at the answer, so the hour either side of a clock change comes out right.
function epoch(date, minutes = 0) {
  const [y, m, d] = date.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, 0, minutes) / 1000;
  const offset = ts => {
    const l = local(ts);
    const [ly, lm, ld] = l.date.split('-').map(Number);
    return Date.UTC(ly, lm - 1, ld, 0, l.minutes) / 1000 - Math.floor(ts / 60) * 60;
  };
  const first = wall - offset(wall);
  return wall - offset(first);
}

function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error('Use times like 08:30');
  return Number(m[1]) * 60 + Number(m[2]);
}

function normaliseHours(value = {}) {
  const hours = { ...DEFAULT_HOURS };
  for (const key of Object.keys(DEFAULT_HOURS)) if (value[key]) hours[key] = String(value[key]).trim();
  for (const [label, a, b] of [['Work hours', 'workStart', 'workEnd'], ['Evening hours', 'eveningStart', 'eveningEnd']]) {
    if (minutesOf(hours[b]) - minutesOf(hours[a]) < 15) throw new Error(`${label} must end after they start`);
  }
  return hours;
}

// When a space's tasks may be planned on one day, as [startMinute, endMinute] or null.
function windowFor(space, date, hours, workingDay = !local(epoch(date, 12 * 60)).weekend) {
  if (space !== 'work' && space !== 'personal') return [DAY_START, DAY_END];
  if (!workingDay) return null;
  return space === 'work' ? [minutesOf(hours.workStart), minutesOf(hours.workEnd)] : [minutesOf(hours.eveningStart), minutesOf(hours.eveningEnd)];
}

const ceil = ts => Math.ceil(ts / GRID) * GRID;

// Long tasks are done in sittings of at most 90 minutes, evenly sized.
function pieces(minutes) {
  if (minutes <= WHOLE_UP_TO) return minutes > 0 ? [minutes] : [];
  const n = Math.ceil(minutes / MAX_PIECE);
  const out = [];
  for (let i = 0, left = minutes; i < n; i += 1) {
    const size = Math.ceil(left / (n - i) / 5) * 5;
    out.push(size);
    left -= size;
  }
  return out;
}

/**
 * tasks:    [{ id, space, minutes, due, createdAt, startDate, notBefore }]  open tasks with optional earliest day and time
 * busy:     [{ start, end }]                                   fixed diary time, any space
 * flexible: [{ id, start, end }]                               appointments the Hub may move
 * existing: [{ id, taskId, start, end, pinned }]               the plan as it stands
 * nonWorkingDays: { work, personal } with the closed Dublin dates for each space
 */
function plan({ now, tasks = [], busy = [], flexible = [], existing = [], hours = DEFAULT_HOURS, days = HORIZON_DAYS, nonWorkingDays = {} }) {
  const today = local(now).date;
  const firstDayOutside = addDays(today, days);
  const horizon = epoch(firstDayOutside);
  const taken = busy.filter(b => b.end > now).map(b => ({ start: b.start, end: b.end }));
  const clash = (s, e) => {
    for (let i = 0; i < taken.length; i += 1) {
      const t = taken[i];
      if (t.start < e && t.end > s) return t;
    }
    return undefined;
  };
  const take = (s, e) => taken.push({ start: s, end: e });

  // Precompute day epochs and space windows once across the planning horizon so
  // findSlot doesn't repeatedly call Intl.DateTimeFormat for every task/piece.
  const workWin = [minutesOf(hours.workStart), minutesOf(hours.workEnd)];
  const eveWin = [minutesOf(hours.eveningStart), minutesOf(hours.eveningEnd)];
  const daySlots = [];
  const dayIndex = new Map();
  for (let i = 0, date = today; i < days; i += 1, date = addDays(date, 1)) {
    const startEpoch = epoch(date);
    if (startEpoch >= horizon) break;
    const weekend = (!nonWorkingDays.work || !nonWorkingDays.personal) && local(epoch(date, 12 * 60)).weekend;
    const workClosed = nonWorkingDays.work?.has(date) ?? weekend;
    const personalClosed = nonWorkingDays.personal?.has(date) ?? weekend;
    dayIndex.set(date, daySlots.length);
    daySlots.push({
      date,
      work: workClosed ? null : [epoch(date, workWin[0]), epoch(date, workWin[1])],
      personal: personalClosed ? null : [epoch(date, eveWin[0]), epoch(date, eveWin[1])],
      any: [epoch(date, DAY_START), epoch(date, DAY_END)],
    });
  }

  function findSlot(space, seconds, from) {
    const startDate = local(Math.max(from, now)).date;
    const idx = dayIndex.get(startDate);
    if (idx === undefined) return null;
    const key = space === 'work' ? 'work' : space === 'personal' ? 'personal' : 'any';
    for (let i = idx; i < daySlots.length; i += 1) {
      const w = daySlots[i][key];
      if (!w) continue;
      const end = w[1];
      let cursor = ceil(Math.max(w[0], from, now));
      while (cursor + seconds <= end) {
        const hit = clash(cursor, cursor + seconds);
        if (!hit) return cursor;
        cursor = ceil(hit.end);
      }
    }
    return null;
  }

  // Flexible appointments stay where they are unless something fixed lands on them.
  const moved = [];
  for (const f of [...flexible].sort((a, b) => a.start - b.start)) {
    if (f.start <= now) { take(f.start, f.end); continue; }
    if (!clash(f.start, f.end)) { take(f.start, f.end); continue; }
    const start = findSlot('any', f.end - f.start, f.start);
    if (start === null) { take(f.start, f.end); continue; }
    take(start, start + (f.end - f.start));
    moved.push({ id: f.id, start, end: start + (f.end - f.start) });
  }

  const open = new Map(tasks.map(t => [t.id, t]));
  const blocks = [];
  const covered = new Map();
  // Keep chosen times and let an automatic block already under way finish within its space's working day.
  for (const b of existing) {
    const task = open.get(b.taskId);
    if (!task || b.end <= now) continue;
    if (task.startDate && (local(b.start).date < task.startDate || b.start < (task.notBefore || 0))) continue;
    if (!b.pinned && (b.start > now || daySlots[0]?.[task.space] === null)) continue;
    blocks.push({ id: b.id, taskId: b.taskId, space: task.space, start: b.start, end: b.end, pinned: b.pinned ? 1 : 0 });
    take(b.start, b.end);
    covered.set(b.taskId, (covered.get(b.taskId) || 0) + (b.end - b.start) / 60);
  }

  const unplanned = [];
  const order = [...tasks].sort((a, b) => (a.due || '9999') < (b.due || '9999') ? -1 : (a.due || '9999') > (b.due || '9999') ? 1 : a.createdAt - b.createdAt);
  for (const task of order) {
    if (task.startDate >= firstDayOutside) continue;
    const used = new Set(blocks.filter(b => b.taskId === task.id).map(b => b.id));
    const left = Math.max(0, (task.minutes || DEFAULT_MINUTES) - (covered.get(task.id) || 0));
    let from = Math.max(now, task.notBefore || 0, task.startDate > today ? epoch(task.startDate) : 0);
    let n = 0;
    for (const minutes of pieces(Math.ceil(left / 5) * 5)) {
      const start = findSlot(task.space, minutes * 60, from);
      if (start === null) { unplanned.push(task.id); break; }
      while (used.has(`${task.id}:${n}`)) n += 1;
      const id = `${task.id}:${n}`;
      used.add(id);
      blocks.push({ id, taskId: task.id, space: task.space, start, end: start + minutes * 60, pinned: 0 });
      take(start, start + minutes * 60);
      from = start + minutes * 60;
    }
  }

  const dueEndCache = new Map();
  for (const b of blocks) {
    const due = open.get(b.taskId).due;
    if (!due) { b.late = 0; continue; }
    let dueEnd = dueEndCache.get(due);
    if (dueEnd === undefined) {
      dueEnd = epoch(addDays(due, 1));
      dueEndCache.set(due, dueEnd);
    }
    b.late = b.end > dueEnd ? 1 : 0;
  }
  blocks.sort((a, b) => a.start - b.start);
  return { blocks, moved, unplanned: [...new Set(unplanned)] };
}

module.exports = { plan, local, epoch, addDays, minutesOf, normaliseHours, windowFor, pieces, dublinDate, shortDate, shortDateFromDay, shortDateTime, DEFAULT_HOURS, DEFAULT_MINUTES, HORIZON_DAYS, TZ };
