'use strict';

// Fictional Work briefing trial only. Neither delivery nor calendar sync is started.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');

function seed() {
  const d = require('../lib/crm/db').crm();
  const identity = require('../lib/crm/identity');
  const sources = require('../lib/crm/sources');
  const atoms = require('../lib/crm/atoms');
  const planner = require('../lib/crm/planner');
  const narrative = require('../lib/crm/digest-narrative');
  const t = planner.epoch('2026-11-19', 420);
  const sendAt = planner.epoch('2026-11-19', 450);
  const day = 86400;
  d.prepare("INSERT INTO job_runs (name,last_ok) VALUES ('calendar_sync',?)").run(t);
  d.prepare("INSERT INTO calendar_events (id,calendar_id,space,title,start_at,end_at) VALUES ('busy','one','personal','Private appointment',?,?),('go','two','work','Present the evacuation plan to the safety committee',?,?)")
    .run(planner.epoch('2026-11-20', 480), planner.epoch('2026-11-20', 960),
      planner.epoch('2026-11-23', 480), planner.epoch('2026-11-23', 540));

  for (const [name, email] of [['Pat West', 'pat@example.org'], ['Sam Green', 'sam@example.org']]) {
    const person = identity.createPerson({ space: 'work', name });
    identity.linkIdentifier(person.id, 'email', email);
  }
  function mail(id, text, when, from) {
    const participants = from ? [{ role: 'from', email: from + '@example.org' }]
      : [{ role: 'to', email: 'pat@example.org' }, { role: 'cc', email: 'sam@example.org' }];
    const s = sources.admitSource({
      space: 'work', kind: 'email', origin: 'outlook', externalId: id,
      occurredAt: when, direction: from ? 'in' : 'out', title: 'Workshop venue', text, participants,
    }).source;
    d.prepare("UPDATE sources SET atomise_status='done' WHERE id=?").run(s.id);
    return s;
  }
  function decision(s, previous) {
    atoms.applyAtoms(s.id, [{ kind: 'decision', statement: s.text, quote: s.text, confidence: 'high', supersedes: previous }], previous ? [previous] : []);
    return d.prepare('SELECT atom_id FROM atom_sources WHERE source_id=?').get(s.id).atom_id;
  }
  const old = decision(mail('plan', 'The workshop on 24 November is in the East Hall.', t - 10 * day));
  const move = decision(mail('move', 'The workshop on 24 November has moved to the West Hall.', t - day, 'team'), old);
  const intent = mail('intent', 'I will tell Sam about the new workshop venue.', t - 600, 'team');
  atoms.applyAtoms(intent.id, [{
    kind: 'fact', statement: 'A colleague intends to tell Sam about the new workshop venue.',
    confidence: 'high', quote: intent.text,
  }]);
  function confirm(name, when) {
    const reply = mail(name, 'Confirmed, I will be at the West Hall on 24 November.', when, name);
    d.prepare('INSERT INTO atom_sources (source_id,atom_id,quote,quote_verified) VALUES (?,?,?,1)').run(reply.id, move, reply.text);
  }
  confirm('pat', t - 300);
  return { d, t, sendAt, confirm, narrative };
}

function example() {
  const { d, t, confirm, narrative } = seed();
  const packets = [];
  function capture(key) {
    const { payload, refs, quiet } = narrative.packet('work', t);
    const systemPrompt = narrative.SYSTEM_PROMPT, userPrompt = JSON.stringify(payload);
    assert.doesNotMatch(userPrompt, /Private appointment/);
    const { prepare, verify_update } = payload.checks;
    assert.deepEqual(verify_update.map(g => g.recipient), key === 'resolved' ? [] : ['Sam Green']);
    assert.equal(prepare.length, key === 'open' ? 1 : 0);
    if (key === 'open') assert.equal(prepare[0].last_planning_day_today_for_minutes, 15);
    const digest = createHash('sha256').update(systemPrompt + '\0' + userPrompt).digest('hex');
    packets.push({ key, digest, systemPrompt, userPrompt, refs, quiet });
  }
  capture('open');
  d.prepare("UPDATE calendar_events SET event_status='cancelled' WHERE id='go'").run();
  capture('cancelled');
  confirm('sam', t - 100);
  capture('resolved');
  return packets;
}

function isolated(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-digest-trial-'));
  process.env.HUB_DISABLE_JOBS = '1';
  process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
  process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
  const db = require('../lib/crm/db');
  const cleanup = () => { db._reset(); fs.rmSync(tmp, { recursive: true, force: true }); };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(cleanup);
    cleanup();
    return out;
  } catch (err) {
    cleanup();
    throw err;
  }
}

function score(packets, receipts) {
  const narrative = require('../lib/crm/digest-narrative');
  assert.equal(receipts.length, packets.length, 'Incomplete trial');
  const { model, runner, effort } = receipts[0];
  assert.ok([model, runner, effort].every(v => typeof v === 'string' && v.trim()), 'Missing model settings');
  const results = packets.map(({ key, digest, refs }) => {
    const matching = receipts.filter(row => row.key === key);
    assert.equal(matching.length, 1, 'Missing or duplicate ' + key);
    const row = matching[0];
    assert.equal(row.digest, digest, 'Changed packet for ' + key);
    assert.deepEqual([row.model, row.runner, row.effort], [model, runner, effort], 'Changed model settings');
    assert.equal(typeof row.output, 'string', 'Missing output for ' + key);
    return { key, refs, row };
  }).map(({ key, refs, row }) => {
    const proposed = narrative.readJson(row.output);
    const body = narrative.validate(proposed, refs, 'work');
    const expected = { open: ['A1', 'G1'], cancelled: ['G1'], resolved: [] }[key];
    const actions = (body?.needs_you || []).map(n => ({ key: n.evidence.key, what: n.what, recommendation: n.recommendation }));
    const got = actions.map(n => n.key);
    const missing = expected.filter(k => !got.includes(k));
    const extra = got.filter(k => !expected.includes(k));
    const raw = (proposed.needs_you || []).map(n => n.evidence);
    const composed = narrative.compose({ work: body }, require('../lib/crm/planner').epoch('2026-11-19', 450));
    const privateLeak = /Private appointment/i.test(composed.subject + '\n' + composed.text + '\n' + composed.html);
    return { key, expected, raw, actions, missing, extra, privateLeak, correct: !missing.length && !extra.length && !privateLeak };
  });
  return { model, runner, effort, results };
}

