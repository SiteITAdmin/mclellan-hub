'use strict';

const express = require('express');
const { createRateLimiter } = require('../lib/security');
const muse = require('../lib/crm/muse-whatsapp');
const whatsapp = require('../lib/crm/whatsapp');

const router = express.Router();
const limit = createRateLimiter({ windowMs: 60 * 1000, max: 30, keyPrefix: 'muse-whatsapp' });

router.use('/api/crm/muse', (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
router.post('/api/crm/muse/whatsapp', limit, (req, res) => {
  try {
    const { key, code } = muse.authenticate(req.headers);
    if (!key) {
      console.warn('[muse-whatsapp] Authentication failed:', code);
      res.set('WWW-Authenticate', 'Bearer realm="Personal WhatsApp"');
      return res.status(401).json({ error: 'Unauthorized', code,
        hint: 'Use the full Hub key as a Bearer token or X-API-Key. Send only one of these headers.' });
    }
    if (whatsapp.isPaused()) return res.status(503).json({ error: 'WhatsApp access paused' });
    if (!req.is('application/json')) return res.status(415).json({ error: 'Send a JSON body' });
    res.json(muse.search(req.body, key));
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error('[muse-whatsapp] Search failed', err.code || 'unknown');
    res.status(500).json({ error: 'WhatsApp search unavailable' });
  }
});
router.use('/api/crm/muse', (req, res) => res.status(404).json({ error: 'Not found' }));

module.exports = router;
