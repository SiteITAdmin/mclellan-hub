'use strict';

// Personal CRM at douglas.mclellan.scot/crm, behind the site admin's Google
// sign-in. Work and Personal are separate places; "Who is this?" is the only
// screen that shows both.

const express = require('express');
const multer = require('multer');
const { createRateLimiter, requireSameOrigin } = require('../lib/security');
const { requireDouglasAuth, flash, wantsJson, isPoll, consumeFlash, safeRedirect, safeBack, fmt } = require('../lib/crm/route-helpers');
const icon = require('../lib/crm/icons');
const inbox = require('../lib/crm/inbox');
const views = require('../lib/crm/views');
const review = require('../lib/crm/review');
const identity = require('../lib/crm/identity');
const sources = require('../lib/crm/sources');
const atoms = require('../lib/crm/atoms');
const orgs = require('../lib/crm/orgs');
const tasks = require('../lib/crm/tasks');
const promises = require('../lib/crm/promises');
const feedback = require('../lib/crm/promise-feedback');
const speakerCorrection = require('../lib/crm/speaker-correction');
const wispr = require('../lib/crm/wispr');
const calendar = require('../lib/crm/calendar');
const taskJobs = require('../lib/crm/task-jobs');
const planner = require('../lib/crm/planner');
const { crm } = require('../lib/crm/db');
const museWhatsapp = require('../lib/crm/muse-whatsapp');
const mcpKeys = require('../lib/crm/mcp-keys');

const router = express.Router();
const writeLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 300, keyPrefix: 'crm-write' });
const SPACES = ['work', 'personal'];
const back = safeBack('/crm');
const memoryStorage = multer.memoryStorage();
const identityUpload = multer({ storage: memoryStorage, limits: { fileSize: 2 * 1024 * 1024, files: 1 } }).single('file');
const transcriptFile = multer({ storage: memoryStorage, limits: { fileSize: 20 * 1024 * 1024, files: 1 } });
const upload = multer({ storage: memoryStorage, limits: { fileSize: 20 * 1024 * 1024, files: 5 } });

function spaceParam(req, res, next) {
  if (!SPACES.includes(req.params.space)) return res.status(404).send('Not found');
  res.locals.space = req.params.space;
  next();
}

const SWITCHABLE_SUBPATHS = new Set(['', '/calendar', '/tasks', '/tasks/review', '/tasks/new', '/meetings', '/people', '/projects', '/organisations', '/reports', '/captured', '/quality', '/search', '/note', '/promises', '/facts']);
function switchHref(req, targetSpace) {
  const fullPath = `${req.baseUrl || ''}${req.path || ''}`;
  const m = /^\/crm\/(work|personal)(\/.*)?$/.exec(fullPath);
  if (!m) return `/crm/${targetSpace}`;
  const sub = (m[2] || '').replace(/\/$/, '');
  if (SWITCHABLE_SUBPATHS.has(sub)) return `/crm/${targetSpace}${sub}`;
  const top = sub.split('/')[1];
  if (['people', 'projects', 'organisations', 'tasks', 'reports', 'meetings', 'captured'].includes(top)) return `/crm/${targetSpace}/${top}`;
  return `/crm/${targetSpace}`;
}

function speakerSuggestions(space) {
  const rows = crm().prepare('SELECT name, space FROM people ORDER BY (space = ?) DESC, name COLLATE NOCASE').all(space);
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const k = r.name.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(r.name); }
  }
  return out;
}

const SKIP_NAV_COUNTS_RE = /^\/(?:krisp|turn\/state|(?:work|personal)\/(?:money|house)(?:\/|$))|\/(?:download|pdf)$/;
router.use('/crm', requireDouglasAuth, (req, res, next) => {
  const skipHtmlChrome = req.method !== 'GET' || wantsJson(req) || isPoll(req) || req.path === '/' || SKIP_NAV_COUNTS_RE.test(req.path);
  consumeFlash(req, res, skipHtmlChrome);
  const counts = skipHtmlChrome ? { krispWaiting: 0, inboxCount: 0, turnCount: 0 } : inbox.navCounts();
  res.locals.krispWaiting = counts.krispWaiting;
  res.locals.inboxCount = counts.inboxCount;
  res.locals.turnCount = counts.turnCount;
  res.locals.switchWork = switchHref(req, 'work');
  res.locals.switchPersonal = switchHref(req, 'personal');
  res.locals.ago = views.ago;
  res.locals.fmt = fmt;
  res.locals.hueStyle = hueStyle;
  res.locals.icon = icon;
  res.locals.space = null;
  next();
});

function hueStyle(p) { return `--h:${Number(p?.hue) || 0}`; }

router.get('/crm/krisp', (req, res) => res.redirect('/crm/work/meetings'));
router.post('/crm/krisp/:id/classify', requireSameOrigin, writeLimiter, (req, res) => {
  const arr = v => (typeof v === 'string' ? [v] : Array.isArray(v) ? v : undefined);
  try { require('../lib/crm/krisp').classify(req.params.id, req.body.choice, { revision: req.body.revision, names: arr(req.body.names), speakerKeys: arr(req.body.speakerKeys) }); res.redirect(`/crm/${req.body.returnSpace === 'personal' ? 'personal' : 'work'}/meetings`); }
  catch (err) { res.status(err.status || 500).send(err.status ? err.message : 'Classification failed; transcript remains pending'); }
});

router.get('/crm/messages', (req,res) => res.render('crm/messages', {page:'settings',title:'Messages',imessage:require('../lib/crm/imessage').status()}));
router.post('/crm/messages/pause', requireSameOrigin, writeLimiter, (req,res) => {
  require('../lib/crm/db').setSetting('imessage_paused',req.body.paused==='1'?'1':'0');res.redirect('/crm/messages');
});

router.get('/crm/notifications', (req, res) => res.render('crm/notifications', {
  page: 'settings', title: 'Notifications', publicKey: require('../lib/crm/notifications').keys().publicKey,
  devices: require('../lib/crm/notifications').list(),
}));
router.post('/crm/notifications/subscribe', requireSameOrigin, writeLimiter, (req,res) => {
  try { res.json({ id: require('../lib/crm/notifications').subscribe(req.body.subscription,req.body.spaces) }); }
  catch(e) { res.status(400).json({error:e.message}); }
});
router.post('/crm/notifications/unsubscribe', requireSameOrigin, writeLimiter, (req, res) => {
  try {
    require('../lib/crm/notifications').remove(req.body?.endpoint);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.get('/crm/inbox', (req, res) => {
  const summary = inbox.summary();
  res.render('crm/inbox', { page: 'inbox', space: null, title: 'Inbox', summary });
});

router.get('/crm/settings', (req, res) => {
  const runs = require('../lib/crm/runs').all();
  const whatsapp = require('../lib/crm/whatsapp');
  const imports = require('../lib/crm/imports');
  const notifications = require('../lib/crm/notifications');
  const imessage = require('../lib/crm/imessage').status();
  const vendors = require('../lib/crm/vendors').count();
  res.render('crm/settings', {
    page: 'settings', space: null, title: 'Connections & setup',
    reviewCount: review.openCount(), vendorCount: vendors,
    whatsapp: { waiting: whatsapp.waitingCount(), hb: whatsapp.lastHeartbeat(), paused: whatsapp.isPaused() },
    imessage,
    imports: { waiting: imports.count(), connected: imports.connected(), run: runs.contacts_sync },
    notifications: { devices: notifications.list().length },
    mcp: { active: mcpKeys.activeKeyCount(), paused: mcpKeys.isPaused() },
    hasWorkCalendar: require('../lib/crm/config').calendars.some(c => c.space === 'work'),
  });
});

// ── MCP Connectors (/crm/mcp) ──────────────────────────────────────────────
router.get('/crm/mcp', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.render('crm/mcp', {
    page: 'mcp', space: null, title: 'MCP Connectors',
    paused: mcpKeys.isPaused(),
    keys: mcpKeys.listKeys(),
    audit: mcpKeys.recentAudit(50),
    scopes: mcpKeys.SCOPE_META,
    defaultScopes: mcpKeys.DEFAULT_SCOPES,
    defaultSpaces: mcpKeys.DEFAULT_SPACES,
    endpointUrl: `${tasks.baseUrl()}/api/mcp`,
  });
});

router.post('/crm/mcp/:action(pause|resume)', requireSameOrigin, writeLimiter, (req, res) => {
  const pausing = req.params.action === 'pause';
  mcpKeys.setPaused(pausing);
  flash(req, pausing ? 'MCP access is paused globally. External agents receive 503 until you resume.' : 'MCP access resumed.');
  res.redirect(303, '/crm/mcp');
});

router.post('/crm/mcp/keys', requireSameOrigin, writeLimiter, (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const { key, record } = mcpKeys.createKey({
      name: req.body.name,
      spaces: req.body.spaces ?? [],
      scopes: req.body.scopes ?? [],
    });
    return res.render('crm/mcp-key', {
      page: 'mcp', space: null, title: `MCP Key · ${record.name}`,
      key,
      record,
      endpointUrl: `${tasks.baseUrl()}/api/mcp`,
    });
  } catch (err) {
    flash(req, err.message, 'bad');
    return res.redirect(303, '/crm/mcp');
  }
});

router.post('/crm/mcp/keys/:id/:action(pause|resume)', requireSameOrigin, writeLimiter, (req, res) => {
  try {
    const pausing = req.params.action === 'pause';
    const rec = mcpKeys.updateKey(req.params.id, { paused: pausing });
    flash(req, pausing ? `Paused MCP key “${rec.name}”.` : `Resumed MCP key “${rec.name}”.`);
  } catch (err) {
    flash(req, err.message, 'bad');
  }
  res.redirect(303, '/crm/mcp');
});

router.post('/crm/mcp/keys/:id/update', requireSameOrigin, writeLimiter, (req, res) => {
  try {
    const rec = mcpKeys.updateKey(req.params.id, {
      name: req.body.name,
      spaces: req.body.spaces ?? [],
      scopes: req.body.scopes ?? [],
    });
    flash(req, `Updated MCP key “${rec.name}”.`);
  } catch (err) {
    flash(req, err.message, 'bad');
  }
  res.redirect(303, '/crm/mcp');
});

router.post('/crm/mcp/keys/:id/revoke', requireSameOrigin, writeLimiter, (req, res) => {
  try {
    const rec = mcpKeys.revokeKey(req.params.id);
    flash(req, `Revoked MCP key “${rec.name}”. It can no longer authenticate.`);
  } catch (err) {
    flash(req, err.message, 'bad');
  }
  res.redirect(303, '/crm/mcp');
});

router.get('/crm/imports', (req, res) => {
  const importsMod = require('../lib/crm/imports');
  const q = String(req.query.q || '').trim();
  const pageSize = 50;
  const pageNo = Math.max(0, Number(req.query.page) || 0);
  const total = importsMod.count({ q });
  const list = importsMod.list({ q, limit: pageSize, offset: pageNo * pageSize });
  res.render('crm/imports', {
    page: 'settings', title: 'Contacts and LinkedIn', imports: list, total, pageNo, pageSize, q,
    people: crm().prepare('SELECT id,name,space FROM people ORDER BY name COLLATE NOCASE').all(),
    connected: importsMod.connected(),
    run: require('../lib/crm/runs').all().contacts_sync,
  });
});
router.get('/crm/imports/contacts/connect', (req, res) => require('../lib/crm/contacts-connect').start(req, res));
router.post('/crm/imports/bulk-ignore', requireSameOrigin, writeLimiter, (req, res) => {
  try {
    const importsMod = require('../lib/crm/imports');
    const n = req.body.allPending === '1'
      ? importsMod.ignoreAllPending(req.body.provider || '')
      : importsMod.ignoreMany(req.body.ids);
    flash(req, n ? `Ignored ${n} imported ${n === 1 ? 'contact' : 'contacts'}.` : 'Nothing selected to ignore.');
  } catch (e) { flash(req, e.message, 'bad'); }
  res.redirect(`/crm/imports${req.body.q ? `?q=${encodeURIComponent(req.body.q)}` : ''}`);
});
router.post('/crm/imports/:id/decide', requireSameOrigin, writeLimiter, (req, res) => {
  let msg = 'Contact reviewed.', level = 'ok';
  try { require('../lib/crm/imports').decide(req.params.id, req.body); }
  catch (e) { msg = e.message; level = 'bad'; }
  if (wantsJson(req)) return res.status(level === 'bad' ? 400 : 200).json({ ok: level !== 'bad', message: msg });
  flash(req, msg, level);
  res.redirect(`/crm/imports${req.body.q ? `?q=${encodeURIComponent(req.body.q)}` : ''}`);
});
router.post('/crm/imports/linkedin', requireSameOrigin, writeLimiter, (req, res) => identityUpload(req, res, err => {
  try { if(err) throw new Error('Choose a Connections.csv file under 2 MB'); if(!req.file || !/\.csv$/i.test(req.file.originalname)) throw new Error('Choose the LinkedIn Connections.csv export');
    const n = require('../lib/crm/imports').linkedin(req.file.buffer); flash(req, `${n} connections read. Unmatched people wait for review.`);
  } catch(e) { flash(req,e.message,'bad'); }
  res.redirect('/crm/imports');
}));

router.get('/crm', (req, res) => res.redirect('/crm/work'));

// ── Your turn ──────────────────────────────────────────────────────────────
router.get('/crm/turn', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  delete req.session.afterSignIn;
  const turn = require('../lib/crm/turn').view();
  res.locals.turnCount = turn.items.length;
  res.render('crm/turn', { page: 'turn', space: null, title: 'Your turn', turn });
});

