'use strict';

const express = require('express');
const capture = require('../lib/crm/imessage');
const whatsapp = require('../lib/crm/whatsapp');
const { createRateLimiter } = require('../lib/security');

const router = express.Router();
const limiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 3000, keyPrefix: 'imessage-reader' });

router.use('/api/crm/imessage', limiter, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!whatsapp.secretOk(req.headers.authorization)) return res.status(401).json({ error: 'Unauthorized' });
  next();
});

router.post('/api/crm/imessage/heartbeat', (req, res) => {
  try { res.json(capture.heartbeat(req.body || {})); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/api/crm/imessage/message', (req, res) => {
  try { res.json(capture.receive(req.body || {})); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

module.exports = router;
