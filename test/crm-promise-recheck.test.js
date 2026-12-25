'use strict';

const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const ejs = require('ejs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-recheck-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/crm/db');
const { crm, now } = db;
const sources = require('../lib/crm/sources');
const atoms = require('../lib/crm/atoms');
const promises = require('../lib/crm/promises');
const tasks = require('../lib/crm/tasks');
const review = require('../lib/crm/promise-recheck');
const turn = require('../lib/crm/turn');
const T = now() - 300;
const HOUR = 3600;

beforeEach(() => { db._reset(); fs.rmSync(process.env.CRM_DB_PATH, { force: true }); });
after(() => { db._reset(); fs.rmSync(tmp, { recursive: true, force: true }); });

function worker() {
  let job = { status: 'pending' };
  return {
    enqueue(spec) { this.spec = spec; this.packet = JSON.parse(spec.payload.userPrompt); return { jobId: 'w' }; },
    getJob() { return job; },
    finish(result, t = T) {
      job = { status: 'completed', result: { output: JSON.stringify(result) } };
      return review.collect(this, atoms.parseObject, t);
    },
  };
}

function mail(id, text, { direction = 'in', at = T + id, space = 'personal', status = 'done',
  peer = 'sam@example.org', thread = 'printer', origin = 'gmail' } = {}) {
  const s = sources.admitSource({ space, origin, externalId: id, kind: 'email', text, occurredAt: at,
    direction, rawRef: thread, title: 'Printer', participants: [{ role: direction === 'out' ? 'to' : 'from', email: peer }] }).source;
  crm().prepare('UPDATE sources SET atomise_status=? WHERE id=?').run(status,s.id);
  return s;
}

function track(s, quote, direction, action, request = false) {
  atoms.applyAtoms(s.id, [{ statement: 'Sam and Douglas discussed ' + action, quote, kind: 'promise', confidence: 'high',
    promise: { direction, who: 'Sam', action, is_request: request, certainty: 'unsure' } }]);
  return crm().prepare('UPDATE promises SET looked_back_at=? RETURNING atom_id').get(T).atom_id;
}

const ask = 'Could you send the printer quote?';
const answer = 'The printer quote is attached.';
const setup = () => track(mail(1,ask,{ direction: 'out' }), ask, 'owed_to_me', 'send the printer quote', true);
const verdict = { verdict: 'answered', reply: 1, quote: answer };

test('only later authored replies in the same Personal thread from the same supplier reach the worker', async () => {
  const id = setup();
  mail(2,'Wrong supplier',{ peer:'other@example.org' });
  mail(3,'Wrong account',{ origin:'gmail:other' });
  mail(4,'Other thread',{ thread:'a' });
  mail(5,'Work text',{ space:'work' });
  mail(6,'Held',{ status:'held' });
  mail(7,'Earlier',{ at:T });
  const reply = mail(8,answer+'\n> earlier text');
  const w = worker();
  assert.ok(review.enqueueNext(w,T));
  assert.equal(require('../lib/model-routes').forJob(w.spec.feature,w.spec.payload).fn,'promise_check');
  assert.equal(w.packet.actor,'other participant');
  assert.ok(w.packet.request);
  assert.deepEqual(w.packet.replies.map(r => r.text),[answer]);
  assert.equal(review.collect(w,atoms.parseObject,T),null);
  assert.equal(w.finish(verdict),'suggested');
  assert.equal(promises.get(id).state,'open');
  assert.equal(promises.get(id).looks_done_source_id,reply.id);
  const card = turn.items().items.find(i => i.ref === id);
  assert.match(card.label,/answer your request/);
  assert.equal(card.original.quote,ask);
  assert.equal(card.evidenceLabel,'Incoming message');
  assert.equal(card.actions[0].fields.sourceId,reply.id);
  const html = await ejs.renderFile(path.join(__dirname,'../views/crm/_waiting.ejs'), {
    list: promises.ledger('personal').owed, space:'personal', back:'/crm/personal',
  });
  assert.match(html,/Yes, answered/);
  assert.ok(html.includes('name="sourceId" value="'+reply.id+'"'));
  assert.throws(() => promises.decideEvidence(id,'wrong',true),/changed/);
  promises.decideEvidence(id,reply.id,false);
  assert.equal(review.enqueueNext(w,T+3*HOUR),false);
  assert.throws(() => promises.decideEvidence(id,reply.id,true),/changed/);
  const later = mail(9,'Here is the revised printer quote.');
  assert.ok(review.enqueueNext(w,T+5*HOUR));
  assert.deepEqual(w.packet.replies.map(r => r.text),[later.text]);
  assert.equal(w.finish({ ...verdict,quote:later.text },T+5*HOUR),'suggested');
  promises.decideEvidence(id,later.id,true);
  assert.equal(promises.get(id).state,'kept');
  promises.reopen(id);
  assert.equal(review.enqueueNext(w,T+8*HOUR),false);
});

