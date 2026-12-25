'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const script = require.resolve('../scripts/promise-chat-trial');
const {cases,score} = require(script);

test('chat replay separates the original decision, the next action and the quoted evidence', t=>{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'hub-trial-test-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const env = {...process.env,TMPDIR:tmp,CRM_DB_PATH:path.join(tmp,'leave-alone.db'),HUB_DB_PATH:path.join(tmp,'queue.db')};
  const run = (mode,input) => JSON.parse(execFileSync(process.execPath,[script,mode],{env,input,encoding:'utf8'}));
  const packets = run('--packets');
  assert.equal(packets.length,16);
  const rows = packets.map(({key,stage,userPrompt,digest})=>{
    const item = cases.find(c=>c.key===key);
    for (const [,text] of item.lines) assert.ok(userPrompt.includes(text));
    const quote = item.lines[0][1];
    let reply;
    if (stage==='review') {
      // Cite Pat's identical sentence in the second form example. Only Douglas can fulfil it.
      reply = item.complete || key==='other-form' ? {verdict:'answered',reply:1,quote} : {verdict:'open'};
    } else {
      const id = userPrompt.match(/\[([0-9a-f-]{36})\]/)[1];
      reply = {atoms:[],fulfilled:item.complete ? [{id,quote,certainty:'clear'}] : []};
      if (item.accepted || item.follow) {
        const action = item.accepted ? item.action : 'approve the artwork';
        reply.atoms.push({kind:'promise',confidence:'high',quote:item.lines.at(-1)[1],
          statement:'Pat will '+action+'.', supersedes:item.accepted?id:null,
          promise:{action,who:'Pat',direction:'owed_to_me',certainty:'clear',is_request:item.follow==='request'}});
      }
    }
    return {key,stage,digest,runner:'fake',model:stage,effort:'medium',output:JSON.stringify(reply)};
  });
  const {results,totals} = run('--score',rows.map(r=>JSON.stringify(r)).join('\n'));
  const find = (key,stage='reader') => results.find(r=>r.key===key && r.stage===stage);
  assert.equal(find('partial').status,'open');
  assert.equal(find('single').status,'closed');
  assert.equal(find('split').showsBoth,false);
  assert.equal(find('split','review').showsBoth,false);
  assert.equal(find('other-form','review').status,'open');
  assert.equal(find('own-form','review').status,'suggested');
  assert.equal(find('promised').correct,true);
  assert.equal(find('promised').acceptance.quoteDirection,'in');
  assert.equal(find('promised').acceptance.proposed,'clear');
  assert.equal(find('to-Douglas').nextCorrect,false);
  assert.equal(find('to-Pat').nextCorrect,true);
  assert.equal(totals.review.questions,5);
  assert.equal(totals.reader.falseClosures,0);
  assert.deepEqual(fs.readdirSync(tmp),[]);
});

test('rejects a missing, duplicated, stale or mixed-model chat result',()=>{
  const rows = cases.flatMap(({key})=>['reader','review'].map(stage=>({
    key,stage,digest:'original',runner:'fake',model:stage,effort:'medium',output:'{}',
  })));
  const run = () => ({digest:'original'});
  assert.throws(()=>score(run,rows.slice(1)),/Incomplete/);
  assert.throws(()=>score(run,[rows[1],...rows.slice(1)]),/duplicate/);
  for (const field of ['digest','runner','model','effort']) {
    assert.throws(()=>score(run,[...rows.slice(0,-1),{...rows.at(-1),[field]:'different'}]),/changed/);
  }
});

test('the trial queues fictional reader and review jobs separately', async ()=>{
  const sent = [], received = [];
  const jobs = {
    enqueue(spec) {
      assert.equal(sent.length,received.length);
      assert.equal(spec.mode,'raw_output');
      assert.match(spec.dedupeKey,/^trial:chat:/);
      const meta = spec.payload.meta;
      assert.equal(meta.trial,true);
      assert.match(meta.sourceId || meta.promise,/^trial-/);
      if (meta.sourceId) assert.ok(meta.isHistory && !meta.promise);
      else assert.ok(meta.recheck);
      sent.push(spec);
      return {jobId:String(sent.length)};
    },
    getJob() {
      return {status:'completed',result:{output:'{}',meta:{model:'test',runner:'fake',effort:'medium'}}};
    },
  };
  await require('../scripts/promise-trial-worker').runTrial(script,jobs,
    {workers:()=>[{id:'mac:fixture',live:true}]},async()=>{},row=>received.push(row));
  assert.equal(received.filter(r=>r.stage==='review').length,8);
  assert.equal(received.filter(r=>r.stage==='reader').length,8);
  assert.equal(new Set(received.map(r=>r.digest)).size,16);
});
