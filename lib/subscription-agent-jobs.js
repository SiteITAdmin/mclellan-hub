'use strict';

// Durable pull queue for subscription work. The VPS prepares source-backed
// evidence packages; the Mac mini claims them and returns only model output.
// Generic features store raw output for the waiter; named synthesis features
// keep their specialised complete handlers.

const crypto = require('crypto');
const db = require('./db');
const { uuid } = require('./id');
const { isKnownFeature, resolveFeatureRunner } = require('./feature-runners');

// Version Old's briefing features had bespoke complete handlers; after the
// retool every job is raw output for a waiter.
const SPECIAL_COMPLETE = new Set();

const STALE_SEC = 15 * 60;
const DEFAULT_WAIT_POLL_MS = 1500;

function enabled() {
  return process.env.SUBSCRIPTION_AGENT_WORKER_ENABLED === '1'
    || process.env.SUBSCRIPTION_AGENT_WORKER_ENABLED === 'true';
}

function secretConfigured() {
  return !!String(process.env.SUBSCRIPTION_AGENT_WORKER_SECRET || '').trim();
}

function now() {
  return Math.floor(Date.now() / 1000);
}

function recoverStaleClaims(ts = now()) {
  return db.hub().prepare(`
    UPDATE subscription_agent_jobs
       SET status = 'pending', claim_token = NULL, claimed_at = NULL, claimed_by = NULL,
           error = COALESCE(error || ' | ', '') || 'claim expired; re-queued', updated_at = ?
     WHERE status = 'claimed' AND claimed_at < ?
  `).run(ts, ts - STALE_SEC).changes;
}

function featureAllowed(feature) {
  if (SPECIAL_COMPLETE.has(feature)) return true;
  if (isKnownFeature(feature)) return true;
  // Generic model-object / model-text jobs use the feature key from the caller.
  return /^[a-z0-9][a-z0-9_./-]{0,80}$/i.test(String(feature || ''));
}

function enqueue({ feature, dedupeKey, payload, mode = null }) {
  if (!featureAllowed(feature)) throw new Error(`Unsupported subscription feature: ${feature}`);
  const hub = db.hub();
  const key = String(dedupeKey || '').slice(0, 160);
  if (!key) throw new Error('subscription job dedupeKey is required');

  const existing = hub.prepare(`
    SELECT id, status FROM subscription_agent_jobs
     WHERE feature = ? AND dedupe_key = ? AND status IN ('pending', 'claimed')
     ORDER BY created_at DESC LIMIT 1
  `).get(feature, key);
  if (existing) return { queued: true, existing: true, jobId: existing.id, status: existing.status };

  const id = uuid();
  const ts = now();
  const body = { ...(payload || {}), mode: mode || payload?.mode || (SPECIAL_COMPLETE.has(feature) ? 'apply' : 'raw_output') };
  // What started this job (a click, the schedule, an incoming capture); see lib/job-origin.js.
  // Work started outside any tagged context (boot, scripts) is recorded as 'other'.
  if (!body.origin) body.origin = require('./job-origin').current() || { trigger: 'other' };
  // The choices on /models ride with the job; lane 1 also fills the old single-model
  // fields so a worker that predates lanes still runs the main choice.
  const route = require('./model-routes').forJob(feature, body);
  if (route?.lanes.length) {
    const [main] = route.lanes;
    Object.assign(body, { fn: route.fn, lanes: route.lanes, runner: main.runner, model: main.model, effort: main.effort });
  }
  // Bound packet size — never enqueue unbounded corpus dumps.
  const serialised = JSON.stringify(body);
  // A banking screenshot or set of listing photos travels as base64 inside the packet.
  const cap = ['crm_money_read', 'crm_house_photos', 'crm_house_visual', 'crm_boox_read'].includes(feature) ? 4_500_000 : 1_500_000;
  if (serialised.length > cap) {
    throw new Error(`subscription job payload too large (${serialised.length} bytes; max ${cap / 1e6}MB)`);
  }
  hub.prepare(`INSERT INTO subscription_agent_jobs
    (id, feature, dedupe_key, payload, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'pending', ?, ?)
  `).run(id, feature, key, serialised, ts, ts);
  return { queued: true, existing: false, jobId: id, status: 'pending' };
}

