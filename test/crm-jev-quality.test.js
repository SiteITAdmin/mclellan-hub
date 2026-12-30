'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'hub-quality-'));
process.env.CRM_DB_PATH = path.join(dir,'crm.db');
process.env.HUB_DB_PATH = path.join(dir,'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/crm/db');
const quality = require('../lib/crm/jev/quality');
const reviewer = require('../lib/crm/jev/reviewer');
const { MODEL, openClient } = require('../lib/crm/jev/client');
const { run } = require('../lib/crm/jev/run');
const { admitSource } = require('../lib/crm/sources');
const { applyAtoms } = require('../lib/crm/atoms');
const { crm, now } = db;
let n = 0;
const quote = 'Please send the draft tomorrow.';
const mail = (extra={}) => admitSource({ space:'work', kind:'email', origin:'outlook', direction:'in',
  title:'<Draft>', externalId:'private-id-'+(++n), text:quote, ...extra }).source;
const triage = { model:MODEL,tokens:457,answers:{request:.98,commitment:.02,deadline:.9,decision:.1,
  supersedes:0,remember:.31,acknowledgement:0} };
const result = { model:MODEL,tokens:300,answers:{ support:{value:'unsupported',confidence:.88},wrong_person:.9,wrong_date:0,overstated:.2 } };
beforeEach(()=>{ db._reset(); fs.rmSync(process.env.CRM_DB_PATH,{force:true}); crm(); });
after(()=>{ db._reset(); fs.rmSync(dir,{recursive:true,force:true}); });

test('quality compares the claim with its citation and a second reader without changing the source',()=>{
  const s = mail({kind:'meeting',origin:'krisp',direction:null});
  applyAtoms(s.id,[{kind:'fact',quote,statement:'Alice already delivered the draft.'}]);
  const check = quality.claim();
  assert.equal(check.state.evidence.quote,quote);
  assert.equal(check.state.claim.statement,'Alice already delivered the draft.');
  assert.equal(quality.claim(),null);
  assert.equal(quality.complete({...check,result}),true);
  assert.equal(quality.complete({...check,result}),false);
  let called=0;
  const jobs = {enqueue(job) { called++; assert.ok(job.payload.meta.jevReview); return {jobId:'1'}; },
    getJob(){return {status:'completed',result:{output:'{"verdict":"concern","explanation":"No delivery is recorded."}'}};} };
  assert.ok(reviewer.enqueueNext(jobs));
  reviewer.enqueueNext(jobs);
  assert.equal(called,1);
  reviewer.collect(jobs,JSON.parse);
  const review = quality.report('work').review;
  assert.equal(review[0].opinion.verdict,'concern');
  assert.match(review[0].reason,/responsible/);
  assert.equal(quality.decide('personal',check.id,'confirmed'),false);
  assert.equal(quality.decide('work',check.id,'confirmed'),true);
  assert.equal(quality.report('work').review.length,0);
  assert.equal(quality.decide('work',check.id,'undo'),true);
  assert.equal(crm().prepare("SELECT count(*) n FROM atoms WHERE status='active'").get().n,1);
  crm().prepare("UPDATE atoms SET status='superseded'").run();
  assert.equal(quality.report('work').rows.length,0);
});

test('screen only new eligible incoming email, strip quoted history and common identifiers, flag gaps after reading',()=>{
  const old = mail();
  crm().prepare('UPDATE sources SET created_at=created_at-60 WHERE id=?').run(old.id);
  for (const status of ['held','ignored','skipped']) crm().prepare('UPDATE sources SET atomise_status=? WHERE id=?').run(status,mail().id);
  mail({direction:'out'}); mail({isHistory:true}); mail({readable:false});
  mail({origin:'attachment'}); mail({origin:'upload'});
  const fresh = mail({ text:quote+' user@example.ie https://example.ie/private\nOTP: 125683\nOn Monday someone wrote:\n> Private history' });
  const q = quality.claim();
  assert.equal(q.type,'triage');
  assert.match(q.state.message,/send the draft/);
  assert.doesNotMatch(JSON.stringify(q.state),/example|private-id|history|125683/i);
  assert.equal(quality.complete({...q,result:triage}),true);
  assert.equal(quality.report('work').review.length,0);
  applyAtoms(fresh.id,[]);
  assert.equal(quality.report('work').review.length,1);
  assert.equal(quality.claim(),null);
  assert.equal(quality.report('personal').rows.length,0);
  quality.enable('work',false);
  assert.equal(quality.report('work').rows.length,0);
  quality.enable('work',true,now()+1);
  assert.equal(quality.claim(),null);
});

