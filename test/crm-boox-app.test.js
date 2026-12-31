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
  assert.ok(out.days.every(d => d.notes && d.notes.work && d.notes.work.title === `${d.date} Work`));
  assert.equal(day.notes.work.state, 'none');
  assert.equal(day.notes.work.pages, 0);
  assert.equal(out.readerRetryAt, null);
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

test('BOOX projects ordered job details, excludes foreign links and separates suggestions', () => {
  const sql = db.crm();
  const a = tasks.create('work', { title: 'Send' }), b = tasks.create('work', { title: 'Check' });
  const done = tasks.create('work', { title: 'Draft' }), other = tasks.create('personal', { title: 'Private' });
  sql.exec("INSERT INTO task_jobs(id,space,title,goal,made_by) VALUES('j','work','Audit','Report','douglas')");
  sql.prepare("UPDATE tasks SET job_id='j' WHERE id IN (?,?,?,?)").run(a.id,b.id,done.id,other.id);
  sql.prepare("UPDATE tasks SET status='completed' WHERE id=?").run(done.id);
  const refs = ['work','personal'].map(space => ({ source: sources.admitSource({ space, kind: 'note', origin: 'test',
    externalId: space, title: space, text: 'Source text', occurredAt: T }).source.id }));
  const help = { order: [b.id,a.id], behind: { text: 'Background', refs }, recommend: 'Start here' };
  sql.prepare("INSERT INTO job_help(job_id,shape_print,evidence_print,status,help,tried_at,written_at) VALUES('j','','','done',?,?,?)").run(JSON.stringify(help),T,T);
  sql.prepare("INSERT INTO job_steps(id,job_id,text,refs,state) VALUES('s','j','Consider',?,'suggested')").run(JSON.stringify(refs));
  sql.prepare("INSERT INTO calendar_events(id,calendar_id,space,title,start_at,end_at) VALUES('meeting','primary','work','Review',?,?)").run(T,T+60);
  for (const task of [a,other]) sql.prepare("INSERT INTO task_meetings(task_id,state,event_id) VALUES(?,'linked','meeting')").run(task.id);
  const result = app.sync({ t: T });
  assert.deepEqual(result.days[7].items.find(e => e.id === 'meeting').tasks.map(t => t.id),[a.id]);
  const j = result.jobs.j;
  assert.equal(result.taskDetails[a.id].jobId,'j');
  assert.equal(result.taskDetails[other.id].jobId,null);
  assert.deepEqual(j.open.map(t => t.id),[b.id,a.id]);
  assert.deepEqual(j.done.map(t => t.id),[done.id]);
  assert.deepEqual([j.goal,j.background.text,j.recommendation,j.suggested[0].text],['Report','Background','Start here','Consider']);
  for (const line of [j.background,j.suggested[0]]) assert.deepEqual(line.sources.map(s => s.id),[refs[0].source]);
  assert.ok(!JSON.stringify(j).includes('Private'));
});

