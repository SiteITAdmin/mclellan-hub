'use strict';

const express = require('express');
const app = require('../lib/crm/boox-app');
const { createRateLimiter } = require('../lib/security');

const router = express.Router();

// The app asks every ten minutes while it is open; auth is the real gate.
const limiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 300, keyPrefix: 'boox-app' });

function requireDevice(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!process.env.HUB_BOOX_TOKEN) return res.status(503).json({ error: 'HUB_BOOX_TOKEN is not set on the Hub' });
  if (!app.secretOk(req.headers.authorization)) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

router.get('/api/crm/boox/sync', limiter, requireDevice, (req, res) => {
  try { res.json(app.sync()); }
  catch (err) { console.error('[boox-app] sync failed:', err); res.status(500).json({ error: 'Could not load the tablet snapshot' }); }
});

router.post("/api/crm/boox/pages", limiter, requireDevice, (req, res) => {
  const status = require("../lib/crm/boox-pages").accept(req.body);
  if (status !== 200) return res.status(status).json({ error: status === 409 ? "Page conflict" : "Invalid Work page" });
  const { id, revision } = req.body;
  res.json({ ok: true, id, revision });
});

module.exports = router;
