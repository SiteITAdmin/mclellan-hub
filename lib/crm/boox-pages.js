'use strict';

const { crm, now } = require('./db');
const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const fields = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));

function valid(p) {
  if (!fields(p, ['id','date','space','page','revision','paper','strokes','label']) ||
      p.space !== 'work' || typeof p.id !== 'string' || !/^[a-f0-9-]{36}$/.test(p.id) ||
      typeof p.date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(p.date) ||
      !Number.isFinite(Date.parse(p.date)) || new Date(p.date).toISOString().slice(0, 10) !== p.date ||
      !integer(p.page, 1, 999) || !integer(p.revision, 1, 2147483647) ||
      !['dots','ruled','blank'].includes(p.paper) || typeof p.label !== 'string' || p.label.length > 500 ||
      !Array.isArray(p.strokes) || p.strokes.length > 5000) return false;
  let total = 0;
  return p.strokes.every(s => {
    if (!fields(s, ['tool','meeting','points']) || !['pen','eraser'].includes(s.tool) ||
        typeof s.meeting !== 'string' || s.meeting.length > 1024 ||
        !Array.isArray(s.points) || !s.points.length || (total += s.points.length) > 80000) return false;
    let last = 0;
    return s.points.every(a => {
      if (!Array.isArray(a) || a.length !== 5) return false;
      const [x,y,pressure,wall,time] = a;
      if (!Number.isFinite(x) || x < 0 || x > 2100 || !Number.isFinite(y) || y < 0 || y > 2970 ||
          !Number.isFinite(pressure) || pressure < 0 || pressure > 16 ||
          !integer(wall, 1, 8640000000000000) || !integer(time, last, Number.MAX_SAFE_INTEGER)) return false;
      last = time;
      return true;
    });
  });
}

function accept(p) {
  if (!valid(p)) return 400;
  const payload = JSON.stringify(p);
  if (Buffer.byteLength(payload) > 9 * 1024 * 1024) return 413;
  const db = crm();
  return db.transaction(() => {
    const old = db.prepare('SELECT * FROM boox_work_pages WHERE (date=? AND page=?) OR id=?').all(p.date,p.page,p.id);
    if (old.length) {
      const row = old[0];
      if (old.length > 1 || row.id !== p.id || row.date !== p.date || row.page !== p.page ||
          row.revision > p.revision || (row.revision === p.revision && row.payload !== payload)) return 409;
      if (row.revision === p.revision) return 200;
    }
    const meeting = db.prepare('SELECT space FROM calendar_events WHERE id=?');
    for (const id of new Set(p.strokes.map(s => s.meeting).filter(Boolean))) {
      if (meeting.all(id).some(e => e.space !== 'work')) return 400;
    }
    db.prepare(`INSERT INTO boox_work_pages VALUES(?,?,?,?,?,?)
      ON CONFLICT(date,page) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,received_at=excluded.received_at`)
      .run(p.date,p.page,p.id,p.revision,payload,now());
    return 200;
  }).immediate();
}

module.exports = { accept };
