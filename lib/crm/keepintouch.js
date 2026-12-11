'use strict';

// Keep-in-touch: an optional cadence per person. The cadence is Douglas's own
// choice; who has drifted past it, and what cadence to suggest, are worked out
// from the sources each time and never stored.

const { crm, now } = require('./db');

const DAY = 86400;
const STEPS = [14, 28, 42, 56, 84, 126, 182, 364];
const MIN_CONTACTS = 4;
const MIN_USUAL_DAYS = 10;

function contactTimes(personId, space, since = 0) {
  return crm().prepare(`
    SELECT DISTINCT s.occurred_at AS t FROM identifiers i
      JOIN source_addresses a ON a.kind = i.kind AND a.value = i.value
      JOIN sources s ON s.id = a.source_id
     WHERE i.person_id = ? AND i.status = 'linked' AND s.space = ? AND s.occurred_at >= ? AND s.kind IN ('email','whatsapp','imessage','meeting')
     ORDER BY s.occurred_at
  `).all(personId, space, since).map(r => r.t);
}

// How often Douglas and this person are really in touch: the median gap between
// days with contact over the last year. People in daily contact need no reminder.
function usualGap(personId, space, t = now()) {
  const days = [...new Set(contactTimes(personId, space, t - 365 * DAY).map(x => Math.floor(x / DAY)))];
  if (days.length < MIN_CONTACTS) return null;
  const gaps = days.slice(1).map((d, i) => d - days[i]).sort((a, b) => a - b);
  return { usual: gaps[Math.floor(gaps.length / 2)], contacts: days.length };
}

function suggestion(person, t = now()) {
  if (person.cadence_days !== null && person.cadence_days !== undefined) return null;
  const g = usualGap(person.id, person.space, t);
  if (!g || g.usual < MIN_USUAL_DAYS) return null;
  return { days: STEPS.find(s => s >= g.usual * 1.25) || STEPS[STEPS.length - 1], ...g };
}

// 0 means Douglas has said this person needs no cadence, so it is never suggested again.
function setCadence(personId, days) {
  const n = Number(days);
  if (!Number.isInteger(n) || n < 0 || n > 730) throw new Error('Choose a cadence between 1 week and 2 years, or none');
  const changed = crm().prepare('UPDATE people SET cadence_days = ?, updated_at = unixepoch() WHERE id = ?').run(n, personId).changes;
  if (!changed) throw new Error('Person not found');
  require('./identity').log('cadence', personId, { days: n });
}

function drifting(space, t = now()) {
  const db = crm();
  const people = db.prepare('SELECT * FROM people_v WHERE space = ? AND cadence_days > 0').all(space);
  if (!people.length) return [];
  const lastByPerson = new Map(db.prepare(`
    SELECT i.person_id, MAX(s.occurred_at) AS last
      FROM people p
      JOIN identifiers i ON i.person_id = p.id AND i.status = 'linked'
      JOIN source_addresses a ON a.kind = i.kind AND a.value = i.value
      JOIN sources s ON s.id = a.source_id
     WHERE p.space = ? AND p.cadence_days > 0 AND s.space = ? AND s.kind IN ('email','whatsapp','imessage','meeting')
     GROUP BY i.person_id
  `).all(space, space).map(r => [r.person_id, r.last]));
  const out = [];
  for (const p of people) {
    // Someone never yet in contact is counted from the day the cadence could first apply.
    const last = lastByPerson.get(p.id) || p.created_at;
    const sinceDays = Math.floor((t - last) / DAY);
    const overDays = sinceDays - p.cadence_days;
    if (overDays > 0) out.push({ person: p, last, every: p.cadence_days, overDays, sinceDays });
  }
  return out.sort((a, b) => b.overDays - a.overDays);
}

function suggestions(space, limit = 3, t = now()) {
  const db = crm();
  const people = db.prepare('SELECT * FROM people_v WHERE space = ? AND cadence_days IS NULL ORDER BY name COLLATE NOCASE').all(space);
  if (!people.length) return [];
  const since = t - 365 * DAY;
  const daysByPerson = new Map();
  for (const r of db.prepare(`
    SELECT i.person_id, CAST(s.occurred_at / 86400 AS INTEGER) AS d
      FROM people p
      JOIN identifiers i ON i.person_id = p.id AND i.status = 'linked'
      JOIN source_addresses a ON a.kind = i.kind AND a.value = i.value
      JOIN sources s ON s.id = a.source_id
     WHERE p.space = ? AND p.cadence_days IS NULL AND s.space = ? AND s.occurred_at >= ? AND s.kind IN ('email','whatsapp','imessage','meeting')
     GROUP BY i.person_id, d
     ORDER BY i.person_id, d
  `).all(space, space, since)) {
    let list = daysByPerson.get(r.person_id);
    if (!list) { list = []; daysByPerson.set(r.person_id, list); }
    list.push(r.d);
  }
  const out = [];
  for (const p of people) {
    const days = daysByPerson.get(p.id);
    if (!days || days.length < MIN_CONTACTS) continue;
    const gaps = [];
    for (let i = 1; i < days.length; i += 1) gaps.push(days[i] - days[i - 1]);
    gaps.sort((a, b) => a - b);
    const usual = gaps[Math.floor(gaps.length / 2)];
    if (usual < MIN_USUAL_DAYS) continue;
    out.push({ person: p, days: STEPS.find(s => s >= usual * 1.25) || STEPS[STEPS.length - 1], usual, contacts: days.length });
    if (out.length >= limit) break;
  }
  return out;
}

const weeks = days => (days % 7 === 0 ? `${days / 7} ${days === 7 ? 'week' : 'weeks'}` : `${days} days`);

module.exports = { suggestion, suggestions, setCadence, drifting, usualGap, weeks, STEPS };