for (const kind of ['whatsapp','imessage']) test(kind+' keeps immediate answers in long conversations and leaves synced tasks alone', () => {
  const question = 'Does the quote include the gate?';
  const reply = 'Yes, the quote includes the gate.';
  const lines = ['Before the question',question,reply,...Array.from({ length: 40 },(_,i) => 'Later line '+i)];
  const s = sources.admitSource({ space:'personal',kind,origin:kind,externalId:'a',text:lines.join('\n'),occurredAt:T }).source;
  if (kind === 'whatsapp') crm().prepare("INSERT INTO whatsapp_chats(chat_id,status,space) VALUES ('c','approved','personal')").run();
  lines.forEach((text,i) => {
    const args = [String(i), Number(i===2), text,T+i,s.id];
    if (kind === 'whatsapp') crm().prepare("INSERT INTO whatsapp_messages(chat_id,message_id,from_me,body,sent_at,source_id) VALUES ('c',?,?,?,?,?)").run(...args);
    else crm().prepare("INSERT INTO imessage_messages(chat_id,space,participants,sender,id,from_me,body,sent_at,source_id,received_at) VALUES ('c','personal','[{}]','Sam',?,?,?,?,?,0)").run(...args);
  });
  const id = track(s,question,'mine','confirm whether the quote includes the gate');
  const task = promises.makeTask(id);
  const w = worker();
  assert.ok(review.enqueueNext(w,T+100));
  assert.equal(w.packet.original.author,'other participant');
  assert.equal(w.packet.replies[0].author,'Douglas');
  assert.equal(w.packet.replies[0].text,reply);
  assert.equal(w.packet.replies.at(-1).text,'Later line 39');
  assert.equal(w.finish({ ...verdict,quote:reply },T+101),'suggested');
  assert.equal(turn.items().items.find(i => i.ref === id).evidenceLabel,'You wrote');
  assert.equal(tasks.get(task.id).status,'needsAction');
  promises.decideEvidence(id,s.id,true);
  assert.equal(tasks.get(task.id).status,'completed');
});

test('open verdicts are remembered until new evidence, and a changed record invalidates a queued suggestion', () => {
  const id = setup();
  const w = worker();
  mail(2,answer);
  assert.ok(review.enqueueNext(w,T));
  assert.equal(w.finish({verdict:'open'}),'open');
  assert.equal(review.enqueueNext(w,T+2*HOUR),false);
  mail(3,'The printer quote is updated.');
  assert.equal(review.enqueueNext(w,T+2*HOUR+1),false);
  assert.ok(review.enqueueNext(w,T+3*HOUR));
  promises.close(id,'dismissed','douglas');
  assert.equal(w.finish(verdict,T+3*HOUR),'stale');
  assert.equal(promises.get(id).looks_done_source_id,null);
  require('../lib/crm/facts').deleteFact(id,'personal');
  assert.equal(crm().prepare('SELECT count(*) n FROM promise_rechecks').get().n,0);
});

test('invented evidence, stale jobs and unavailable sources cannot propose completion', () => {
  const id = setup();
  const s = mail(2,answer);
  const w = worker();
  assert.ok(review.enqueueNext(w,T));
  assert.equal(w.finish({...verdict,quote:'The printer quote was paid.'}),'failed');
  assert.equal(review.failedCount(),1);
  assert.equal(review.enqueueNext(w,T+4*HOUR),false);
  assert.ok(review.enqueueNext(w,T+24*HOUR));
  assert.equal(w.finish(verdict,T+49*HOUR),'failed');
  assert.ok(review.enqueueNext(w,T+74*HOUR));
  crm().prepare("UPDATE sources SET atomise_status='held' WHERE id=?").run(s.id);
  assert.equal(w.finish(verdict,T+74*HOUR),'stale');
  assert.equal(promises.get(id).looks_done_source_id,null);
});

