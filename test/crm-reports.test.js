'use strict';
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-reports-'));
process.env.CRM_DB_PATH = path.join(tmp,'crm.db'); process.env.HUB_DB_PATH = path.join(tmp,'hub.db'); process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/crm/db'), reports = require('../lib/crm/reports'), atoms = require('../lib/crm/atoms');
const sources = require('../lib/crm/sources'), review = require('../lib/crm/review'), tasks = require('../lib/crm/tasks');
const T = Date.parse('2026-11-13T12:00:00Z')/1000;
beforeEach(() => { db._reset(); fs.rmSync(process.env.CRM_DB_PATH,{force:true}); });
after(() => { db._reset(); fs.rmSync(tmp,{recursive:true,force:true}); });
function queue() {
 const q = { sent:[], job:{status:'pending'} };
 q.enqueue = j => { q.sent.push(j); return {jobId:'job-'+q.sent.length}; };
 q.getJob = () => q.job;
 q.reply = result => { q.job = {status:'completed',result:{output:JSON.stringify(result)}}; };
 return q;
}
function fact(project, text, date, {space='work', status='done'}={}) {
 const source = sources.admitSource({space,kind:'note',origin:'report-test',externalId:text,title:text,text,occurredAt:Date.parse(date)/1000}).source;
 atoms.applyAtoms(source.id,[{statement:text,kind:'fact',quote:text,confidence:'high'}]);
 db.crm().prepare('UPDATE sources SET atomise_status=? WHERE id=?').run(status,source.id);
 const atom = db.crm().prepare('SELECT a.* FROM atoms a JOIN atom_sources x ON x.atom_id=a.id WHERE x.source_id=?').get(source.id);
 if(project) db.crm().prepare('INSERT INTO atom_projects(atom_id,project_id) VALUES(?,?)').run(atom.id,project.id);
 return {source,atom};
}
function fixture() {
 const p = review.createProject('work','Roster access');
 db.crm().prepare('UPDATE projects SET about=? WHERE id=?').run('SharePoint roster access',p.id);
 const f = fact(p,'Roster access was approved on Tuesday.','2026-11-10T10:00:00Z');
 fact(p,'Roster access still needed approval in October.','2026-10-05T10:00:00Z');
 fact(p,'Future roster announcement','2026-12-01T10:00:00Z');
 fact(p,'HELD roster secret','2026-11-11T10:00:00Z',{status:'held'});
 fact(null,'Unrelated payroll decision','2026-11-11T10:00:00Z');
 fact(null,'PRIVATE roster decision','2026-11-11T10:00:00Z',{space:'personal'});
 return {p,...f};
}
const reply = key => ({sections:[{heading:'Progress',paragraphs:[{text:'Roster access was approved.',kind:'evidence',refs:[key]}]}],gaps:['The records do not give an implementation date.']});

test('calendar periods have Monday weeks, leap months, year boundaries and calendar quarters', () => {
 assert.deepEqual(reports.period('weekly','2026-11-15'),{from:'2026-11-09',to:'2026-11-15'});
 assert.deepEqual(reports.period('monthly','2024-02-20'),{from:'2024-02-01',to:'2024-02-29'});
 assert.deepEqual(reports.period('quarterly','2026-12-31'),{from:'2026-10-01',to:'2026-12-31'});
 assert.deepEqual(reports.period('weekly','2027-01-01'),{from:'2026-12-28',to:'2027-01-03'});
 assert.throws(()=>reports.period('monthly','2026-02-30'),/valid date/);
 assert.throws(()=>reports.options('work',{kind:'topic',question:'x',from:'2026-11-12',to:'2026-11-01'},T),/end date/);
 assert.throws(()=>reports.options('work',{kind:'topic',question:'x',from:'2027-01-01'},T),/end date|already started/);
});

