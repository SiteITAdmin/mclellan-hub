'use strict';
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-task-help-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/crm/db'), tasks = require('../lib/crm/tasks'), help = require('../lib/crm/task-help');
const sources = require('../lib/crm/sources'), atoms = require('../lib/crm/atoms');
const T = Math.floor(Date.now() / 1000);
const parse = text => JSON.parse(text);
beforeEach(() => { db._reset(); fs.rmSync(process.env.CRM_DB_PATH, { force: true }); });
after(() => { db._reset(); fs.rmSync(tmp, { recursive: true, force: true }); });

function queue() {
  const q = { sent: [], job: { status: 'pending' } };
  q.enqueue = j => { q.sent.push(j); return { jobId: `job${q.sent.length}` }; };
  q.getJob = () => q.job;
  q.reply = r => { q.job = { status: 'completed', result: { output: JSON.stringify(r) } }; };
  return q;
}

function fixture() {
  const mail = 'Ken asked whether the NCHD Visitors group in SharePoint can be deleted. Douglas said he would delete it if it has no members.';
  const s = sources.admitSource({ space: 'work', kind: 'email', origin: 'test', externalId: 'mail', title: 'NCHD SharePoint groups', text: mail, occurredAt: T - 3600 }).source;
  atoms.applyAtoms(s.id, [{ statement: 'The NCHD Visitors group in SharePoint has no members as of November.', kind: 'fact', quote: mail.slice(0, 60), topics: ['SharePoint'], confidence: 'high' }]);
  const other = sources.admitSource({ space: 'personal', kind: 'email', origin: 'test', externalId: 'home', title: 'SharePoint at home', text: 'Personal note about the Visitors group and SharePoint.', occurredAt: T - 3600 }).source;
  const held = sources.admitSource({ space: 'work', kind: 'email', origin: 'test', externalId: 'held', title: 'Unapproved sender on SharePoint Visitors', text: 'SECRET Visitors group SharePoint.', occurredAt: T - 60 }).source;
  db.crm().prepare("UPDATE sources SET atomise_status = 'held' WHERE id = ?").run(held.id);
  const t = tasks.create('work', { title: 'Delete the NCHD Visitors group if it has no members', notes: 'Ken asked about SharePoint groups', context: { sourceId: s.id } });
  return { s, other, held, t, fact: db.crm().prepare("SELECT * FROM atoms WHERE statement LIKE 'The NCHD%'").get() };
}

