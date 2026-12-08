'use strict';

// Machine-to-machine endpoints for Orca Bots running on dev-server:
//   GET  /api/crm/health                — sanitized operational telemetry (hub-ops)
//   POST /api/crm/agent-runs/:id/result — return workbench output to a Task/Job (hub-workbench)

const express = require('express');
const orcaHealth = require('../lib/crm/orca-health');
const agentRuns = require('../lib/crm/agent-runs');
const { createRateLimiter } = require('../lib/security');

const router = express.Router();

const limiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 300, keyPrefix: 'orca-api' });

function requireOrca(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!process.env.HUB_ORCA_TOKEN) return res.status(503).json({ error: 'HUB_ORCA_TOKEN is not set on the Hub' });
  if (!orcaHealth.secretOk(req.headers.authorization)) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

router.get('/api/crm/health', limiter, requireOrca, (req, res) => {
  try {
    res.json(orcaHealth.snapshot());
  } catch (err) {
    console.error('[orca-api] health failed:', err);
    res.status(500).json({ error: 'Could not build health snapshot' });
  }
});

router.post('/api/crm/agent-runs/:id/result', limiter, requireOrca, (req, res) => {
  try {
    const run = agentRuns.recordResult(req.params.id, req.body || {});
    if (!run) return res.status(404).json({ error: 'Run not found' });
    res.json({ ok: true, run });
  } catch (err) {
    const code = err.status || 500;
    if (code >= 500) console.error('[orca-api] agent-run result failed:', err);
    res.status(code).json({ error: err.message || 'Could not save run result' });
  }
});

module.exports = router;