test('project report uses admitted source-backed facts, labels background and current tasks, and snapshots evidence', () => {
 const f = fixture(), q = queue();
 const task=tasks.create('work',{title:'Review roster access',context:{projectId:f.p.id}});
 db.crm().prepare('UPDATE tasks SET created_at=? WHERE id=?').run(T-60,task.id);
 const input = {kind:'weekly',anchor:'2026-11-13',projectId:f.p.id};
 const r = reports.create('work',input,{jobs:q,t:T});
 const packet = JSON.parse(q.sent[0].payload.userPrompt);
 assert.equal(q.sent[0].feature,'crm_report'); assert.equal(q.sent[0].payload.model,'opus');
 assert.equal(packet.project.about,'SharePoint roster access');
 assert.match(q.sent[0].payload.userPrompt,/older background/);
 assert.doesNotMatch(q.sent[0].payload.userPrompt,/HELD|PRIVATE|Future|payroll/);
 assert.equal(packet.coverage.includedFacts,1); assert.equal(packet.coverage.currentTasks,1);
 assert.equal(packet.coverage.partialPeriod,true);
 const e = packet.evidence.find(e=>e.id===f.atom.id);
 assert.equal(e.sources[0].date,'2026-11-10');
 assert.equal(JSON.parse(r.evidence).find(e=>e.id===f.atom.id).sources[0].id,f.source.id);
 assert.equal(reports.create('work',input,{jobs:q,t:T+1}).id,r.id); assert.equal(q.sent.length,1);
 q.reply(reply(e.key));
 const done = reports.collect(r,{jobs:q,t:T+60});
 assert.equal(done.status,'done');
 assert.equal(reports.shown(done).sections[0].paragraphs[0].citations[0].sources[0].id,f.source.id);
 db.crm().prepare('UPDATE atoms SET statement=? WHERE id=?').run('Changed later',f.atom.id);
 assert.match(reports.text(done),/Roster access was approved/);
 assert.doesNotMatch(reports.text(done),new RegExp(f.source.id));
 assert.equal(reports.get(r.id,'personal'),null);
});

test('historical reports retain superseded assertions without claiming current task completion in that period', () => {
 const f=fixture(), q=queue();
 db.crm().prepare("UPDATE atoms SET status='superseded' WHERE id=?").run(f.atom.id);
 const r=reports.create('work',{kind:'monthly',anchor:'2026-11-01',projectId:f.p.id},{jobs:q,t:T});
 const packet=JSON.parse(q.sent[0].payload.userPrompt);
 assert.equal(packet.evidence.find(e=>e.id===f.atom.id).status,'superseded');
 assert.match(reports.SYSTEM_PROMPT,/Completion dates are unknown/);
 assert.equal(r.status,'waiting');
});

test('topic reports search within one space and optional project; no evidence avoids a model job', () => {
 const f=fixture(), q=queue();
 const r=reports.create('work',{kind:'topic',question:'Roster access',from:'2026-11-09',to:'2026-11-13'},{jobs:q,t:T});
 assert.equal(r.kind,'topic'); assert.doesNotMatch(q.sent[0].payload.userPrompt,/PRIVATE|HELD/);
 const empty=reports.create('work',{kind:'topic',question:'unfindablezebra'},{jobs:q,t:T});
 assert.equal(empty.status,'done'); assert.equal(q.sent.length,1); assert.match(reports.shown(empty).gaps[0],/No eligible evidence/);
 assert.throws(()=>reports.create('personal',{kind:'weekly',projectId:f.p.id},{jobs:q,t:T}),/Project not found/);
 assert.throws(()=>reports.create('work',{kind:'topic',question:''},{jobs:q,t:T}),/Enter the question/);
 assert.throws(()=>reports.create('work',{kind:'weekly'},{jobs:q,t:T}),/Choose a project/);
});

test('malformed replies and invented references fail visibly, failed jobs can retry, waiting jobs stay deduplicated', () => {
 const f=fixture(),q=queue(), input={kind:'weekly',projectId:f.p.id,anchor:'2026-11-13'};
 const r=reports.create('work',input,{jobs:q,t:T});
 assert.equal(reports.collect(r,{jobs:q,t:T+1300}).slow,true);
 q.reply(reply('E999'));
 assert.equal(reports.collect(r,{jobs:q,t:T+1301}).status,'failed');
 const retry=reports.create('work',input,{jobs:q,t:T+1302}); assert.notEqual(retry.id,r.id);
 q.job={status:'failed',error:'No provider capacity'};
 assert.match(reports.collect(retry,{jobs:q,t:T+1400}).error,/capacity/);
 assert.throws(()=>reports.clean({sections:'bad',gaps:[]},[]),/sections/);
 assert.throws(()=>reports.clean(reply('E1'),[]),/valid evidence/);
});

