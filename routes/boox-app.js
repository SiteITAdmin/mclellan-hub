'use strict';

const express = require('express');
const multer = require('multer');
const app = require('../lib/crm/boox-app');
const boox = require('../lib/crm/boox');
const { createRateLimiter } = require('../lib/security');

const router = express.Router();

// The app asks every ten minutes while it is open; auth is the real gate.
const limiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 300, keyPrefix: 'boox-app' });
const uploadFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
}).single('file');

function requireDevice(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!process.env.HUB_BOOX_TOKEN) return res.status(503).json({ error: 'HUB_BOOX_TOKEN is not set on the Hub' });
  if (!app.secretOk(req.headers.authorization)) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

function handleUploadMiddleware(req, res, next) {
  uploadFile(req, res, err => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'Uploaded file exceeds 20 MB' });
    }
    return res.status(400).json({ error: err.message || 'Invalid file upload' });
  });
}

router.get('/api/crm/boox/sync', limiter, requireDevice, (req, res) => {
  try { res.json(app.sync()); }
  catch (err) { console.error('[boox-app] sync failed:', err); res.status(500).json({ error: 'Could not load the tablet snapshot' }); }
});

router.post('/api/crm/boox/opened', limiter, requireDevice, (req, res) => {
  try { res.json(app.opened(req.body)); }
  catch (err) { res.status(err.status || 400).json({ error: err.message || 'Invalid opened receipt' }); }
});

router.post('/api/crm/boox/upload', limiter, requireDevice, handleUploadMiddleware, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Attach a PDF or .note file' });
  try {
    const result = await boox.ingestUpload({
      filename: req.file.originalname,
      buffer: req.file.buffer,
      date: req.body?.date,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[boox-app] upload failed:', err);
    res.status(500).json({ error: 'Could not ingest uploaded note' });
  }
});

router.post("/api/crm/boox/pages", limiter, requireDevice, (req, res) => {
  const status = require("../lib/crm/boox-pages").accept(req.body);
  if (status !== 200) return res.status(status).json({ error: status === 409 ? "Page conflict" : "Invalid Work page" });
  const { id, revision } = req.body;
  res.json({ ok: true, id, revision });
});

module.exports = router;