test('help is written from same-space evidence, keeps only cited lines, and reaches the task page and lists', () => {
  const f = fixture(), q = queue();
  tasks.create('work', { title: 'Rename NCHD Owner group', context: { sourceId: f.s.id } });
  tasks.create('work', { title: 'Unrelated work task' });
  tasks.create('personal', { title: 'Personal errand' });
  db.crm().prepare("UPDATE tasks SET due = '2026-01-01' WHERE id = ?").run(f.t.id);
  db.crm().prepare("UPDATE tasks SET created_at = created_at + 1 WHERE title = 'Unrelated work task'").run();
  assert.equal(help.forTask(f.t.id).state, 'queued');
  assert.equal(help.enqueueNext(q, { t: T }), true);
  const prompt = q.sent[0].payload.userPrompt;
  assert.match(prompt, /\[S1\] Email.*NCHD SharePoint groups/);
  assert.match(prompt, /\[F1\].*has no members/);
  assert.doesNotMatch(prompt, /Personal note|SECRET/);
  assert.equal(q.sent[0].feature, 'crm_atomise');
  assert.equal(q.sent[0].payload.model, 'opus');
  assert.match(prompt, /\[T1\] Rename NCHD Owner group \(from the same source as this task\)/);
  assert.match(prompt, /\[T2\] Unrelated work task\n/);
  assert.doesNotMatch(prompt, /Personal errand/);
  assert.equal(help.enqueueNext(q, { t: T + 1 }), false, 'one job at a time');
  assert.equal(help.forTask(f.t.id).state, 'waiting');
  assert.equal(help.collect(q, parse, T + 2), null);

  q.reply({ gist: 'Ken wants the empty Visitors group removed.',
    behind: { text: 'Visitors is a built-in site group, not an Entra group.', refs: ['S1', 'nope'] },
    options: [{ text: 'Delete it as asked.' }, { text: 'Rename it instead.', refs: ['F1'] }], recommend: 'Rename it.', job: { id: 'new', title: 'Tidy the NCHD groups', with: ['T1', 'T9', 'T1'] },
    should: { verdict: 'check', text: 'Deleting a default group can break sharing links.', refs: ['S1'] },
    have: [{ text: 'The group has no members.', refs: ['F1'] }, { text: 'Invented claim', refs: [] }, { text: 'Wrong id', refs: ['F9'] }],
    steps: [{ text: 'Open Site settings > People and groups.', refs: [] }, { text: 'Confirm it is empty.', refs: ['F1', 'S1'] }],
    draft: { to: 'Ken', subject: 'Visitors group', body: 'Hi Ken,\nDone.\n[date]', refs: ['S1'] },
    missing: ['Whether any sharing links use the group', '', 'b', 'c', 'd'] });
  assert.deepEqual(help.collect(q, parse, T + 3), { written: f.t.id });
  const shown = help.forTask(f.t.id);
  assert.equal(shown.state, 'done');
  assert.deepEqual(shown.help.have.map(l => l.text), ['The group has no members.']);
  assert.equal(shown.help.behind.sources[0].id, f.s.id);
  assert.equal(shown.help.options.length, 2);
  assert.equal(shown.help.recommend, 'Rename it.');
  const grouped = db.crm().prepare("SELECT t.title, j.title AS job, t.job_by FROM tasks t JOIN task_jobs j ON j.id = t.job_id ORDER BY t.title").all();
  assert.deepEqual(grouped, [{ title: 'Delete the NCHD Visitors group if it has no members', job: 'Tidy the NCHD groups', job_by: 'model' }, { title: 'Rename NCHD Owner group', job: 'Tidy the NCHD groups', job_by: 'model' }]);
  assert.match(prompt, /This task is not part of any job yet\./);
  assert.equal(shown.help.have[0].sources[0].id, f.s.id);
  assert.equal(shown.help.steps.length, 2);
  assert.equal(shown.help.steps[0].sources.length, 0);
  assert.equal(shown.help.steps[1].sources.length, 1);
  assert.equal(shown.help.draft.to, 'Ken');
  assert.equal(shown.help.missing.length, 4);
  assert.deepEqual(tasks.list('work')[0].help, { verdict: 'check', draft: true, next: 'Open Site settings > People and groups.', why: 'Deleting a default group can break sharing links.' });
  assert.equal(help.enqueueNext(q, { t: T + 4 }), true);
  assert.notEqual(q.sent.at(-1).payload.meta.taskHelp, f.t.id, 'moves on to the next task');
});

test('rewritten when the task is reworded, when evidence changes (daily at most), or when asked; removed when closed', () => {
  const f = fixture(), q = queue();
  help.enqueueNext(q, { t: T }); q.reply({ gist: 'First', steps: [{ text: 'Step' }] }); help.collect(q, parse, T + 1);
  assert.equal(help.enqueueNext(q, { refresh: true, t: T + 86500 }), false, 'same evidence: nothing to rewrite');

  const s2 = sources.admitSource({ space: 'work', kind: 'email', origin: 'test', externalId: 'm2', title: 'Visitors group update', text: 'The Visitors group now has two members in SharePoint.', occurredAt: T }).source;
  assert.equal(help.enqueueNext(q, { refresh: true, t: T + 86600 }), false, 'checked within the day');
  assert.equal(help.enqueueNext(q, { t: T + 3 * 86400 }), false, 'evidence changes never jump the reading queue');
  assert.equal(help.enqueueNext(q, { refresh: true, t: T + 3 * 86400 }), true);
  assert.match(q.sent.at(-1).payload.userPrompt, /two members/);
  assert.equal(help.forTask(f.t.id).help.gist, 'First', 'old help stays until the new one arrives');
  q.reply({ gist: 'Second', steps: [] }); help.collect(q, parse, T + 3 * 86400 + 1);
  assert.equal(help.forTask(f.t.id).help.gist, 'Second');

  tasks.edit(f.t.id, { notes: 'Ken asked again, urgently' });
  assert.equal(help.forTask(f.t.id).outdated, true);
  assert.equal(help.enqueueNext(q, { t: T + 3 * 86400 + 5 }), true);
  q.reply({ gist: 'Third' }); help.collect(q, parse, T + 3 * 86400 + 6);
  assert.equal(help.again(f.t.id), 1);
  assert.equal(help.enqueueNext(q, { t: T + 3 * 86400 + 7 }), true);
  q.reply({ gist: 'Fourth' }); help.collect(q, parse, T + 3 * 86400 + 8);

  tasks.edit(f.t.id, { status: 'completed' });
  assert.equal(help.forTask(f.t.id), null);
  assert.equal(help.enqueueNext(q, { t: T + 4 * 86400 }), false);
  assert.equal(db.crm().prepare('SELECT COUNT(*) AS n FROM task_help').get().n, 0);
  assert.ok(s2.id);
});

