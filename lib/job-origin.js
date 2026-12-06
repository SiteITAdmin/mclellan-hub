'use strict';

// What started a piece of work, carried through async calls so a model job
// records it at enqueue time without every caller passing it along:
//   click    — a signed-in person used the Hub (a button, a form, a page load)
//   schedule — the background job loop (lib/jobs.js), including work chained
//              from an earlier job
//   event    — something arrived from outside: a capture webhook, a device app
//   visitor  — an anonymous visitor on a public site (portfolio chat)
// Telemetry only: nothing decides behaviour from it.

const { AsyncLocalStorage } = require('node:async_hooks');

const store = new AsyncLocalStorage();

function run(origin, fn) {
  return store.run(Object.freeze({ ...origin }), fn);
}

function current() {
  return store.getStore() || null;
}

const EVENT_PATHS = [
  /^\/api\/krisp\/webhook\/?$/,
  /^\/api\/subscription-agent\//,
  /^\/api\/crm\/(?:boox|imessage|whatsapp)\//,
];

function forRequest(req) {
  const where = `${req.method} ${req.path}`.slice(0, 120);
  if (EVENT_PATHS.some(re => re.test(req.path))) return { trigger: 'event', where };
  if (req.session?.adminUser) return { trigger: 'click', where };
  return { trigger: 'visitor', where };
}

// Express middleware; mount after the session middleware.
function middleware(req, res, next) {
  run(forRequest(req), next);
}

module.exports = { run, current, forRequest, middleware };