router.get('/crm/turn/state', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const turnLib = require('../lib/crm/turn');
  const r = turnLib.refresh(undefined, { opened: true });
  const score = turnLib.score();
  res.json({ ok: true, count: r.items.length, minutes: r.minutes, keys: r.items.map(i => i.key), score, bar: turnLib.bar(score) });
});

router.post('/crm/turn/target', requireSameOrigin, writeLimiter, (req, res) => {
  try {
    const n = require('../lib/crm/turn').setTarget(req.body.target);
    flash(req, `Your weekly target is now ${n} ${n === 1 ? 'day' : 'days'}.`);
  } catch (err) { flash(req, err.message, 'bad'); }
  res.redirect('/crm/turn');
});

// ── Who is this? ───────────────────────────────────────────────────────────
router.get('/crm/review', (req, res) => {
  const items = review.openItems();
  const automatedCount = items.filter(i => i.kind === 'person' && i.payload?.automated).length;
  const selected = items.find(i => i.id === req.query.item) || items[0] || null;
  let detail = null;
  if (selected) {
    const db = crm();
    detail = { item: selected, evidence: review.evidenceFor(selected), count: review.evidenceCount(selected) };
    if (selected.kind === 'person') {
      detail.lookalikes = identity.lookalikes(selected.payload.name, selected.payload.value);
      detail.suggestedOrg = orgs.orgForEmail(selected.space, selected.payload.value);
      detail.vendorDomain = selected.payload.kind === 'email' ? require('../lib/crm/vendors').companyDomain(selected.payload.value) : '';
      const lookIds = detail.lookalikes.map(l => l.id);
      const lookEmails = Object.fromEntries(lookIds.map(id => [id, []]));
      if (lookIds.length) {
        const ph = lookIds.map(() => '?').join(',');
        for (const r of db.prepare(`SELECT person_id, value FROM identifiers WHERE person_id IN (${ph}) AND kind = ?`).all(...lookIds, selected.payload.kind || 'email')) {
          lookEmails[r.person_id].push(r.value);
        }
      }
      detail.lookEmails = lookEmails;
    }
    if (selected.kind === 'mention') {
      const candIds = selected.payload.candidateIds || [];
      if (candIds.length) {
        const ph = candIds.map(() => '?').join(',');
        const byId = new Map(db.prepare(`SELECT * FROM people_v WHERE id IN (${ph})`).all(...candIds).map(p => [p.id, p]));
        const emailsByPerson = new Map();
        for (const r of db.prepare(`SELECT person_id, value FROM identifiers WHERE person_id IN (${ph}) AND kind = 'email'`).all(...candIds)) {
          if (!emailsByPerson.has(r.person_id)) emailsByPerson.set(r.person_id, []);
          emailsByPerson.get(r.person_id).push(r.value);
        }
        detail.candidates = candIds.map(id => byId.get(id)).filter(Boolean).map(p => ({ ...p, emails: emailsByPerson.get(p.id) || [] }));
      } else {
        detail.candidates = [];
      }
      const atomRow = db.prepare('SELECT * FROM atoms WHERE id = ?').get(selected.payload.atomId);
      detail.atom = atomRow ? views.withDetail([atomRow])[0] : null;
    }
    if (selected.kind === 'project') {
      const atomIds = (selected.payload.atomIds || []).slice(0, 5);
      if (atomIds.length) {
        const ph = atomIds.map(() => '?').join(',');
        const byId = new Map(db.prepare(`SELECT * FROM atoms WHERE id IN (${ph})`).all(...atomIds).map(a => [a.id, a]));
        detail.atoms = atomIds.map(id => byId.get(id)).filter(Boolean);
      } else {
        detail.atoms = [];
      }
    }
  }
  const peopleBySpace = Object.fromEntries(SPACES.map(s => [s, crm().prepare('SELECT id, name, org FROM people_v WHERE space = ? ORDER BY name COLLATE NOCASE').all(s)]));
  const orgsBySpace = Object.fromEntries(SPACES.map(s => [s, orgs.list(s)]));
  res.render('crm/review', { page: 'settings', space: null, items, automatedCount, selected, detail, peopleBySpace, orgsBySpace, vendorCount: require('../lib/crm/vendors').count(), title: 'Who is this?' });
});

router.post('/crm/review/ignore-automated', requireSameOrigin, writeLimiter, (req, res) => {
  try {
    const n = review.ignoreAutomated();
    const msg = n ? `Ignored ${n} automated ${n === 1 ? 'sender' : 'senders'}. Their mail won't be read.` : 'No automated senders waiting.';
    if (wantsJson(req)) return res.json({ ok: true, count: n, message: msg });
    flash(req, msg);
  } catch (err) {
    if (wantsJson(req)) return res.status(400).json({ ok: false, message: err.message });
    flash(req, err.message, 'bad');
  }
  res.redirect(safeRedirect(req.body.back, '/crm/', '/crm/review'));
});

router.post('/crm/review/:id', requireSameOrigin, writeLimiter, (req, res) => {
  let msg = 'Done';
  try {
    const body = {
      action: String(req.body.action || ''),
      name: req.body.name, space: req.body.space,
      orgId: req.body[`orgId_${req.body.space}`] || req.body.orgId, orgName: req.body.orgName,
      personId: req.body.personId,
      shownIds: [].concat(req.body.shownIds || []).map(String),
      wholeCompany: req.body.wholeCompany === '1',
    };
    const r = review.decide(req.params.id, body);
    const messages = { new: 'Added', same: 'Linked', ignore: 'Set aside for good', later: 'Moved to later', choose: 'Linked', none: 'Marked as nobody you know', add: 'Project added' };
    if (body.action === 'vendor') {
      const others = r.vendors - 1;
      msg = r.domain
        ? `Put in Vendors, with everyone at ${r.domain}${others ? ` (${others} more waiting)` : ''}. Nobody new from there will be asked about.`
        : 'Put in Vendors. Their mail won’t be read.';
    } else msg = messages[body.action] || 'Done';
    if (wantsJson(req)) return res.json({ ok: true, message: msg, personId: r.personId || null });
    flash(req, msg);
    if (r.personId && req.body.open === '1') {
      const p = crm().prepare('SELECT space FROM people WHERE id = ?').get(r.personId);
      return res.redirect(`/crm/${p.space}/people/${r.personId}`);
    }
  } catch (err) {
    if (wantsJson(req)) return res.status(400).json({ ok: false, message: err.message });
    flash(req, err.message, 'bad');
    return res.redirect(`/crm/review?item=${encodeURIComponent(req.params.id)}`);
  }
  res.redirect(safeRedirect(req.body.back, '/crm/', '/crm/review'));
});

// ── Vendors ────────────────────────────────────────────────────────────────
router.get('/crm/vendors', (req, res) => {
  const { people, domains } = require('../lib/crm/vendors').list();
  res.render('crm/vendors', { page: 'settings', space: null, people, domains, title: 'Vendors' });
});

router.post('/crm/vendors/:action(unmark|domain-remove)', requireSameOrigin, writeLimiter, (req, res) => {
  const vendors = require('../lib/crm/vendors');
  try {
    if (req.params.action === 'unmark') {
      const r = vendors.unmark(req.body.kind === 'phone' ? 'phone' : 'email', String(req.body.value || ''));
      flash(req, `${r.name || r.value} is back in Who is this?${r.lifted ? ` Everyone at ${r.lifted} will be asked about again too.` : ''}`);
    } else {
      vendors.removeDomain(req.body.domain);
      flash(req, `New people at ${req.body.domain} will be asked about again.`);
    }
  } catch (err) { flash(req, err.message, 'bad'); }
  res.redirect('/crm/vendors');
});