test('failures are bounded, visible, and keep the last good help', () => {
  const f = fixture(), q = queue();
  help.enqueueNext(q, { t: T }); q.reply({ gist: 'Good' }); help.collect(q, parse, T + 1);
  help.again(f.t.id);
  let t = T + 10;
  for (let i = 0; i < help.MAX_TRIES; i++) {
    assert.equal(help.enqueueNext(q, { t }), true, `try ${i + 1}`);
    q.job = i ? { status: 'completed', result: { output: 'not json' } } : { status: 'failed', error: 'usage_limit_reached' };
    const r = help.collect(q, parse, t + 1);
    assert.equal(r.retrying, i === 0);
    assert.equal(help.enqueueNext(q, { t: t + 60 }), false, 'rests before retrying');
    t += 1900;
  }
  assert.equal(help.failedCount('work'), 1);
  assert.equal(help.failedCount('personal'), 0);
  const shown = help.forTask(f.t.id);
  assert.equal(shown.state, 'failed'); assert.equal(shown.givenUp, true); assert.equal(shown.help.gist, 'Good');
  assert.equal(help.enqueueNext(q, { t: t + 3600 }), false, 'given up for the day');
  assert.equal(help.enqueueNext(q, { t: t + 86400 }), true);
  q.reply({}); assert.match(help.collect(q, parse, t + 86401).error, /nothing usable/);
});

test('the shared tick queues help and the task page renders it', async () => {
  const f = fixture(), q = queue();
  q.queueStats = () => ({ pending: 0 });
  db.crm().prepare("UPDATE sources SET atomise_status = 'done' WHERE atomise_status = 'pending'").run();
  db.crm().prepare('UPDATE tasks SET minutes = 30').run();
  await atoms.runAtomiseTick({ jobs: q });
  assert.equal(q.sent.at(-1).payload.meta.taskHelp, f.t.id);
  q.reply({ gist: 'Remove <b>the</b> group', should: { verdict: 'check', text: 'Ask Ken first.' }, steps: [{ text: 'Open settings', refs: ['S1'] }], draft: { to: 'Ken', body: 'Hi Ken' }, missing: ['Owner'] });
  await atoms.runAtomiseTick({ jobs: q });
  const ejs = require('ejs');
  const html = await ejs.renderFile(path.join(__dirname, '../views/crm/_task-help.ejs'),
    { help: help.forTask(f.t.id), t: f.t, space: 'work', fmt: () => '13 Nov' });
  assert.match(html, /Remove &lt;b&gt;the&lt;\/b&gt; group/);
  assert.match(html, /Check first\.<\/strong> Ask Ken first/);
  assert.match(html, new RegExp(`/crm/work/sources/${f.s.id}`));
  assert.match(html, /Draft to Ken/);
  const line = await ejs.renderFile(path.join(__dirname, '../views/crm/_help-line.ejs'), { h: tasks.list('work')[0].help, taskId: f.t.id, space: 'work' });
  assert.match(line, /Check first.*Draft ready.*Ask Ken first/s);
});

test('task screens render with help, and "Write it again" queues a rewrite', async () => {
  const f = fixture(), q = queue();
  db.crm().prepare("INSERT INTO task_help (task_id, space, task_print, evidence_print, status, help, tried_at, written_at) VALUES (?, 'work', 'old', 'old', 'done', ?, ?, ?)")
    .run(f.t.id, JSON.stringify({ gist: 'Version 1 help', should: { verdict: 'do', text: '', refs: [] }, have: [], steps: [], draft: null, missing: [] }), T, T);
  assert.equal(help.forTask(f.t.id).help.behind.text, '', 'help written before the deeper analysis still shows');
  help.enqueueNext(q, { t: T });
  q.reply({ gist: 'Remove the group', should: { verdict: 'do', text: 'Still wanted.' }, behind: { text: 'It is a built-in group.' }, options: [{ text: 'Rename it.' }], recommend: 'Rename.', have: [{ text: 'It is empty.', refs: ['F1'] }], steps: [{ text: 'Open settings' }], draft: { to: 'Ken', body: 'Hi Ken' } });
  help.collect(q, parse, T + 1);
  const express = require('express');
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { req.portfolioUser = 'douglas'; req.session = { adminUser: 'douglas' }; next(); });
  app.use(require('../routes/crm'));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = async p => { const res = await fetch(base + p); assert.equal(res.status, 200, p); return res.text(); };
    const task = await page(`/crm/work/tasks/${f.t.id}`);
    assert.match(task, /Help with this/); assert.match(task, /It is empty\./); assert.match(task, /Draft to Ken/); assert.match(task, /What's really going on[\s\S]*It is a built-in group\.[\s\S]*The Hub would:<\/strong> Rename\./); assert.match(task, /Open settings/);
    assert.match(await page('/crm/work/tasks'), /Draft ready<\/span> Start: Open settings/);
    assert.doesNotMatch(await page('/crm/work/tasks/new'), /Help with this/);
    await page('/crm/work');
    const res = await fetch(`${base}/crm/work/tasks/${f.t.id}/help`, { method: 'POST', redirect: 'manual', headers: { Origin: base } });
    assert.equal(res.status, 302);
    assert.equal(help.forTask(f.t.id).outdated, true);
    assert.equal(help.enqueueNext(q, { t: T + 5 }), true);
    assert.match(await page(`/crm/work/tasks/${f.t.id}`), /being rewritten/);
  } finally { server.close(); }
});