test('a restatement from the requester cannot serve as delivery by the other person', () => {
  const id = setup();
  mail(2, answer, {direction:'out'});
  const w = worker();
  assert.equal(review.enqueueNext(w,T),false);
  mail(3,'I will get back to you soon.');
  assert.ok(review.enqueueNext(w,T+HOUR));
  assert.equal(w.finish(verdict,T+HOUR),'open');
  assert.equal(promises.get(id).looks_done_source_id,null);
});

test('the normal background queue proposes a review and drops its quote if the reply moves to Work', async () => {
  const id = setup();
  const reply = mail(2,answer);
  let queued;
  const jobs = {
    queueStats: () => ({pending:0}),
    enqueue(spec) { queued = spec; return {jobId:'test-review'}; },
    getJob() { return {status:'completed',result:{output:JSON.stringify(verdict)}}; },
  };
  await atoms.runAtomiseTick({jobs});
  assert.ok(queued.payload.meta.recheck);
  assert.equal(review.checking(),true);
  await atoms.runAtomiseTick({jobs});
  assert.equal(promises.get(id).looks_done_source_id,reply.id);
  require('../lib/crm/spaces').moveSource(reply.id,'work','you','Moved');
  assert.equal(promises.get(id).looks_done_source_id,null);
  assert.throws(() => promises.decideEvidence(id,reply.id,true),/changed/);
  assert.equal(promises.get(id).state,'open');
});

test('all decision pages submit the cited source and stale forms cannot complete the item', async () => {
  const id = setup();
  const reply = mail(2, answer);
  const w = worker();
  assert.ok(review.enqueueNext(w,T));
  assert.equal(w.finish(verdict),'suggested');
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
    for (const page of ['turn','inbox','personal','personal/promises']) {
      const response = await fetch(base+'/crm/'+page);
      assert.equal(response.status,200);
      const html = await response.text();
      assert.ok(html.includes('name="sourceId" value="'+reply.id+'"'),page);
      if (page === 'turn') assert.ok(html.includes(ask) && html.includes(answer));
      if (page === 'personal/promises') assert.ok(html.includes('/notdone" data-async="reload"'));
    }
    const post = action => fetch(base+'/crm/personal/promises/'+id+'/'+action,{
      method:'POST', headers:{Origin:base,Accept:'application/json'},body:new URLSearchParams({ sourceId:reply.id }),
    });
    assert.equal((await post('notdone')).status,200);
    assert.equal((await post('confirm')).status,400);
    assert.equal(promises.get(id).state,'open');
    assert.deepEqual(JSON.parse(promises.get(id).not_done_sources),[reply.id]);
  } finally { server.close(); }
});
const capacity = 'The hall capacity is 80 people.';
const price = 'The hire price is 90 euros.';
const split = {verdict:'answered', evidence:[{reply:1,quote:capacity},{reply:2,quote:price}]};

function burst(n, lines) {
  const at = T + 600*n;
  const insert = crm().prepare("INSERT INTO imessage_messages(chat_id,space,participants,sender,id,from_me,body,sent_at,received_at) VALUES ('hall','personal','[{}]','Sam',?,?,?,?,?)");
  lines.forEach(([me,text],i)=>insert.run(String(at+i),me,text,at+i,at+i));
  assert.equal(require('../lib/crm/imessage').settle(at+400).sources,1);
  return crm().prepare("SELECT * FROM sources WHERE atomise_status='pending'").get();
}

function hall() {
  const q = 'Could you confirm the hall capacity and hire price?';
  return track(burst(0,[[1,q]]),q,'owed_to_me','confirm the hall capacity and hire price',true);
}