// ── WhatsApp (Hermes) ──────────────────────────────────────────────────────
router.get('/crm/whatsapp', (req, res) => {
  const whatsapp = require('../lib/crm/whatsapp');
  const { setting } = require('../lib/crm/db');
  res.render('crm/whatsapp', {
    page: 'settings', space: null, title: 'WhatsApp',
    chats: whatsapp.list(), hb: whatsapp.lastHeartbeat(), paused: whatsapp.isPaused(),
    museEnabled: museWhatsapp.enabled(),
    projectsBySpace: Object.fromEntries(SPACES.map(sp => [sp, crm().prepare('SELECT id, name FROM projects WHERE space = ? ORDER BY name COLLATE NOCASE').all(sp)])),
    lastMessage: Number(setting('whatsapp_last_message_at')) || null,
  });
});

router.post('/crm/whatsapp/muse/:action(create|revoke)', requireSameOrigin, writeLimiter, (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.params.action === 'revoke') {
    museWhatsapp.revoke();
    flash(req, 'Muse access revoked. Disconnect the connector in Muse as well.');
  } else if (!museWhatsapp.enabled()) {
    return res.render('crm/muse-key', {
      page: 'settings', space: 'personal', title: 'Connect Muse', key: museWhatsapp.issueKey(),
    });
  } else {
    flash(req, 'A Muse key already exists. Revoke it before creating another.', 'bad');
  }
  res.redirect(303, '/crm/whatsapp#muse');
});

router.post('/crm/whatsapp/chats/:id', requireSameOrigin, writeLimiter, (req, res) => {
  try {
    const whatsapp = require('../lib/crm/whatsapp');
    const action = String(req.body.action || '');
    // One select per space; the chosen space's select carries the project.
    const projectId = req.body[`project_${req.body.space}`] || req.body.project || null;
    if (action === 'project') {
      const p = whatsapp.setChatProject(req.params.id, projectId);
      flash(req, p ? `New messages from this chat are filed under ${p.name}.` : 'This chat no longer has a project.');
      return res.redirect('/crm/whatsapp');
    }
    const c = whatsapp.decide(req.params.id, { action, space: req.body.space, projectId });
    const name = c.is_self ? 'Your own chat' : (c.name || c.peer_phone || 'The chat');
    const msg = { approve: `${name} is approved for ${c.space === 'work' ? 'Work' : 'Personal'}. New messages are stored from now on.`, ignore: `${name} is ignored.`, waiting: `${name} is back in the waiting list.` }[req.body.action] || 'Done';
    if (wantsJson(req)) return res.json({ ok: true, message: msg });
    flash(req, msg);
  } catch (err) {
    if (wantsJson(req)) return res.status(400).json({ ok: false, message: err.message });
    flash(req, err.message, 'bad');
  }
  res.redirect('/crm/whatsapp');
});

router.post('/crm/whatsapp/:action(pause|resume)', requireSameOrigin, writeLimiter, (req, res) => {
  require('../lib/crm/whatsapp').setPaused(req.params.action === 'pause');
  flash(req, req.params.action === 'pause' ? 'WhatsApp capture is paused. The Hub refuses everything from Hermes until you resume.' : 'WhatsApp capture resumed.');
  res.redirect('/crm/whatsapp');
});

// ── Space screens ──────────────────────────────────────────────────────────
router.get('/crm/:space', spaceParam, (req, res) => {
  const space = req.params.space;
  const data = views.today(space);
  res.render('crm/today', { page: 'today', data, feedback: feedback.forLedger(space, data.ledger), greeting: views.greeting(), title: space === 'work' ? 'Work' : 'Personal' });
});

router.get('/crm/:space/people', spaceParam, (req, res) => {
  res.render('crm/people', { page: 'people', list: views.people(req.params.space, req.query.q), orgList: orgs.list(req.params.space), q: req.query.q || '', title: 'People' });
});

router.post('/crm/:space/people', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const space = req.params.space;
  try {
    const email = String(req.body.email || '').trim();
    if (email && identity.identifierRow('email', email)?.person_id) throw new Error(`${email} already belongs to someone`);
    const org = orgs.resolveChoice(space, { orgId: req.body.orgId, orgName: req.body.orgName })
      || (email ? orgs.orgForEmail(space, email) : null);
    const p = identity.createPerson({ space, name: req.body.name, orgId: org ? org.id : null });
    if (email) {
      identity.linkIdentifier(p.id, 'email', email);
      sources.releaseHeld(email, 'linked');
      crm().prepare("UPDATE review_items SET status = 'decided', decision = ?, decided_at = unixepoch() WHERE item_key = ? AND status = 'open'")
        .run(JSON.stringify({ action: 'new', personId: p.id, via: 'manual' }), sources.proposalKey('email', identity.identifierRow('email', email).value));
    }
    atoms.reresolveMentions(space);
    flash(req, `Added ${p.name}`);
    res.redirect(`/crm/${space}/people/${p.id}`);
  } catch (err) {
    flash(req, err.message, 'bad');
    res.redirect(`/crm/${space}/people`);
  }
});

router.get('/crm/:space/people/:id', spaceParam, (req, res) => {
  const p = views.person(req.params.id);
  if (!p) return res.status(404).send('Not found');
  if (p.space !== req.params.space) return res.redirect(`/crm/${p.space}/people/${p.id}`);
  res.render('crm/person', { page: 'people', p, orgList: orgs.list(p.space), unitChoices: p.org_id ? orgs.unitChoices(p.org_id) : [], title: p.name });
});

router.post('/crm/:space/people/:id/:action', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const { id, action, space } = req.params;
  const to = `/crm/${space}/people/${id}`;
  try {
    if (action === 'alias') { identity.addAlias(id, req.body.alias); atoms.reresolveMentions(space); flash(req, 'Alias added'); }
    else if (action === 'detach') {
      const value = String(req.body.value || '');
      const label = crm().prepare('SELECT label FROM identifiers WHERE kind = ? AND value = ?').get(req.body.kind || 'email', value)?.label || '';
      if (identity.detachIdentifier(id, req.body.kind || 'email', value)) {
        sources.proposePerson({ kind: req.body.kind || 'email', value, name: label, space, reason: 'Unlinked from a person' });
        flash(req, `${value} unlinked and sent back to Who is this?`);
      }
    } else if (action === 'edit') {
      const name = String(req.body.name || '').trim();
      if (!name) throw new Error('A person needs a name');
      crm().prepare('UPDATE people SET name = ?, role = ?, updated_at = unixepoch() WHERE id = ?')
        .run(name, String(req.body.role || '').trim(), id);
      const org = orgs.resolveChoice(space, { orgId: req.body.orgId, orgName: req.body.orgName });
      if (org !== undefined) orgs.setPersonOrg(id, org);
      const unitId = String(req.body.unitId || '');
      if (unitId && org === undefined) orgs.setPersonUnit(id, unitId === 'none' ? null : unitId);
      identity.log('edit_person', id, { name });
      atoms.reresolveMentions(space);
      flash(req, 'Saved');
    } else if (action === 'join' || action === 'leave') {
      const facts = require('../lib/crm/facts');
      const { project } = facts[action === 'join' ? 'addMember' : 'removeMember'](req.body.projectId, id, space);
      flash(req, action === 'join' ? `Added to ${project.name}` : `Taken off ${project.name}`);
    } else if (action === 'cadence') {
      require('../lib/crm/keepintouch').setCadence(id, req.body.days);
      const msg = Number(req.body.days) ? 'Keep-in-touch saved' : 'No keep-in-touch for this person';
      if (wantsJson(req)) return res.json({ ok: true, message: msg });
      flash(req, msg);
    } else if (action === 'email') {
      const email = String(req.body.email || '').trim();
      identity.linkIdentifier(id, 'email', email);
      sources.releaseHeld(email, 'linked');
      flash(req, 'Email added');
    } else return res.status(404).send('Not found');
  } catch (err) {
    if (wantsJson(req)) return res.status(400).json({ ok: false, message: err.message });
    flash(req, err.message, 'bad');
  }
  res.redirect(safeRedirect(req.body.back, '/crm/', to));
});

// ── Organisations ──────────────────────────────────────────────────────────
router.get('/crm/:space/organisations', spaceParam, (req, res) => {
  res.render('crm/organisations', { page: 'organisations', list: orgs.list(req.params.space), title: 'Organisations' });
});

router.post('/crm/:space/organisations', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const space = req.params.space;
  try {
    const org = orgs.createOrg(space, req.body.name);
    if (String(req.body.domain || '').trim()) orgs.addDomain(org.id, req.body.domain);
    flash(req, `Added ${org.name}`);
    return res.redirect(`/crm/${space}/organisations/${org.id}`);
  } catch (err) { flash(req, err.message, 'bad'); }
  res.redirect(`/crm/${space}/organisations`);
});

function renderOrg(req, res, unitId) {
  const o = views.organisation(req.params.id, unitId);
  if (!o) return res.status(404).send('Not found');
  if (o.space !== req.params.space) return res.redirect(`/crm/${o.space}/organisations/${o.id}`);
  const others = unitId
    ? crm().prepare("SELECT id, name, org, dept, team FROM people_v WHERE org_id = ? AND COALESCE(unit_id, '') != ? ORDER BY name COLLATE NOCASE").all(o.id, unitId)
    : crm().prepare('SELECT id, name, org FROM people_v WHERE space = ? AND (org_id IS NULL OR org_id != ?) ORDER BY name COLLATE NOCASE').all(o.space, o.id);
  res.render('crm/organisation', { page: 'organisations', o, others, unitChoices: orgs.unitChoices(o.id), title: o.unit ? o.unit.name : o.name });
}

router.get('/crm/:space/organisations/:id', spaceParam, (req, res) => renderOrg(req, res, null));
router.get('/crm/:space/organisations/:id/units/:unitId', spaceParam, (req, res) => renderOrg(req, res, req.params.unitId));

router.post('/crm/:space/organisations/:id/:action', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const { id, action, space } = req.params;
  try {
    const org = orgs.get(id);
    if (!org || org.space !== space) return res.status(404).send('Not found');
    if (action === 'rename') { orgs.rename(id, req.body.name); flash(req, 'Saved'); }
    else if (action === 'domain') { const d = orgs.addDomain(id, req.body.domain); flash(req, `${d} added. New people from it will be suggested for ${org.name}.`); }
    else if (action === 'undomain') { orgs.removeDomain(id, req.body.domain); flash(req, 'Domain removed'); }
    else if (action === 'member') {
      const pid = String(req.body.personId || '');
      const current = crm().prepare('SELECT org_id FROM people WHERE id = ?').get(pid);
      if (!current || current.org_id !== org.id) orgs.setPersonOrg(pid, org);
      if (req.body.unitId) orgs.setPersonUnit(pid, String(req.body.unitId));
      flash(req, 'Linked');
    }
    else if (action === 'unmember') { orgs.setPersonOrg(String(req.body.personId || ''), null); flash(req, 'Unlinked'); }
    else if (action === 'person-unit') {
      orgs.setPersonUnit(String(req.body.personId || ''), req.body.unitId === 'none' ? null : String(req.body.unitId || ''));
      flash(req, 'Moved');
    }
    else if (action === 'unit') {
      const u = orgs.addUnit(id, { name: req.body.name, parentId: req.body.parentId || null });
      flash(req, `${u.kind === 'team' ? 'Team' : 'Department'} ${u.name} added`);
    }
    else if (action === 'unit-rename') { orgs.renameUnit(String(req.body.unitId || ''), req.body.name); flash(req, 'Saved'); }
    else if (action === 'unit-remove') {
      const u = orgs.getUnit(String(req.body.unitId || ''));
      if (!u || u.org_id !== id) throw new Error('No such department or team');
      const moved = orgs.removeUnit(u.id);
      flash(req, `${u.name} removed${moved ? `; ${moved} ${moved === 1 ? 'person' : 'people'} moved up a level` : ''}`);
      return res.redirect(`/crm/${space}/organisations/${id}`);
    }
    else return res.status(404).send('Not found');
  } catch (err) { flash(req, err.message, 'bad'); }
  const orgBase = `/crm/${space}/organisations/${id}`;
  res.redirect(safeRedirect(req.body.back, orgBase, orgBase));
});

