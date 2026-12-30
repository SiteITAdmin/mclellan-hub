'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const questions = {
  ...require('./questions'),
  photo: require('../house/jev/photo.json'),
  pair: require('../house/jev/pair.json'),
  visual_kitchen: require('../house/jev/visual-kitchen.json'),
  visual_washroom: require('../house/jev/visual-washroom.json'),
  visual_outside: require('../house/jev/visual-outside.json'),
  visual_interior: require('../house/jev/visual-interior.json'),
};
const MODEL = 'jev-1.16.0';
const hash = value => createHash('sha256').update(value).digest('hex');
// Reserve a whole standard-context request before dispatch. Interrupted requests
// keep the reservation. 100M input tokens cost $4.20 at the standard rate.
const RESERVE = 65536;
const LIMIT = 100_000_000;

function decodeQuestions(questionMap, result) {
  if (result?.model !== MODEL) throw new Error('Unexpected Jev model');
  const values = {};
  for (const [id, q] of Object.entries(questionMap)) {
    const a = result.answers?.[id];
    if (q.type === 'choice') {
      const p = a?.confidence;
      if (a?.type !== 'choice' || !Number.isFinite(p) || p < 0 || p > 1 || !Object.hasOwn(q.criteria, a.choice)) {
        throw new Error('Invalid Jev answer');
      }
      values[id] = { value: a.choice, confidence: p };
    } else if (q.type === 'score') {
      const max = Array.isArray(q.criteria) ? q.criteria.length - 1 : -1;
      const p = a?.confidence;
      if (a?.type !== 'score' || max < 1 || !Number.isFinite(a.score) || a.score < 0 || a.score > max + 1e-6 ||
          !Number.isFinite(p) || p < 0 || p > 1) {
        throw new Error('Invalid Jev answer');
      }
      const clamped = Math.max(0, Math.min(max, Number(a.score)));
      values[id] = { score: clamped, max, normalized: Math.max(0, Math.min(1, clamped / max)), confidence: p };
    } else if (q.type === 'noul') {
      const p = a?.noul;
      if (a?.type !== 'noul' || !Number.isFinite(p) || p < 0 || p > 1) {
        throw new Error('Invalid Jev answer');
      }
      values[id] = p;
    } else {
      throw new Error('Unsupported Jev question type');
    }
  }
  return values;
}

function decode(type, result) {
  return decodeQuestions(questions[type], result);
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceAssetTokens(value, tokenMap, usedKeys) {
  if (typeof value === 'string') {
    const keys = Object.keys(tokenMap);
    if (!keys.length) return value;
    const re = new RegExp(keys.sort((a, b) => b.length - a.length).map(escapeRegExp).join('|'), 'g');
    return value.replace(re, match => {
      usedKeys.add(match);
      return tokenMap[match];
    });
  }
  if (Array.isArray(value)) return value.map(item => replaceAssetTokens(item, tokenMap, usedKeys));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = replaceAssetTokens(v, tokenMap, usedKeys);
    }
    return out;
  }
  return value;
}

function openClient({
  home = os.homedir(), fetcher = fetch, limit = LIMIT, logger = console,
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

  async function dispatch(id, { state, questionMap, wireAssets }) {
    const saved = db.prepare('SELECT answer FROM cache WHERE id=?').get(id);
    if (saved) {
      db.prepare('UPDATE cache SET used=unixepoch() WHERE id=?').run(id);
      stats.cached++;
      return JSON.parse(saved.answer);
    }
    if (stats.warning) return null;
    if (!db.prepare('UPDATE budget SET tokens=tokens+? WHERE id=1 AND tokens+?<=?').run(RESERVE, RESERVE, limit).changes) {
      stats.warning = 'Jev input budget reached';
      return null;
    }
    const hasImages = Object.keys(wireAssets).length > 0;
    stats.calls++;
    const response = await fetcher('https://api.typesafe.ai/v1/systemone', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        ...(hasImages ? { 'TypeSafe-Danger-Zone-Images': 'true' } : {}),
      },
      body: JSON.stringify({ model: MODEL, state, ...(hasImages ? { assets: wireAssets } : {}), questions: questionMap }),
    });
    if (!response.ok) {
      if (response.status < 500) db.prepare('UPDATE budget SET tokens=tokens-? WHERE id=1').run(RESERVE);
      logger?.warn?.('[jev-client] HTTP ' + response.status);
      if (![400, 413].includes(response.status)) stats.warning = 'Jev HTTP ' + response.status;
      return null;
    }
    const result = await response.json();
    const tokens = result.usage?.input_tokens;
    if (!Number.isSafeInteger(tokens) || tokens < 1 || tokens > RESERVE) throw new Error('Invalid Jev usage');
    db.prepare('UPDATE budget SET tokens=tokens-? WHERE id=1').run(RESERVE - tokens);
    stats.tokens += tokens;
    const values = decodeQuestions(questionMap, result);
    db.prepare('INSERT OR REPLACE INTO cache VALUES (?, ?, unixepoch())').run(id, JSON.stringify(values));
    return values;
  }

  function enqueueRequest(id, buildPayload) {
    if (!inflight.has(id)) {
      const task = Promise.resolve().then(() => dispatch(id, buildPayload())).catch(err => {
        logger?.warn?.('[jev-client] ' + (err?.message || String(err)));
        stats.warning = 'Jev request or response failed';
        return null;
      }).finally(() => inflight.delete(id));
      inflight.set(id, task);
    }
    return inflight.get(id);
  }

  return {
    stats,
    ask(type, photos, source) {
      const questionMap = questions[type];
      const id = hash(JSON.stringify([MODEL, questionMap, source, photos.map(p => hash(p.buf))]));
      return enqueueRequest(id, () => {
        const state = photos.length ? { source } : source;
        const wireAssets = {};
        photos.forEach((photo, i) => {
          const ref = randomUUID();
          state[type === 'photo' ? 'photo' : i ? 'second' : 'first'] = ref;
          wireAssets[ref] = { type: 'image', format: photo.mime === 'image/png' ? 'png' : 'jpg', data_base64: photo.buf.toString('base64') };
        });
        return { state, questionMap, wireAssets };
      });
    },
    askCustom({ questions: questionMap, state, assets = {} }) {
      const assetEntries = Object.keys(assets).sort().map(k => [k, hash(assets[k].buf)]);
      const id = hash(JSON.stringify([MODEL, questionMap, state, assetEntries]));
      return enqueueRequest(id, () => {
        const tokenMap = {};
        for (const k of Object.keys(assets)) tokenMap[k] = randomUUID();
        const usedKeys = new Set();
        const wireState = replaceAssetTokens(state, tokenMap, usedKeys);
        const wireQuestions = replaceAssetTokens(questionMap, tokenMap, usedKeys);
        const wireAssets = {};
        for (const k of usedKeys) {
          const asset = assets[k];
          if (!asset || !Buffer.isBuffer(asset.buf)) continue;
          wireAssets[tokenMap[k]] = {
            type: 'image',
            format: asset.mime === 'image/png' ? 'png' : 'jpg',
            data_base64: asset.buf.toString('base64'),
          };
        }
        return { state: wireState, questionMap: wireQuestions, wireAssets };
      });
    },
    budgetUsed() {
      const row = db.prepare('SELECT tokens FROM budget WHERE id = 1').get();
      return { tokens: Number(row?.tokens || 0), limit };
    },
    close: () => db.close(),
  };
}

module.exports = { openClient, decodeQuestions, MODEL, LIMIT };
