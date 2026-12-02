'use strict';
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-boox-app-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/crm/db'), app = require('../lib/crm/boox-app'), atoms = require('../lib/crm/atoms');
const identity = require('../lib/crm/identity'), sources = require('../lib/crm/sources'), tasks = require('../lib/crm/tasks'), planner = require('../lib/crm/planner');

const T = Math.floor(Date.now() / 1000);
const TODAY = planner.local(T).date;
beforeEach(() => {
  db._reset();
  fs.rmSync(process.env.CRM_DB_PATH, { force: true });
  delete process.env.HUB_BOOX_TOKEN;
});
after(() => {
  db._reset();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('the BOOX snapshot contains both calendars, open tasks, and cited guidance', () => {
  const jane = identity.createPerson({ space: 'work', name: 'Jane Whelan', role: 'Head of Audit' });
  identity.linkIdentifier(jane.id, 'email', 'jane@example.com');
  const start = planner.epoch(TODAY, 23 * 60 + 30);
  db.crm().prepare(`INSERT INTO calendar_events(id,calendar_id,space,title,start_at,end_at,attendees,description) VALUES('e','primary','work','Audit plan review',?,?,?,'')`)
    .run(start, start + 900, JSON.stringify([{ email: 'jane@example.com', name: 'Jane' }, { email: 'stranger@example.com', name: 'Sam Stranger' }]));
  db.crm().prepare(`INSERT INTO calendar_events(id,calendar_id,space,title,start_at,end_at,all_day) VALUES('h','primary','personal','Half term',?,?,1)`)
    .run(planner.epoch(TODAY), planner.epoch(planner.addDays(TODAY, 1)));
  const task = tasks.create('personal', { title: 'Renew passport', due: planner.addDays(TODAY, -1) });
  db.crm().prepare("INSERT INTO plan_blocks(id,task_id,space,start_at,end_at) VALUES('b',?,'personal',?,?)").run(task.id, planner.epoch(TODAY, 19 * 60), planner.epoch(TODAY, 19 * 60 + 30));
  const s = sources.admitSource({ space: 'work', kind: 'note', origin: 'test', externalId: 's', title: 'Note', text: 'I will send Jane Whelan the audit scope', occurredAt: T }).source;
  atoms.applyAtoms(s.id, [{ statement: 'Douglas will send Jane Whelan the audit scope', quote: 'I will send Jane Whelan the audit scope', kind: 'promise', confidence: 'high', people: ['Jane Whelan'],
    promise: { direction: 'mine', certainty: 'clear', action: 'send the audit scope', who: 'Jane Whelan' } }]);
  const evidence = sources.admitSource({ space: 'personal', kind: 'note', origin: 'test', externalId: 'passport', title: 'Passport instructions', text: 'Use the online renewal form', occurredAt: T }).source;
  const help = { gist: 'Renew online', should: { verdict: 'do', text: 'It expires soon', refs: [] },
    behind: { text: 'Travel is planned', refs: [{ source: evidence.id }] }, options: [], recommend: 'Use the online form', with: [],
    have: [], steps: [{ text: 'Open the form', refs: [{ source: evidence.id }] }], missing: [], draft: { body: 'Hello passport office', refs: [] } };
  db.crm().prepare("INSERT INTO task_help(task_id,space,task_print,evidence_print,status,help,tried_at,written_at) VALUES(?,'personal','','','done',?,?,?)").run(task.id, JSON.stringify(help), T, T);
  const out = app.sync({ t: T });
  const guidance = out.taskDetails[task.id].guidance;
  assert.equal(guidance.help.recommend, 'Use the online form');
  assert.equal(guidance.help.draft.body, 'Hello passport office');
  assert.equal(guidance.help.steps[0].sources[0].id, evidence.id);
  assert.equal(guidance.help.behind.sources[0].title, 'Passport instructions');
  assert.equal(out.taskDetails[task.id].space, 'personal');
  assert.equal(out.today, TODAY);
  assert.equal(out.days.length, 21);
  assert.equal(out.days[7].date, TODAY);
  const day = out.days[7];
  const event = day.items.find(i => i.type === 'event');
  assert.deepEqual([event.title, event.space, event.from, event.until], ['Audit plan review', 'work', '23:30', '23:45']);
  assert.deepEqual([event.people, event.guests], [[jane.id], ['Sam Stranger']]);
  const block = day.items.find(i => i.type === 'task');
  assert.deepEqual([block.title, block.space, block.from], ['Renew passport', 'personal', '19:00']);
  assert.deepEqual(day.allDay.map(b => [b.title, b.space]), [['Half term', 'personal']]);
  assert.ok(out.days.every(day => !Object.hasOwn(day, 'notes')));
  assert.equal(Object.hasOwn(out, 'readerRetryAt'), false);
  assert.equal(out.spaces.personal.tasks[0].title, 'Renew passport');
  assert.equal(out.spaces.personal.tasks[0].overdue, true);
  assert.match(out.spaces.personal.tasks[0].planned, /19:00$/);
  assert.deepEqual([out.spaces.work.owe[0].text, out.spaces.work.owe[0].to], ['Send the audit scope', 'Jane Whelan']);
  assert.deepEqual([out.people[jane.id].name, out.people[jane.id].role, out.people[jane.id].owe.length], ['Jane Whelan', 'Head of Audit', 1]);
});

test('device HTTP routes reject missing and wrong tokens and return uncached authenticated data', async () => {
  const express = require('express');
  const serverApp = express(); serverApp.use(express.json()); serverApp.use(require('../routes/boox-app'));
  const server = await new Promise(resolve => { const s = serverApp.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/crm/boox`;
  try {
    assert.equal((await fetch(`${base}/sync`)).status, 503);
    process.env.HUB_BOOX_TOKEN = 'test-device-token';
    assert.equal((await fetch(`${base}/sync`)).status, 401);
    assert.equal((await fetch(`${base}/sync`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const headers = { authorization: 'Bearer test-device-token', 'content-type': 'application/json' };
    const response = await fetch(`${base}/sync?app=2.1.0`, { headers });
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json()).days.length, 21);
    assert.equal((await fetch(`${base}/sync`, { headers: { authorization: 'test-device-token' } })).status, 401);
    assert.equal((await fetch(`${base}/note`, { method: 'POST', headers, body: JSON.stringify({ date: TODAY, space: 'work' }) })).status, 404);
    assert.equal(db.crm().prepare("SELECT count(*) n FROM effects WHERE module='boox_app'").get().n, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
