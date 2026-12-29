'use strict';

// Pull endpoints for the Mac mini subscription worker, which runs the
// Claude/Codex CLIs for the public sites' chat and JD analyser.

const express = require('express');
const jobs = require('../lib/subscription-agent-jobs');
const { createRateLimiter } = require('../lib/security');

const router = express.Router();

// The worker polls on a tight loop; auth is the real gate, this is a ceiling.
const workerLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 2000, keyPrefix: 'mac-worker' });

function requireWorkerAuth(req, res, next) {
  const secret = process.env.SUBSCRIPTION_AGENT_WORKER_SECRET;
  if (!secret) return res.status(503).json({ error: 'Subscription agent worker auth not configured' });
  if ((req.headers.authorization || '') !== `Bearer ${secret}`) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

router.post('/api/subscription-agent/worker/claim', requireWorkerAuth, workerLimiter, (req, res) => {
  try {
    const result = jobs.claim({
      workerId: req.body?.worker_id || 'mac',
      limit: req.body?.limit || 1,
      maxPriority: req.body?.max_priority ?? null,
      minPriority: req.body?.min_priority ?? null,
      available: req.body?.available ?? null,
      capabilities: Array.isArray(req.body?.capabilities) ? req.body.capabilities : [],
      onlyWhenPrimarySilentSec: req.body?.only_when_primary_silent_sec ?? null,
      primaryPrefix: req.body?.primary_prefix || 'mac:',
      health: req.body?.health && typeof req.body.health === 'object' ? req.body.health : null,
    });
    if (req.body?.quality === true && req.body.worker_id === 'dev-server-fast' && !result.jobs.length) {
      result.quality = require('../lib/crm/jev/quality').claim();
    }
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/api/subscription-agent/worker/quality', requireWorkerAuth, workerLimiter, (req, res) => {
  try {
    const ok = require('../lib/crm/jev/quality').complete(req.body);
    res.json({ ok });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/api/subscription-agent/worker/complete', requireWorkerAuth, workerLimiter, async (req, res) => {
  try {
    const result = await jobs.complete({
      jobId: req.body?.job_id,
      claimToken: req.body?.claim_token,
      output: req.body?.output,
      meta: req.body?.meta || null,
    });
    if (!result.ok) return res.status(result.status || 400).json(result);
    if (result.result?.feature === 'crm_house_visual') {
      try {
        require('../lib/crm/house/visual').onJobCompleted(req.body?.job_id);
      } catch (e) {
        console.error('[house-visual] advance failed:', e.message);
      }
    }
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Self-repair: give a job back for another machine when this one cannot run its model.
router.post('/api/subscription-agent/worker/release', requireWorkerAuth, workerLimiter, (req, res) => {
  try {
    const result = jobs.release({
      jobId: req.body?.job_id,
      claimToken: req.body?.claim_token,
      runner: req.body?.runner,
      model: req.body?.model,
      reason: req.body?.reason,
    });
    if (!result.ok) return res.status(result.status || 400).json(result);
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/api/subscription-agent/worker/fail', requireWorkerAuth, workerLimiter, (req, res) => {
  try {
    const result = jobs.fail({ jobId: req.body?.job_id, claimToken: req.body?.claim_token, error: req.body?.error });
    if (!result.ok) return res.status(result.status || 400).json(result);
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
