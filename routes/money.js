'use strict';

// Standalone Personal Money tool at douglas.mclellan.scot/money, behind the
// site admin's Google sign-in.

const express = require('express');
const { createRateLimiter, requireSameOrigin } = require('../lib/security');
const { requireDouglasAuth, flash, consumeFlash, safeBack, fmt } = require('../lib/crm/route-helpers');
const icon = require('../lib/crm/icons');
const views = require('../lib/crm/views');
const money = require('../lib/crm/money');

const router = express.Router();
const writeLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 300, keyPrefix: 'money-write' });
const back = safeBack('/money');

router.use('/money', requireDouglasAuth, (req, res, next) => {
  consumeFlash(req, res, /\/(?:image|page|text)$/.test(req.path));
  res.locals.ago = views.ago;
  res.locals.fmt = fmt;
  res.locals.icon = icon;
  res.locals.space = 'personal';
  res.locals.toolSpace = 'personal';
  res.locals.base = '/money';
  next();
});

money.mount(router, { requireSameOrigin, writeLimiter, flash, back, base: '/money' });

module.exports = router;