// Priority tiers for the single-lane Mac worker (lower claims first):
// 10 = interactive (site chat, Search ask, on-demand reports)
// 20 = time-critical morning (today's meeting prep, 06:45 narrative digests)
// 25 = morning work briefing (runs from 06:00 before the 07:15 digest wait; fast worker eligible)
// 30 = fresh capture & immediate actions (new sources, follow-ups, promises, task sizing)
// 50 = enrichment & background (task/job help, standings, money, house, connections)
function priorityFor(feature, payload = null) {
  const f = String(feature || '');
  const meta = payload?.meta && typeof payload.meta === 'object' ? payload.meta : {};
  if (f === 'chat' || f === 'hub_chat' || f.startsWith('hub_chat_')) return 10;
  if (f === 'crm_ask' || meta.ask) return 10;
  if (f === 'crm_report' && !meta.digest) return 10;
  if (f === 'crm_house_daft_fetch' || f === 'crm_house_daft_sold' || f === 'crm_house_eircode') return meta.background ? 28 : 12;
  if (f === 'crm_house_track' || f === 'crm_house_sold_check') return meta.background ? 28 : 12;
  if (f === 'crm_house_photos') return meta.background ? 28 : 15;
  if (f === 'crm_house_visual') return meta.background ? 29 : 14;
  if (f === 'crm_meeting_prep' || meta.meeting) return 20;
  if (f === 'crm_report' && meta.digest) return 20;
  if (f === 'crm_briefing_themes' || f === 'crm_briefing_search') return 25;
  if (f === 'crm_atomise' && !meta.isHistory && (meta.sourceId || meta.followups || meta.promiseClassify || meta.promiseCheck || meta.taskLength)) return 30;
  return 50;
}

function hasHighPriorityPending(maxPriority = 29) {
  const rows = db.hub().prepare(`SELECT feature, payload FROM subscription_agent_jobs WHERE status='pending'`).all();
  for (const r of rows) {
    if (priorityFor(r.feature, safeJson(r.payload)) <= maxPriority) return true;
  }
  return false;
}

function primaryActive(hub, prefix, silentSec, ts) {
  const like = `${String(prefix || 'mac:')}%`;
  const recentWorker = hub.prepare('SELECT 1 FROM model_workers WHERE id LIKE ? AND seen_at > ? LIMIT 1')
    .get(like, ts - silentSec);
  if (recentWorker) return true;
  // A primary worker mid-job does not call /claim until it finishes; treat its live claim as active
  // (recoverStaleClaims has already cleared claims older than STALE_SEC).
  const activeJob = hub.prepare("SELECT 1 FROM subscription_agent_jobs WHERE status = 'claimed' AND claimed_by LIKE ? LIMIT 1")
    .get(like);
  return !!activeJob;
}

// Let the destination poll for the job. A vanished or busy worker must not hold up local fallback.
const HANDOFF_GRACE_SEC = 60;
const STANDBY_HANDOFF_SEC = 15 * 60;
const MAX_HANDOFFS = 2;
const WORKER_LIVE_SEC = 180;

function handoffsFor(payload) {
  return Array.isArray(payload?.handoffs) ? payload.handoffs.filter(Boolean) : [];
}

function isStandby(hub, policy, ts) {
  return policy.silentSec !== null && primaryActive(hub, policy.primaryPrefix, policy.silentSec, ts);
}

function canClaim(policy, priority, payload, standby, ts) {
  if (policy.minPriority !== null && priority < policy.minPriority) return false;
  if (policy.maxPriority !== null && priority > policy.maxPriority) return false;
  const required = String(payload?.requiresWorkerCapability || '').trim().toLowerCase();
  if (required && !policy.capabilities.includes(required)) return false;
  return !standby || handoffsFor(payload).some(h => String(h.from || '').startsWith(policy.primaryPrefix)
    && ts - Number(h.at || 0) < STANDBY_HANDOFF_SEC);
}