test('a linked promise and task use the original email, not the task snapshot',()=>{
  const s = mail();
  applyAtoms(s.id,[{kind:'promise',quote,statement:'Douglas was asked to send the draft tomorrow.',
    promise:{direction:'mine',who:'Pat',action:'Send the draft',certainty:'unsure'}}]);
  const a = crm().prepare("SELECT atom_id FROM promises").get();
  crm().prepare("INSERT INTO tasks(id,space,title,origin) VALUES ('t','work','Send the draft','promise')").run();
  crm().prepare("UPDATE promises SET task_id='t' WHERE atom_id=?").run(a.atom_id);
  const q = quality.claim();
  quality.complete({...q,result:triage});
  const data = quality.report('work');
  assert.equal(data.review.length,0);
  assert.deepEqual(data.rows.map(r=>r.kind),['Email','Promise','Task']);
  assert.equal(data.rows[2].state.evidence.quote,quote);
  crm().prepare("UPDATE tasks SET status='completed' WHERE id='t'").run();
  assert.equal(quality.report('work').rows.length,2);
});

test('malformed reports, failed calls, spending limits and dead workers leave retryable evidence',()=>{
  mail();
  const t = now();
  const first = quality.claim(t);
  const retry = quality.claim(t+121);
  assert.notEqual(first.lease,retry.lease);
  assert.equal(quality.complete({...first,result:triage},t+121),false);
  quality.complete({...retry,result:{...triage,answers:{request:4}}},t+122);
  assert.match(quality.report('work',t+123).error,/failed/);
  assert.equal(quality.claim(t+123),null);
  assert.equal(quality.complete(),false);
  assert.equal(quality.complete({}),false);
  const last = quality.claim(t+300);
  quality.complete({...last,result:{error:'Jev input budget reached'}},t+301);
  assert.equal(quality.claim(t+4000),null);
  assert.equal(quality.decide('work',last.id,'retry'),true);
  assert.ok(quality.claim(t+302));
});

test('the text client uses typed answers and the shared budget without caching content',async()=>{
  fs.mkdirSync(path.join(dir,'.config/mclellan-hub/house'),{recursive:true});
  fs.writeFileSync(path.join(dir,'.config/mclellan-hub/house/typesafe.key'),'fake');
  const open = ()=>openClient({home:dir,limit:65800,fetcher:async(url,opts)=>{
    const body = JSON.parse(opts.body);
    assert.equal(body.assets,undefined);
    assert.equal(body.state.message,quote);
    assert.equal(opts.headers['TypeSafe-Danger-Zone-Images'],undefined);
    return {ok:true,json:async()=>({model:MODEL,usage:{input_tokens:457},answers:Object.fromEntries(
      Object.entries(triage.answers).map(([k,noul])=>[k,{type:'noul',noul}]))})};
  }});
  const job = {type:'triage',state:{message:quote}};
  assert.deepEqual((await run(job,open)).answers,triage.answers);
  assert.equal((await run(job,open)).cached,1);
  assert.match((await run({...job,state:{message:'different'}},open)).error,/budget/);
  assert.ok(!fs.readFileSync(path.join(dir,'.local/state/mclellan-hub/house/jev.db')).includes(quote));
});