test('HTTP report screens enforce auth, space and same-origin writes, render escaped narrative and downloadable reports', async () => {
 const f=fixture(),q=queue();
 const r=reports.create('work',{kind:'weekly',projectId:f.p.id,anchor:'2026-11-13'},{jobs:q,t:T});
 const key=JSON.parse(r.evidence)[0].key;
 const answer=reply(key); answer.sections[0].paragraphs[0].text='<script>bad()</script> Access was approved.';
 q.reply(answer); reports.collect(r,{jobs:q,t:T+2});
 const express=require('express'), app=express();
 app.set('view engine','ejs'); app.set('views',path.join(__dirname,'..','views')); app.use(express.urlencoded({extended:true}));
 app.use((req,res,next)=>{req.portfolioUser='douglas';req.session={adminUser:req.headers['x-test-auth']==='no'?'':'douglas'};next();});
 app.use(require('../routes/crm')); const server=app.listen(0),base=`http://127.0.0.1:${server.address().port}`;
 try {
  const url=`/crm/work/reports/${r.id}`;
  assert.equal((await fetch(base+url,{headers:{'x-test-auth':'no'},redirect:'manual'})).status,302);
  assert.equal((await fetch(base+`/crm/personal/reports/${r.id}`)).status,404);
  assert.equal((await fetch(base+'/crm/work/reports',{method:'POST',headers:{origin:'https://evil.test'}})).status,403);
  const form=await fetch(base+`/crm/work/reports?projectId=${f.p.id}`); assert.equal(form.status,200); assert.match(await form.text(),/Quarterly/);
  const html=await (await fetch(base+url)).text(); assert.match(html,/&lt;script&gt;/); assert.doesNotMatch(html,/<script>bad/); assert.match(html,/Download text/); assert.doesNotMatch(html,/\/crm\/work\/(sources|tasks)\//);
  const download=await fetch(base+url+'/download'); assert.match(download.headers.get('content-disposition'),/attachment/); assert.match(await download.text(),/Roster access/);
  const project=await (await fetch(base+`/crm/work/projects/${f.p.id}`)).text(); assert.match(project,/Project reports/);
  const created=await fetch(base+'/crm/work/reports',{method:'POST',redirect:'manual',headers:{origin:base,'content-type':'application/x-www-form-urlencoded'},body:'kind=topic&question=unfindablezebra'}); assert.equal(created.status,302);
  const invalid=await fetch(base+'/crm/work/reports',{method:'POST',headers:{origin:base,'content-type':'application/x-www-form-urlencoded'},body:'kind=topic&question='}); assert.equal(invalid.status,400); assert.match(await invalid.text(),/Enter the question/);
 } finally { await new Promise(resolve=>server.close(resolve)); }
});

test('unfiled tasks remain candidates for synthesis rather than disappearing from project reports', () => {
 const f=fixture(),q=queue();
 const task=tasks.create('work',{title:'Confirm the roster membership'});
 db.crm().prepare('UPDATE tasks SET created_at=? WHERE id=?').run(T-60,task.id);
 const r=reports.create('work',{kind:'weekly',projectId:f.p.id,anchor:'2026-11-13'},{jobs:q,t:T});
 const candidate=JSON.parse(r.evidence).find(e=>e.id===task.id);
 assert.match(candidate.relevance,/candidate only/);
 assert.match(reports.SYSTEM_PROMPT,/may not belong/);
});

test('recording metadata stays internal while reports and downloads use dated narrative attribution', async () => {
 const f=fixture(),q=queue();
 db.crm().prepare("UPDATE sources SET kind='meeting',title='Mobile recording - November 10, 2026 (part 1 of 4)' WHERE id=?").run(f.source.id);
 const r=reports.create('work',{kind:'monthly',projectId:f.p.id,anchor:'2026-11-13'},{jobs:q,t:T});
 const packet=JSON.parse(q.sent[0].payload.userPrompt);
 const source=packet.evidence.find(e=>e.id===f.atom.id).sources[0];
 assert.deepEqual([source.context,source.date],['Meeting','2026-11-10']);
 assert.doesNotMatch(q.sent[0].payload.userPrompt,/Mobile recording|part 1 of 4/);
 assert.match(r.evidence,/Mobile recording/);
 const answer=reply(packet.evidence[0].key);
 answer.sections[0].paragraphs[0].text='At the meeting on 10 November 2026, roster access was approved.';
 q.reply(answer); const done=reports.collect(r,{jobs:q,t:T+1});
 const out=reports.text(done);
 assert.match(out,/At the meeting on 10 November 2026/);
 assert.doesNotMatch(out,/Mobile recording|part 1 of 4|https:\/\/|matching period facts|task candidates/);
 const ejs=require('ejs');
 const html=await ejs.renderFile(path.join(__dirname,'../views/crm/report.ejs'),{report:reports.shown(done),space:'work',page:'reports',title:done.title,flash:null,reviewAll:0,whatsappWaiting:0,icon:require('../lib/crm/icons'),fmt:()=> '13 November'});
 assert.match(html,/At the meeting on 10 November 2026/);
 assert.doesNotMatch(html,/Mobile recording|part 1 of 4|report-citations|\/crm\/work\/sources\//);
 const rewritten=reports.rewrite(done.id,'work',{jobs:q,t:T+2});
 assert.equal(rewritten.id,done.id); assert.equal(rewritten.status,'waiting'); assert.equal(rewritten.evidence,done.evidence);
 assert.equal(reports.rewrite(done.id,'work',{jobs:q,t:T+3}).job_id,rewritten.job_id);
 assert.equal(q.sent.length,2);
 q.reply(answer); assert.equal(reports.collect(rewritten,{jobs:q,t:T+4}).status,'done');
 assert.throws(()=>reports.rewrite(done.id,'personal',{jobs:q,t:T}),/not found/);
});

test('a failed rewrite keeps the previous report on show, and a later success clears the warning', async () => {
 const f=fixture(),q=queue();
 const r=reports.create('work',{kind:'monthly',projectId:f.p.id,anchor:'2026-11-13'},{jobs:q,t:T});
 const packet=JSON.parse(q.sent[0].payload.userPrompt);
 const answer=reply(packet.evidence[0].key);
 answer.sections[0].paragraphs=[{text:'At the meeting on 10 November 2026, access was approved.',kind:'evidence',refs:[packet.evidence[0].key]},{text:'Group names cause confusion.',kind:'analysis',refs:[packet.evidence[0].key]},{text:'Book the call.',kind:'recommendation',refs:[packet.evidence[0].key]}];
 q.reply(answer); const done=reports.collect(r,{jobs:q,t:T+1});
 assert.match(reports.text(done),/\nInterpretation: Group names cause confusion\.\n[\s\S]*\nProposed next step: Book the call\./);
 assert.doesNotMatch(reports.text(done),/analysis:|recommendation:/);
 const again=reports.rewrite(done.id,'work',{jobs:q,t:T+2});
 q.job={status:'failed',error:'usage_limit_reached: limit\nmore detail'};
 const kept=reports.collect(again,{jobs:q,t:T+3});
 assert.equal(kept.status,'done'); assert.match(kept.error,/usage_limit_reached/);
 assert.equal(reports.shown(kept).sections[0].paragraphs[0].text,'At the meeting on 10 November 2026, access was approved.');
 const ejs=require('ejs');
 const html=await ejs.renderFile(path.join(__dirname,'../views/crm/report.ejs'),{report:reports.shown(kept),space:'work',page:'reports',title:kept.title,flash:null,reviewAll:0,whatsappWaiting:0,icon:require('../lib/crm/icons'),fmt:()=> '13 November'});
 assert.match(html,/A newer version couldn't be written \(usage_limit_reached: limit\)\. This is the previous version\./);
 assert.match(html,/access was approved/);
 const third=reports.rewrite(done.id,'work',{jobs:q,t:T+4});
 q.reply(answer); assert.equal(reports.collect(third,{jobs:q,t:T+5}).error,'');
 const fresh=reports.create('work',{kind:'topic',question:'roster access position',anchor:'2026-11-13'},{jobs:q,t:T+6});
 q.job={status:'failed',error:'boom'}; assert.equal(reports.collect(fresh,{jobs:q,t:T+7}).status,'failed','a first attempt with nothing to show still fails visibly');
});

test('Quick brief freezes three weeks of project evidence and validates manual replies', () => {
 const quick = require('../lib/crm/quick-brief');
 const f = fixture();
 const other = review.createProject('work','Other project');
 const empty = quick.create('work',other.id,T);
 assert.equal(quick.shown(empty).result.empty,true);
 assert.equal(quick.save('work',other.id,empty.id,'{}',T),null);
 assert.equal(quick.create('personal',f.p.id,T),null);
 const task = tasks.create('work',{title:'Confirm E7 availability',context:{projectId:f.p.id}});
 const unfiled = tasks.create('work',{title:'Unfiled task'});
 db.crm().prepare('UPDATE tasks SET created_at=? WHERE id IN (?,?)').run(T-30*86400,task.id,unfiled.id);
 const sensitive = fact(f.p,'E3 planning at https://example.test/only-here with owner@example.test.','2026-11-12T10:00:00Z');
 const row = quick.create('work',f.p.id,T);
 assert.deepEqual([row.status,row.job_id],['waiting',null]);
 assert.equal(JSON.parse(row.coverage).start,T-21*86400);
 assert.equal(quick.create('work',f.p.id,T+1).id,row.id);
 assert.doesNotMatch(row.question,/PRIVATE|HELD|Future|payroll|Unfiled task|example\.test/);
 for (const id of [f.source.id,f.atom.id,sensitive.source.id,sensitive.atom.id,task.id]) assert.ok(!row.question.includes(id));
 assert.doesNotMatch(row.question,/older background|still needed approval in October/);
 assert.match(row.question,/Confirm E7 availability/);
 assert.match(row.question,/current task state only/);
 assert.equal(reports.collect(row,{jobs:{getJob(){assert.fail('manual brief looked for a job');}}}),row);
 assert.throws(()=>reports.rewrite(row.id,'work',{jobs:queue(),t:T}),/manually pasted/);
 const key=JSON.parse(row.evidence).find(e=>e.id===f.atom.id).key;
 assert.match(key,/^QB-\d+$/);
 const packet=JSON.parse(row.question.match(/^\{"packet".*\}$/m)[0]).packet;
 const reply={packet,spoken:'E3 access was approved.',manager:'Confirm E7 availability.',sources:[key]};
 assert.equal(quick.save('work',other.id,row.id,JSON.stringify(reply),T+60),null);
 for (const [body,error] of [
  ['not json',/complete JSON/], [JSON.stringify({...reply,packet:'wrong'}),/does not match/],
  [JSON.stringify({...reply,sources:['QB-999']}),/evidence keys/], [JSON.stringify({...reply,spoken:`See ${key}`}),/sources only/],
  [' '.repeat(8001),/8,000/],
 ]) {
  assert.throws(()=>quick.save('work',f.p.id,row.id,body,T+60),error);
  assert.equal(reports.get(row.id,'work').status,'waiting');
 }
 const saved=quick.save('work',f.p.id,row.id,'```json\n'+JSON.stringify(reply)+'\n```',T+60);
 assert.deepEqual(quick.shown(saved).result, {spoken:reply.spoken,manager:reply.manager,sources:[key]});
 assert.equal(quick.shown(saved).citations[0].sources[0].id,f.source.id);
 assert.equal(quick.save('work',f.p.id,row.id,JSON.stringify(reply),T+61).finished_at,T+60);
 assert.throws(()=>quick.save('work',f.p.id,row.id,JSON.stringify({...reply,manager:'Different reply'}),T+61),/already has/);
 assert.equal(quick.create('work',f.p.id,T).id,saved.id);
 db.crm().prepare('UPDATE reports SET request_key=id WHERE id=?').run(saved.id);
 const replacement = quick.create('work',f.p.id,T);
 assert.notEqual(replacement.id,saved.id,'same-second saved old policy is skipped');
 db.crm().prepare('UPDATE reports SET request_key=id WHERE id=?').run(replacement.id);

 fact(f.p,'Update exactly at the lower boundary.','2026-10-23T12:01:40Z');
 fact(f.p,'Update just before the lower boundary.','2026-10-23T12:01:39Z');
 const oldSource = fact(f.p,'Update supported only by an outside-period source.','2026-11-12T10:00:00Z');
 db.crm().prepare('UPDATE sources SET occurred_at=? WHERE id=?').run(T-21*86400+99,oldSource.source.id);
 fact(f.p,'An update arrived while the reply was pending.','2026-11-13T12:00:10Z');
 fact(f.p,'Update exactly at the snapshot cutoff.','2026-11-13T12:01:40Z');
 fact(f.p,'Update after the snapshot cutoff.','2026-11-13T12:01:41Z');
 const next=quick.create('work',f.p.id,T+100);
 assert.notEqual(next.id,replacement.id,'recent old-policy pending packet is skipped');
 assert.equal(JSON.parse(next.coverage).start,T+100-21*86400);
 assert.equal(JSON.parse(next.coverage).cutoff,T+100);
 assert.match(next.question,/exactly at the lower boundary/);
 assert.match(next.question,/exactly at the snapshot cutoff/);
 assert.doesNotMatch(next.question,/just before the lower boundary|outside-period source|after the snapshot cutoff/);
 assert.equal(JSON.parse(next.evidence).find(e=>e.text.includes('while the reply')).period,'within period');
 assert.equal(reports.get(saved.id,'work').question,row.question);
 assert.equal(quick.create('work',f.p.id,T+699).id,next.id);
 const fresh=quick.create('work',f.p.id,T+700);
 assert.notEqual(fresh.id,next.id);
 assert.equal(quick.get('work',f.p.id,next.id).question,next.question);
 assert.equal(require('../lib/db').hub().prepare('SELECT count(*) AS n FROM subscription_agent_jobs').get().n,0);
});

test('authenticated Quick brief routes support review, exact download, manual paste and report history', async () => {
 const f=fixture(), other=review.createProject('work','Other project');
 fact(f.p,'Recent roster access update.',new Date(Date.now()-86400*1000).toISOString());
 const express=require('express'), app=express();
 app.set('view engine','ejs'); app.set('views',path.join(__dirname,'..','views')); app.use(express.urlencoded({extended:true}));
 app.use((req,res,next)=>{req.portfolioUser='douglas';req.session={adminUser:req.headers['x-test-auth']==='no'?'':'douglas'};next();});
 app.use(require('../routes/crm')); const server=app.listen(0),base=`http://127.0.0.1:${server.address().port}`;
 const root=`/crm/work/projects/${f.p.id}`, start=root+'/quick-brief';
 const post=(url, reply='', origin=base, auth='yes')=>fetch(base+url,{method:'POST',redirect:'manual',headers:{origin,'x-test-auth':auth},body:new URLSearchParams({reply})});
 try {
  assert.match(await (await fetch(base+root)).text(),/Quick brief/);
  assert.equal((await post(start,'',base,'no')).status,302);
  assert.equal((await post(start,'','https://evil.test')).status,403);
  const created=await post(start);
  assert.equal(created.status,303);
  const url=created.headers.get('location'), id=url.split('/').pop();
  const row=reports.get(id,'work');
  const page=await fetch(base+url); assert.equal(page.status,200);
  assert.match(await page.text(),/Copy packet[\s\S]*https:\/\/t3\.chat\/[\s\S]*Paste the complete JSON/);
  assert.equal((await fetch(base+url.replace('/work/','/personal/'))).status,404);
  assert.equal((await fetch(base+url.replace(f.p.id,other.id))).status,404);
  assert.equal((await post(url.replace(f.p.id,other.id))).status,404);
  assert.equal((await post(url,'','https://evil.test')).status,403);
  const bad=await post(url,'<script>bad()</script>');
  assert.equal(bad.status,400);
  const badHtml=await bad.text();
  assert.match(badHtml,/complete JSON object/);
  assert.match(badHtml,/&lt;script&gt;bad/);
  assert.match(await (await fetch(base+'/crm/work/reports')).text(),/Awaiting pasted reply/);
  const download=await fetch(base+url+'/download');
  assert.match(download.headers.get('content-disposition'),/\.md/);
  assert.equal(await download.text(),row.question);
  const packet=JSON.parse(row.question.match(/^\{"packet".*\}$/m)[0]).packet;
  const evidence=JSON.parse(row.evidence)[0];
  const saved=await post(url,JSON.stringify({packet,spoken:'<script>bad()</script> E3 access was approved.',manager:'Confirm E7 availability.',sources:[evidence.key]}));
  assert.equal(saved.status,303);
  const historical=await fetch(base+`/crm/work/reports/${id}`,{redirect:'manual'});
  assert.equal(historical.headers.get('location'),url);
  const html=await (await fetch(base+url)).text();
  assert.match(html,/Spoken update[\s\S]*&lt;script&gt;bad[\s\S]*Manager note[\s\S]*Sources[\s\S]*\/crm\/work\/sources\//);
  assert.doesNotMatch(html.slice(html.indexOf('Spoken update'),html.indexOf('Evidence packet')),/QB-\d+|<script>bad/);
  assert.equal(await (await fetch(base+url+'/download')).text(),row.question);
 } finally { await new Promise(resolve=>server.close(resolve)); }
});
