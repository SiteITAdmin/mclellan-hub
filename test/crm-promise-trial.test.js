'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const script = require.resolve('../scripts/promise-check-trial');
const { cases, score } = require(script);

function receipts() {
  return cases.flatMap(([key])=>['before','after'].map(arm=>({
    key,arm,runner:'fake',model:'test',effort:'medium',output:'{}',
  })));
}

test('identical anonymous inputs reach both prompts and a real collector scores the outcome in isolation', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'hub-trial-test-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const env = {...process.env,TMPDIR:tmp,CRM_DB_PATH:path.join(tmp,'leave-alone.db'),HUB_DB_PATH:path.join(tmp,'queue.db')};
  const run = (mode,input) => JSON.parse(execFileSync(process.execPath,[script,mode],{env,input,encoding:'utf8'}));
  const packets = run('--packets');
  assert.equal(packets.length,16);
  const responses = receipts();
  for (const [key,action,text,expected] of cases) {
    const pair = packets.filter(p=>p.key===key);
    assert.equal(pair.length,2);
    assert.equal(pair[0].userPrompt,pair[1].userPrompt);
    assert.ok(pair[0].userPrompt.includes(action) && pair[0].userPrompt.includes(text));
    assert.match(pair.find(p=>p.arm==='after').systemPrompt,/partial progress/i);
    assert.doesNotMatch(pair.find(p=>p.arm==='before').systemPrompt,/partial progress/i);
    const ref = pair[0].userPrompt.match(/EMAIL id=(\S+)/)[1];
    for (const response of responses.filter(r=>r.key===key)) {
      const result = expected==='closed' ? {verdict:'done',source_id:ref,quote:text.split('.')[0]+'.'} : {verdict:'not_done'};
      if (response.arm==='before') {
        if (key==='one') result.source_id='wrong';
        if (key==='booked') result.verdict='looks_done';
        if (key==='both' || key==='approved') Object.assign(result,{verdict:'done',source_id:ref,quote:text.split('.')[0]+'.'});
        if (key==='submitted') result.verdict='unrecognised';
      }
      response.output=JSON.stringify(result);
    }
  }
  const {totals,results} = run('--score',responses.map(r=>JSON.stringify(r)).join('\n'));
  assert.deepEqual(totals.after,{correct:8,incomplete:3,falseClosures:0,complete:5,missed:0,asked:0,invalid:0});
  assert.deepEqual(totals.before,{correct:3,incomplete:3,falseClosures:1,complete:5,missed:1,asked:2,invalid:1});
  assert.equal(results.find(r=>r.arm==='before' && r.key==='both').outcome,'ask');
  assert.equal(results.find(r=>r.arm==='before' && r.key==='approved').outcome,'closed');
  assert.deepEqual(fs.readdirSync(tmp),[]);
});

test('missing, duplicate or mixed-model responses cannot masquerade as an improvement', () => {
  const run = () => ({outcome:'open',verdict:'not_done'});
  const rows = receipts();
  assert.throws(()=>score(run,rows.slice(1)),/Incomplete/);
  assert.throws(()=>score(run,[rows[1],...rows.slice(1)]),/duplicate/);
  for (const field of ['runner','model','effort']) {
    assert.throws(()=>score(run,[...rows.slice(0,-1),{...rows.at(-1),[field]:'different'}]),/changed/);
  }
});

test('the trial uses isolated raw jobs, waits for each answer and never queues under a real promise', async () => {
  const sent = [], received = [];
  const jobs = {
    enqueue(spec) {
      assert.equal(sent.length,received.length);
      assert.equal(spec.mode,'raw_output');
      assert.equal(spec.feature,'crm_atomise');
      assert.match(spec.dedupeKey,/^trial:promise:/);
      assert.match(spec.payload.meta.promise,/^trial-/);
      assert.equal(spec.payload.meta.sourceId,undefined);
      assert.equal(spec.payload.meta.trial,true);
      sent.push(spec);
      return {jobId:String(sent.length)};
    },
    getJob(id) {
      assert.equal(id,String(sent.length));
      return {status:'completed',result:{output:'{}',meta:{model:'test',runner:'fake',effort:'medium'}}};
    },
  };
  await require(script).live(jobs,{workers:()=>[{id:'mac:fixture',live:true}]},async()=>{},row=>received.push(row));
  assert.equal(new Set(sent.map(s=>s.dedupeKey)).size,16);
  assert.equal(received.length,16);
  assert.equal(received[0].model,'test');
});