test('briefing quotes and existing gallery conflicts are reviewable, with confirmed bathrooms protected',()=>{
  crm().prepare("INSERT INTO briefings(id,day,trigger,status,items,created_at,finished_at) VALUES ('b','2026-12-29','auto','done',?,unixepoch(),unixepoch())")
    .run(JSON.stringify([{headline:'A change',quote:'This is a public quote.',summary:'Summary',url:'https://example.ie'}]));
  assert.equal(quality.claim().state.evidence.quote,'This is a public quote.');
  crm().prepare("INSERT INTO house_properties(id,title,updated_at) VALUES ('h','Home',unixepoch())").run();
  crm().prepare("INSERT INTO house_listing_analysis(property_id,url,photo_status,photo_result_json) VALUES ('h','test','done',?)")
    .run(JSON.stringify({gallery:{scanned:1,total:1,findings:[{scene:'washroom',number:1,fixture:{value:'bath',confidence:.9}}]},
      bathroom_evidence:[{photo:1,has_bath_or_shower:false}]}));
  const row=quality.report('personal').review[0];
  assert.ok(quality.decide('personal',row.id,'dismissed'));
  assert.equal(quality.report('personal').review.length,0);
  assert.equal(quality.claim(),null);
  quality.claim(now()+31*86400);
  assert.equal(quality.report('personal').review.length,0);
  crm().prepare("UPDATE house_properties SET confirmed_baths=2").run();
  assert.equal(quality.report('personal').rows.length,0);
});

test('quality page renders and escapes evidence',async()=>{
  mail(); const q=quality.claim(); quality.complete({...q,result:triage});
  const html=await require('ejs').renderFile(path.resolve('views/crm/quality.ejs'),{space:'work',title:'Test',
    page:'quality',tab:'emails',pageNumber:1,flash:null,fmt:String,icon:require('../lib/crm/icons'),data:quality.report('work')});
  assert.match(html,/&lt;Draft&gt;/);
  assert.match(html,/Action or reply/);
});

test('model route and runAtomiseTick enqueue and collect jev_review when idle without mutating atoms',async()=>{
  assert.equal(require('../lib/model-routes').forJob('crm_atomise',{meta:{jevReview:true}}).fn,'jev_review');
  const s = mail({kind:'meeting',origin:'krisp',direction:null});
  applyAtoms(s.id,[{kind:'fact',quote,statement:'Alice already delivered the draft.'}]);
  const check = quality.claim();
  assert.equal(quality.complete({...check,result}),true);
  const store = new Map();
  let seq = 0;
  const jobs = {
    hasHighPriorityPending: () => false,
    queueStats: () => ({ pending: 0 }),
    enqueue(job) {
      assert.equal(job.feature,'crm_atomise');
      assert.equal(job.payload.meta.jevReview,true);
      const id = 'rev-'+(++seq);
      store.set(id,{ id, status:'pending', result:null });
      return { jobId: id };
    },
    getJob(id) { return store.get(id) || null; },
  };
  const { runAtomiseTick } = require('../lib/crm/atoms');
  await runAtomiseTick({ jobs });
  assert.equal(store.size,1);
  const [id, rec] = [...store.entries()][0];
  store.set(id,{ ...rec, status:'completed', result:{ output:'{"verdict":"concern","explanation":"No delivery is stated."}', meta:{ model:'gpt-6.1-terra' } } });
  await runAtomiseTick({ jobs });
  const review = quality.report('work').review;
  assert.equal(review.length,1);
  assert.equal(review[0].opinion.verdict,'concern');
  assert.equal(crm().prepare("SELECT statement FROM atoms WHERE status='active'").get().statement,'Alice already delivered the draft.');
});

