'use strict';

const { crm } = require('./db');
const { addDays, epoch, local } = require('./planner');

const LEAVE = /^(?:on )?(?:annual leave|leave|holiday|out of office|ooo|day off)$/i;
const OFFICE_CLOSED = /^(?:bank holiday|public holiday|office closed)$/i;
const OWNER_PREFIX = /^douglas(?: mclellan)?(?:\s*[:–—-]\s*|\s+)/i;
const OWNER_SUFFIX = /\s*[:–—-]\s*douglas(?: mclellan)?$/i;

// Gregorian computus. Ireland observes Easter Monday, the day after this date.
function easterSunday(year) {
  const century = Math.floor(year / 100);
  const metonic = year % 19;
  const yearOfCentury = year % 100;
  const solar = century - Math.floor(century / 4);
  const lunar = Math.floor((century - Math.floor((century + 8) / 25) + 1) / 3);
  const epact = (19 * metonic + solar - lunar + 15) % 30;
  const weekday = (32 + 2 * (century % 4) + 2 * Math.floor(yearOfCentury / 4) - epact - yearOfCentury % 4) % 7;
  const correction = Math.floor((metonic + 11 * epact + 22 * weekday) / 451);
  const date = epact + weekday - 7 * correction + 114;
  return new Date(Date.UTC(year, Math.floor(date / 31) - 1, date % 31 + 1)).toISOString().slice(0, 10);
}

function weekday(day) {
  return new Date(`${day}T12:00:00Z`).getUTCDay();
}

// https://www.workplacerelations.ie/en/what_you_should_know/public-holidays/
function isPublicHoliday(day) {
  const [year, month, date] = day.split('-').map(Number);
  if (['01-01', '03-17', '12-25', '12-26'].includes(day.slice(5))) return true;
  if (year >= 2023 && month === 2) {
    if (weekday(`${year}-02-01`) === 5) return date === 1;
    return date <= 7 && weekday(day) === 1;
  }
  if ([5, 6, 8].includes(month)) return date <= 7 && weekday(day) === 1;
  if (month === 10) return date >= 25 && weekday(day) === 1;
  return (month === 3 || month === 4) && day === addDays(easterSunday(year), 1);
}

function isLeave(event) {
  if (event.event_status === 'tentative' || event.end_at <= event.start_at) return false;
  if (event.event_type === 'outOfOffice') return !!event.solo;
  const title = event.title.trim();
  if (OFFICE_CLOSED.test(title)) return true;
  const ownTitle = title.replace(OWNER_PREFIX, '').replace(OWNER_SUFFIX, '');
  return LEAVE.test(ownTitle) && (ownTitle !== title || event.other_attendees === 0);
}

function leaveDays(from, to) {
  const events = crm().prepare(`
    SELECT title, start_at, end_at, solo, event_type, event_status, json_array_length(attendees) AS other_attendees
    FROM calendar_events
    WHERE all_day = 1 AND start_at < ? AND end_at > ?
  `).all(epoch(to), epoch(from));
  const days = new Set();
  for (const event of events) {
    if (!isLeave(event)) continue;
    const first = local(event.start_at).date;
    const last = local(event.end_at - 1).date;
    for (let day = first < from ? from : first; day <= last && day < to; day = addDays(day, 1)) days.add(day);
  }
  return days;
}

function isDayOff(day) {
  return isPublicHoliday(day) || leaveDays(day, addDays(day, 1)).has(day);
}

function isWeekend(day) {
  return [0, 6].includes(weekday(day));
}

function isWorkingDay(day) {
  return !isWeekend(day) && !isDayOff(day);
}

function nonWorkingDays(from, to) {
  const days = leaveDays(from, to);
  for (let day = from; day < to; day = addDays(day, 1)) {
    if (isWeekend(day) || isPublicHoliday(day)) days.add(day);
  }
  return days;
}

function nextWorkingDay(day) {
  while (!isWorkingDay(day)) day = addDays(day, 1);
  return day;
}

module.exports = { isPublicHoliday, isDayOff, isWorkingDay, nonWorkingDays, nextWorkingDay };