test('stop words, linked label identity, synonym-free person/logistics recall, and model audit metadata', async () => {
  const identity = require('../lib/crm/identity');
  const ask = require('../lib/crm/ask');
  const promises = require('../lib/crm/promises');

  // 1. Clean terms strip possessives, conversational/temporal noise, and self first name.
  assert.deepEqual(
    ask.terms("Get Tuzy's car tomorrow morning at 8am, Douglas will probably arrive on 19 December 2026"),
    ['tuzy', 'car']
  );

  // 2. Person whose CRM name differs from her WhatsApp/identifier label ("Thuso monyane" vs "Tuzy"),
  // plus unrelated people whose names contain "car" as a substring ("Carol", "Care").
  const thuso = identity.createPerson({ space: 'personal', name: 'Thuso monyane' });
  identity.linkIdentifier(thuso.id, 'phone', '+353894271153', 'Tuzy');
  identity.createPerson({ space: 'personal', name: 'Carol White' });
  identity.createPerson({ space: 'personal', name: 'Noble Grounds Care' });
  assert.deepEqual(ask.candidates('personal', "Get Tuzy's car").people.map(p => p.name), ['Thuso monyane']);

  // Earlier chat (10 days ago): car keys in LTT bag + brake pedal warning.
  const oldChat = sources.admitSource({
    space: 'personal', kind: 'whatsapp', origin: 'whatsapp', externalId: 'wa-old', title: 'Tuzy',
    occurredAt: T - 10 * 86400, direction: 'in',
    text: '[Thu, 10 Dec, 15:23] Douglas: your car keys are in the big LTT bag in my office.\n[Thu, 10 Dec, 15:25] Tuzy: The vehicle will not start unless the brakes are pressed.',
    participants: [{ role: 'from', phone: '+353894271153', name: 'Tuzy' }],
  }).source;
  atoms.applyAtoms(oldChat.id, [
    { statement: "On 10 December 2026 Douglas told Tuzy that Tuzy's car keys are in the big LTT bag in Douglas's office.", kind: 'fact', quote: 'your car keys are in the big LTT bag in my office.', people: ['Douglas', 'Tuzy'], topics: ['transport'], confidence: 'high' },
    { statement: 'Tuzy warned that the vehicle will not start unless the brakes are pressed.', kind: 'fact', quote: 'The vehicle will not start unless the brakes are pressed.', people: ['Tuzy'], topics: ['transport'], confidence: 'high' },
  ]);
  // Verify Tuzy resolved deterministically to Thuso via linked identifier label.
  assert.equal(db.crm().prepare("SELECT COUNT(*) AS n FROM atom_mentions WHERE person_id = ? AND status = 'resolved'").get(thuso.id).n, 2);

  // Add 18 small-talk facts so the 10-day-old keys fact is pushed past the recency window.
  for (let i = 0; i < 18; i++) {
    const ch = sources.admitSource({
      space: 'personal', kind: 'whatsapp', origin: 'whatsapp', externalId: `wa-chat-${i}`, title: 'Tuzy',
      occurredAt: T - (9 - Math.floor(i / 3)) * 86400 - i, direction: 'in',
      text: `[Chat ${i}] Tuzy: It is sunny and warm at the cafe today number ${i}.`,
      participants: [{ role: 'from', phone: '+353894271153', name: 'Tuzy' }],
    }).source;
    atoms.applyAtoms(ch.id, [
      { statement: `Tuzy said it was sunny and warm at the cafe number ${i}.`, kind: 'fact', quote: `It is sunny and warm at the cafe today number ${i}.`, people: ['Tuzy'], confidence: 'high' },
    ]);
  }

  // Unrelated garden email containing noisy stop words ("Douglas", "morning", "tomorrow", "will", "probably").
  sources.admitSource({
    space: 'personal', kind: 'email', origin: 'gmail', externalId: 'garden-noise', title: 'Fence repair quote',
    occurredAt: T - 3600, direction: 'in',
    text: 'Hi Douglas, I will probably come around tomorrow morning at 8am to inspect the fence.',
  });

  // Same-day WhatsApp burst with Tuzy mentioning leaving the office (no shared keyword with task!).
  sources.admitSource({
    space: 'personal', kind: 'whatsapp', origin: 'whatsapp', externalId: 'wa-office', title: 'Tuzy',
    occurredAt: T - 1800, direction: 'out',
    text: '[Fri, 18 Dec, 15:34] Douglas: Just left the Beacon office, nearly forgot my laptop.',
    participants: [{ role: 'to', phone: '+353894271153', name: 'Tuzy' }],
  });

  // Origin message and task using a SYNONYM ("Yaris") — never mentions "car" or "keys"!
  const origin = sources.admitSource({
    space: 'personal', kind: 'whatsapp', origin: 'whatsapp', externalId: 'wa-origin', title: 'Tuzy',
    occurredAt: T - 3600, direction: 'out',
    text: '[Fri, 18 Dec, 12:15] Douglas: I will collect your Yaris tomorrow morning at 8am.',
    participants: [{ role: 'to', phone: '+353894271153', name: 'Tuzy' }],
  }).source;
  atoms.applyAtoms(origin.id, [{
    statement: "Douglas will collect Tuzy's Yaris tomorrow morning at 8am.",
    kind: 'promise', quote: 'I will collect your Yaris tomorrow morning at 8am.',
    people: ['Douglas', 'Tuzy'], topics: ['transport'], confidence: 'high',
    promise: { direction: 'mine', who: 'Tuzy', action: "collect Tuzy's Yaris", due: '2026-12-19', certainty: 'clear', is_request: false },
  }]);
  const promiseAtom = db.crm().prepare("SELECT id FROM atoms WHERE kind = 'promise'").get();
  const task = promises.makeTask(promiseAtom.id);

  // Task detail derives Thuso automatically from the promise atom / personId.
  const detail = tasks.detail(task);
  assert.ok(detail.people.some(p => p.id === thuso.id), 'task resolves Thuso from Tuzy');

  // Packet pulls: (a) 10-day-old keys & brakes facts despite "Yaris" synonym & 18 newer small-talk facts,
  // (b) Friday's Beacon-office WhatsApp burst via recent same-counterparty source recall,
  // (c) excludes the unrelated garden email that only matched stop words.
  const pkt = help.packet(task);
  assert.match(pkt.userPrompt, /big LTT bag in Douglas's office/, 'keys fact surfaced without keyword "car"');
  assert.match(pkt.userPrompt, /will not start unless the brakes are pressed/, 'brakes warning surfaced');
  assert.match(pkt.userPrompt, /Just left the Beacon office/, 'recent same-counterparty source surfaced');
  assert.doesNotMatch(pkt.userPrompt, /Fence repair quote/, 'stop-word noise email excluded');

  // 3. Auditability: winning model metadata stored on task_help and rendered on the card.
  const q = queue();
  assert.equal(help.enqueueNext(q, { t: T }), true);
  q.job = {
    status: 'completed',
    claimed_by: 'mac:douglass-mini.home.arpa',
    result: {
      output: JSON.stringify({ gist: "Collect Tuzy's Yaris at 8am.", should: { verdict: 'do', text: 'Check keys tonight.', refs: ['S1'] }, steps: [{ text: 'Check the LTT bag.', refs: [] }] }),
      meta: { runner: 'codex', model: 'gpt-6.2-sol', modelId: 'gpt-6.2-sol', effort: 'medium', durationMs: 42300, fallbackFrom: 'antigravity/gemini-4-neon', fallbackReason: 'quota' },
    },
  };
  assert.deepEqual(help.collect(q, parse, T + 5), { written: task.id });
  const shown = help.forTask(task.id);
  assert.equal(shown.model.label, 'GPT-6.2 Sol');
  assert.equal(shown.model.machine, 'Mac mini');
  assert.equal(shown.model.effort, 'medium');
  assert.equal(shown.model.fallbackFrom, 'Gemini 4 Neon');

  const ejs = require('ejs');
  const html = await ejs.renderFile(path.join(__dirname, '../views/crm/_task-help.ejs'),
    { help: shown, t: task, space: 'personal', fmt: () => 'Yesterday' });
  assert.match(html, /Written Yesterday · GPT-6\.2 Sol \(stand-in\)/);
  assert.match(html, /stand-in for Gemini 4 Neon/);
});