test('worker and CRM HTTP routes enforce auth, guard malformed payloads, and preserve tab on redirect',async()=>{
  const prevSecret = process.env.SUBSCRIPTION_AGENT_WORKER_SECRET;
  process.env.SUBSCRIPTION_AGENT_WORKER_SECRET = 'test-worker-secret';
  const express = require('express');
  const app = express();
  app.set('view engine','ejs');
  app.set('views',path.resolve('views'));
  app.use(express.json());
  app.use(express.urlencoded({extended:true}));
  app.use((req,res,next)=>{ req.portfolioUser='douglas'; req.session={adminUser:'douglas'}; next(); });
  app.use(require('../routes/worker'));
  app.use(require('../routes/crm'));
  const server = await new Promise(resolve => {
    const s = app.listen(0,'127.0.0.1',()=>resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization:'Bearer test-worker-secret', 'Content-Type':'application/json' };
  const postForm = form => fetch(base+'/crm/work/quality',{ method:'POST', redirect:'manual',
    headers:{ 'Content-Type':'application/x-www-form-urlencoded', Origin:base }, body:new URLSearchParams(form) });
  try {
    const src = mail();
    const macClaim = await (await fetch(base+'/api/subscription-agent/worker/claim',{ method:'POST', headers:auth,
      body:JSON.stringify({ worker_id:'mac:mini', quality:true, limit:1 }) })).json();
    assert.equal(macClaim.quality,undefined);
    const fastClaim = await (await fetch(base+'/api/subscription-agent/worker/claim',{ method:'POST', headers:auth,
      body:JSON.stringify({ worker_id:'dev-server-fast', quality:true, limit:1 }) })).json();
    assert.equal(fastClaim.quality.type,'triage');
    const unauth = await fetch(base+'/api/subscription-agent/worker/quality',{ method:'POST',
      headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({}) });
    assert.equal(unauth.status,401);
    const badRes = await fetch(base+'/api/subscription-agent/worker/quality',{ method:'POST', headers:auth, body:JSON.stringify({}) });
    assert.equal(badRes.status,200);
    assert.deepEqual(await badRes.json(),{ ok:false });
    const okRes = await fetch(base+'/api/subscription-agent/worker/quality',{ method:'POST', headers:auth,
      body:JSON.stringify({ id:fastClaim.quality.id, lease:fastClaim.quality.lease, result:triage }) });
    assert.equal(okRes.status,200);
    assert.deepEqual(await okRes.json(),{ ok:true });
    applyAtoms(src.id,[]);

    const page = await fetch(base+'/crm/work/quality?tab=emails');
    assert.equal(page.status,200);
    assert.match(await page.text(),/&lt;Draft&gt;/);

    const confirmRes = await postForm({ id:fastClaim.quality.id, action:'confirmed', tab:'emails' });
    assert.equal(confirmRes.status,302);
    assert.equal(confirmRes.headers.get('location'),'/crm/work/quality?tab=emails');
    const undoRes = await postForm({ id:fastClaim.quality.id, action:'undo', tab:'reviewed' });
    assert.equal(undoRes.status,302);
    assert.equal(undoRes.headers.get('location'),'/crm/work/quality?tab=reviewed');
    const dismissRes = await postForm({ id:fastClaim.quality.id, action:'dismissed', tab:'all' });
    assert.equal(dismissRes.status,302);
    assert.equal(dismissRes.headers.get('location'),'/crm/work/quality?tab=all');
    const pauseRes = await postForm({ action:'pause', tab:'emails' });
    assert.equal(pauseRes.status,302);
    assert.equal(pauseRes.headers.get('location'),'/crm/work/quality?tab=emails');
    const startRes = await postForm({ action:'start', tab:'waiting' });
    assert.equal(startRes.status,302);
    assert.equal(startRes.headers.get('location'),'/crm/work/quality?tab=waiting');
  } finally {
    server.close();
    server.closeAllConnections?.();
    if (prevSecret === undefined) delete process.env.SUBSCRIPTION_AGENT_WORKER_SECRET;
    else process.env.SUBSCRIPTION_AGENT_WORKER_SECRET = prevSecret;
  }
});

test('clean regex, enriched packets, incoming requests, confidence thresholds, briefing rules, clear verdicts, multi-room photos, logger and budget sync', async () => {
  // Phone-number redaction must keep trailing punctuation and spaces.
  assert.equal(quality.clean('(Test SUID: 123456789012) and'), '(Test SUID: [number]) and');

  // Email participants + excerpt; chat speaker excerpt + chat_with.
  const em = mail({
    title: 'Questionnaire review',
    text: 'Hello Arnaud,\n\nWe checked the draft form for the study.\n\n' + quote + '\n\nThanks,\nPat',
  });
  crm().prepare("INSERT INTO source_addresses(source_id,kind,value,role,name) VALUES (?,'email','pat@example.ie','from','Pat Byrne'),(?,'email','douglas@example.ie','to','Douglas')").run(em.id, em.id);
  applyAtoms(em.id, [
    { kind: 'promise', quote, statement: 'Pat asked Douglas to send the draft.',
      promise: { direction: 'mine', who: 'Pat', action: 'Send the draft', certainty: 'unsure', is_request: false } },
  ]);
  const outEm = mail({
    direction: 'out', title: 'Re: Questionnaire review',
    text: 'I will send the final form tomorrow.',
  });
  applyAtoms(outEm.id, [
    { kind: 'promise', confidence: 'high', quote: 'I will send the final form tomorrow.', statement: 'Douglas committed to send the form.',
      promise: { direction: 'mine', who: 'Pat', action: 'Send the final form', certainty: 'clear', is_request: false } },
  ]);
  const chatQuote = 'Brought it. lol xx';
  const ch = mail({
    space: 'personal', kind: 'whatsapp', origin: 'whatsapp', direction: null, title: 'Tuzy',
    text: '[Wed, 30 Dec, 12:04] Tuzy: Did you bring the kettle?\n[Wed, 30 Dec, 12:06] Douglas: ' + chatQuote,
  });
  applyAtoms(ch.id, [{ kind: 'fact', quote: chatQuote, statement: 'Douglas told Tuzy he brought the kettle.' }]);

  const workInv = Array.from(quality.inventory('work', now()));
  const incomingReq = workInv.find(r => r.kind === 'Promise' && r.state.claim.statement.includes('asked Douglas'));
  const clearCommit = workInv.find(r => r.kind === 'Promise' && r.state.claim.statement.includes('committed'));
  assert.equal(incomingReq.state.evidence.from, 'Pat Byrne');
  assert.equal(incomingReq.state.evidence.to, 'Douglas');
  assert.match(incomingReq.state.evidence.excerpt, /Hello Arnaud/);
  assert.equal(incomingReq.state.claim.request, true);
  assert.equal(incomingReq.state.claim.certainty, 'unsure');
  assert.equal(clearCommit.state.claim.request, false);
  assert.equal(clearCommit.state.claim.certainty, 'clear');

  const persInv = Array.from(quality.inventory('personal', now()));
  const chatRow = persInv.find(r => r.kind === 'Fact');
  assert.equal(chatRow.state.evidence.chat_with, 'Tuzy');
  assert.match(chatRow.state.evidence.excerpt, /Did you bring the kettle\?/);

  // Support confidence thresholds + Briefing ignoring unsupported.
  const ans = (value, confidence, extra = {}) => ({ model: MODEL, tokens: 120, answers: {
    support: { value, confidence }, wrong_person: 0.05, wrong_date: 0.02, overstated: 0.05, ...extra,
  } });
  const claimRow = row => {
    const q = quality.claim();
    assert.ok(q);
    return q;
  };
  // Complete email triage first, then the two promises and chat fact.
  const q1 = claimRow();
  assert.equal(quality.complete({ ...q1, result: { ...triage, budgetTokens: 11111, budgetLimit: 500000 } }), true);
  assert.equal(db.setting('house_jev_budget_tokens'), '11111');
  assert.equal(db.setting('house_jev_budget_limit'), '500000');

  // Complete remaining work + personal checks with controlled confidence values.
  let seen = [];
  for (let i = 0; i < 3; i++) {
    const q = quality.claim();
    if (!q) break;
    seen.push(q);
    if (q.id === incomingReq.id) quality.complete({ ...q, result: ans('unsupported', 0.55) });
    else if (q.id === clearCommit.id) quality.complete({ ...q, result: ans('contradicted', 0.65) });
    else quality.complete({ ...q, result: ans('unsupported', 0.85) });
  }
  const repWorkAfterLow = quality.report('work');
  assert.equal(repWorkAfterLow.review.filter(r => r.id === incomingReq.id || r.id === clearCommit.id).length, 0);
  assert.equal(quality.report('personal').review.filter(r => r.id === chatRow.id).length, 1);

  // Second opinion 'clear' removes item from review queue while keeping it in rows + rendering label.
  crm().prepare("UPDATE jev_checks SET opinion = ? WHERE id = ?")
    .run(JSON.stringify({ verdict: 'clear', explanation: 'Context confirms who brought it.' }), chatRow.id);
  const persRep = quality.report('personal');
  assert.equal(persRep.review.length, 0);
  assert.ok(persRep.rows.some(r => r.id === chatRow.id));
  const persHtml = await require('ejs').renderFile(path.resolve('views/crm/quality.ejs'), {
    space: 'personal', title: 'Test', page: 'quality', tab: 'all', pageNumber: 1,
    flash: null, fmt: String, icon: require('../lib/crm/icons'), data: persRep,
  });
  assert.match(persHtml, /Cleared by second opinion/);
  assert.match(persHtml, /Context sent to Jev/);

  // Briefing ignores unsupported at 0.99, flags contradicted at 0.75.
  crm().prepare("INSERT INTO briefings(id,day,trigger,status,items,created_at,finished_at) VALUES ('b2','2026-12-30','auto','done',?,unixepoch(),unixepoch())")
    .run(JSON.stringify([
      { headline: 'Item one', quote: 'Public quote one.', summary: 'Extra detail one.', url: 'https://example.ie/1' },
      { headline: 'Item two', quote: 'Public quote two.', summary: 'Conflicts with quote.', url: 'https://example.ie/2' },
    ]));
  for (let i = 0; i < 2; i++) {
    const q = quality.claim();
    if (!q) break;
    if (q.state.evidence.quote.includes('one')) quality.complete({ ...q, result: ans('unsupported', 0.99) });
    else quality.complete({ ...q, result: ans('contradicted', 0.75) });
  }
  const briefingRows = quality.report('work').rows.filter(r => r.kind === 'Briefing');
  assert.equal(briefingRows.find(r => r.state.evidence.quote.includes('one')).reason, '');
  assert.match(briefingRows.find(r => r.state.evidence.quote.includes('two')).reason, /Conflicting evidence/);

  // Multi-room photo (same photo number with both true and false) must not false-flag.
  crm().prepare("INSERT INTO house_properties(id,title,updated_at) VALUES ('h-multi','Multi',unixepoch())").run();
  crm().prepare("INSERT INTO house_listing_analysis(property_id,url,photo_status,photo_result_json) VALUES ('h-multi','test','done',?)")
    .run(JSON.stringify({
      gallery: { scanned: 1, total: 1, findings: [{ scene: 'washroom', number: 19, fixture: { value: 'bath', confidence: 0.99 } }] },
      bathroom_evidence: [
        { photo: 19, has_bath_or_shower: true, observation: 'Main bathroom' },
        { photo: 19, has_bath_or_shower: false, observation: 'Separate WC through right doorway' },
      ],
    }));
  assert.equal(Array.from(require('../lib/crm/jev/property').disagreements()).length, 0);

  // Client logs HTTP and thrown errors without leaking key or state text.
  const warnings = [];
  const logger = { warn: msg => warnings.push(msg) };
  fs.mkdirSync(path.join(dir, '.config/mclellan-hub/house'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.config/mclellan-hub/house/typesafe.key'), 'super-secret-key-xyz');
  const errClient = openClient({
    home: dir, logger,
    fetcher: async () => ({ ok: false, status: 500 }),
  });
  await errClient.ask('triage', [], { message: 'private-state-text-abc' });
  errClient.close();
  const throwClient = openClient({
    home: dir, logger,
    fetcher: async () => { throw new Error('network boom'); },
  });
  await throwClient.ask('triage', [], { message: 'private-state-text-def' });
  throwClient.close();
  assert.ok(warnings.some(w => /HTTP 500/.test(w)));
  assert.ok(warnings.some(w => /network boom/.test(w)));
  assert.doesNotMatch(warnings.join('\n'), /super-secret-key-xyz|private-state-text/);
});
