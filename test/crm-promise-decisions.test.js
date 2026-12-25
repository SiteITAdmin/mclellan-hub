'use strict';

const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-decisions-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/crm/db');
const { crm, now } = db;
const sources = require('../lib/crm/sources');
const atoms = require('../lib/crm/atoms');
const promises = require('../lib/crm/promises');
const decisions = require('../lib/crm/promise-decisions');
const recheck = require('../lib/crm/promise-recheck');
let seq = 0;
const start = now()-100;
beforeEach(() => { db._reset(); fs.rmSync(process.env.CRM_DB_PATH, { force: true }); });
after(() => { db._reset(); fs.rmSync(tmp, { recursive: true, force: true }); });

function mail(text, space='personal', direction='in') {
  return sources.admitSource({ space, direction, kind:'email', origin:'gmail', externalId:String(++seq),
    occurredAt:start+seq, title:'Repair documents', text, rawRef:'thread',
    participants:[{role:direction==='out'?'to':'from',email:'pat@example.org'}] }).source;
}
function request(space='personal', action='send both repair estimates') {
  const s = mail('Could you ' + action + '?',space,'out');
  atoms.applyAtoms(s.id,[{kind:'promise',statement:'Douglas asked Pat to '+action,quote:s.text,confidence:'high',
    promise:{ direction:'owed_to_me',who:'Pat',action,is_request:true,certainty:'unsure' }}]);
  const id = crm().prepare('SELECT atom_id FROM atom_sources WHERE source_id=?').get(s.id).atom_id;
  return {id, source:s.id};
}
function evidence(id,quote,certainty='clear',space='personal') {
  const s = mail(quote,space);
  atoms.applyAtoms(s.id,[],[id],[{id,quote,certainty}]);
  return s.id;
}
const delivered = 'Both repair estimates are attached.';
const history = decisions.history;

test('a rejection survives later confirmation, reopening and manual completion without becoming a reason', () => {
  const {id,source} = request();
  const first = evidence(id,'The repair estimates should be in your inbox.','likely');
  assert.equal(history().totals.decisions,0);
  promises.decideEvidence(id,first,false);
  assert.throws(() => promises.decideEvidence(id,first,true),/changed/);
  const second = evidence(id,delivered,'likely');
  promises.decideEvidence(id,second,true);
  promises.reopen(id);
  promises.close(id,'kept','douglas');
  const h = history();
  assert.deepEqual(h.totals,{decisions:2,automatic:0,confirmed:1,reconsidered:1,reopened:0,keptOpen:1,unknown:0});
  assert.deepEqual(h.items.map(r=>r.decision),['confirmed','kept_open']);
  assert.equal(h.items[0].quote,delivered);
  assert.equal(h.items[0].original_id,source);
  assert.ok(h.items[0].reopened_at);
  assert.equal(h.items[1].source_id,first);
  assert.equal(h.items[1].reopened_at,null);
  assert.equal(require('../lib/crm/promise-feedback').history().rows.length,0);
  assert.deepEqual(new Set(JSON.parse(promises.get(id).not_done_sources)),new Set([first,second]));
});

test('reader closure and linked task rollback together, and a successful reopening counts once', () => {
  const {id} = request();
  const task = promises.makeTask(id);
  const src = evidence(id,delivered);
  assert.equal(history().items[0].decision,'reader');
  assert.equal(history().totals.automatic,1);
  const status = () => crm().prepare('SELECT status FROM tasks WHERE id=?').get(task.id).status;
  assert.equal(status(),'completed');
  crm().prepare("UPDATE tasks SET status='deleted' WHERE id=?").run(task.id);
  assert.throws(() => promises.reopen(id),/deleted/);
  assert.equal(history().totals.reopened,0);
  assert.equal(promises.get(id).state,'kept');
  crm().prepare("UPDATE tasks SET status='completed' WHERE id=?").run(task.id);
  promises.reopen(id);
  assert.equal(status(),'needsAction');
  assert.equal(history().totals.reopened,1);
  assert.equal(history().items[0].source_id,src);
  assert.deepEqual(crm().pragma('foreign_key_check'),[]);
});

test('an older source closure stays unattributed and ordinary dismissals add nothing', () => {
  const {id} = request();
  const prior = mail(delivered);
  atoms.applyAtoms(prior.id,[]);
  promises.close(id,'kept','source:'+prior.id);
  promises.reopen(id);
  promises.close(id,'dismissed','douglas');
  promises.reopen(id);
  const h = history();
  assert.equal(h.totals.unknown,1);
  assert.equal(h.totals.decisions,1);
  assert.equal(h.totals.reopened,0);
  assert.equal(h.items[0].quote,'');
  assert.ok(h.items[0].reopened_at);
});

