'use strict';

// Operational telemetry snapshot for the Orca Hub Ops watchdog.
// Strictly operational: job runs, heartbeats, worker health, queue depths, and
// sanitized alerts. No email bodies, task/project titles, or personal money data.

const { timingSafeEqual } = require('node:crypto');
const hubDb = require('../db');
const { crm, now, setting, SPACES } = require('./db');
const runs = require('./runs');
const views = require('./views');
const modelRoutes = require('../model-routes');
const whatsapp = require('./whatsapp');
const imessage = require('./imessage');
const wispr = require('./wispr');

function secretOk(header) {
  const token = process.env.HUB_ORCA_TOKEN;
  const match = /^Bearer [ \t]*([^\s]+)$/i.exec(header || '');
  if (!token || !match) return false;
  const expected = Buffer.from(token);
  const supplied = Buffer.from(match[1]);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const EMAIL_RE_G = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

// Remove any job/project/meeting titles or email addresses that Today's alerts
// include so operational telemetry never leaks personal or work content.
function sanitizeAlertText(text) {
  let s = String(text || '');
  s = s.replace(/The job "[^"]*" couldn't be read\./g, 'A job could not be read.');
  s = s.replace(/The facts filed under .+ couldn't be re-checked\./g, 'Facts filed under a project could not be re-checked.');
  s = s.replace(/^Meeting prep for .+$/s, 'Meeting prep could not be written.');
  s = s.replace(EMAIL_RE_G, '[mailbox]');
  return s;
}

function sanitizeAlertHref(href) {
  if (!href) return null;
  try {
    const u = new URL(String(href), 'http://hub.local');
    for (const [k, v] of [...u.searchParams.entries()]) {
      if (EMAIL_RE.test(v)) u.searchParams.set(k, v.replace(EMAIL_RE_G, '[mailbox]'));
    }
    const pathname = decodeURIComponent(u.pathname).replace(EMAIL_RE_G, '[mailbox]');
    return `${pathname}${u.search}`;
  } catch (_) {
    return sanitizeAlertText(String(href));
  }
}

function collectAlerts() {
  const seen = new Map();
  for (const space of SPACES) {
    let list = [];
    try { list = views.health(space) || []; } catch (err) {
      list = [{ level: 'bad', text: `Health check failed for ${space}: ${err.message}` }];
    }
    for (const item of list) {
      const text = sanitizeAlertText(item.text);
      const triage = item.triage === true;
      const key = `${triage ? 'triage' : item.level}:${text}`;
      if (seen.has(key)) {
        const prev = seen.get(key);
        if (!prev.spaces.includes(space)) prev.spaces.push(space);
        continue;
      }
      seen.set(key, {
        level: item.level === 'bad' ? 'bad' : 'warn',
        triage,
        text,
        spaces: [space],
        href: sanitizeAlertHref(item.href),
      });
    }
  }
  return [...seen.values()];
}

function collectJobs(t) {
  const all = runs.all();
  const crmJobs = Object.entries(all).map(([name, r]) => ({
    name: sanitizeAlertText(name),
    lastStarted: r.last_started || null,
    lastOk: r.last_ok || null,
    okAgeSec: r.last_ok ? Math.max(0, t - r.last_ok) : null,
    lastError: r.last_error ? sanitizeAlertText(r.last_error) : '',
    lastErrorAt: r.last_error_at || null,
    hasError: !!(r.last_error && (!r.last_ok || (r.last_error_at || 0) >= r.last_ok)),
  })).sort((a, b) => a.name.localeCompare(b.name));

  let recentSystemFailures = [];
  try {
    recentSystemFailures = hubDb.hub().prepare(`
      SELECT type, error, ran_at
        FROM system_jobs
       WHERE status = 'failed' AND ran_at >= ?
       ORDER BY ran_at DESC
       LIMIT 10
    `).all(t - 86400).map(r => ({
      type: r.type,
      error: sanitizeAlertText(r.error || ''),
      ranAt: r.ran_at,
    }));
  } catch (_) {}

  return { crm: crmJobs, recentSystemFailures };
}

// Which atomise path failed, so hub-ops can tell a code bug from a quote retry
// without reading crm.db. Matches the messages written in lib/crm/atoms.js.
function failureReason(error) {
  const e = String(error || '');
  if (/claims? quoted words that are not in this email/.test(e)) return 'quote_mismatch';
  if (/^Couldn't use the model's reply:/.test(e)) return 'reply_unusable';
  if (!e) return 'unknown';
  return 'worker_error';
}

// The error with quoted fragments and addresses removed: a JSON parse error or a
// CLI error can echo the model's text back, and that text is personal content.
function sanitizeSourceError(error) {
  const s = sanitizeAlertText(String(error || ''))
    .replace(/"[^"]*"/g, '"…"')
    .replace(/(^|[\s(:,])'[^']{12,}'/g, "$1'…'")
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > 160 ? `${s.slice(0, 159)}…` : s;
}

const FAILED_ITEMS_LIMIT = 10;

function collectQueues(t) {
  const db = crm();
  const sourcesByStatus = { pending: 0, queued: 0, failed: 0 };
  for (const row of db.prepare("SELECT atomise_status AS s, COUNT(*) AS n FROM sources WHERE atomise_status IN ('pending','queued','failed') GROUP BY atomise_status").all()) {
    sourcesByStatus[row.s] = row.n;
  }
  // Operational metadata only: no title, text, or participants.
  sourcesByStatus.failedItems = db.prepare(`
    SELECT id, space, kind, origin, atomise_attempts, atomise_error, created_at
      FROM sources WHERE atomise_status = 'failed'
     ORDER BY created_at DESC LIMIT ?
  `).all(FAILED_ITEMS_LIMIT).map(r => ({
    id: r.id,
    space: r.space,
    kind: r.kind,
    origin: sanitizeAlertText(r.origin),
    attempts: r.atomise_attempts || 0,
    reason: failureReason(r.atomise_error),
    error: sanitizeSourceError(r.atomise_error),
    ageSec: r.created_at ? Math.max(0, t - r.created_at) : null,
  }));

  const sub = { pending: 0, running: 0, failed24h: 0, oldestPendingAgeSec: null };
  try {
    const h = hubDb.hub();
    for (const row of h.prepare("SELECT status, COUNT(*) AS n FROM subscription_agent_jobs WHERE status IN ('pending','running') GROUP BY status").all()) {
      sub[row.status] = row.n;
    }
    sub.failed24h = h.prepare("SELECT COUNT(*) AS n FROM subscription_agent_jobs WHERE status = 'failed' AND updated_at >= ?").get(t - 86400)?.n || 0;
    const oldest = h.prepare("SELECT MIN(created_at) AS oldest FROM subscription_agent_jobs WHERE status = 'pending'").get()?.oldest;
    if (oldest) sub.oldestPendingAgeSec = Math.max(0, t - oldest);
  } catch (_) {}

  return { sources: sourcesByStatus, subscriptionAgent: sub };
}

function collectModels(t) {
  let workers = [];
  let activity = {};
  try {
    workers = modelRoutes.workers(t).map(w => ({
      id: w.id,
      machine: w.machine,
      live: w.live,
      seenAt: w.seenAt,
      ageSec: Math.max(0, t - w.seenAt),
      available: w.available,
    }));
    activity = modelRoutes.activity(t);
  } catch (_) {}

  const totals = { runs: 0, done: 0, failed: 0, waiting: 0, standIn: 0 };
  const issues = {};
  for (const [fn, a] of Object.entries(activity)) {
    totals.runs += a.runs;
    totals.done += a.done;
    totals.failed += a.failed;
    totals.waiting += a.waiting;
    totals.standIn += a.standIn;
    if (a.failed > 0 || a.standIn > 0) {
      issues[fn] = { runs: a.runs, failed: a.failed, standIn: a.standIn };
    }
  }
  return { workers, models7d: { ...totals, issues } };
}

function collectIntegrations(t) {
  const waHb = whatsapp.lastHeartbeat();
  const wa = {
    paused: whatsapp.isPaused(),
    lastHeartbeatAt: waHb?.at || null,
    ageSec: waHb?.at ? Math.max(0, t - waHb.at) : null,
    state: waHb?.whatsapp || null,
    lastError: waHb?.last_error ? sanitizeAlertText(waHb.last_error) : '',
  };
  const im = imessage.status();
  const imOut = {
    paused: im.paused,
    lastHeartbeatAt: im.heartbeat?.at || null,
    ageSec: im.heartbeat?.at ? Math.max(0, t - im.heartbeat.at) : null,
    error: im.heartbeat?.error ? sanitizeAlertText(im.heartbeat.error) : '',
  };
  const ws = wispr.status('work');
  const wisprOut = {
    connected: !!ws.connected,
    error: ws.error ? sanitizeAlertText(ws.error) : '',
  };
  let digest = null;
  try {
    const raw = JSON.parse(setting('digest_outcome') || 'null');
    if (raw && typeof raw === 'object') {
      digest = { day: raw.day || null, status: raw.status || null, at: raw.at || null };
    }
  } catch (_) {}
  return { whatsapp: wa, imessage: imOut, wispr: wisprOut, digest };
}

// Status reflects the Hub's own health only. Things waiting on Douglas (tasks
// that won't fit, chats to approve, transactions to check) are listed under
// `triage` but never wake the watchdog: hub-ops can't act on them, and they are
// already on Today.
function snapshot({ t = now() } = {}) {
  const all = collectAlerts();
  const alerts = all.filter(a => !a.triage).map(({ triage: _t, ...a }) => a);
  const triage = all.filter(a => a.triage).map(({ triage: _t, level: _l, ...a }) => a);
  const bad = alerts.filter(a => a.level === 'bad').length;
  const warn = alerts.filter(a => a.level === 'warn').length;
  const status = bad > 0 ? 'bad' : warn > 0 ? 'warn' : 'ok';
  const { workers, models7d } = collectModels(t);

  return {
    ok: true,
    status,
    silent: status === 'ok',
    summary: { bad, warn, triage: triage.length },
    serverTime: t,
    iso: new Date(t * 1000).toISOString(),
    uptimeSec: Math.floor(process.uptime()),
    alerts,
    triage,
    jobs: collectJobs(t),
    queues: collectQueues(t),
    workers,
    models7d,
    integrations: collectIntegrations(t),
  };
}

module.exports = { secretOk, snapshot, sanitizeAlertText, sanitizeAlertHref, failureReason, sanitizeSourceError };
