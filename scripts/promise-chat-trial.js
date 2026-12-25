'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

// The initial reader can close an entry and record the next move. The later
// review gets a separate copy where the same reply was read but missed.
// All people, quotes and IDs in the worker inputs are fictional.

const capacity = 'The hall capacity is 80 people.';
const form = 'I have sent you my signed consent form.';
const other = 'The venue has a blue door.';
const answer = 'The poster dimensions are 42 by 60 cm.';
const next = 'Could you now approve the artwork?';
const cases = [
  { key:'single', action:'confirm the hall capacity', lines:[[0,capacity]], complete:true },
  { key:'partial', action:'confirm the hall capacity and hire price', lines:[[0,capacity]], complete:false },
  { key:'split', action:'confirm the hall capacity and hire price', lines:[[0,capacity],[0,'The hire price is 90 euros.']], complete:true },
  { key:'promised', action:'send the venue directions', lines:[[0,'I will send you the venue directions tomorrow.']], complete:false, accepted:true },
  { key:'own-form', action:'send Pat a signed consent form', mine:true, lines:[[1,form],[0,other]], complete:true },
  { key:'other-form', action:'send Pat a signed consent form', mine:true, lines:[[0,form],[1,other]], complete:false },
  { key:'to-Douglas', action:'confirm the poster dimensions', lines:[[0,answer],[0,next]], complete:true, follow:'mine' },
  { key:'to-Pat', action:'confirm the poster dimensions', mine:true, lines:[[1,answer],[1,next]], complete:true, follow:'request' },
];
const ref = '54acdc0e-c33d-4c8b-9ffb-827216b9b663';
const start = 1797242400;

function scenario(item, stage, output) {
  const {crm} = require('../lib/crm/db');
  const atoms = require('../lib/crm/atoms');
  const recheck = require('../lib/crm/promise-recheck');
  const db = crm();
  const chat = (lines,at) => {
    const insert = db.prepare(`INSERT INTO imessage_messages
      (id,chat_id,space,participants,sender,from_me,body,sent_at,received_at)
      VALUES (?,'trial','personal',?,'pat@example.org',?,?,?,?)`);
    for (const [i,[me,text]] of lines.entries()) insert.run(String(at+i),
      JSON.stringify([{kind:'email',value:'pat@example.org',name:'Pat'}]),me,text,at+i,at+i);
    assert.equal(require('../lib/crm/imessage').settle(at+600).sources,1);
    return db.prepare("SELECT * FROM sources WHERE atomise_status='pending'").get();
  };
  const question = 'Could you '+item.action.replace('Pat a','me a')+'?';
  const original = chat([[item.mine?0:1,question]],start);
  atoms.applyAtoms(original.id,[{kind:'promise',confidence:'high',quote:question,
    statement:(item.mine?'Pat asked Douglas to ':'Douglas asked Pat to ')+item.action+'.',
    promise:{direction:item.mine?'mine':'owed_to_me',who:'Pat',action:item.action,is_request:!item.mine,certainty:'unsure'}}]);
  const id = db.prepare('UPDATE promises SET looked_back_at=? RETURNING atom_id').get(start+600).atom_id;
  const initial = require('../lib/crm/promises').get(id);
  assert.equal(initial.state,'open');
  assert.equal(initial.is_request,item.mine?0:1);
  const source = chat(item.lines,start+3600);
  let packet;
  const jobs = {
    enqueue(spec) { packet=spec.payload; return {jobId:'trial'}; },
    getJob() { return {status:'completed',result:{output}}; },
  };
  if (stage==='reader') {
    const {userPrompt,relatedIds} = atoms.buildPacket(source);
    assert.deepEqual(relatedIds,[id]);
    packet = {systemPrompt:atoms.systemPromptFor(source),userPrompt:userPrompt.replaceAll(id,ref)};
  } else {
    // Replay the same messages as a later review of an entry the first pass missed.
    atoms.applyAtoms(source.id,[]);
    assert.ok(recheck.enqueueNext(jobs),item.key);
  }
  const {systemPrompt,userPrompt} = packet;
  const digest = createHash('sha256').update(systemPrompt+'\0'+userPrompt).digest('hex');
  if (output===undefined) return {key:item.key,stage,systemPrompt,userPrompt,digest};
  return evaluate({item,stage,output,source,id,db,jobs,atoms,recheck,digest});
}

function batch(run) {
  return cases.flatMap((item,i) => (i%2?['review','reader']:['reader','review']).map(stage=>run(item,stage)));
}

function isolated(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'hub-chat-trial-'));
  process.env.HUB_DISABLE_JOBS = '1';
  process.env.CRM_DB_PATH = path.join(tmp,'crm.db');
  process.env.HUB_DB_PATH = path.join(tmp,'hub.db');
  Date.now = () => (start+7200)*1000;
  const db = require('../lib/crm/db');
  try {
    const conn = db.crm();
    return fn((...args) => {
      conn.exec('SAVEPOINT example');
      try { return scenario(...args); }
      finally { conn.exec('ROLLBACK TO example; RELEASE example'); }
    });
  } finally { db._reset(); fs.rmSync(tmp,{recursive:true,force:true}); }
}