router.get('/crm/:space/quality', spaceParam, (req, res) => {
  const data = require('../lib/crm/jev/quality').report(req.params.space);
  const tab = ['emails','all','reviewed','waiting'].includes(req.query.tab) ? req.query.tab : 'review';
  const pageNumber = Math.max(1, parseInt(req.query.p,10) || 1);
  res.render('crm/quality', { page:'quality', title:'Quality checks', data, tab, pageNumber });
});

router.post('/crm/:space/quality', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const quality = require('../lib/crm/jev/quality');
  const { space } = req.params;
  const { action,id } = req.body;
  const tab = ['emails','all','reviewed','waiting'].includes(req.body?.tab) ? req.body.tab : '';
  if (['pause','start'].includes(action)) {
    quality.enable(space,action === 'start');
    flash(req, action === 'start' ? 'Checking new records from now on.' : 'Private checks paused in this space.');
  } else if (typeof id !== 'string' || !quality.decide(space,id,action)) {
    flash(req,'That check has changed. Please refresh.','bad');
  } else flash(req,'Review updated. Source records are unchanged.');
  res.redirect('/crm/' + space + '/quality' + (tab ? '?tab=' + tab : ''));
});

router.get('/crm/:space/captured', spaceParam, (req, res) => {
  const filter = req.query.filter === 'attention' ? 'attention' : '';
  res.render('crm/captured', { page: 'captured', list: views.captured(req.params.space, { limit: 200, filter }), filter, title: 'Captured' });
});

router.get('/crm/:space/sources/:id', spaceParam, (req, res) => {
  const s = views.source(req.params.id);
  // An old link to one part of a transcript leads to the joined transcript.
  const joined = s ? null : require('../lib/crm/transcript-merge').joinedInto(req.params.id);
  if (joined) return res.redirect(`/crm/${joined.space}/sources/${joined.id}`);
  if (!s || s.space !== req.params.space) return res.status(404).send('Not found');
  const speakers = speakerCorrection.review(s.id);
  res.render('crm/source', {
    krispRaw: ['krisp', 'wispr', 'transcript'].includes(s.origin) ? require('../lib/crm/krisp').rawForSource(s) : null,
    meeting: s.kind === 'meeting' ? require('../lib/crm/meetings').eventFor(s) : null,
    speakers,
    speakerPeople: speakers && speakers.labels.length ? speakerSuggestions(req.params.space) : [],
    page: 'captured', s, title: s.title,
  });
});

router.post('/crm/:space/sources/:id/speaker-names', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const fallback = `/crm/${req.params.space}/sources/${encodeURIComponent(req.params.id)}`;
  try {
    const s = crm().prepare('SELECT id, space FROM sources WHERE id = ?').get(req.params.id);
    if (!s || s.space !== req.params.space) throw new Error('Source not found');
    const labels = [].concat(req.body.label || []);
    const names = [].concat(req.body.name || []);
    if (labels.length !== names.length) throw new Error('Reload the page and name the speakers again');
    const typed = labels.map((label, i) => ({ label: String(label), name: String(names[i] || '') }));
    // A cleared box means "leave this one", not a request to save an empty name.
    const blank = typed.filter(x => !x.name.trim()).length;
    const mapping = typed.filter(x => x.name.trim() && x.name.trim() !== x.label.trim());
    const left = blank ? ` ${blank === 1 ? 'A box left empty was' : `${blank} boxes left empty were`} kept as before.` : '';
    if (!mapping.length) { flash(req, `No speaker name was changed.${left}`); return res.redirect(fallback); }
    const done = speakerCorrection.correct(s.id, mapping, { merge: req.body.merge === '1' });
    const changed = done.mapping.map(x => `${x.label} is ${x.name}`).join('; ');
    const shared = done.skippedAtoms.length
      ? ` ${done.skippedAtoms.length} fact${done.skippedAtoms.length === 1 ? ' is' : 's are'} shared with other evidence and left unchanged.` : '';
    const elsewhere = done.otherSpaceParts
      ? ` ${done.otherSpaceParts === 1 ? 'One part' : `${done.otherSpaceParts} parts`} of this meeting in the other space ${done.otherSpaceParts === 1 ? 'was' : 'were'} left unchanged.` : '';
    const merged = done.merged.length ? ` ${done.merged.map(group => group.join(' and ')).join('; ')} are now one speaker.` : '';
    flash(req, `${changed}. Existing facts and tasks were updated; the original recording is unchanged.${merged}${shared}${elsewhere}${left}`);
  } catch (err) { flash(req, err.message, 'bad'); }
  res.redirect(fallback);
});

router.post('/crm/:space/sources/:id/move-space', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const spaces = require('../lib/crm/spaces');
  const to = spaces.other(req.params.space);
  try {
    const s = crm().prepare('SELECT space FROM sources WHERE id = ?').get(req.params.id);
    if (!s || s.space !== req.params.space) throw new Error('Source not found');
    spaces.moveSource(req.params.id, to, 'you', 'You moved it');
    flash(req, `Moved to ${spaces.label(to)}. It will be read again there in a minute or two.`);
    return res.redirect(`/crm/${to}/sources/${encodeURIComponent(req.params.id)}`);
  } catch (err) { flash(req, err.message, 'bad'); }
  res.redirect(`/crm/${req.params.space}/sources/${encodeURIComponent(req.params.id)}`);
});

router.post('/crm/:space/sources/:id/retry', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  flash(req, atoms.retrySource(req.params.id) ? 'Queued to read again' : 'Nothing to retry');
  back(req, res, `/crm/${req.params.space}/captured`);
});

router.get('/crm/:space/promises', spaceParam, (req, res) => {
  const { space } = req.params;
  const ledger = promises.ledger(space);
  res.render('crm/promises', { page: 'today', ledger, closed: promises.closed(space), feedback: feedback.forLedger(space, ledger), title: 'Promises' });
});

router.get('/crm/:space/promises/feedback', spaceParam, (req, res) => {
  if (req.params.space !== 'personal') return res.status(404).send('Not found');
  res.render('crm/promise-feedback', { page: 'today', feedback: feedback.history(), title: 'Promise feedback' });
});

router.post('/crm/:space/promises/:atomId/:action', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const { space, atomId, action } = req.params;
  let msg = 'Saved';
  try {
    const p = promises.get(atomId);
    if (!p || p.space !== space) return res.status(404).send('Not found');
    if (action === 'feedback' && space === 'personal') {
      const { sourceId, reason, previous } = req.body;
      feedback.record({ space, atomId, sourceId, reason, previous });
      msg = reason === 'undo' ? 'Feedback removed' : 'Feedback saved';
    }
    else if (action === 'task') { promises.makeTask(atomId); msg = 'Task created. It reaches Google at the next sync.'; }
    else if (action === 'kept') { promises.close(atomId, 'kept', 'douglas'); msg = 'Marked as done'; }
    else if (action === 'dismiss') { promises.close(atomId, 'dismissed', 'douglas'); msg = 'Taken off the list'; }
    else if (action === 'notdone' || action === 'confirm') {
      promises.decideEvidence(atomId, String(req.body.sourceId || ''), action === 'confirm');
      msg = action === 'confirm' ? 'Marked as done' : "Kept open. That source won't be suggested again for this item.";
    }
    else if (action === 'reopen') { promises.reopen(atomId); msg = 'Back on the list'; }
    else return res.status(404).send('Not found');
    if (wantsJson(req)) return res.json({ ok: true, message: msg });
    flash(req, msg);
  } catch (err) {
    if (wantsJson(req)) return res.status(400).json({ ok: false, message: err.message });
    flash(req, err.message, 'bad');
  }
  res.redirect(safeRedirect(req.body.back, [`/crm/${space}`, '/crm/inbox'], `/crm/${space}`));
});

function taskForm(req, res, t, error = null) {
  const agentRuns = require('../lib/crm/agent-runs');
  res.render('crm/task', {
    page: 'tasks',
    t,
    error,
    meetingChoices: t.id ? require('../lib/crm/task-meetings').upcoming(req.params.space) : [],
    choices: tasks.choices(req.params.space),
    blocks: t.id ? calendar.blocksFor(t.id) : [],
    help: t.id ? require('../lib/crm/task-help').forTask(t.id) : null,
    jobs: t.status === 'needsAction' ? taskJobs.choices(req.params.space, t.job_id) : [],
    agentRuns: t.id ? agentRuns.listForTarget(req.params.space, 'task', t.id) : [],
    agentWorkbenchReady: agentRuns.configured(),
    title: t.id ? t.title : 'Add a task',
  });
}

router.get('/crm/:space/tasks', spaceParam, (req, res) => {
  const space = req.params.space;
  const status = ['completed', 'deleted'].includes(req.query.status) ? req.query.status : 'needsAction';
  const filter = ['current', 'overdue', 'undated', 'deferred', 'meeting'].includes(req.query.filter) ? req.query.filter : '';
  const q = String(req.query.q || '').trim();
  const projectId = String(req.query.projectId || '').trim();
  const personId = String(req.query.personId || '').trim();
  const taskReview = require('../lib/crm/task-review');
  const reviewCounts = taskReview.countsForSpace(space);
  res.render('crm/tasks', {
    page: 'tasks',
    list: tasks.list(space, { status, filter: status === 'needsAction' ? filter : '', q, projectId: projectId || undefined, personId: personId || undefined }),
    status, filter: status === 'needsAction' ? filter : '', q, projectId, personId,
    choices: tasks.choices(space),
    dates: taskReview.quickDates(),
    reviewCounts,
    sync: require('../lib/crm/runs').all().tasks_sync,
    title: 'Tasks',
  });
});

