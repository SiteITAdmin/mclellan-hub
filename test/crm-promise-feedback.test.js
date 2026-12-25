'use strict';

const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-feedback-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/crm/db');
const { crm, now } = db;
const sources = require('../lib/crm/sources');
const atoms = require('../lib/crm/atoms');
const promises = require('../lib/crm/promises');
const feedback = require('../lib/crm/promise-feedback');

beforeEach(() => { db._reset(); fs.rmSync(process.env.CRM_DB_PATH, { force: true }); });
after(() => { db._reset(); fs.rmSync(tmp, { recursive: true, force: true }); });

function track(id, { kind = 'email', direction = 'out', space = 'personal', count = 1, ambiguous = false } = {}) {
  const quotes = Array.from({ length: count }, (_, i) => 'I will send the private estimate ' + id + '-' + i + '.');
  const text = quotes.join('\n');
  const s = sources.admitSource({ space, kind, origin: kind === 'email' ? 'gmail' : kind, externalId: String(id),
    text, title: '<Private estimate>', occurredAt: now(), direction }).source;
  if (kind === 'whatsapp') {
    crm().prepare("INSERT OR IGNORE INTO whatsapp_chats(chat_id,status,space) VALUES ('chat','approved','personal')").run();
    const add = crm().prepare("INSERT INTO whatsapp_messages(chat_id,message_id,from_me,body,sent_at,source_id) VALUES ('chat',?,?,?,?,?)");
    add.run(id + '-a',1,text,now(),s.id);
    add.run(id + '-b',0,ambiguous ? text : 'Thank you.',now(),s.id);
  }
  atoms.applyAtoms(s.id, quotes.map((quote,i) => ({ kind:'promise', statement: 'Send estimate ' + id + '-' + i, quote, confidence:'high',
    promise:{ direction:'mine', who:'Sam', action:'send estimate ' + id + '-' + i, certainty:'unsure' } })));
  const ids = crm().prepare('SELECT atom_id FROM atom_sources WHERE source_id=?').all(s.id);
  assert.equal(ids.length,count);
  return ids.map(({atom_id}) => ({ space, atomId:atom_id, sourceId:s.id, previous:'', reason:'direction' }));
}

const next = { id:'new', kind:'email', space:'personal', direction:'out' };

test('only explicit corrections on independent sources affect matching future readings, and undo is immediate', () => {
  const [a,b] = track(1,{ count:2 });
  const [c] = track(2);
  const [incoming] = track(3,{ direction:'in' });
  for (const row of [a,b,incoming]) feedback.record(row);
  assert.equal(atoms.systemPromptFor(next), atoms.SYSTEM_PROMPT);
  feedback.record(c);
  const prompt = atoms.systemPromptFor(next);
  assert.match(prompt,/When Douglas wrote the line/);
  assert.doesNotMatch(prompt,/estimate|Sam|Private/);
  assert.equal(feedback.history().patterns[0].count,2);
  for (const changes of [{space:'work'}, {direction:'in'}, {direction:null}, {kind:'whatsapp'}, {id:c.sourceId}]) {
    assert.equal(atoms.systemPromptFor({...next,...changes}), atoms.SYSTEM_PROMPT);
  }
  feedback.record({...c,previous:'direction',reason:'duplicate'});
  assert.equal(atoms.systemPromptFor(next), atoms.SYSTEM_PROMPT);
  feedback.record({...c,previous:'duplicate',reason:'direction'});
  feedback.record({...c,previous:'direction',reason:'undo'});
  assert.equal(feedback.history().patterns.length,0);
  assert.equal(atoms.systemPromptFor(next), atoms.SYSTEM_PROMPT);
});