test('the first reader requires distinct, relevant, authored answers and saves them together',()=>{
  const id = hall();
  const s = burst(1,[[0,capacity],[0,price],[1,'The hire price is 80 euros.'],[0,'The kitchen is blue.']]);
  const apply = quotes => atoms.applyAtoms(s.id,[],[id],[{id,certainty:'clear',quotes}]);
  for (const quotes of [[capacity],[capacity,capacity],[capacity,'The hire price is 80 euros.'],
    [capacity,'The kitchen is blue.'],[capacity,'The hire price is 30 euros.'],[price,capacity]]) {
    apply(quotes);
    assert.equal(promises.get(id).state,'open');
    assert.equal(promises.get(id).looks_done_source_id,null);
  }
  apply([capacity,price]);
  assert.equal(promises.get(id).state,'kept');
  const history = require('../lib/crm/promise-decisions').history;
  assert.deepEqual(history().items[0].citations.map(c=>c.quote),[capacity,price]);
  promises.reopen(id);
  apply([capacity,price]);
  assert.equal(promises.get(id).state,'open');
  assert.ok(history().items[0].reopened_at);
});

test('both replies survive separate captures, review, confirmation and reopening, and disappear if either moves', async ()=>{
  const id = hall();
  const a = burst(1,[[0,capacity]]);
  atoms.applyAtoms(a.id,[]);
  const b = burst(2,[[0,price]]);
  atoms.applyAtoms(b.id,[]);
  const w = worker();
  assert.ok(review.enqueueNext(w,T+1600));
  assert.equal(w.finish(split,T+1601),'suggested');
  const card = turn.items().items.find(i=>i.ref===id);
  assert.deepEqual(card.citations,[{sourceId:a.id,quote:capacity},{sourceId:b.id,quote:price}]);
  assert.equal(card.evidenceLabel,'Incoming message');
  const html = await ejs.renderFile(path.join(__dirname,'../views/crm/_waiting.ejs'), {
    list:promises.ledger('personal').owed, space:'personal', back:'/crm/personal',
  });
  for (const value of [capacity,price,'/sources/'+a.id,'/sources/'+b.id]) assert.ok(html.includes(value));
  crm().prepare("UPDATE sources SET atomise_status='held' WHERE id=?").run(a.id);
  assert.equal(promises.looksDoneList().length,0);
  assert.throws(()=>promises.decideEvidence(id,b.id,true),/changed/);
  crm().prepare("UPDATE sources SET atomise_status='done' WHERE id=?").run(a.id);
  promises.decideEvidence(id,b.id,true);
  promises.reopen(id);
  const history = require('../lib/crm/promise-decisions').history;
  assert.deepEqual(history().items[0].citations,card.citations);
  assert.equal(review.enqueueNext(w,T+4*HOUR),false);
  assert.deepEqual(new Set(JSON.parse(promises.get(id).not_done_sources)),new Set([a.id,b.id]));
  require('../lib/crm/spaces').moveSource(a.id,'work','you','Moved');
  assert.equal(history().items.length,0);
});

test('keeping a split suggestion open retains both quotes and moving a source clears pending suggestions',()=>{
  const id = hall();
  const a = burst(1,[[0,capacity]]);
  atoms.applyAtoms(a.id,[]);
  const b = burst(2,[[0,price]]);
  atoms.applyAtoms(b.id,[]);
  const w = worker();
  assert.ok(review.enqueueNext(w,T+1600));
  assert.equal(w.finish(split,T+1601),'suggested');
  crm().exec('SAVEPOINT keep');
  promises.decideEvidence(id,b.id,false);
  assert.equal(promises.get(id).looks_done_parts,null);
  assert.deepEqual(new Set(JSON.parse(promises.get(id).not_done_sources)),new Set([a.id,b.id]));
  assert.equal(require('../lib/crm/promise-decisions').history().items[0].citations.length,2);
  crm().exec('ROLLBACK TO keep; RELEASE keep');
  require('../lib/crm/spaces').moveSource(a.id,'work','you','Moved');
  assert.equal(promises.get(id).looks_done_source_id,null);
  assert.equal(promises.get(id).looks_done_parts,null);
});

test('a later reviewer cannot splice two speakers or invent a second answer',()=>{
  const id = hall();
  const s = burst(1,[[0,capacity],[1,price]]);
  atoms.applyAtoms(s.id,[]);
  const w = worker();
  assert.ok(review.enqueueNext(w,T+1600));
  crm().exec('SAVEPOINT bad');
  assert.equal(w.finish({verdict:'answered',evidence:[split.evidence[0],split.evidence[0]]},T+1601),'failed');
  crm().exec('ROLLBACK TO bad; RELEASE bad');
  assert.equal(w.finish(split,T+1601),'open');
  assert.equal(promises.get(id).looks_done_source_id,null);
});