router.get('/crm/:space/tasks/review', spaceParam, (req, res) => {
  const taskReview = require('../lib/crm/task-review');
  const followups = require('../lib/crm/task-followups');
  const list = taskReview.list(req.params.space);
  res.render('crm/tasks-review', { page: 'tasks', list, meetingChoices: require('../lib/crm/task-meetings').upcoming(req.params.space), counts: taskReview.counts(list), dates: taskReview.quickDates(),
    follow: { list: followups.suggested(req.params.space), ...followups.state(req.params.space) }, title: 'Review dates' });
});

router.post('/crm/:space/tasks/review', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const space = req.params.space;
  let anchor = String(req.body.task || '');
  try {
    const msg = require('../lib/crm/task-review').act(space, req.body);
    if (['done', 'drop'].includes(req.body.do)) anchor = String(req.body.next || '');
    replanned();
    if (wantsJson(req)) return res.json({ ok: true, message: msg });
    flash(req, msg);
  } catch (err) {
    if (wantsJson(req)) return res.status(400).json({ ok: false, message: err.message });
    flash(req, err.message, 'bad');
  }
  const fallback = `/crm/${space}/tasks/review${/^[\w-]+$/.test(anchor) ? `#t-${anchor}` : ''}`;
  res.redirect(safeRedirect(req.body.back, `/crm/${space}`, fallback));
});

router.post('/crm/:space/followups/:id/:action', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const { space, id, action } = req.params;
  const followups = require('../lib/crm/task-followups');
  let msg = 'Saved';
  try {
    if (action === 'again') {
      const t = tasks.get(id);
      if (!t || t.space !== space) return res.status(404).send('Not found');
      followups.again(t.id);
      msg = 'The Hub will look again at what follows, usually within a few minutes.';
    } else {
      const s = crm().prepare('SELECT space FROM followup_suggestions WHERE id = ?').get(id);
      if (!s || s.space !== space) return res.status(404).send('Not found');
      if (action === 'accept') {
        const r = followups.accept(id, { due: req.body.due });
        if (r.task) replanned();
        msg = r.task ? `Added to You owe, and as a task: ${r.task.title}.` : 'Added to Owed to you. The Hub will chase it if nothing arrives.';
      } else if (action === 'dismiss') { followups.dismiss(id); msg = 'Left out.'; }
      else return res.status(404).send('Not found');
    }
    if (wantsJson(req)) return res.json({ ok: true, message: msg });
    flash(req, msg);
  } catch (err) {
    if (wantsJson(req)) return res.status(400).json({ ok: false, message: err.message });
    flash(req, err.message, 'bad');
  }
  res.redirect(safeRedirect(req.body.back, [`/crm/${space}`, '/crm/inbox'], `/crm/${space}/tasks/review`));
});

router.get('/crm/:space/tasks/new', spaceParam, (req, res) => {
  taskForm(req, res, { title: '', notes: '', due: '', status: 'needsAction', context: {
    personId: req.query.personId || '', orgId: req.query.orgId || '', projectId: req.query.projectId || '', sourceId: req.query.sourceId || '' } });
});

router.post('/crm/:space/tasks', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  try {
    const t = tasks.create(req.params.space, req.body);
    tasks.setMinutes(t.id, req.body.minutes);
    replanned();
    flash(req, 'Task saved.');
    res.redirect(`/crm/${req.params.space}/tasks/${t.id}`);
  } catch (err) {
    res.status(400);
    taskForm(req, res, { ...req.body, context: req.body }, err.message);
  }
});

router.post('/crm/:space/tasks/sync', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const pushed = require('../lib/crm/tasks-sync').pushSoon({ immediate: true });
  if (!pushed) {
    const jobs = require('../lib/jobs');
    const hub = require('../lib/db').hub();
    if (jobs.hasPending('crm_tasks_sync')) hub.prepare("UPDATE system_jobs SET run_at = unixepoch() WHERE type = 'crm_tasks_sync' AND status = 'pending'").run();
    else jobs.scheduleJob('crm_tasks_sync', {}, null, 'crm_tasks_ui');
  }
  flash(req, pushed ? 'Syncing with Google Tasks now.' : 'Sync queued. It will run on the next minute tick.');
  res.redirect(`/crm/${req.params.space}/tasks`);
});

router.get('/crm/:space/tasks/:id', spaceParam, (req, res) => {
  const t = tasks.detail(tasks.get(req.params.id));
  if (!t || t.space !== req.params.space) return res.status(404).send('Not found');
  taskForm(req, res, t);
});

router.post('/crm/:space/tasks/:id/:action', spaceParam, requireSameOrigin, writeLimiter, async (req, res) => {
  const t = tasks.get(req.params.id);
  if (!t || t.space !== req.params.space) return res.status(404).send('Not found');
  try {
    if (req.params.action === 'edit') { tasks.edit(t.id, { ...req.body, context: req.body }); tasks.setMinutes(t.id, req.body.minutes); }
    else if (req.params.action === 'unpin') calendar.unpin(t.id);
    else if (req.params.action === 'reject-email') require('../lib/crm/task-email-evidence').reject(t.id, String(req.body.source || ''));
    else if (req.params.action === 'complete') tasks.edit(t.id, { status: 'completed', revision: req.body.revision });
    else if (req.params.action === 'reopen') tasks.edit(t.id, { status: 'needsAction', revision: req.body.revision });
    else if (req.params.action === 'resolve') crm().prepare("UPDATE tasks SET conflict = '' WHERE id = ?").run(t.id);
    else if (req.params.action === 'delete') tasks.edit(t.id, { status: 'deleted', revision: req.body.revision });
    else if (req.params.action === 'meeting') {
      const waits = require('../lib/crm/task-meetings');
      if (req.body.do === 'link') {
        const r = waits.link(t.id, req.body.event);
        flash(req, `${r.linked > 1 ? `${r.linked} tasks now wait` : 'This now waits'} for “${r.event.title}” (${waits.when(r.event.start_at)}): due ${require('../lib/crm/task-review').label(r.due)}, and not planned before it ends.${r.arranged ? ' The task to arrange the meeting is ticked off.' : ''}`);
      } else if (req.body.do === 'hold') {
        const a = waits.hold(t.id);
        flash(req, `Held until a meeting is booked. Added: “${a.title}”. Link the meeting here once it is in your calendar.`);
      } else if (req.body.do === 'release') { waits.release(t.id); flash(req, 'It no longer waits for a meeting. The due date is left as it is.'); }
      else return res.status(404).send('Not found');
      replanned();
      return res.redirect(safeRedirect(req.body.back, `/crm/${t.space}/`, `/crm/${t.space}/tasks/${t.id}`));
    }
    else if (req.params.action === 'job') {
      const { from, revision, job } = req.body;
      const target = taskJobs.changeJob(t.id, t.space, { from, revision, job });
      flash(req, target ? `${from ? 'Moved' : 'Added'} to “${target.title}” (#${target.id.slice(0, 6)}).` : "Taken out of the job. The Hub won't put it back.");
      replanned();
      return res.redirect(safeRedirect(req.body.back, `/crm/${t.space}/`, `/crm/${t.space}/tasks/${t.id}`));
    }
    else if (req.params.action === 'help') {
      require('../lib/crm/task-help').again(t.id);
      flash(req, 'The help will be written again, usually within a few minutes.');
      return res.redirect(`/crm/${t.space}/tasks/${t.id}`);
    }
    else if (req.params.action === 'hand-to-bot') {
      await require('../lib/crm/agent-runs').startRun({ space: t.space, targetType: 'task', targetId: t.id, steer: req.body.steer || '' });
      flash(req, 'Handed to the Orca workbench bot. Its draft will appear below once ready.');
      return res.redirect(`/crm/${t.space}/tasks/${t.id}#agent-runs`);
    }
    else return res.status(404).send('Not found');
    replanned();
    const msg = req.params.action === 'complete' ? 'Task completed.' : req.params.action === 'reopen' ? 'Task reopened.' : 'Saved. Your calendar has been replanned.';
    if (wantsJson(req)) return res.json({ ok: true, message: msg });
    flash(req, msg);
  } catch (err) {
    if (wantsJson(req)) return res.status(400).json({ ok: false, message: err.message });
    if (req.params.action === 'edit') {
      res.status(400);
      return taskForm(req, res, { ...tasks.detail(t), ...req.body, context: req.body }, err.message);
    }
    flash(req, err.message, 'bad');
  }
  res.redirect(safeRedirect(req.body.back, [`/crm/${t.space}`, '/crm/inbox'], `/crm/${t.space}/tasks/${t.id}`));
});

// ── Jobs ───────────────────────────────────────────────────────────────────

router.get('/crm/:space/jobs/:id', spaceParam, (req, res) => {
  const job = taskJobs.forJob(taskJobs.survivor(req.params.id), req.params.space);
  if (!job) return res.status(404).send('Not found');
  if (job.id !== req.params.id) return res.redirect(`/crm/${job.space}/jobs/${job.id}`);
  const agentRuns = require('../lib/crm/agent-runs');
  res.render('crm/job', {
    page: 'tasks',
    job,
    agentRuns: agentRuns.listForTarget(req.params.space, 'job', job.id),
    agentWorkbenchReady: agentRuns.configured(),
    title: job.title,
  });
});

router.post('/crm/:space/jobs/:id/:action', spaceParam, requireSameOrigin, writeLimiter, async (req, res) => {
  const { space, id, action } = req.params;
  const job = taskJobs.get(id);
  if (!job || job.space !== space) return res.status(404).send('Not found');
  if (taskJobs.survivor(id) !== id) {
    flash(req, 'That job was merged. Please check the surviving job.', 'bad');
    return res.redirect(`/crm/${space}/jobs/${id}`);
  }
  const step = () => { const s = crm().prepare('SELECT * FROM job_steps WHERE id = ? AND job_id = ?').get(String(req.body.step || ''), id); if (!s) throw new Error('That suggestion has gone'); return s; };
  try {
    if (action === 'rename') { taskJobs.rename(id, req.body.title); flash(req, 'Renamed. The Hub keeps your name.'); }
    else if (action === 'again') { taskJobs.again(id); flash(req, 'It will be written again, usually within a few minutes.'); }
    else if (action === 'hand-to-bot') {
      await require('../lib/crm/agent-runs').startRun({ space, targetType: 'job', targetId: id, steer: req.body.steer || '' });
      flash(req, 'Handed to the Orca workbench bot. Its draft will appear below once ready.');
      return res.redirect(`/crm/${space}/jobs/${id}#agent-runs`);
    }
    else if (action === 'merge') {
      const target = taskJobs.merge(space, id, req.body);
      replanned();
      flash(req, `Merged into “${target.title}” (#${target.id.slice(0, 6)}). All open and completed tasks are here.`);
      return res.redirect(`/crm/${space}/jobs/${target.id}`);
    }
    else if (action === 'remove' || action === 'putback') {
      const putBack = action === 'putback';
      taskJobs.changeJob(String(req.body.task || ''), space, {
        revision: req.body.revision, from: putBack ? '' : id, job: putBack ? id : 'remove', putBack,
      });
      replanned();
      flash(req, putBack ? 'Back in the job.' : "Taken out of the job. The Hub won't put it back.");
    }
    else if (action === 'accept') { const t = taskJobs.accept(step().id); replanned(); flash(req, `Added as a task: ${t.title}. It reaches Google at the next sync.`); }
    else if (action === 'dismiss') { taskJobs.dismiss(step().id); flash(req, "Noted. The Hub won't suggest it again."); }
    else return res.status(404).send('Not found');
  } catch (err) { flash(req, err.message, 'bad'); }
  res.redirect(`/crm/${space}/jobs/${id}`);
});

