'use strict';

// Capture endpoints for the Hermes WhatsApp tap on the Mac
// (integrations/hermes-whatsapp/hub-tap.mjs). Bearer HERMES_WEBHOOK_SECRET.

const express = require('express');
const whatsapp = require('../lib/crm/whatsapp');
const selfChat = require('../lib/crm/self-chat');
const { createRateLimiter } = require('../lib/security');

const router = express.Router();

// A busy group can send bursts; auth is the real gate, this is a ceiling.
const tapLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 3000, keyPrefix: 'hermes-tap' });

function requireTapAuth(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!process.env.HERMES_WEBHOOK_SECRET) return res.status(503).json({ error: 'HERMES_WEBHOOK_SECRET is not set on the Hub' });
  if (!whatsapp.secretOk(req.headers.authorization)) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

router.use('/api/crm/whatsapp', tapLimiter, requireTapAuth);

router.post('/api/crm/whatsapp/heartbeat', (req, res) => {
  try { res.json(whatsapp.heartbeat(req.body || {})); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/api/crm/whatsapp/message', (req, res) => {
  try { res.json(whatsapp.receive(req.body || {})); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

router.post('/api/crm/whatsapp/outbox/claim', (req, res) => {
  try { res.json({ messages: selfChat.claim(req.body?.self_chat_ids) }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/api/crm/whatsapp/outbox/complete', (req, res) => {
  try {
    const body = req.body || {};
    selfChat.complete(body.id, body);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