function canTakeHandoff(payload, workerId, ts) {
  const last = handoffsFor(payload).at(-1);
  if (!last || ts - Number(last.at || 0) >= HANDOFF_GRACE_SEC) return true;
  return Array.isArray(last.targets) ? last.targets.includes(workerId) : last.from !== workerId;
}

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function claim({
  workerId = 'mac',
  limit = 1,
  maxPriority = null,
  minPriority = null,
  available = null,
  capabilities = null,
  onlyWhenPrimarySilentSec = null,
  primaryPrefix = 'mac:',
  health = null,
  ts = now(),
} = {}) {
  const hub = db.hub();
  // A standby worker waits while the primary is active — except for jobs the
  // primary has handed off because it cannot run their model right now.
  const policy = {
    maxPriority: positiveNumber(maxPriority),
    minPriority: positiveNumber(minPriority),
    capabilities: (Array.isArray(capabilities) ? capabilities : []).map(c => String(c || '').trim().toLowerCase()),
    silentSec: positiveNumber(onlyWhenPrimarySilentSec),
    primaryPrefix: String(primaryPrefix || 'mac:'),
  };
  const id = String(workerId).slice(0, 80);
  require('./model-routes').seen(id, available, ts, health, policy);
  recoverStaleClaims(ts);
  const standby = isStandby(hub, policy, ts);
  const jobs = [];
  // One job at a time by default — no uncontrolled parallel corpus processing.
  const take = Math.max(1, Math.min(1, Number(limit) || 1));
  for (let n = 0; n < take; n++) {
    const candidates = hub.prepare(`SELECT * FROM subscription_agent_jobs WHERE status='pending' ORDER BY created_at LIMIT 50`).all()
      .map(row => {
        const payload = safeJson(row.payload);
        return { row, payload, prio: priorityFor(row.feature, payload) };
      })
      .filter(c => canClaim(policy, c.prio, c.payload, standby, ts) && canTakeHandoff(c.payload, id, ts));
    if (!candidates.length) {
      if (standby && !jobs.length) return { ok: true, jobs: [], standby: true };
      break;
    }
    candidates.sort((a, b) => a.prio - b.prio || a.row.created_at - b.row.created_at);
    const row = candidates[0].row;
    const token = uuid();
    const changed = hub.prepare(`
      UPDATE subscription_agent_jobs
         SET status='claimed', claim_token=?, claimed_at=?, claimed_by=?, attempts=attempts+1, updated_at=?
       WHERE id=? AND status='pending'
    `).run(token, ts, id, ts, row.id).changes;
    if (!changed) continue;
    jobs.push({ id: row.id, feature: row.feature, claim_token: token, payload: JSON.parse(row.payload) });
  }
  return { ok: true, jobs };
}

function claimed(id, token) {
  const row = db.hub().prepare(`SELECT * FROM subscription_agent_jobs WHERE id=?`).get(String(id || ''));
  if (!row) return { ok: false, status: 404, error: 'job not found' };
  if (row.status !== 'claimed' || !token || row.claim_token !== String(token)) {
    return { ok: false, status: 403, error: 'invalid or expired claim' };
  }
  return { ok: true, row };
}

function getJob(jobId) {
  const row = db.hub().prepare(`SELECT * FROM subscription_agent_jobs WHERE id=?`).get(String(jobId || ''));
  if (!row) return null;
  return {
    id: row.id,
    feature: row.feature,
    status: row.status,
    attempts: row.attempts,
    claimed_by: row.claimed_by || null,
    error: row.error,
    result: row.result_json ? safeJson(row.result_json) : null,
    created_at: row.created_at,
    completed_at: row.completed_at,
  };
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return { raw: s }; }
}

async function complete({ jobId, claimToken, output, meta = null }) {
  const loaded = claimed(jobId, claimToken);
  if (!loaded.ok) return loaded;
  const { row } = loaded;
  const payload = JSON.parse(row.payload);
  const mode = payload.mode || (SPECIAL_COMPLETE.has(row.feature) ? 'apply' : 'raw_output');

  void mode;
  const result = {
    output: String(output || ''),
    meta: meta || null,
    feature: row.feature,
    completed_at: now(),
  };

  db.hub().prepare(`
    UPDATE subscription_agent_jobs
       SET status='completed', claim_token=NULL, completed_at=?, updated_at=?, result_json=?, error=NULL
     WHERE id=? AND claim_token=?
  `).run(now(), now(), JSON.stringify(result), row.id, String(claimToken));
  return { ok: true, jobId: row.id, result };
}

