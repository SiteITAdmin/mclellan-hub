'use strict';

// Shared middleware and formatting helpers for Douglas's Hub routes
// (CRM, Money, and House).

const DUBLIN_DAY_KEY = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin' });
const DUBLIN_TIME = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', hour: '2-digit', minute: '2-digit' });
const DUBLIN_SHORT_DATE = new Intl.DateTimeFormat('en-IE', {
  timeZone: 'Europe/Dublin',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});

function requireDouglasAuth(req, res, next) {
  if (req.portfolioUser === 'douglas' && req.session?.adminUser === 'douglas') return next();
  res.redirect('/admin/login');
}

function flash(req, text, level = 'ok') {
  req.session.crmFlash = { text, level };
}

function wantsJson(req) {
  return req.get('x-requested-with') === 'fetch' || String(req.get('accept') || '').includes('application/json');
}

function isPoll(req) {
  return req.get('x-requested-with') === 'poll';
}

// Consumes flash only on full HTML GET requests so background polls, JSON
// endpoints, POSTs, and asset/image fetches cannot silently discard a message.
function consumeFlash(req, res, skip = false) {
  if (skip || req.method !== 'GET' || wantsJson(req) || isPoll(req)) {
    res.locals.flash = null;
    return;
  }
  res.locals.flash = req.session.crmFlash || null;
  delete req.session.crmFlash;
}

function safeRedirect(candidate, allowedPrefixes, fallback) {
  const s = String(candidate || '');
  if (!s || s.includes('\\') || s.startsWith('//')) return fallback;
  const prefixes = Array.isArray(allowedPrefixes) ? allowedPrefixes : [allowedPrefixes];
  for (const p of prefixes) {
    if (p.endsWith('/')) {
      if (s.startsWith(p)) return s;
    } else if (s === p || s.startsWith(`${p}/`) || s.startsWith(`${p}?`) || s.startsWith(`${p}#`)) {
      return s;
    }
  }
  return fallback;
}

function safeBack(prefix) {
  return function back(req, res, fallback) {
    const ref = req.get('referer');
    if (ref) {
      try {
        if (new URL(ref, 'https://x').pathname.startsWith(prefix)) return res.redirect(ref);
      } catch { /* fall back */ }
    }
    res.redirect(fallback);
  };
}

function fmt(ts, style = 'short') {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const time = DUBLIN_TIME.format(d);
  if (style === 'time') return time;
  const nowMs = Date.now();
  const key = DUBLIN_DAY_KEY.format(d);
  if (key === DUBLIN_DAY_KEY.format(new Date(nowMs))) return style === 'date' ? 'Today' : `Today ${time}`;
  if (key === DUBLIN_DAY_KEY.format(new Date(nowMs - 86400000))) return style === 'date' ? 'Yesterday' : `Yesterday ${time}`;
  const day = DUBLIN_SHORT_DATE.format(d);
  return style === 'date' ? day : `${day} ${time}`;
}

module.exports = {
  requireDouglasAuth,
  flash,
  wantsJson,
  isPoll,
  consumeFlash,
  safeRedirect,
  safeBack,
  fmt,
};
