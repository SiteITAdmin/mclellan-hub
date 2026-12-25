'use strict';

// The live path only talks to the subscription queue. Running the fixture
// builder in a separate process keeps the queue and replay connections apart.
async function runTrial(script, jobs, routes, wait, emit) {
  const { execFileSync } = require('node:child_process');
  const { randomUUID } = require('node:crypto');
  const { enqueueModelJob } = require('../lib/model');
  const batch = JSON.parse(execFileSync(process.execPath,[script,'--packets'],{encoding:'utf8'}));
  const runId = randomUUID();
  for (const [i,p] of batch.entries()) {
    if (!routes.workers().some(w=>w.live && w.id.startsWith('mac:'))) throw new Error('Mac worker unavailable');
    const name = 'trial-'+runId+'-'+i;
    const meta = p.stage==='reader' ? {sourceId:name,isHistory:true} : {promise:name};
    if (p.stage==='review') meta.recheck = true;
    const {jobId} = enqueueModelJob({
      feature:'crm_atomise', dedupeKey:'trial:'+(p.stage?'chat':'promise')+':'+runId+':'+i,
      systemPrompt:p.systemPrompt, userPrompt:p.userPrompt,
      meta:{...meta,trial:true},
    },jobs);
    let job;
    for (let attempt=0;attempt<150;attempt++) {
      await wait(1000);
      job = jobs.getJob(jobId);
      if (['completed','failed'].includes(job?.status)) break;
    }
    if (job?.status!=='completed') {
      jobs.cancel(jobId,'Promise trial timed out');
      throw new Error('Trial stopped at '+p.key+' '+(p.stage || p.arm)+' ('+jobId+', '+job?.status+')');
    }
    const {model,runner,effort} = job.result.meta || {};
    const tag = p.stage ? {stage:p.stage,digest:p.digest} : {arm:p.arm};
    emit({key:p.key,...tag,model,runner,effort,output:job.result.output,jobId,worker:job.claimed_by});
  }
}

function main(script) {
  process.env.HUB_DISABLE_JOBS = '1';
  return runTrial(script,require('../lib/subscription-agent-jobs'),require('../lib/model-routes'),
    require('node:timers/promises').setTimeout,row=>console.log(JSON.stringify(row)))
    .catch(err=>{ console.error(err.message); process.exitCode=1; });
}

module.exports = {runTrial,main};