// ── Calendar ───────────────────────────────────────────────────────────────
// Replans from what the Hub holds now, then asks the job to carry it to Google.
function replanned() {
  calendar.replan();
  calendar.soon();
}

router.get('/crm/:space/calendar', spaceParam, (req, res) => {
  const today = planner.local(Math.floor(Date.now() / 1000)).date;
  const first = planner.addDays(today, -calendar.HISTORY_DAYS);
  const last = planner.addDays(today, planner.HORIZON_DAYS - 7);
  let from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : today;
  if (from < first) from = first;
  if (from > last) from = last;
  res.render('crm/calendar', { page: 'calendar', title: 'Calendar', today, from,
    earlier: from > first ? planner.addDays(from, -7) < first ? first : planner.addDays(from, -7) : null,
    later: from < last ? planner.addDays(from, 7) > last ? last : planner.addDays(from, 7) : null,
    days: calendar.week(req.params.space, from), state: calendar.state(req.params.space), hours: calendar.hours(),
    hasWorkCalendar: require('../lib/crm/config').calendars.some(c => c.space === 'work'),
    transcriptTypes: require('../lib/crm/transcript-upload').ACCEPT.join(',') });
});

router.post('/crm/:space/calendar/transcript', spaceParam, requireSameOrigin, writeLimiter, (req, res, next) => transcriptFile.single('file')(req, res, err => {
  if (!err) return next();
  flash(req, err.code === 'LIMIT_FILE_SIZE' ? 'The transcript must be under 20 MB.' : 'Upload failed: choose one transcript file.', 'bad');
  back(req, res, `/crm/${req.params.space}/calendar`);
}), async (req, res) => {
  try {
    const name = req.file ? Buffer.from(req.file.originalname, 'latin1').toString('utf8') : '';
    const r = await require('../lib/crm/transcript-upload').hold({ eventId: req.body.event, buffer: req.file?.buffer, name });
    const what = r.event.title || 'this meeting';
    if (r.status === 'classified') {
      flash(req, `That transcript of ${what} was already released to ${r.space === 'work' ? 'Work' : 'Personal'}. It is listed under Transcripts.`);
      return res.redirect(`/crm/${r.space}/meetings`);
    }
    flash(req, r.created || r.reopened
      ? `Transcript of ${what} is waiting below: ${r.speakers} ${r.speakers === 1 ? 'speaker' : 'speakers'} to name${r.preamble ? `. ${r.preamble} ${r.preamble === 1 ? 'line' : 'lines'} before the first speaker are kept with the original but not read` : ''}.`
      : `That transcript of ${what} is already waiting below for you to name the speakers.`);
    res.redirect(`/crm/${r.event.space}/meetings#m-${r.id}`);
  } catch (err) {
    flash(req, err.message, 'bad');
    back(req, res, `/crm/${req.params.space}/calendar`);
  }
});

router.post('/crm/:space/calendar/:action', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  try {
    if (req.params.action === 'hours') { calendar.saveHours(req.body); flash(req, 'Hours saved. Your calendar has been replanned.'); }
    else if (req.params.action === 'flexible') {
      if (!calendar.setFlexible(String(req.body.event || ''), req.body.on === '1')) throw new Error('Only an appointment you made for yourself, with nobody else invited, can be flexible');
      flash(req, req.body.on === '1' ? 'The Hub may now move that appointment when something lands on it.' : 'That appointment now stays where it is.');
    } else if (req.params.action === 'replan') { calendar.replan(); flash(req, 'Replanned. Google Calendar follows within a minute.'); }
    else return res.status(404).send('Not found');
    calendar.soon();
  } catch (err) { flash(req, err.message, 'bad'); }
  back(req, res, `/crm/${req.params.space}/calendar`);
});

const reports = require('../lib/crm/reports');
const quickBrief = require('../lib/crm/quick-brief');
const briefProjectPath = (space, projectId) => `/crm/${space}/projects/${encodeURIComponent(projectId)}/quick-brief`;
const briefPath = row => `${briefProjectPath(row.space, row.project_id)}/${encodeURIComponent(row.id)}`;
const briefProjectRoute = '/crm/:space/projects/:projectId/quick-brief';
const briefRoute = `${briefProjectRoute}/:briefId`;

function renderBrief(res, row, error = '', draft = '') {
  res.set('Cache-Control', 'no-store').render('crm/quick-brief', {
    page: 'projects', title: row.title, brief: quickBrief.shown(row), url: briefPath(row),
    error, draft,
  });
}

router.post(briefProjectRoute, spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const row = quickBrief.create(req.params.space, req.params.projectId);
  if (!row) return res.status(404).send('Project not found');
  res.redirect(303, briefPath(row));
});

router.get(briefRoute, spaceParam, (req, res) => {
  const row = quickBrief.get(req.params.space, req.params.projectId, req.params.briefId);
  if (!row) return res.status(404).send('Quick brief not found');
  renderBrief(res, row);
});

router.get(`${briefRoute}/download`, spaceParam, (req, res) => {
  const row = quickBrief.get(req.params.space, req.params.projectId, req.params.briefId);
  if (!row) return res.status(404).send('Quick brief not found');
  res.set('Cache-Control', 'no-store').attachment(`quick-brief-packet-${row.date_to}.md`).type('text/markdown').send(row.question);
});

router.post(briefRoute, spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const { space, projectId, briefId } = req.params;
  const row = quickBrief.get(space, projectId, briefId);
  if (!row) return res.status(404).send('Quick brief not found');
  const draft = req.body?.reply;
  try {
    const saved = quickBrief.save(space, projectId, briefId, draft);
    if (!saved) return res.status(409).send('This packet has no evidence to brief.');
    res.redirect(303, briefPath(saved));
  } catch (e) {
    renderBrief(res.status(400), row, e.message, typeof draft === 'string' ? draft : '');
  }
});

function reportForm(req, res, values = req.query, error = '') {
  const projects = crm().prepare('SELECT id,name FROM projects WHERE space=? ORDER BY name COLLATE NOCASE').all(req.params.space);
  const projectId = typeof values.projectId === 'string' ? values.projectId : '';
  if (projectId && !projects.some(p => p.id === projectId)) return res.status(404).send('Project not found');
  const recent = reports.list(req.params.space, projectId).map(r => (r.status === 'waiting' && r.kind !== 'quick' ? reports.collect(reports.get(r.id, req.params.space)) : r));
  res.render('crm/reports', { page:'reports', title:'Reports', projects, recent, values, error, today:planner.local(Math.floor(Date.now()/1000)).date });
}
router.get('/crm/:space/reports', spaceParam, (req,res) => reportForm(req,res));
router.post('/crm/:space/reports', spaceParam, requireSameOrigin, writeLimiter, (req,res) => {
  try { const report = reports.create(req.params.space,req.body); res.redirect(`/crm/${req.params.space}/reports/${report.id}`); }
  catch (e) { res.status(400); reportForm(req,res,req.body,e.message); }
});
router.get('/crm/:space/reports/:id', spaceParam, (req,res) => {
  const row = reports.get(req.params.id,req.params.space);
  if (!row) return res.status(404).send('Not found');
  if (row.kind === 'quick') return row.project_id ? res.redirect(briefPath(row)) : res.status(404).send('Project not found');
  const report = reports.shown(reports.collect(row));
  res.render('crm/report', {page:'reports',title:report.title,report});
});
router.get('/crm/:space/reports/:id/download', spaceParam, (req,res) => {
  const row = reports.get(req.params.id,req.params.space);
  if (!row) return res.status(404).send('Not found');
  if (row.kind === 'quick') return row.project_id ? res.redirect(briefPath(row) + '/download') : res.status(404).send('Project not found');
  const report = reports.collect(row);
  if (report.status !== 'done') return res.status(409).send('The report is not ready');
  res.attachment(`report-${report.date_to}.txt`).type('text/plain').send(reports.text(report));
});

// Money and House hunting now live as standalone tools at /money and /house.
// Keep old Personal bookmarks working with a 302; Work paths still 404.
for (const tool of ['money', 'house']) {
  router.all(`/crm/:space/${tool}`, spaceParam, (req, res) => {
    if (req.params.space !== 'personal') return res.status(404).send('Not found');
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    res.redirect(302, `/${tool}${qs}`);
  });
  router.all(`/crm/:space/${tool}/*`, spaceParam, (req, res) => {
    if (req.params.space !== 'personal') return res.status(404).send('Not found');
    const rest = req.params[0] ? `/${req.params[0]}` : '';
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    res.redirect(302, `/${tool}${rest}${qs}`);
  });
}

const briefing = require('../lib/crm/briefing');
const workOnly = (req, res, next) => (req.params.space === 'work' ? next() : res.status(404).send('Not found'));
router.get('/crm/:space/briefing/:day?', spaceParam, workOnly, (req, res) => {
  const today = planner.local(Math.floor(Date.now() / 1000)).date;
  const day = req.params.day || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(404).send('Not found');
  res.render('crm/briefing', { page: 'briefing', title: 'Work briefing', b: briefing.shown(briefing.get(day)), day, isToday: day === today, recent: briefing.recent(), prefs: briefing.prefs() });
});
router.get('/crm/:space/brief', spaceParam, (req, res) => {
  res.render('crm/brief', { page: 'settings', title: 'Current brief', brief: require('../lib/crm/current-brief').get(req.params.space),
    today: require('../lib/crm/planner').local(require('../lib/crm/db').now()).date });
});
router.post('/crm/:space/brief', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  try { require('../lib/crm/current-brief').save(req.params.space, req.body); flash(req, 'Saved. Tomorrow morning\'s email will use it.'); }
  catch (e) { flash(req, e.message, 'bad'); }
  res.redirect(`/crm/${req.params.space}/brief`);
});
router.post('/crm/:space/briefing/:action', spaceParam, workOnly, requireSameOrigin, writeLimiter, (req, res) => {
  try {
    if (req.params.action === 'write') { briefing.writeNow(); flash(req, 'Writing today\'s briefing. It appears here when the Mac finishes.'); }
    else if (req.params.action === 'follow') flash(req, `Following ${briefing.follow(req.body.name)}. It is searched from the next briefing.`);
    else if (req.params.action === 'mute') flash(req, `${briefing.mute(req.body.name)} won't be in a briefing again.`);
    else if (req.params.action === 'forget') { briefing.forget(req.body.norm); flash(req, 'Removed. The Hub decides on that theme by itself again.'); }
    else return res.status(404).send('Not found');
  } catch (err) { flash(req, err.message, 'bad'); }
  back(req, res, '/crm/work/briefing');
});