test('the ordinary reading job receives the relevant check and no private examples', async () => {
  for (const id of [1,2]) {
    const [item] = track(id);
    feedback.record({...item,reason:'duplicate'});
    promises.close(item.atomId,'dismissed','douglas');
  }
  const fresh = sources.admitSource({ space:'personal',kind:'email',origin:'gmail',externalId:'new',
    text:'Can you bring the samples tomorrow?',direction:'out' }).source;
  let job;
  await atoms.runAtomiseTick({ jobs: {
    queueStats: () => ({pending:0}),
    enqueue(spec) { job = spec; return {jobId:'fake'}; },
  } });
  assert.equal(job.payload.meta.sourceId,fresh.id);
  assert.match(job.payload.systemPrompt,/Check the recipient and deliverable/);
  assert.doesNotMatch(job.payload.systemPrompt,/private estimate/);
  assert.equal(crm().prepare("SELECT COUNT(*) AS n FROM sources WHERE atomise_status='queued'").get().n,1);
});

test('meeting feedback follows its citation when transcript parts are joined', () => {
  const [first] = track(1,{kind:'meeting',direction:null});
  const [later] = track(2,{kind:'meeting',direction:null});
  feedback.record(later);
  const c = crm();
  const ids = JSON.stringify([first.sourceId,later.sourceId]);
  c.prepare("UPDATE sources SET raw_ref='krisp-intake:meeting'").run();
  c.prepare(`INSERT INTO krisp_intake(id,raw_json,title,transcript,readable,status,source_ids,received_at)
    VALUES ('meeting','{}','Meeting','text',1,'classified',?,?)`).run(ids,now());
  assert.equal(require('../lib/crm/transcript-merge').run().joined,1);
  assert.equal(feedback.history().rows[0].source_id,first.sourceId);
  assert.throws(() => feedback.record({...later,previous:'direction',reason:'undo'}),/changed/);
  feedback.record({...later,sourceId:first.sourceId,previous:'direction',reason:'undo'});
  assert.deepEqual(c.pragma('foreign_key_check'),[]);
});

test('mixed chats use actual authors, with ambiguous quotes and meetings kept for reference only', () => {
  const chat = {kind:'whatsapp',direction:null};
  const [a] = track(1,chat);
  const [b] = track(2,{...chat,ambiguous:true});
  const [c] = track(3,{kind:'meeting'});
  const [d] = track(4,chat);
  for (const row of [a,b,c]) feedback.record({...row,reason:'casual'});
  const h = feedback.history();
  assert.equal(h.rows.filter(r => r.author === null).length,2);
  assert.equal(h.patterns.length,0);
  feedback.record({...d,reason:'casual'});
  assert.match(feedback.guidance({...next,...chat}), /When Douglas wrote the line.*banter/);
  assert.equal(feedback.guidance({...next,...chat,direction:'in'}),'');
  assert.equal(feedback.guidance({...next,kind:'meeting'}),'');
  require('../lib/crm/spaces').moveSource(a.sourceId,'work','you','test');
  assert.equal(feedback.history().patterns.length,0);
  assert.equal(crm().prepare('SELECT COUNT(*) AS n FROM promise_feedback WHERE atom_id=?').get(a.atomId).n,0);
  assert.deepEqual(crm().pragma('foreign_key_check'),[]);
});

test('feedback leaves a linked task and promise alone, checks the cited evidence and rejects stale choices', () => {
  const [a] = track(1);
  const [b] = track(2);
  const [work] = track(3,{space:'work'});
  const taskId = promises.makeTask(a.atomId).id;
  const snapshot = () => [promises.get(a.atomId),crm().prepare('SELECT * FROM tasks WHERE id=?').get(taskId)];
  const before = snapshot();
  for (const invalid of [work,{...work,space:'personal'},{...a,sourceId:b.sourceId},{...a,reason:'__proto__'},
      {...a,reason:['duplicate']},{...a,reason:'undo'}]) assert.throws(() => feedback.record(invalid));
  feedback.record({...a,reason:'request'});
  assert.throws(() => feedback.record(a),/changed/);
  assert.throws(() => feedback.record({...a,previous:'direction',reason:'undo'}),/changed/);
  assert.deepEqual(snapshot(),before);
  crm().prepare("UPDATE sources SET atomise_status='held' WHERE id=?").run(a.sourceId);
  assert.equal(feedback.history().rows.length,0);
  assert.throws(() => feedback.record({...a,previous:'request'}),/changed/);
  crm().prepare("UPDATE sources SET text_fresh='Different words',text='Different words' WHERE id=?").run(b.sourceId);
  assert.throws(() => feedback.record(b),/verified/);
  crm().prepare('UPDATE atom_sources SET quote_verified=0 WHERE atom_id=?').run(b.atomId);
  assert.throws(() => feedback.record(b),/changed/);
});