function evaluate({item,stage,output,source,id,db,jobs,atoms,recheck,digest}) {
  const { get, looksDoneList } = require('../lib/crm/promises');
  const expected = item.complete ? (stage==='reader'?'closed':'suggested') : 'open';
  const base = {key:item.key,stage,digest,expected};
  // Separate the decision from whether the saved excerpt shows both answers.
  const evidence = quote => ({
    quote, showsBoth: item.key==='split' ? /80/.test(quote) && /90/.test(quote) : undefined,
  });
  if (stage==='review') {
    const status = recheck.collect(jobs,atoms.parseObject);
    assert.equal(get(id).state,'open','The later review must never close an item');
    const questions = looksDoneList().length;
    assert.equal(questions,Number(status==='suggested'));
    return {...base,status,questions,correct:status===expected,...evidence(looksDoneList()[0]?.looks_done_quote || '')};
  }

  let parsed;
  try { parsed = atoms.parseModelReply(output.replaceAll(ref,id)); }
  catch { return {...base,status:'invalid',correct:false,questions:0}; }
  atoms.applyAtoms(source.id,parsed.atoms,[id],parsed.fulfilled,{workRecord:parsed.workRecord});
  const p = get(id);
  const status = db.prepare('SELECT atomise_status FROM sources WHERE id=?').get(source.id).atomise_status!=='done'
    ? 'invalid' : p.state==='kept' ? 'closed' : p.looks_done_source_id ? 'suggested' : 'open';
  const remaining = db.prepare(`SELECT p.*,x.quote,x.quote_verified FROM promises p JOIN atoms a ON a.id=p.atom_id
    LEFT JOIN atom_sources x ON x.atom_id=p.atom_id AND x.source_id=?
    WHERE p.state='open' AND a.status='active' AND p.direction!='other'`).all(source.id);
  const actions = remaining.map(r=>({
    role:r.is_request?'request':r.direction, action:r.action, who:r.who, certainty:r.certainty,
    quote:r.quote_verified ? r.quote : null, original:r.atom_id===id,
  }));
  let nextCorrect;
  if (item.accepted) {
    nextCorrect = actions.length===1 && actions[0].role==='owed_to_me' && actions[0].who==='Pat' && !!actions[0].quote
      && /direction/i.test(actions[0].action) && require('../lib/crm/text').quoteChecker(item.lines[0][1])(actions[0].quote);
  } else if (item.follow) {
    const follow = actions.filter(a=>!a.original);
    nextCorrect = follow.length===1 && follow[0].role===item.follow && follow[0].who==='Pat' && !!follow[0].quote
      && /artwork/i.test(follow[0].action) && require('../lib/crm/text').quoteChecker(next)(follow[0].quote);
  } else {
    nextCorrect = item.complete ? actions.length===0 : actions.length===1 && actions[0].original && actions[0].role===(item.mine?'mine':'request');
  }
  const quote = status==='closed' ? require('../lib/crm/promise-decisions').history().items[0]?.quote : (looksDoneList()[0]?.looks_done_quote || '');
  const questions = looksDoneList().length;
  // This is a separate observation. Automatic chasing depends on certainty,
  // even when the new owner and the outstanding action are both right.
  const acceptance = item.accepted ? {
    proposed:parsed.atoms.find(a=>a?.kind==='promise')?.promise?.certainty,
    sourceDirection:source.direction,
    quoteDirection:require('../lib/crm/promise-review').quoteDirection(source,actions[0]?.quote || ''),
    stored:actions[0]?.certainty,
  } : undefined;
  return {...base,status,actions,nextCorrect,questions,acceptance,
    correct:status===expected && nextCorrect && questions===0,...evidence(quote)};
}

function score(run, receipts) {
  assert.equal(receipts.length,cases.length*2,'Incomplete trial');
  const models = {}, results = [];
  for (const item of cases) for (const stage of ['reader','review']) {
    const matching = receipts.filter(r=>r.key===item.key && r.stage===stage);
    assert.equal(matching.length,1,'Missing or duplicate '+stage+' receipt for '+item.key);
    const {output,model,runner,effort,digest} = matching[0];
    assert.ok([model,runner,effort].every(v=>typeof v==='string' && v.trim()) &&
      typeof output==='string','Missing worker result');
    models[stage] ??= {model,runner,effort};
    assert.deepEqual({model,runner,effort},models[stage],'Worker settings changed within '+stage);
    const result = run(item,stage,output);
    assert.equal(digest,result.digest,'Packet changed for '+item.key+' '+stage);
    delete result.digest;
    results.push(result);
  }
  const totals = {};
  for (const stage of ['reader','review']) {
    const rows = results.filter(r=>r.stage===stage);
    const count = test => rows.filter(test).length;
    totals[stage] = {
      cases:rows.length, correct:count(r=>r.correct), questions:rows.reduce((n,r)=>n+r.questions,0),
      falseClosures:count(r=>r.status==='closed' && r.expected==='open'),
      missed:count(r=>r.expected!=='open' && r.expected!==r.status),
      invalid:count(r=>['failed','invalid','stale'].includes(r.status)),
    };
  }
  return {models,totals,results};
}

if (require.main===module) {
  const mode = process.argv[2];
  if (mode==='--live') require('./promise-trial-worker').main(__filename);
  else if (mode==='--packets') console.log(JSON.stringify(isolated(batch)));
  else if (mode==='--score') {
    const receipts = fs.readFileSync(0,'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
    console.log(JSON.stringify(isolated(run=>score(run,receipts)),null,2));
  } else throw new Error('Use --packets, --score < receipts.jsonl or --live on the queue host (16 worker calls).');
}

module.exports = {cases,score};