// Self-repair: a worker whose own copy of the main model cannot run (expired
// sign-in, usage limit, not installed) gives the job back for another live worker
// that reports that model available, instead of settling for a stand-in model.
// Returns released:false when no other machine can take it (the worker then uses
// its stand-in). Bounded: at most MAX_HANDOFFS moves per job.
function release({ jobId, claimToken, runner, model, reason, ts = now() }) {
  const loaded = claimed(jobId, claimToken);
  if (!loaded.ok) return loaded;
  const hub = db.hub();
  const payload = safeJson(loaded.row.payload);
  const handoffs = handoffsFor(payload);
  const from = loaded.row.claimed_by;
  const previous = handoffs.map(h => h.from);
  if (handoffs.length >= MAX_HANDOFFS || previous.includes(from)) {
    return { ok: true, released: false, why: 'already moved between machines' };
  }
  const tried = new Set([from, ...previous]);
  const runnerKey = String(runner || '').slice(0, 20);
  const handoff = { from, runner: runnerKey, reason: String(reason || '').slice(0, 120), at: ts };
  if (model) handoff.model = String(model).slice(0, 80);
  const moved = { ...payload, handoffs: [...handoffs, handoff] };
  const priority = priorityFor(loaded.row.feature, payload);
  const lane = handoff.model && `${runnerKey}/${handoff.model}`;
  const others = hub.prepare('SELECT id, available, health, claim_policy FROM model_workers WHERE seen_at > ?').all(ts - WORKER_LIVE_SEC)
    .filter(w => {
      if (tried.has(w.id) || safeJson(w.available)?.[runnerKey] !== true) return false;
      if (lane && safeJson(w.health)?.models?.[lane] > ts) return false;
      const policy = safeJson(w.claim_policy);
      return Array.isArray(policy?.capabilities) && canClaim(policy, priority, moved, isStandby(hub, policy, ts), ts);
    });
  if (!others.length) return { ok: true, released: false, why: `no other live worker can run ${runnerKey}` };
  handoff.targets = others.map(w => w.id);
  const changed = hub.prepare(`
    UPDATE subscription_agent_jobs
       SET status='pending', claim_token=NULL, claimed_at=NULL, claimed_by=NULL,
           attempts=MAX(attempts-1, 0), payload=?, updated_at=?
     WHERE id=? AND claim_token=?
  `).run(JSON.stringify(moved), ts, loaded.row.id, String(claimToken)).changes;
  if (!changed) return { ok: false, status: 409, error: 'claim changed' };
  const { machineName } = require('./model-routes');
  return { ok: true, released: true, to: [...new Set(others.map(w => machineName(w.id)))].join(' or ') };
}

function fail({ jobId, claimToken, error }) {
  const loaded = claimed(jobId, claimToken);
  if (!loaded.ok) return loaded;
  const ts = now();
  const attempts = Number(loaded.row.attempts || 1);
  const feature = loaded.row.feature;
  const payload = safeJson(loaded.row.payload);
  const runner = resolveFeatureRunner(feature);
  const overrideAttempts = Number(payload?.maxAttempts);
  const maxAttempts = Number.isInteger(overrideAttempts) && overrideAttempts >= 1
    ? overrideAttempts
    : Math.max(1, Number(runner.retries || 2));
  const status = attempts >= maxAttempts ? 'failed' : 'pending';
  db.hub().prepare(`
    UPDATE subscription_agent_jobs
       SET status=?, claim_token=NULL, claimed_at=NULL, claimed_by=NULL, completed_at=?, updated_at=?, error=?
     WHERE id=? AND claim_token=?
  `).run(
    status,
    status === 'failed' ? ts : null,
    ts,
    String(error || 'worker failed').slice(0, 1000),
    loaded.row.id,
    String(claimToken),
  );
  return { ok: true, jobId: loaded.row.id, status };
}