router.get('/crm/:space/projects', spaceParam, (req, res) => {
  res.render('crm/projects', {
    page: 'projects',
    list: views.projects(req.params.space),
    unfiled: require('../lib/crm/facts').unfiled(req.params.space, { limit: 0 }).total,
    topicDupes: require('../lib/crm/topics').duplicates(req.params.space),
    title: 'Projects',
  });
});

router.post('/crm/:space/topics/tidy', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  try {
    const r = require('../lib/crm/topics').tidyAll(req.params.space);
    flash(req, r.merged ? `Merged ${r.merged} near-duplicate ${r.merged === 1 ? 'topic' : 'topics'} across ${r.groups} ${r.groups === 1 ? 'group' : 'groups'}.` : 'No near-duplicate topics found.');
  } catch (err) { flash(req, err.message, 'bad'); }
  res.redirect(`/crm/${req.params.space}/projects`);
});

router.post('/crm/:space/projects', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  try { const p = review.createProject(req.params.space, req.body.name); flash(req, `Added ${p.name}`); }
  catch (err) { flash(req, err.message, 'bad'); }
  res.redirect(`/crm/${req.params.space}/projects`);
});

router.get('/crm/:space/projects/:id', spaceParam, (req, res) => {
  const p = views.project(req.params.id);
  if (!p || p.space !== req.params.space) return res.status(404).send('Not found');
  res.render('crm/project', { page: 'projects', p, title: p.name });
});

router.post('/crm/:space/projects/:id/:action(about|remove|putback|member-add|member-remove)', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const { space, id, action } = req.params;
  const p = crm().prepare('SELECT * FROM projects WHERE id = ? AND space = ?').get(id, space);
  if (!p) return res.status(404).send('Not found');
  const check = require('../lib/crm/project-check');
  try {
    if (action === 'member-add' || action === 'member-remove') {
      const facts = require('../lib/crm/facts');
      const { person } = facts[action === 'member-add' ? 'addMember' : 'removeMember'](id, req.body.personId, space);
      flash(req, action === 'member-add' ? `${person.name} added to ${p.name}. Their facts are not filed here unless they are about it.` : `${person.name} is no longer on ${p.name}.`);
    } else if (action === 'about') {
      check.setAbout(id, { about: req.body.about, personId: req.body.personId });
      flash(req, `Saved. Claude will re-check ${p.name} and unfiled facts against this.`);
    } else {
      const atomId = String(req.body.atomId || '');
      if (!crm().prepare('SELECT 1 FROM atoms WHERE id = ? AND space = ?').get(atomId, space)) throw new Error('Fact not found');
      if (action === 'remove') { check.remove(atomId, id, 'you', 'You took it off'); flash(req, `Taken off ${p.name}. You can put it back below.`); }
      else { check.putBack(atomId, id); flash(req, `Put back on ${p.name}.`); }
    }
  } catch (err) { flash(req, err.message, 'bad'); }
  res.redirect(`/crm/${space}/projects/${id}`);
});

// ── Facts ──────────────────────────────────────────────────────────────────
function factBack(req, space, fallback) {
  return safeRedirect(req.body?.back || req.query?.back, `/crm/${space}/`, fallback);
}

router.get('/crm/:space/facts', spaceParam, (req, res) => {
  const space = req.params.space;
  const facts = require('../lib/crm/facts');
  const check = require('../lib/crm/project-check');
  const pageSize = 500;
  const page = Math.max(0, Number(req.query.page) || 0);
  const { total, rows } = facts.unfiled(space, { limit: pageSize, offset: page * pageSize });
  const hints = facts.suggestProjects(space, rows);
  const list = views.withDetail(rows).map(a => ({ ...a, suggestedProject: hints.get(a.id) || null }));
  res.render('crm/facts', { page: 'projects', title: 'Facts not in a project', total, list, pageNo: page, pageSize,
    unfiledCheck: check.unfiledStatus(space),
    projectChoices: crm().prepare('SELECT id, name FROM projects WHERE space = ? ORDER BY name COLLATE NOCASE').all(space) });
});

router.post('/crm/:space/facts/auto-file', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const { space } = req.params;
  const { pending } = require('../lib/crm/project-check').requestUnfiledCheck(space);
  flash(req, pending ? `Queued ${pending} unfiled ${pending === 1 ? 'fact' : 'facts'} for Claude to file into matching projects.` : 'No unfiled facts are eligible to check right now.');
  res.redirect(`/crm/${space}/facts`);
});

router.post('/crm/:space/facts/bulk-move', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const { space } = req.params;
  try {
    const r = require('../lib/crm/facts').moveMany(req.body.atomIds, req.body.projectId, space, { from: req.body.from || null });
    const n = `${r.count} ${r.count === 1 ? 'fact' : 'facts'}`;
    flash(req, r.to && r.from ? `Moved ${n} from ${r.from.name} to ${r.to.name}.` : r.to ? `Filed ${n} under ${r.to.name}.` : `Took ${n} off ${r.from.name}. They are listed at the bottom of its page.`);
  } catch (err) { flash(req, err.message, 'bad'); }
  res.redirect(factBack(req, space, `/crm/${space}/facts`));
});

router.post('/crm/:space/facts/bulk-delete', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const { space } = req.params;
  try {
    const { count } = require('../lib/crm/facts').deleteMany(req.body.atomIds, space);
    flash(req, `Deleted ${count} ${count === 1 ? 'fact' : 'facts'}. The emails and notes they came from are kept, and re-reading them won't bring these back.`);
  } catch (err) { flash(req, err.message, 'bad'); }
  res.redirect(factBack(req, space, `/crm/${space}/facts`));
});

router.get('/crm/:space/facts/:id', spaceParam, (req, res) => {
  try {
    const a = require('../lib/crm/facts').detail(req.params.id, req.params.space);
    res.render('crm/fact', { page: 'projects', title: 'Fact', a, back: factBack(req, req.params.space, '') });
  } catch (_) { res.status(404).send('Not found'); }
});

router.post('/crm/:space/facts/:id/:action(project-add|project-remove|person-add|person-remove|delete)', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const { space, id, action } = req.params;
  const facts = require('../lib/crm/facts');
  try {
    if (action === 'delete') {
      const a = facts.deleteFact(id, space);
      flash(req, `Deleted: “${a.statement.slice(0, 120)}”`);
      let ref = '';
      try { const u = new URL(req.get('referer') || '', 'https://x'); ref = u.pathname + u.search; } catch (_) {}
      const backTo = factBack(req, space, '') || (ref.startsWith(`/crm/${space}/`) || ref === '/crm/review' ? ref : `/crm/${space}/facts`);
      return res.redirect(backTo.startsWith(`/crm/${space}/facts/${id}`) ? `/crm/${space}/facts` : backTo);
    }
    if (action === 'project-add') {
      const p = facts.addProject(id, req.body.projectId, space);
      if (wantsJson(req)) return res.json({ ok: true, message: `Filed under ${p.name}` });
      flash(req, `Filed under ${p.name}`);
    }
    else if (action === 'project-remove') flash(req, `Taken off ${facts.removeProject(id, req.body.projectId, space).name}. It is listed on that project's page if you want it back.`);
    else if (action === 'person-add') flash(req, `Linked to ${facts.addPerson(id, req.body.personId, space).name}`);
    else flash(req, `No longer linked to ${facts.removePerson(id, req.body.personId, space).name}`);
  } catch (err) {
    if (wantsJson(req)) return res.status(400).json({ ok: false, message: err.message });
    flash(req, err.message, 'bad');
  }
  res.redirect(factBack(req, space, `/crm/${space}/facts/${id}`));
});

router.get('/crm/:space/topics/:id', spaceParam, (req, res) => {
  const t = views.topic(req.params.id);
  if (!t || t.space !== req.params.space) return res.status(404).send('Not found');
  res.render('crm/topic', { page: 'projects', t, title: t.name });
});

router.get('/crm/:space/search', spaceParam, (req, res) => {
  const q = String(req.query.q || '');
  const ask = require('../lib/crm/ask');
  let question = null;
  try {
    if (req.query.ask) question = ask.get(String(req.query.ask));
    else if (ask.looksLikeQuestion(q)) question = ask.ask(req.params.space, q);
    if (question && question.space !== req.params.space) question = null;
    question = ask.shown(ask.collect(question));
  } catch (err) { res.locals.flash = { text: err.message, level: 'bad' }; }
  res.render('crm/search', { page: 'search', q: q || question?.question || '', results: views.search(req.params.space, q || question?.question || ''), question, asked: ask.recent(req.params.space), title: 'Search' });
});

router.get('/crm/personal/mailboxes/connect', (req, res) => {
  require('../lib/crm/gmail-connect').start(req, res, req.query.account);
});

router.get('/crm/wispr/callback', async (req, res) => {
  const text = v => (typeof v === 'string' ? v : '');
  let space = 'work';
  try {
    const done = await wispr.finishConnect({ state: text(req.query.state), code: text(req.query.code), error: text(req.query.error), iss: text(req.query.iss) });
    space = done.space;
    if (done.result === 'connected') flash(req, 'Wispr Flow connected for Work and Personal.');
    else if (done.result === 'stale') flash(req, 'That Wispr sign-in is no longer the current one. Choose Connect Wispr Flow again.', 'bad');
    else flash(req, wispr.status(space).error || 'Wispr could not finish sign-in. Connect again to retry.', 'bad');
  } catch (err) {
    flash(req, err.message, 'bad');
  }
  res.redirect(`/crm/${space}/meetings`);
});

