'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const questions = { ...require('./questions'), photo: require('../house/jev/photo.json'), pair: require('../house/jev/pair.json') };
const MODEL = 'jev-1.16.0';
const hash = value => createHash('sha256').update(value).digest('hex');
// Reserve a whole standard-context request before dispatch. Interrupted requests
// keep the reservation. 100M input tokens cost $4.20 at the standard rate.
const RESERVE = 65536;
const LIMIT = 100_000_000;

function decode(type, result) {
  if (result?.model !== MODEL) throw new Error('Unexpected Jev model');
  const values = {};
  for (const [id, q] of Object.entries(questions[type])) {
    const a = result.answers?.[id];
    const p = q.type === 'choice' ? a?.confidence : a?.noul;
    if (a?.type !== q.type || !Number.isFinite(p) || p < 0 || p > 1 ||
        (q.type === 'choice' && !Object.hasOwn(q.criteria, a.choice))) throw new Error('Invalid Jev answer');
    values[id] = q.type === 'choice' ? { value: a.choice, confidence: p } : p;
  }
  return values;
}

function openClient({
  home = os.homedir(), fetcher = fetch, limit = LIMIT,
} = {}) {
  const key = fs.readFileSync(path.join(home, '.config/mclellan-hub/house/typesafe.key'), 'utf8').trim();
  if (!key) throw new Error('Missing Jev key');
  const dir = path.join(home, '.local/state/mclellan-hub/house');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(path.join(dir, 'jev.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS cache (id TEXT PRIMARY KEY, answer TEXT NOT NULL, used INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY, tokens INTEGER NOT NULL);
    INSERT OR IGNORE INTO budget VALUES (1,0);`);
  db.prepare('DELETE FROM cache WHERE used < unixepoch() - 180*86400').run();
  const stats = { model: MODEL, calls: 0, cached: 0, tokens: 0, warning: '' };
  const inflight = new Map();
  async function send(id, type, photos, source) {
    const saved = db.prepare('SELECT answer FROM cache WHERE id=?').get(id);
    if (saved) {
      db.prepare('UPDATE cache SET used=unixepoch() WHERE id=?').run(id);
      stats.cached++;
      return JSON.parse(saved.answer);
    }
    if (stats.warning) return null;
    const state = photos.length ? { source } : source, assets = {};
    photos.forEach((photo, i) => {
      const ref = randomUUID();
      state[type === 'photo' ? 'photo' : i ? 'second' : 'first'] = ref;
      assets[ref] = { type: 'image', format: photo.mime === 'image/png' ? 'png' : 'jpg', data_base64: photo.buf.toString('base64') };
    });
    if (!db.prepare('UPDATE budget SET tokens=tokens+? WHERE id=1 AND tokens+?<=?').run(RESERVE, RESERVE, limit).changes) {
      stats.warning = 'Jev input budget reached';
      return null;
    }
    stats.calls++;
    const response = await fetcher('https://api.typesafe.ai/v1/systemone', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...(photos.length ? { 'TypeSafe-Danger-Zone-Images': 'true' } : {}) },
      body: JSON.stringify({ model: MODEL, state, ...(photos.length ? { assets } : {}), questions: questions[type] }),
    });
    if (!response.ok) {
      if (response.status < 500) db.prepare('UPDATE budget SET tokens=tokens-? WHERE id=1').run(RESERVE);
      if (![400, 413].includes(response.status)) stats.warning = 'Jev HTTP ' + response.status;
      return null;
    }
    const result = await response.json();
    const tokens = result.usage?.input_tokens;
    if (!Number.isSafeInteger(tokens) || tokens < 1 || tokens > RESERVE) throw new Error('Invalid Jev usage');
    db.prepare('UPDATE budget SET tokens=tokens-? WHERE id=1').run(RESERVE - tokens);
    stats.tokens += tokens;
    const values = decode(type, result);
    db.prepare('INSERT OR REPLACE INTO cache VALUES (?, ?, unixepoch())').run(id, JSON.stringify(values));
    return values;
  }
  return {
    stats,
    ask(type, photos, source) {
      const id = hash(JSON.stringify([MODEL, questions[type], source, photos.map(p => hash(p.buf))]));
      if (!inflight.has(id)) {
        const task = send(id, type, photos, source).catch(() => {
          stats.warning = 'Jev request or response failed';
          return null;
        }).finally(() => inflight.delete(id));
        inflight.set(id, task);
      }
      return inflight.get(id);
    },
    close: () => db.close(),
  };
}

module.exports = { openClient, MODEL };
