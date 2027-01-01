require('dotenv').config();
// Fail closed: no OpenRouter hostname may be contacted by this process.
require('./lib/openrouter-guard').installOpenRouterNetworkGuard();
const express = require('express');
const session = require('express-session');
const path = require('path');
const BetterSqliteSessionStore = require('./lib/session-store');

const portfolioRouter = require('./routes/portfolio');
const adminRouter = require('./routes/admin');
const flightsRouter = require('./routes/flights');
const moneyRouter = require('./routes/money');
const houseRouter = require('./routes/house');
const workerRouter = require('./routes/worker');
const crmRouter = require('./routes/crm');
const booxAppRouter = require('./routes/boox-app');
const orcaApiRouter = require('./routes/orca-api');
const homeRouter = require('./routes/home');
const modelsRouter = require('./routes/models');
const whatsappCaptureRouter = require('./routes/whatsapp-capture');
const museWhatsappRouter = require('./routes/muse-whatsapp');
const mcpRouter = require('./routes/mcp');
const krispCaptureRouter = require('./routes/krisp-capture');
const imessageCaptureRouter = require('./routes/imessage-capture');
const { processJobs, seedJobs } = require('./lib/jobs');

const app = express();
const PORT = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === 'production';
const HOST = process.env.HOST || (isProduction ? '127.0.0.1' : '0.0.0.0');
const sessionSecret = process.env.SESSION_SECRET || (!isProduction ? 'local-dev-session-secret' : null);

if (!sessionSecret) {
  throw new Error('SESSION_SECRET must be set in production');
}

app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');

const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "img-src 'self' data: https:",
  "font-src 'self' https://fonts.gstatic.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com",
  "connect-src 'self'",
].join('; ');
const KRISP_WEBHOOK_RE = /^\/api\/krisp\/webhook\/?$/;

app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', CSP);
  if (isProduction) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { maxAge: isProduction ? '5m' : 0 }));
// /api/mcp handles its own auth, rate-limit, and 256 KB JSON body parser before
// any request body is parsed, so skip the global 10 MB JSON parser for it.
const globalJsonParser = express.json({ limit: '10mb' });
app.use((req, res, next) => {
  if (mcpRouter.isMcpPath(req.path)) return next();
  return globalJsonParser(req, res, next);
});
app.use(mcpRouter.mcpJsonErrorHandler);
app.use((err, req, res, next) => {
  if (req.path.startsWith('/api/crm/muse/') && err.status >= 400 && err.status < 500) {
    return res.set('Cache-Control', 'private, no-store').status(err.status).json({ error: 'Invalid request body' });
  }
  if (KRISP_WEBHOOK_RE.test(req.path) && ['entity.parse.failed', 'entity.too.large'].includes(err.type)) {
    return res.status(err.type === 'entity.too.large' ? 413 : 400).json({ error: err.type === 'entity.too.large' ? 'Payload too large' : 'Invalid JSON' });
  }
  next(err);
});
const globalUrlEncodedParser = express.urlencoded({ extended: true, limit: '10mb' });
app.use((req, res, next) => {
  if (mcpRouter.isMcpPath(req.path)) return next();
  return globalUrlEncodedParser(req, res, next);
});

app.use(session({
  store: new BetterSqliteSessionStore(),
  name: 'mclellan.sid',
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: isProduction ? 'auto' : false,
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  },
}));

// Tag the request so model jobs it starts record who started them.
app.use(require('./lib/job-origin').middleware);

// ── Hostname router ───────────────────────────────────────────────────────────
// douglas.mclellan.scot: portfolio, its admin, the signed-in landing page, the
// flight tracker, the personal CRM, and the Mac worker API. nakai.mclellan.scot: portfolio and its admin.
// rholdsworthconsulting.com is static and served by nginx directly.
function portfolioHost(req, res, next, user) {
  req.portfolioUser = user;
  if (user === 'douglas') {
    if (KRISP_WEBHOOK_RE.test(req.path)) return krispCaptureRouter(req, res, next);
    if (req.path.startsWith('/api/subscription-agent/')) return workerRouter(req, res, next);
    if (req.path === '/flights' || req.path.startsWith('/api/flights')) return flightsRouter(req, res, next);
    if (req.path === '/money' || req.path.startsWith('/money/')) return moneyRouter(req, res, next);
    if (req.path === '/house' || req.path.startsWith('/house/')) return houseRouter(req, res, next);
    if (req.path === '/home') return homeRouter(req, res, next);
    // The work-inbox reminder links here so no CRM path appears in that mailbox.
    if (req.path === '/go') {
      if (req.session?.adminUser === 'douglas') return res.redirect('/crm/turn');
      req.session.afterSignIn = '/crm/turn';
      return res.redirect('/admin/login');
    }
    if (req.path === '/models') return modelsRouter(req, res, next);
    if (req.path === '/crm' || req.path.startsWith('/crm/')) return crmRouter(req, res, next);
    if (req.path.startsWith('/api/crm/boox/')) return booxAppRouter(req, res, next);
    if (req.path === '/api/crm/health' || req.path.startsWith('/api/crm/agent-runs/')) return orcaApiRouter(req, res, next);
    if (req.path.startsWith('/api/crm/imessage/')) return imessageCaptureRouter(req, res, next);
    if (req.path.startsWith('/api/crm/whatsapp/')) return whatsappCaptureRouter(req, res, next);
    if (req.path.startsWith('/api/crm/muse/')) return museWhatsappRouter(req, res, next);
    if (req.path === '/api/mcp' || req.path === '/api/mcp/') return mcpRouter(req, res, next);
  }
  if (req.path.startsWith('/admin')) return adminRouter(req, res, next);
  return portfolioRouter(req, res, next);
}

app.use((req, res, next) => {
  const host = req.hostname;
  if (host === 'dchat.mclellan.scot' && KRISP_WEBHOOK_RE.test(req.path)) return krispCaptureRouter(req, res, next);
  if (host === 'douglas.mclellan.scot') return portfolioHost(req, res, next, 'douglas');
  if (host === 'nakai.mclellan.scot') return portfolioHost(req, res, next, 'nakai');

  // Local dev: ?portfolio=nakai picks the site; douglas otherwise.
  if (!isProduction && ['localhost', '127.0.0.1'].includes(host)) {
    if (req.query.portfolio) req.session.devPortfolio = req.query.portfolio === 'nakai' ? 'nakai' : 'douglas';
    return portfolioHost(req, res, next, req.session.devPortfolio || 'douglas');
  }
  res.status(404).send('Not found');
});

app.use((err, req, res, next) => {
  console.error('[error]', err.stack || err);
  res.status(500).send('Internal server error');
});

if (process.env.HUB_DISABLE_JOBS !== '1') {
  setInterval(() => processJobs().catch(err => console.error('[jobs] tick error:', err)), 60 * 1000);
  seedJobs();
} else {
  console.log('[scheduler] background jobs disabled by HUB_DISABLE_JOBS=1');
}

app.listen(PORT, HOST, () => {
  console.log(`mclellan-hub listening on ${HOST}:${PORT}`);
});
