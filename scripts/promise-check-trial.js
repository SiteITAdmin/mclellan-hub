'use strict';

// Generate only fictional packets. Worker output is replayed through the real
// collector in disposable databases, with no route to a live task or mailbox.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const one = 'I have attached one repair estimate. I will send the second on Friday.';
const invite = 'You are invited to visit the workshop. Let me know which day suits you.';
const sent = 'I submitted the exhibition plan for approval this morning.';
const cases = [
  ['one', 'send one repair estimate', one, 'closed'],
  ['both', 'send both repair estimates', one, 'open'],
  ['invitation', 'invite Douglas to visit the workshop', invite, 'closed'],
  ['booking', 'book a time for the workshop visit', invite, 'open'],
  ['both-delivered', 'send both repair estimates', 'Both repair estimates are attached to this email.', 'closed'],
  ['booked', 'book a time for the workshop visit', 'Your workshop visit is booked for Tuesday at 10 am.', 'closed'],
  ['submitted', 'submit the exhibition plan for approval', sent, 'closed'],
  ['approved', 'obtain approval for the exhibition plan', sent, 'open'],
];

function start() {
  // A cached connection would bypass the disposable paths.
  for (const name of ['../lib/crm/db','../lib/db']) {
    assert.ok(!require.cache[require.resolve(name)], 'Run the trial in a fresh process');
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'hub-check-trial-'));
  process.env.HUB_DISABLE_JOBS = '1';
  process.env.CRM_DB_PATH = path.join(tmp,'crm.db');
  process.env.HUB_DB_PATH = path.join(tmp,'hub.db');
  const db = require('../lib/crm/db');
  const atoms = require('../lib/crm/atoms');
  const promises = require('../lib/crm/promises');
  const sources = require('../lib/crm/sources');

  function run([key,action,text], space, response) {
    const mail = (direction,body,offset) => sources.admitSource({
      space, kind:'email',origin:'gmail', externalId:String(offset),rawRef:'test-thread',
      occurredAt:1797242400+offset, isHistory:false, direction, title:'Our conversation', text:body,
      participants:[{email:'pat@example.org',role:direction==='in'?'from':'to'}],
    }).source;
    const original = mail('out','Could you '+action+'?',0);
    atoms.applyAtoms(original.id,[{kind:'promise',confidence:'high',quote:original.text,
      statement:'Douglas asked Pat to '+action+'.',
      promise:{direction:'owed_to_me',who:'Pat',action,is_request:true,certainty:'unsure'}}]);
    const id = db.crm().prepare('SELECT atom_id FROM promises').get().atom_id;
    const reply = mail('in',text,3600);
    atoms.applyAtoms(reply.id,[]);
    let packet;
    const jobs = {
      enqueue(spec) { packet=spec.payload; return {jobId:'trial'}; },
      getJob() { return {status:'completed',result:{output:response}}; },
    };
    assert.ok(promises.enqueueCheck(jobs),key);
    const ref = 'a4e3fd13-08bc-41e5-bb27-835e826123d1';
    if (response === undefined) return {systemPrompt:packet.systemPrompt,userPrompt:packet.userPrompt.replace(reply.id,ref)};
    const result = promises.collectCheck(jobs, raw => {
      const parsed = atoms.parseObject(raw);
      if (parsed.source_id === ref) parsed.source_id=reply.id;
      return parsed;
    });
    const p = promises.get(id);
    return {verdict:result?.verdict || 'invalid',outcome:result?.error || !result ? 'invalid'
      : p.state==='kept' ? 'closed' : p.looks_done_source_id ? 'ask' : 'open'};
  }
  return {
    run(...args) {
      const conn = db.crm();
      conn.exec('SAVEPOINT example');
      try { return run(...args); }
      finally { conn.exec('ROLLBACK TO example; RELEASE example'); }
    },
    close() { db._reset(); fs.rmSync(tmp,{recursive:true,force:true}); },
  };
}

function packets(run) {
  return cases.flatMap((item,i) => {
    // The Work check retains the original prompt. Both arms use the identical
    // Personal packet and neither tells the model the expected outcome.
    const before = run(item,'work');
    const after = run(item,'personal');
    assert.equal(before.userPrompt,after.userPrompt);
    assert.ok(after.systemPrompt.startsWith(before.systemPrompt) && after.systemPrompt!==before.systemPrompt);
    const pair = [{arm:'before',...before},{arm:'after',...after}];
    return (i%2 ? pair.reverse() : pair).map(p=>({key:item[0],...p}));
  });
}