test('Work pages require pairing, retry safely and stay behind Douglas login', async () => {
  const express = require('express');
  const site = express();
  site.set('view engine','ejs');
  site.use(express.json(),express.urlencoded({ extended: false }),require('../routes/boox-app'));
  site.use((req,res,next) => {
    if (req.get('test-login')) { req.portfolioUser = 'douglas'; req.session = { adminUser:'douglas' }; }
    next();
  },require('../routes/crm'));
  const server = await new Promise(resolve => { const s = site.listen(0,'127.0.0.1',() => resolve(s)); });
  try {
    process.env.HUB_BOOX_TOKEN = 'paired';
    const base = 'http://127.0.0.1:' + server.address().port;
    const p = { id: require('node:crypto').randomUUID(), date:TODAY, page:1, revision:2, space:'work', paper:'dots',
      label:'<sample>', strokes:[{ tool:'pen',meeting:'m',points:[[20,30,0.5,T*1000,7],[30,40,1,T*1000+2,9]] }] };
    const send = (body,token='paired') => fetch(base+'/api/crm/boox/pages',{ method:'POST',
      headers:{ authorization:'Bearer '+token,'content-type':'application/json' }, body:JSON.stringify(body) });
    assert.equal((await send(p,'wrong')).status,401);
    for (const bad of [{space:'personal'},{page:0},{date:'2026-02-30'},{label:'a'.repeat(501)},
      {strokes:[{...p.strokes[0],points:[[2101,0,1,1,1]]}]},{strokes:Array(5001).fill({})}]) {
      assert.equal((await send({...p,...bad})).status,400);
    }
    db.crm().prepare("INSERT INTO calendar_events(id,calendar_id,space,title,start_at,end_at) VALUES('private','primary','personal','Private',?,?)").run(T,T+60);
    assert.equal((await send({...p,strokes:[{...p.strokes[0],meeting:'private'}]})).status,400);
    for (let i=0;i<2;i++) assert.deepEqual(await (await send(p)).json(),{ok:true,id:p.id,revision:2});
    assert.equal((await send({...p,label:'changed'})).status,409);
    assert.equal((await send({...p,revision:1})).status,409);
    assert.equal((await send({...p,revision:3})).status,200);
    const url = base+'/crm/work/boox', headers = {'test-login':'1'};
    assert.equal((await fetch(url,{redirect:'manual'})).status,302);
    assert.equal((await fetch(url+'/'+p.id+'/download',{redirect:'manual'})).status,302);
    const review = await fetch(url,{headers});
    assert.match(review.headers.get('cache-control'),/no-store/);
    const html = await review.text();
    assert.match(html,/&lt;sample&gt;/);
    assert.match(html,/20,30 30,40/);
    assert.deepEqual(await (await fetch(url+'/'+p.id+'/download',{headers})).json(),{...p,revision:3});
    const sample = url+'/'+p.id+'/sample';
    const save = (revision, origin) => fetch(sample,{method:'POST', redirect:'manual', headers:{...headers,origin},
      body:new URLSearchParams({ correction:'Sample',revision })});
    assert.equal((await save(3,'https://other.invalid')).status,403);
    assert.equal((await save(2,base)).status,409);
    assert.equal((await save(3,base)).status,302);
    assert.equal((await send({...p,revision:4,label:'later'})).status,200);
    assert.deepEqual(await (await fetch(sample+'/download',{headers})).json(),{correction:'Sample',original:{...p,revision:3}});
    assert.equal((await fetch(base+'/crm/personal/boox',{headers})).status,404);
    assert.equal(db.crm().prepare('SELECT count(*) n FROM tasks').get().n,0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('POST /api/crm/boox/opened records idempotent receipts, updates day.notes state, and alerts when missing after 3 hours', async () => {
  const express = require('express');
  const serverApp = express();
  serverApp.use(express.json());
  serverApp.use(require('../routes/boox-app'));
  const server = await new Promise(resolve => { const s = serverApp.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/crm/boox`;
  try {
    process.env.HUB_BOOX_TOKEN = 'opened-token';
    const headers = { authorization: 'Bearer opened-token', 'content-type': 'application/json' };
    assert.equal((await fetch(`${base}/opened`, { method: 'POST', headers, body: JSON.stringify({ date: 'bad', space: 'work' }) })).status, 400);
    assert.equal((await fetch(`${base}/opened`, { method: 'POST', headers, body: JSON.stringify({ date: TODAY, space: 'personal' }) })).status, 400);

    const payload = { id: 'receipt-12345678', date: TODAY, space: 'work', created: true, at: T - 4 * 3600 };
    const r1 = await fetch(`${base}/opened`, { method: 'POST', headers, body: JSON.stringify(payload) });
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { ok: true, title: `${TODAY} Work` });
    const r2 = await fetch(`${base}/opened`, { method: 'POST', headers, body: JSON.stringify(payload) });
    assert.equal(r2.status, 200);
    assert.equal(db.crm().prepare("SELECT COUNT(*) n FROM effects WHERE module='boox_app'").get().n, 1);

    const snap = app.sync({ t: T });
    const todayEntry = snap.days.find(d => d.date === TODAY);
    assert.equal(todayEntry.notes.work.state, 'opened');
    assert.equal(todayEntry.notes.work.opened, T - 4 * 3600);
    assert.equal(app.missingNotes(T).length, 1);
    assert.equal(app.health('work', T).length, 1);
    assert.equal(app.health('personal', T).length, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('POST /api/crm/boox/upload accepts multipart PDF and .note Share uploads and rejects invalid files', async () => {
  const { PDFDocument } = require('pdf-lib');
  const pdf = await PDFDocument.create();
  pdf.addPage([595, 842]);
  const pdfBytes = Buffer.from(await pdf.save());

  const express = require('express');
  const serverApp = express();
  serverApp.use(express.json());
  serverApp.use(require('../routes/boox-app'));
  const server = await new Promise(resolve => { const s = serverApp.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/crm/boox`;
  try {
    process.env.HUB_BOOX_TOKEN = 'upload-token';
    const auth = { authorization: 'Bearer upload-token' };

    const missing = await fetch(`${base}/upload`, { method: 'POST', headers: auth });
    assert.equal(missing.status, 400);

    const badForm = new FormData();
    badForm.append('file', new Blob(['not a pdf'], { type: 'text/plain' }), 'notes.txt');
    const badRes = await fetch(`${base}/upload`, { method: 'POST', headers: auth, body: badForm });
    assert.equal(badRes.status, 400);

    const goodForm = new FormData();
    goodForm.append('date', TODAY);
    goodForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), `${TODAY} Work.pdf`);
    const okRes = await fetch(`${base}/upload`, { method: 'POST', headers: auth, body: goodForm });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.pages, 1);
    assert.equal(body.totalPages, 1);
    assert.equal(body.notebookId, `upload:${TODAY}:${TODAY}-work`);

    const snap = app.sync({ t: T });
    const todayEntry = snap.days.find(d => d.date === TODAY);
    assert.equal(todayEntry.notes.work.state, 'reading');
    assert.equal(todayEntry.notes.work.waiting, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