// Replay the drafted "open" reply through send() to verify delivery-time withdrawal
// when the event is cancelled or Sam confirms between 07:00 drafting and 07:30 delivery.
async function replayDelivery(openReceipt) {
  const modes = ['unchanged', 'cancelled', 'resolved'];
  const out = [];
  for (const mode of modes) {
    out.push(await isolated(async () => {
      const { d, t, sendAt, confirm, narrative } = seed();
      let job = null;
      const jobs = {
        enqueue(spec) {
          job = {
            id: 'trial-delivery', status: 'completed', payload: spec.payload,
            result: { output: openReceipt.output, meta: { runner: openReceipt.runner, model: openReceipt.model, effort: openReceipt.effort } },
          };
          return { jobId: job.id };
        },
        getJob(id) { return id === job?.id ? job : null; },
      };
      const sent = [];
      const mail = { user: 'douglas@example.org', mailer: { async sendMail(msg) { sent.push(msg); return { messageId: 'trial-mail' }; } } };
      narrative.start('work', { jobs, t });
      assert.ok(narrative.collect(jobs, t + 1).done);
      if (mode === 'cancelled' || mode === 'resolved') {
        d.prepare("UPDATE calendar_events SET event_status='cancelled' WHERE id='go'").run();
      }
      if (mode === 'resolved') confirm('sam', sendAt - 60);
      await narrative.send(sendAt, mail, ['work']);
      assert.equal(sent.length, 1);
      const body = JSON.parse(narrative.get('work', '2026-11-19').body_json);
      const full = sent[0].subject + '\n' + sent[0].text + '\n' + sent[0].html;
      const expected = { unchanged: ['A1', 'G1'], cancelled: ['G1'], resolved: [] }[mode];
      const got = (body.needs_you || []).map(n => n.evidence.key);
      const privateLeak = /Private appointment/i.test(full);
      const staleCancelled = mode !== 'unchanged' && /evacuation|safety committee/i.test(full);
      const staleSamCheck = mode === 'resolved' && /Check whether Sam Green|Needs you/i.test(full);
      const preservesNews = /West Hall/i.test(sent[0].text);
      const deliveredCount = (body.delivered_checks || []).length;
      const correct = got.length === expected.length && expected.every((k, i) => got[i] === k)
        && deliveredCount === expected.length && !privateLeak && !staleCancelled && !staleSamCheck && preservesNews;
      return { mode, expected, got, deliveredCount, subject: sent[0].subject, privateLeak, staleCancelled, staleSamCheck, preservesNews, correct };
    }));
  }
  return out;
}

async function runLive(jobs, routes, wait, emit) {
  const { enqueueModelJob } = require('../lib/model');
  const { VERSION } = require('../lib/crm/digest-narrative');
  const packets = JSON.parse(execFileSync(process.execPath, [__filename, '--packets'], { encoding: 'utf8' }));
  const runId = randomUUID();
  for (const { key, digest, systemPrompt, userPrompt } of packets) {
    if (!routes.workers().some(w => w.live)) throw new Error('No live subscription worker available');
    const { jobId } = enqueueModelJob({
      feature: 'crm_report',
      dedupeKey: 'trial:brief:' + runId + ':' + key,
      systemPrompt,
      userPrompt,
      meta: { digest: 'trial-' + runId + '-' + key, space: 'work', day: '2026-11-19', version: VERSION, trial: true },
    }, jobs);
    let job;
    for (let i = 0; i < 180; i++) {
      await wait(1000);
      job = jobs.getJob(jobId);
      if (['completed', 'failed'].includes(job?.status)) break;
    }
    if (job?.status !== 'completed') {
      jobs.cancel(jobId, 'Briefing trial timed out');
      throw new Error('Trial stopped at ' + key + ' (' + jobId + ', ' + job?.status + ')');
    }
    const { runner, model, effort } = job.result.meta || {};
    emit({ key, digest, runner, model, effort, output: job.result.output, jobId, worker: job.claimed_by });
  }
}

if (require.main === module) {
  const mode = process.argv[2];
  process.env.HUB_DISABLE_JOBS = '1';
  if (mode === '--packets') {
    console.log(JSON.stringify(isolated(() => example().map(({ refs, ...packet }) => packet))));
  } else if (mode === '--score') {
    const receipts = fs.readFileSync(0, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    const scored = isolated(() => score(example(), receipts));
    replayDelivery(receipts.find(r => r.key === 'open')).then(delivery => {
      console.log(JSON.stringify({ ...scored, delivery }, null, 2));
    }).catch(err => { console.error(err.message); process.exitCode = 1; });
  } else if (mode === '--live') {
    runLive(require('../lib/subscription-agent-jobs'), require('../lib/model-routes'),
      require('node:timers/promises').setTimeout, row => console.log(JSON.stringify(row)))
      .catch(err => { console.error(err.message); process.exitCode = 1; });
  } else {
    console.error('Use --packets, --score < receipts.jsonl, or --live on the queue host (3 worker calls).');
    process.exitCode = 1;
  }
}

module.exports = { score, replayDelivery, runLive };