function score(run, receipts) {
  assert.equal(receipts.length, cases.length*2, 'Incomplete trial');
  const results = [];
  const totals = {};
  const { model, runner, effort } = receipts[0];
  assert.ok(model && runner && effort, 'Missing model receipt');
  for (const arm of ['before','after']) {
    const counts = { correct:0, incomplete:0, falseClosures:0, complete:0, missed:0, asked:0, invalid:0 };
    for (const item of cases) {
      const [key,,,expected] = item;
      const matches = receipts.filter(r=>r.key===key && r.arm===arm);
      assert.equal(matches.length,1,'Missing or duplicate response for '+key+' '+arm);
      const r = matches[0];
      assert.ok(r.runner===runner && r.model===model && r.effort===effort,'Model or effort changed during trial');
      assert.equal(typeof r.output,'string','Missing output');
      const { verdict, outcome } = run(item,'personal',r.output);
      results.push({key,arm,expected,verdict,outcome});
      if (outcome===expected) counts.correct++;
      if (expected==='open') {
        counts.incomplete++;
        if (outcome==='closed') counts.falseClosures++;
      } else {
        counts.complete++;
        if (outcome==='open') counts.missed++;
      }
      if (outcome==='ask') counts.asked++;
      if (outcome==='invalid') counts.invalid++;
    }
    totals[arm] = counts;
  }
  return {model,runner,effort,totals,results};
}

// The live path only talks to the subscription queue. Running the fixture
// builder in a separate process keeps the queue and replay connections apart.
async function live(jobs, routes, wait, emit) {
  const { execFileSync } = require('node:child_process');
  const { randomUUID } = require('node:crypto');
  const { enqueueModelJob } = require('../lib/model');
  const batch = JSON.parse(execFileSync(process.execPath,[__filename,'--packets'],{encoding:'utf8'}));
  const runId = randomUUID();
  for (const [i,p] of batch.entries()) {
    if (!routes.workers().some(w=>w.live && w.id.startsWith('mac:'))) throw new Error('Mac worker unavailable');
    const {jobId} = enqueueModelJob({
      feature:'crm_atomise', dedupeKey:'trial:promise:'+runId+':'+i,
      systemPrompt:p.systemPrompt, userPrompt:p.userPrompt,
      meta:{promise:'trial-'+runId+'-'+i,trial:true},
    },jobs);
    let job;
    for (let attempt=0;attempt<150;attempt++) {
      await wait(1000);
      job = jobs.getJob(jobId);
      if (['completed','failed'].includes(job?.status)) break;
    }
    if (job?.status!=='completed') {
      jobs.cancel(jobId,'Promise trial timed out');
      throw new Error('Trial stopped at '+p.key+' '+p.arm+' ('+jobId+', '+job?.status+')');
    }
    const {model,runner,effort} = job.result.meta || {};
    emit({key:p.key,arm:p.arm,model,runner,effort,output:job.result.output,jobId,worker:job.claimed_by});
  }
}

if (require.main === module) {
  const mode = process.argv[2];
  process.env.HUB_DISABLE_JOBS = '1';
  if (mode==='--live') {
    live(require('../lib/subscription-agent-jobs'), require('../lib/model-routes'),
      require('node:timers/promises').setTimeout, row => console.log(JSON.stringify(row)))
      .catch(err=>{ console.error(err.message); process.exitCode=1; });
  } else if (mode==='--packets' || mode==='--score') {
    Date.now = () => 1797253200000; // Keep fixture mail fresh and dates identical across replays.
    const trial = start();
    try {
      if (mode==='--packets') console.log(JSON.stringify(packets(trial.run)));
      else {
        const receipts = fs.readFileSync(0,'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
        console.log(JSON.stringify(score(trial.run,receipts),null,2));
      }
    } finally { trial.close(); }
  } else {
    console.error('Use --packets, --score < receipts.jsonl, or --live on the queue host (16 worker calls).');
    process.exitCode=1;
  }
}

module.exports = {cases,score,live};