function cancel(jobId, reason = 'cancelled') {
  if (!jobId) return false;
  const ts = now();
  return db.hub().prepare(`
    UPDATE subscription_agent_jobs
       SET status='failed', completed_at=?, updated_at=?, error=?
     WHERE id=? AND status='pending'
  `).run(ts, ts, String(reason || 'cancelled').slice(0, 1000), String(jobId)).changes > 0;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Enqueue a raw-output job and wait for the Mac worker (or a local force-run).
 * Retries reuse the same immutable packet (same dedupe key / payload).
 * Never broadens scope and never falls back to OpenRouter.
 */
async function enqueueAndWait({
  feature,
  systemPrompt,
  userPrompt,
  timeoutMs,
  meta = null,
  dedupeKey = null,
} = {}) {
  const runner = resolveFeatureRunner(feature);
  const limit = timeoutMs || runner.timeoutMs || 180000;
  const key = dedupeKey || `wait:${feature}:${crypto.createHash('sha256')
    .update(String(systemPrompt || '') + '\0' + String(userPrompt || ''))
    .digest('hex')
    .slice(0, 40)}`;

  const payload = {
    mode: 'raw_output',
    systemPrompt: String(systemPrompt || ''),
    userPrompt: String(userPrompt || ''),
    meta: meta || null,
    runner: runner.runner,
    model: runner.model,
    effort: runner.effort,
    tier: runner.tier,
    maxInputChars: runner.maxInputChars,
    maxEvidenceRecords: runner.maxEvidenceRecords,
  };

  const queued = enqueue({ feature, dedupeKey: key, payload, mode: 'raw_output' });
  const started = Date.now();

  while (Date.now() - started < limit) {
    const job = getJob(queued.jobId);
    if (!job) throw new Error(`subscription job ${queued.jobId} disappeared`);
    if (job.status === 'completed') {
      const output = job.result?.output;
      if (output == null || output === '') throw new Error(`subscription job ${queued.jobId} completed with empty output`);
      return {
        text: String(output),
        runner: job.result?.meta?.runner || runner.runner,
        model: job.result?.meta?.model || runner.model,
        effort: job.result?.meta?.effort || runner.effort,
        tier: runner.tier,
        durationMs: Date.now() - started,
        jobId: queued.jobId,
        remote: true,
      };
    }
    if (job.status === 'failed') {
      throw new Error(job.error || `subscription job ${queued.jobId} failed`);
    }
    await sleep(DEFAULT_WAIT_POLL_MS);
  }
  throw new Error(`subscription job ${queued.jobId} timed out after ${limit}ms waiting for Mac worker`);
}

async function enqueueWorkerTask({ feature, dedupeKey, payload, timeoutMs = 35000, pollMs = 500 } = {}) {
  const queued = enqueue({ feature, dedupeKey, payload: { ...(payload || {}), maxAttempts: payload?.maxAttempts ?? 1 }, mode: 'raw_output' });
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const job = getJob(queued.jobId);
    if (!job) throw new Error(`worker job ${queued.jobId} disappeared`);
    if (job.status === 'completed') {
      return { output: String(job.result?.output || ''), meta: job.result?.meta || null, jobId: queued.jobId };
    }
    if (job.status === 'failed') {
      throw new Error(job.error || `worker job ${queued.jobId} failed`);
    }
    await sleep(pollMs);
  }
  throw new Error(`Home worker did not answer within ${Math.round(timeoutMs / 1000)}s — check dev-server fast worker and try again.`);
}

function queueStats() {
  const hub = db.hub();
  const rows = hub.prepare(`
    SELECT status, COUNT(*) AS n FROM subscription_agent_jobs GROUP BY status
  `).all();
  const byStatus = {};
  for (const r of rows) byStatus[r.status] = r.n;
  const pending = hub.prepare(
    "SELECT COUNT(*) AS n FROM subscription_agent_jobs WHERE status IN ('pending','claimed')"
  ).get().n;
  return { byStatus, pending };
}

module.exports = {
  enabled,
  secretConfigured,
  enqueue,
  claim,
  complete,
  release,
  fail,
  cancel,
  recoverStaleClaims,
  getJob,
  enqueueAndWait,
  enqueueWorkerTask,
  queueStats,
  priorityFor,
  hasHighPriorityPending,
  SPECIAL_COMPLETE,
  featureAllowed,
};
