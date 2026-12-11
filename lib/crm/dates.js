'use strict';

// Key dates: birthdays, anniversaries, renewals, deadlines. A view over date
// atoms, so every one of them traces back to the source that stated it.

const { crm, now } = require('./db');
const planner = require('./planner');

function upcoming(space, days = 7, t = now()) {
  const db = crm();
  const today = planner.local(t).date;
  const todayEpoch = planner.epoch(today);
  const until = planner.addDays(today, days);
  const matched = [];
  const rows = db.prepare(`SELECT * FROM atoms WHERE space = ? AND kind = 'date' AND status = 'active' AND COALESCE(valid_from, valid_until) IS NOT NULL`).all(space);
  for (const a of rows) {
    const stated = a.valid_from || a.valid_until;
    let on = stated;
    if (a.yearly) {
      // The next time this month and day comes round, whatever year was written down.
      on = `${today.slice(0, 4)}${stated.slice(4)}`;
      if (on < today) on = `${Number(today.slice(0, 4)) + 1}${stated.slice(4)}`;
    }
    if (on < today || on > until) continue;
    matched.push({ a, on });
  }
  if (!matched.length) return [];
  const ids = matched.map(m => m.a.id);
  const marks = ids.map(() => '?').join(',');
  const peopleByAtom = new Map();
  for (const r of db.prepare(`SELECT m.atom_id, p.id, p.name FROM atom_mentions m JOIN people p ON p.id = m.person_id WHERE m.atom_id IN (${marks}) AND m.status = 'resolved'`).all(...ids)) {
    let list = peopleByAtom.get(r.atom_id);
    if (!list) { list = []; peopleByAtom.set(r.atom_id, list); }
    list.push({ id: r.id, name: r.name });
  }
  const sourceByAtom = new Map();
  for (const r of db.prepare(`SELECT atom_id, source_id FROM atom_sources WHERE atom_id IN (${marks})`).all(...ids)) {
    if (!sourceByAtom.has(r.atom_id)) sourceByAtom.set(r.atom_id, r.source_id);
  }
  return matched.map(({ a, on }) => ({
    atom_id: a.id, statement: a.statement, on, yearly: !!a.yearly,
    inDays: Math.round((planner.epoch(on) - todayEpoch) / 86400),
    people: peopleByAtom.get(a.id) || [],
    source_id: sourceByAtom.get(a.id) || null,
  })).sort((x, y) => (x.on < y.on ? -1 : x.on > y.on ? 1 : 0));
}

const label = d => (d.inDays === 0 ? 'Today' : d.inDays === 1 ? 'Tomorrow' : planner.shortDateFromDay(d.on));

module.exports = { upcoming, label };