test('the history reaches old personal dismissals without inferring feedback or including automatic closures', () => {
  const [old] = track(1,{kind:'meeting',direction:null});
  promises.close(old.atomId,'dismissed','douglas');
  crm().prepare('UPDATE promises SET closed_at=1').run();
  for (let i=2;i<=52;i++) {
    const [item] = track(i);
    promises.close(item.atomId,'dismissed','job:automatic');
  }
  assert.equal(promises.closed('personal').some(p => p.atom_id === old.atomId),false);
  assert.deepEqual(feedback.history().rows.map(r => [r.atom_id,r.reason]),[[old.atomId,null]]);
  assert.equal(crm().prepare('SELECT COUNT(*) AS n FROM promise_feedback').get().n,0);
  feedback.record(old);
  assert.equal(promises.get(old.atomId).state,'dismissed');
  promises.reopen(old.atomId);
  promises.close(old.atomId,'kept','douglas');
  feedback.record({...old,reason:'undo',previous:'direction'});
  assert.equal(promises.get(old.atomId).state,'kept');
  assert.equal(feedback.history().rows.length,0);
});

test('Personal Today, Promises and feedback pages record, change and undo via same-origin forms', async () => {
  const [item] = track(1);
  const [second] = track(2);
  const [work] = track(3,{space:'work'});
  const express = require('express');
  const app = express();
  app.set('view engine','ejs');
  app.set('views',path.join(__dirname,'..','views'));
  app.use(express.urlencoded({ extended:true }));
  app.use((req,res,next) => { req.portfolioUser = 'douglas'; req.session = { adminUser:'douglas' }; next(); });
  app.use(require('../routes/crm'));
  const server = app.listen(0,'127.0.0.1');
  try {
    await require('node:events').once(server,'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const url = base+'/crm/personal/promises/feedback';
    const post = (values,origin=base) => fetch(base+'/crm/'+values.space+'/promises/'+values.atomId+'/feedback',{
      method:'POST',headers:{Origin:origin,Accept:'application/json'},body:new URLSearchParams(values),
    });
    for (const page of ['personal','personal/promises']) {
      const html = await (await fetch(base+'/crm/'+page)).text();
      assert.ok(html.includes('/promises/'+item.atomId+'/feedback'));
      assert.ok(html.includes('name="sourceId" value="'+item.sourceId+'"'));
      assert.match(html,/What did the Hub get wrong/);
    }
    assert.equal((await fetch(base+'/crm/work/promises/feedback')).status,404);
    assert.doesNotMatch(await (await fetch(base+'/crm/work/promises')).text(), /What did the Hub get wrong/);
    assert.equal((await post(work)).status,404);
    assert.equal((await post(item,'https://example.org')).status,403);
    assert.equal((await post(item)).status,200);
    assert.equal((await post(item)).status,400);
    promises.close(second.atomId,'dismissed','douglas');
    const html = await (await fetch(url)).text();
    assert.match(html,/Dismissed without a reason/);
    assert.match(html,/Feedback · Wrong person responsible/);
    assert.match(html,/&lt;Private estimate&gt;/);
    assert.ok(html.includes('/promises/'+second.atomId+'/feedback'));
    assert.equal((await post(second)).status,200);
    assert.match(await (await fetch(url)).text(), /2 sources/);
    assert.equal((await post({...item,previous:'direction',reason:'casual'})).status,200);
    assert.equal((await post({...item,previous:'casual',reason:'undo'})).status,200);
    assert.equal(promises.get(item.atomId).state,'open');
    assert.equal(promises.get(second.atomId).state,'dismissed');
  } finally { server.close(); }
});