router.get('/crm/:space/meetings', spaceParam, (req, res) => {
  const space = req.params.space;
  const meetings = require('../lib/crm/meetings');
  const speakerReview = require('../lib/crm/speaker-review');
  const pending = require('../lib/crm/krisp').listPending();
  const speakerCtx = pending.length ? speakerReview.loadCrmContext() : null;
  res.render('crm/meetings', { page: 'meetings', title: 'Meetings', w: wispr.status(space), meetings: meetings.today(space),
    configured: !!process.env.KRISP_WEBHOOK_SECRET,
    held: pending.map(d => {
      const raw = d.raw || null;
      const attendees = raw && ['wispr', 'transcript'].includes(d.origin)
        ? (raw.meeting?.attendees || []).map(a => a && a.name).filter(x => typeof x === 'string' && x)
        : [];
      const suggest = raw && d.origin === 'transcript' ? raw.event?.space || null : null;
      const event = d.occurred_at ? meetings.eventFor(d) : null;
      const speakerData = d.review && d.review.speakers.length
        ? { ...d.review, speakers: speakerReview.matchSpeakers(d.review, { payload: raw, event, attendees, context: speakerCtx }) }
        : d.review;
      return { ...d, review: speakerData, attendees, suggest, event, ...meetings.naming({ key: d.id, recorded: d.title, event, occurred_at: d.occurred_at || d.received_at, names: attendees }) };
    }),
    recordings: meetings.recordings(space), capture: require('../lib/crm/wispr-capture').state(),
    speakerPeople: pending.length ? speakerSuggestions(space) : [],
    krispLast: crm().prepare("SELECT max(received_at) t FROM krisp_intake WHERE origin = 'krisp'").get().t,
  });
});

router.post('/crm/:space/meetings/title', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  const key = typeof req.body.key === 'string' ? req.body.key : '';
  try {
    const title = require('../lib/crm/meetings').rename(key, !req.body.reset && typeof req.body.title === 'string' ? req.body.title : '');
    flash(req, title ? `Renamed to “${title}”.` : 'Back to its automatic title.');
  } catch (err) { flash(req, err.message, 'bad'); }
  res.redirect(`/crm/${req.params.space}/meetings#m-${encodeURIComponent(key)}`);
});

router.post('/crm/:space/meetings/:action', spaceParam, requireSameOrigin, writeLimiter, async (req, res) => {
  const space = req.params.space;
  try {
    if (req.params.action === 'connect') {
      const url = await wispr.startConnect(space);
      if (url) return res.redirect(url);
    }
    else if (req.params.action === 'disconnect') { wispr.disconnect(space); flash(req, 'Wispr Flow disconnected for Work and Personal. Remove the Hub in your Wispr account too if you want it fully cut off.'); }
    else if (req.params.action === 'check') { await wispr.afterConnect(space); flash(req, 'The connection works.'); }
    else if (req.params.action === 'fetch') {
      const r = await require('../lib/crm/wispr-capture').run();
      flash(req, r.connected ? `Wispr has ${r.seen} meeting${r.seen === 1 ? '' : 's'} from the last 7 days: ${r.held} newly held for you${r.updated ? `, ${r.updated} updated` : ''}${r.notReady ? `, ${r.notReady} not finished yet` : ''}.` : 'Wispr Flow is not connected.');
    }
    else return res.status(404).send('Not found');
  } catch (err) {
    flash(req, err.message, 'bad');
  }
  res.redirect(`/crm/${space}/meetings`);
});

router.post('/crm/:space/upload', spaceParam, requireSameOrigin, writeLimiter, (req, res, next) => upload.array('files', 5)(req, res, err => {
  if (!err) return next();
  flash(req, err.code === 'LIMIT_FILE_SIZE' ? 'Each file must be under 20 MB.' : 'Upload failed: choose at most five files.', 'bad');
  res.redirect(`/crm/${req.params.space}/note`);
}), async (req, res) => {
  const { space } = req.params;
  try {
    if (!req.files?.length) throw new Error('Choose a file to upload');
    const notes = [];
    let first = null;
    for (const f of req.files) {
      const name = Buffer.from(f.originalname, 'latin1').toString('utf8');
      const r = await require('../lib/crm/documents').admitFile({ space, buffer: f.buffer, name });
      first = first || r.sources[0];
      if (!r.readable) notes.push(`${name}: ${r.reason}`);
      else if (!r.created) notes.push(`${name} was already here`);
      else notes.push(`${name} saved${r.sources.length > 1 ? ` in ${r.sources.length} parts` : ''}${r.unread ? `; the last ${r.unread.toLocaleString()} characters were too many to read` : ''}`);
    }
    flash(req, `${notes.join('. ')}. Readable files go to the Mac for reading.`, notes.some(n => /can't|Couldn't|No text|Almost/.test(n)) ? 'bad' : 'ok');
    res.redirect(req.files.length === 1 && first ? `/crm/${space}/sources/${first.id}` : `/crm/${space}/captured`);
  } catch (err) { flash(req, err.message, 'bad'); res.redirect(`/crm/${space}/note`); }
});

router.get('/crm/:space/note', spaceParam, (req, res) => {
  res.render('crm/note', { page: 'note', title: 'Add a note' });
});

router.post('/crm/:space/note', spaceParam, requireSameOrigin, writeLimiter, (req, res) => {
  try {
    sources.addNote({ space: req.params.space, text: req.body.text });
    flash(req, 'Note saved. Its facts appear once the Mac has read it.');
    res.redirect(`/crm/${req.params.space}`);
  } catch (err) {
    flash(req, err.message, 'bad');
    res.redirect(`/crm/${req.params.space}/note`);
  }
});

const booxUploadFile = multer({ storage: memoryStorage, limits: { fileSize: 20 * 1024 * 1024, files: 1 } }).single('file');

router.get('/crm/work/boox', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const boox = require('../lib/crm/boox');
  const pages = crm().prepare('SELECT id,date,page FROM boox_work_pages ORDER BY date DESC,page').all();
  const current = pages.find(p => p.id === req.query.id) || pages[0];
  const note = current && JSON.parse(crm().prepare('SELECT payload FROM boox_work_pages WHERE id=?').get(current.id).payload);
  const sample = current && crm().prepare('SELECT correction,revision FROM boox_work_samples WHERE id=?').get(current.id);
  res.render('crm/boox', {
    title: 'Daily Notes',
    space: 'work',
    page: 'boox',
    reviewPages: boox.reviewPages('work'),
    notebooks: boox.list(),
    corrections: boox.getCorrections(),
    health: boox.health('work'),
    pages,
    note,
    sample,
  });
});

router.get('/crm/work/boox/page/:id/pdf', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const row = crm().prepare(`SELECT p.pdf, p.page_no, n.name FROM notebook_pages p
    JOIN notebooks n ON n.id = p.notebook_id WHERE p.id = ? AND n.space = 'work'`).get(req.params.id);
  if (!row) return res.sendStatus(404);
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `inline; filename="boox-page-${row.page_no}.pdf"`);
  res.send(row.pdf);
});

router.post('/crm/work/boox/page/:id/confirm', requireSameOrigin, writeLimiter, (req, res) => {
  const boox = require('../lib/crm/boox');
  try {
    boox.confirm(req.params.id, req.body.text, { misread: req.body.misread, actual: req.body.actual });
    flash(req, 'Handwriting confirmed and admitted to Work sources.');
  } catch (err) {
    flash(req, err.message, 'bad');
  }
  res.redirect('/crm/work/boox');
});

router.post('/crm/work/boox/notebook/:id/configure', requireSameOrigin, writeLimiter, (req, res) => {
  const boox = require('../lib/crm/boox');
  try {
    boox.configure(req.params.id, 'work', req.body.kind);
    flash(req, 'Notebook classified into Work.');
  } catch (err) {
    flash(req, err.message, 'bad');
  }
  res.redirect('/crm/work/boox');
});

router.post('/crm/work/boox/vocab', requireSameOrigin, writeLimiter, (req, res) => {
  const boox = require('../lib/crm/boox');
  try {
    if (req.body.action === 'remove') {
      boox.removeCorrection(Number(req.body.index));
      flash(req, 'Handwriting correction removed.');
    } else {
      boox.addCorrection(req.body.misread, req.body.actual);
      flash(req, 'Handwriting correction added.');
    }
  } catch (err) {
    flash(req, err.message, 'bad');
  }
  res.redirect('/crm/work/boox#vocab');
});

router.post('/crm/work/boox/upload', requireSameOrigin, writeLimiter, (req, res) => {
  booxUploadFile(req, res, async err => {
    if (err) {
      flash(req, err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE' ? 'File exceeds 20 MB.' : err.message, 'bad');
      return res.redirect('/crm/work/boox');
    }
    if (!req.file) {
      flash(req, 'Choose a PDF or .note file to upload.', 'bad');
      return res.redirect('/crm/work/boox');
    }
    try {
      const boox = require('../lib/crm/boox');
      const r = await boox.ingestUpload({ filename: req.file.originalname, buffer: req.file.buffer, date: req.body?.date });
      flash(req, r.note
        ? `Uploaded .note container (${r.entries.length} entries recorded).`
        : `Uploaded PDF: ${r.pages} new page${r.pages === 1 ? '' : 's'} queued for reading (${r.totalPages} total).`);
    } catch (e) {
      flash(req, e.message, 'bad');
    }
    res.redirect('/crm/work/boox');
  });
});

router.post('/crm/work/boox/sync', requireSameOrigin, writeLimiter, async (req, res) => {
  try {
    const r = await require('../lib/crm/boox').run();
    flash(req, `BOOX Drive sync complete: ${r.discovered} notebook${r.discovered === 1 ? '' : 's'} checked, ${r.pages} new page${r.pages === 1 ? '' : 's'} queued.`);
  } catch (err) {
    flash(req, `BOOX Drive sync failed: ${err.message}`, 'bad');
  }
  res.redirect('/crm/work/boox');
});
router.get('/crm/work/boox/:id/download', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const row = crm().prepare('SELECT * FROM boox_work_pages WHERE id=?').get(req.params.id);
  if (!row) return res.sendStatus(404);
  res.attachment(`Work-${row.date}-${row.page}.json`).send(row.payload);
});
router.post('/crm/work/boox/:id/sample', requireSameOrigin, writeLimiter, (req, res) => {
  const { correction, revision } = req.body;
  if (typeof correction !== 'string' || correction.length > 500 || !Number.isSafeInteger(Number(revision))) return res.sendStatus(400);
  const saved = crm().prepare(`INSERT INTO boox_work_samples(id,revision,correction,original)
    SELECT id,revision,?,payload FROM boox_work_pages WHERE id=? AND revision=?
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,correction=excluded.correction,original=excluded.original`)
    .run(correction.trim(),req.params.id,Number(revision));
  if (!saved.changes) return res.status(409).send('This page changed. Reopen it before saving a correction.');
  if (!correction.trim()) crm().prepare('DELETE FROM boox_work_samples WHERE id=?').run(req.params.id);
  res.redirect('/crm/work/boox?id='+encodeURIComponent(req.params.id));
});

router.get('/crm/work/boox/:id/sample/download', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const row = crm().prepare('SELECT correction,original FROM boox_work_samples WHERE id=?').get(req.params.id);
  if (!row) return res.sendStatus(404);
  res.attachment('Work-sample.json').json({ correction: row.correction, original: JSON.parse(row.original) });
});

module.exports = router;