test('private history excludes Work and held records, rechecks quotes and follows removal of evidence', () => {
  const work = request('work');
  evidence(work.id,delivered,'clear','work');
  assert.equal(crm().prepare('SELECT count(*) n FROM promise_decisions').get().n,0);
  const {id} = request();
  const src = evidence(id,delivered);
  crm().prepare("UPDATE sources SET atomise_status='held' WHERE id=?").run(src);
  assert.equal(history().totals.decisions,0);
  crm().prepare("UPDATE sources SET atomise_status='done', text='revised',text_fresh='revised' WHERE id=?").run(src);
  assert.equal(history().items[0].quote,'');
  assert.ok(!('text' in history().items[0]));
  require('../lib/crm/spaces').moveSource(src,'work','you','test');
  assert.equal(crm().prepare('SELECT count(*) n FROM promise_decisions').get().n,0);
  const other = request('personal','send both roof estimates');
  evidence(other.id,'Both roof estimates attached.');
  require('../lib/crm/facts').deleteMany([other.id],'personal');
  assert.equal(history().totals.decisions,0);
});

function worker() {
  return {
    enqueue(spec) { this.spec=spec; return {jobId:'fake'}; },
    getJob() { return {status:'completed',result:{output:JSON.stringify(this.result)}}; },
  };
}

test('Personal look-back gets the full-delivery check and records only the completed pair in a simulated replay', () => {
  const {id} = request();
  const partial = mail('Attached is the first of two repair estimates.');
  atoms.applyAtoms(partial.id,[]);
  const w = worker();
  assert.ok(promises.enqueueCheck(w));
  assert.match(w.spec.payload.systemPrompt,/not_done for partial progress/);
  w.result={verdict:'not_done'};
  promises.collectCheck(w,JSON.parse);
  assert.equal(history().totals.decisions,0);
  assert.equal(promises.get(id).looks_done_source_id,null);
  const full = mail(delivered);
  atoms.applyAtoms(full.id,[]);
  crm().prepare('UPDATE promises SET looked_back_at=NULL WHERE atom_id=?').run(id);
  assert.ok(promises.enqueueCheck(w));
  w.result={verdict:'done',source_id:full.id,quote:delivered};
  promises.collectCheck(w,JSON.parse);
  assert.equal(history().items[0].decision,'check');
  assert.equal(history().items[0].quote,delivered);
  assert.equal(history().totals.automatic,1);
});

test('initial reading and later replies both distinguish invitations from firm arrangements in their packets', () => {
  const {id} = request('personal','arrange a workshop visit');
  const invite = mail('You are welcome to visit the workshop.');
  assert.match(atoms.buildPacket(invite).userPrompt,/Omit partial progress from fulfilled/);
  atoms.applyAtoms(invite.id,[]);
  crm().prepare('UPDATE promises SET looked_back_at=? WHERE atom_id=?').run(now(),id);
  const w = worker();
  assert.ok(recheck.enqueueNext(w));
  assert.match(w.spec.payload.systemPrompt,/arranging a visit requires agreement/);
  w.result={verdict:'open'};
  assert.equal(recheck.collect(w,JSON.parse),'open');
  const agreed = mail('Your workshop visit is booked for Tuesday at 10.');
  atoms.applyAtoms(agreed.id,[]);
  assert.ok(recheck.enqueueNext(w,now()+3*3600));
  w.result={verdict:'answered',reply:2,quote:agreed.text};
  assert.equal(recheck.collect(w,JSON.parse,now()+3*3600),'suggested');
  promises.decideEvidence(id,agreed.id,true);
  assert.equal(history().items[0].quote,agreed.text);
  assert.equal(history().items[0].decision,'confirmed');
  request('work');
  assert.doesNotMatch(atoms.buildPacket(mail(delivered,'work')).userPrompt,/Omit partial progress/);
});

test('feedback displays the latest evidence, escaped, without revealing unrelated message text', async () => {
  const {id} = request();
  const quote = 'Both repair estimates for <Pat> are attached.';
  const s = mail(quote+'\nUnrelated private text.');
  atoms.applyAtoms(s.id,[],[id],[{id,quote,certainty:'likely'}]);
  promises.decideEvidence(id,s.id,false);
  const html = await require('ejs').renderFile(path.join(__dirname,'../views/crm/promise-feedback.ejs'),{
    feedback:require('../lib/crm/promise-feedback').history(),space:'personal',icon:require('../lib/crm/icons'),
    page:'today',title:'Promise feedback',fmt:require('../lib/crm/route-helpers').fmt,flash:null,
  });
  assert.match(html,/You chose Keep open/);
  assert.match(html,/&lt;Pat&gt;/);
  assert.ok(html.includes('/sources/'+s.id));
  assert.doesNotMatch(html,/Unrelated private text/);
});
