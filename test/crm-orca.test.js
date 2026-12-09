'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ejs = require('ejs');
const express = require('express');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-orca-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';

const hubDb = require('../lib/db');
const db = require('../lib/crm/db');
const orcaHealth = require('../lib/crm/orca-health');
const agentRuns = require('../lib/crm/agent-runs');
const orcaApiRouter = require('../routes/orca-api');
const tasks = require('../lib/crm/tasks');
const taskJobs = require('../lib/crm/task-jobs');
const sources = require('../lib/crm/sources');
const atoms = require('../lib/crm/atoms');
const identity = require('../lib/crm/identity');

const T = Math.floor(Date.now() / 1000);

beforeEach(() => {
  db._reset();
  if (typeof hubDb._reset === 'function') hubDb._reset();
  fs.rmSync(process.env.CRM_DB_PATH, { force: true });
  delete process.env.HUB_ORCA_TOKEN;
  delete process.env.HUB_ORCA_WORKBENCH_WEBHOOK_URL;
  delete process.env.HUB_ORCA_WORKBENCH_WEBHOOK_SECRET;
  agentRuns._setFetch(null);
});

after(() => {
  agentRuns._setFetch(null);
  db._reset();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use(orcaApiRouter);
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('GET /api/crm/health enforces Bearer auth and sanitizes personal/work titles', async () => {
  db.crm().prepare(`
    INSERT INTO task_jobs (id, space, title, made_by, created_at, updated_at)
    VALUES ('job-secret-1', 'work', 'Confidential Board Merger Plan', 'douglas', ?, ?)
  `).run(T, T);
  const t1 = tasks.create('work', { title: 'Review merger checklist' });
  taskJobs.addByHand(t1.id, 'job-secret-1');
  db.crm().prepare(`
    INSERT INTO job_help (job_id, shape_print, evidence_print, status, error, attempts, tried_at)
    VALUES ('job-secret-1', 'sp', 'ep', 'failed', 'timeout', 3, ?)
  `).run(T);
  db.crm().prepare(`
    INSERT INTO job_runs (name, last_started, last_ok, last_error, last_error_at)
    VALUES ('gmail_capture', ?, ?, 'invalid_grant for secret.person@example.com', ?)
  `).run(T - 60, T - 3600, T - 30);

  await withServer(async base => {
    assert.equal((await fetch(`${base}/api/crm/health`)).status, 503);
    process.env.HUB_ORCA_TOKEN = 'orca-test-secret';
    assert.equal((await fetch(`${base}/api/crm/health`)).status, 401);
    assert.equal((await fetch(`${base}/api/crm/health`, { headers: { authorization: 'Bearer nope' } })).status, 401);

    const res = await fetch(`${base}/api/crm/health`, {
      headers: { authorization: 'Bearer orca-test-secret' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.ok(['ok', 'warn', 'bad'].includes(data.status));
    assert.equal(data.silent, data.status === 'ok');
    assert.ok(Array.isArray(data.alerts));
    assert.ok(Array.isArray(data.triage));
    assert.ok(Array.isArray(data.queues.sources.failedItems));
    assert.ok(Array.isArray(data.jobs.crm));
    assert.ok(typeof data.queues.sources.failed === 'number');
    assert.ok(typeof data.integrations.whatsapp.paused === 'boolean');

    const serialized = JSON.stringify(data);
    assert.equal(serialized.includes('Confidential Board Merger Plan'), false);
    assert.equal(serialized.includes('secret.person@example.com'), false);
    assert.ok(serialized.includes('[mailbox]'));
  });
});

test('GET /api/crm/health strips email addresses from alert hrefs, job names, and meeting prep titles', () => {
  const meetings = require('../lib/crm/meetings');
  const startAt = T + 1800;
  db.crm().prepare(`
    INSERT INTO calendar_events (id, calendar_id, space, title, start_at, end_at, all_day, busy)
    VALUES ('ev-secret-1', 'primary', 'work', 'Q4: Confidential Acquisition Review', ?, ?, 0, 1)
  `).run(startAt, startAt + 1800);
  const ev = db.crm().prepare("SELECT * FROM calendar_events WHERE id = 'ev-secret-1'").get();
  const fp = meetings.packet(ev).fingerprint;
  db.crm().prepare(`
    INSERT INTO meeting_preps (event_id, fingerprint, status, error, attempts, tried_at)
    VALUES ('ev-secret-1', ?, 'failed', 'timeout', 3, ?)
  `).run(fp, T);
  db.crm().prepare(`
    INSERT INTO job_runs (name, last_started, last_ok, last_error, last_error_at)
    VALUES ('gmail_capture:douglas@wicklowdementiasupport.ie', ?, ?, '', NULL)
  `).run(T - 60, T - 60);

  const data = orcaHealth.snapshot({ t: T });
  const serialized = JSON.stringify(data);

  assert.equal(serialized.includes('wicklowdementiasupport.ie'), false, 'must not leak mailbox email in href or job name');
  assert.equal(serialized.includes('douglas%40'), false, 'must not leak percent-encoded email in href');
  assert.equal(serialized.includes('Confidential Acquisition Review'), false, 'must not leak meeting title');
  assert.ok(data.alerts.some(a => a.text === 'Meeting prep could not be written.' && a.level === 'bad'));
  assert.ok(data.alerts.some(a => a.href === '/crm/personal/mailboxes/connect?account=%5Bmailbox%5D'));
  assert.ok(data.jobs.crm.some(j => j.name === 'gmail_capture:[mailbox]'));
  assert.equal(orcaHealth.sanitizeAlertHref('/crm/personal/captured?filter=attention'), '/crm/personal/captured?filter=attention');
});

test('snapshot keeps things waiting on Douglas out of status so the watchdog stays silent', () => {
  const views = require('../lib/crm/views');
  const real = views.health;
  views.health = () => [
    { level: 'warn', triage: true, text: "4 tasks won't fit before their due date", href: '/crm/work/calendar' },
    { level: 'warn', triage: true, text: '3 WhatsApp chats waiting for you to approve or ignore', href: '/crm/whatsapp' },
  ];
  try {
    const quiet = orcaHealth.snapshot({ t: T });
    assert.equal(quiet.status, 'ok');
    assert.equal(quiet.silent, true);
    assert.deepEqual(quiet.summary, { bad: 0, warn: 0, triage: 2 });
    assert.equal(quiet.alerts.length, 0);
    assert.deepEqual(quiet.triage.map(a => a.text), ["4 tasks won't fit before their due date", '3 WhatsApp chats waiting for you to approve or ignore']);
    assert.deepEqual(quiet.triage[0].spaces, ['work', 'personal']);

    views.health = space => space === 'personal'
      ? [{ level: 'bad', text: '1 source couldn\'t be read into facts', href: '/crm/personal/captured?filter=attention' },
         { level: 'warn', triage: true, text: '3 WhatsApp chats waiting for you to approve or ignore' }]
      : [];
    const loud = orcaHealth.snapshot({ t: T });
    assert.equal(loud.status, 'bad');
    assert.equal(loud.silent, false);
    assert.deepEqual(loud.summary, { bad: 1, warn: 0, triage: 1 });
    assert.equal('triage' in loud.alerts[0], false);
  } finally {
    views.health = real;
  }
  // The real checks tag the user queues, not the service faults.
  assert.ok(require('../lib/crm/whatsapp').health().every(a => a.level === 'bad' || a.triage || !/waiting for you/.test(a.text)));
});

test('snapshot explains failed sources without leaking their content', () => {
  const ins = db.crm().prepare(`
    INSERT INTO sources (id, space, kind, origin, external_id, title, occurred_at, text, atomise_status, atomise_error, atomise_attempts, created_at)
    VALUES (?, 'personal', ?, ?, ?, 'Private dinner with Bob', ?, 'Dear Bob, about the house sale', 'failed', ?, ?, ?)
  `);
  ins.run('src-reply', 'meeting', 'wispr', 'w1', T - 600, "Couldn't use the model's reply: model reply had no atoms array", 0, T - 600);
  ins.run('src-json', 'email', 'gmail:bob.secret@example.com', 'g1', T - 500, `Couldn't use the model's reply: Unexpected token 'D', "Dear Bob, about the house sale" is not valid JSON`, 0, T - 500);
  ins.run('src-quote', 'email', 'gmail', 'g2', T - 400, 'Kept 3 facts, but 1 claim quoted words that are not in this email, even after reading it again. Retry reads it once more', 2, T - 400);
  ins.run('src-worker', 'email', 'gmail', 'g3', T - 300, 'claude exited with code 1', 0, T - 300);

  const data = orcaHealth.snapshot({ t: T });
  const items = data.queues.sources.failedItems;
  assert.equal(data.queues.sources.failed, 4);
  assert.deepEqual(items.map(i => [i.id, i.reason]), [
    ['src-worker', 'worker_error'],
    ['src-quote', 'quote_mismatch'],
    ['src-json', 'reply_unusable'],
    ['src-reply', 'reply_unusable'],
  ]);
  assert.equal(items.find(i => i.id === 'src-reply').error, "Couldn't use the model's reply: model reply had no atoms array");
  assert.equal(items.find(i => i.id === 'src-quote').attempts, 2);
  assert.equal(items.find(i => i.id === 'src-worker').ageSec, 300);
  const serialized = JSON.stringify(data);
  assert.equal(serialized.includes('Dear Bob'), false, 'must not echo model text from a parse error');
  assert.equal(serialized.includes('Private dinner'), false, 'must not include the source title');
  assert.equal(serialized.includes('bob.secret@example.com'), false, 'must not leak addresses in origin');
});

test('buildPacket isolates Work vs Personal spaces and includes privacy guardrails', () => {
  const workPerson = identity.createPerson({ space: 'work', name: 'Alice Director' });
  const personalPerson = identity.createPerson({ space: 'personal', name: 'Bob Dentist' });

  const workSource = sources.admitSource({
    space: 'work',
    kind: 'email',
    origin: 'test',
    externalId: 'w1',
    title: 'M365 Copilot Licensing Review',
    text: 'Alice Director asked for a comparison of E5 vs Copilot add-on pricing before Friday.',
    occurredAt: T,
  }).source;
  const personalSource = sources.admitSource({
    space: 'personal',
    kind: 'note',
    origin: 'test',
    externalId: 'p1',
    title: 'Dentist and mortgage note',
    text: 'Bob Dentist appointment at 3pm and personal mortgage figure 425000.',
    occurredAt: T,
  }).source;

  atoms.applyAtoms(workSource.id, [{
    statement: 'Alice Director wants an E5 vs Copilot comparison before Friday',
    quote: 'Alice Director asked for a comparison of E5 vs Copilot add-on pricing before Friday.',
    kind: 'fact',
    confidence: 'high',
    people: ['Alice Director'],
  }]);
  atoms.applyAtoms(personalSource.id, [{
    statement: 'Bob Dentist appointment and mortgage 425000',
    quote: 'Bob Dentist appointment at 3pm and personal mortgage figure 425000.',
    kind: 'fact',
    confidence: 'high',
    people: ['Bob Dentist'],
  }]);

  const workTask = tasks.create('work', {
    title: 'Compare M365 Copilot licensing options',
    notes: 'Prepare options for Friday review',
    context: { personId: workPerson.id, sourceId: workSource.id },
  });

  const { packet } = agentRuns.buildPacket({
    runId: 'run-test-1',
    space: 'work',
    targetType: 'task',
    targetId: workTask.id,
    steer: 'Build a concise licensing comparison table',
  });

  assert.equal(packet.space, 'work');
  assert.equal(packet.targetType, 'task');
  assert.equal(packet.task.title, 'Compare M365 Copilot licensing options');
  assert.equal(packet.steer, 'Build a concise licensing comparison table');
  assert.ok(packet.sources.some(s => s.id === workSource.id));
  assert.ok(packet.facts.some(f => f.statement.includes('E5 vs Copilot')));
  assert.equal(packet.callback.authEnvVar, 'HUB_ORCA_TOKEN');
  assert.ok(packet.guardrails.webSearchPrivacy.includes('strip'));
  assert.ok(packet.guardrails.draftOnly.includes('Never send'));

  const dumped = JSON.stringify(packet);
  assert.equal(dumped.includes('Bob Dentist'), false);
  assert.equal(dumped.includes('425000'), false);
  assert.equal(dumped.includes(personalPerson.id), false);
});

test('startRun dispatches signed webhook and callback saves result without touching sources/atoms', async () => {
  const workTask = tasks.create('work', { title: 'Draft SharePoint governance brief' });
  const sourcesBefore = db.crm().prepare('SELECT COUNT(*) AS n FROM sources').get().n;
  const atomsBefore = db.crm().prepare('SELECT COUNT(*) AS n FROM atoms').get().n;

  await assert.rejects(
    () => agentRuns.startRun({ space: 'work', targetType: 'task', targetId: workTask.id }),
    /not configured/i,
  );

  process.env.HUB_ORCA_TOKEN = 'orca-callback-secret';
  process.env.HUB_ORCA_WORKBENCH_WEBHOOK_URL = 'https://orca.example.test/hooks/workbench';
  process.env.HUB_ORCA_WORKBENCH_WEBHOOK_SECRET = 'whsec_test_123';

  let captured = null;
  agentRuns._setFetch(async (url, opts) => {
    captured = { url, opts };
    return new Response(JSON.stringify({ accepted: true }), { status: 202 });
  });

  const run = await agentRuns.startRun({
    space: 'work',
    targetType: 'task',
    targetId: workTask.id,
    steer: 'Draft a 1-page governance outline',
  });

  assert.equal(run.status, 'queued');
  assert.equal(captured.url, 'https://orca.example.test/hooks/workbench');
  const expectedSig = `sha256=${createHmac('sha256', 'whsec_test_123').update(captured.opts.body).digest('hex')}`;
  assert.equal(captured.opts.headers['x-hub-signature-256'], expectedSig);
  assert.equal(captured.opts.body.includes('orca-callback-secret'), false);

  await withServer(async base => {
    assert.equal((await fetch(`${base}/api/crm/agent-runs/${run.id}/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'done', summary: 'hi' }),
    })).status, 401);

    const badStatus = await fetch(`${base}/api/crm/agent-runs/${run.id}/result`, {
      method: 'POST',
      headers: { authorization: 'Bearer orca-callback-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'bogus' }),
    });
    assert.equal(badStatus.status, 400);

    const okRes = await fetch(`${base}/api/crm/agent-runs/${run.id}/result`, {
      method: 'POST',
      headers: { authorization: 'Bearer orca-callback-secret', 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 'done',
        summary: 'Drafted a 1-page SharePoint governance outline.',
        output_md: '# SharePoint Governance\n\n- Site lifecycle policy\n- Guest sharing controls',
        artifacts: [
          { label: 'Microsoft Docs', url: 'https://learn.microsoft.com/sharepoint' },
          { label: 'Bad link', url: 'javascript:alert(1)' },
        ],
      }),
    });
    assert.equal(okRes.status, 200);
    const payload = await okRes.json();
    assert.equal(payload.run.status, 'done');
    assert.equal(payload.run.artifacts.length, 2);
    assert.equal(payload.run.artifacts[0].url, 'https://learn.microsoft.com/sharepoint');
    assert.equal(payload.run.artifacts[1].url, '');
  });

  const saved = agentRuns.listForTarget('work', 'task', workTask.id);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, 'done');
  assert.ok(saved[0].output_md.includes('Guest sharing controls'));
  assert.equal(db.crm().prepare('SELECT COUNT(*) AS n FROM sources').get().n, sourcesBefore);
  assert.equal(db.crm().prepare('SELECT COUNT(*) AS n FROM atoms').get().n, atomsBefore);

  // Verify the EJS partial renders cleanly with the saved run.
  const html = await ejs.renderFile(path.join(__dirname, '../views/crm/_agent-runs.ejs'), {
    space: 'work',
    targetType: 'task',
    actionUrl: `/crm/work/tasks/${workTask.id}/hand-to-bot`,
    agentRuns: saved,
    agentWorkbenchReady: true,
    ago: () => 'just now',
    fmt: () => 'Today',
  });
  assert.ok(html.includes('Drafted a 1-page SharePoint governance outline.'));
  assert.ok(html.includes('Guest sharing controls'));
});

test('startRun records failure visibly when webhook delivery fails', async () => {
  const workTask = tasks.create('work', { title: 'Test failure visibility' });
  process.env.HUB_ORCA_WORKBENCH_WEBHOOK_URL = 'https://orca.example.test/hooks/down';
  agentRuns._setFetch(async () => new Response('upstream unavailable', { status: 502 }));

  await assert.rejects(
    () => agentRuns.startRun({ space: 'work', targetType: 'task', targetId: workTask.id }),
    /HTTP 502/,
  );

  const runs = agentRuns.listForTarget('work', 'task', workTask.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'failed');
  assert.match(runs[0].error, /502/);
});

test('job workbench packet bundles job goal, member tasks, and same-space sources', () => {
  db.crm().prepare(`
    INSERT INTO task_jobs (id, space, title, made_by, created_at, updated_at)
    VALUES ('job-wds-1', 'personal', 'WDS Board Pack', 'douglas', ?, ?)
  `).run(T, T);
  const t1 = tasks.create('personal', { title: 'Summarise WDS WhatsApp updates' });
  const t2 = tasks.create('personal', { title: 'Draft WDS board agenda' });
  taskJobs.addByHand(t1.id, 'job-wds-1');
  taskJobs.addByHand(t2.id, 'job-wds-1');

  const { packet } = agentRuns.buildPacket({
    runId: 'run-job-1',
    space: 'personal',
    targetType: 'job',
    targetId: 'job-wds-1',
    steer: 'Draft a clean agenda and update note',
  });

  assert.equal(packet.targetType, 'job');
  assert.equal(packet.job.title, 'WDS Board Pack');
  assert.equal(packet.job.openTasks.length, 2);
  assert.equal(packet.space, 'personal');
});
