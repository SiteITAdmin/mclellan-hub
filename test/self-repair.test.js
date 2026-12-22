'use strict';
// Self-repair: a machine whose copy of the main model cannot run (expired sign-in,
// usage limit, CLI missing) hands the job to another machine before a stand-in
// model is used; the reason is kept on the receipt and on the worker's health.
// Fake data only: fake CLIs and made-up worker ids.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'self-repair-'));
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/db');
const agent = require('../lib/subscription-agent');
const jobs = require('../lib/subscription-agent-jobs');
const routes = require('../lib/model-routes');
const { resolveFeatureRunner } = require('../lib/feature-runners');

const keys = ['CLAUDE_CLI_PATH', 'CODEX_CLI_PATH', 'GROK_CLI_PATH'];
const original = Object.fromEntries(keys.map(k => [k, process.env[k]]));
beforeEach(() => {
  agent.resetHealth();
  db.hub().exec('DELETE FROM subscription_agent_jobs; DELETE FROM model_workers;');
});
after(() => {
  for (const k of keys) { if (original[k] === undefined) delete process.env[k]; else process.env[k] = original[k]; }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const script = (name, body) => { const p = path.join(tmp, name); fs.writeFileSync(p, `#!/bin/bash\ncat >/dev/null\n${body}\n`, { mode: 0o755 }); return p; };
const counter = name => path.join(tmp, `${name}.count`);
const counted = (name, body) => script(name, `echo x >> ${counter(name)}\n${body}`);
const calls = name => (fs.existsSync(counter(name)) ? fs.readFileSync(counter(name), 'utf8').split('\n').filter(Boolean).length : 0);
const expired = JSON.stringify({ type: 'result', is_error: true, result: 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again' });
const codexOk = [{ type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true}' } }, { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }].map(e => JSON.stringify(e)).join('\n');
const config = () => ({ ...resolveFeatureRunner('crm_atomise'), feature: 'crm_atomise' });
const run = extra => agent.runSubscriptionText({ feature: 'crm_atomise', systemPrompt: 's', userPrompt: 'u', force: true, timeoutMs: 10000, config: config(), ...extra });

test('failures are told apart: this machine (sign-in, limit, missing) vs the model', () => {
  const c = m => agent.classifyFailure(m, 'claude');
  assert.deepEqual(c('local subscription runner exited 1: Failed to authenticate: this login reached its time limit'), { kind: 'signin', reason: 'Claude sign-in expired' });
  assert.deepEqual(c("Claude Code can't use your Claude subscription, usually because a payment is past due"), { kind: 'signin', reason: 'Claude sign-in expired' });
  assert.deepEqual(c("usage_limit_reached: You've hit your 5-hour limit · resets 10:30pm (Europe/Dublin)"), { kind: 'limit', reason: 'Claude usage limit (resets 10:30pm)' });
  assert.deepEqual(agent.classifyFailure("exited 1: Error: authentication required. Run 'agy' to log in, then retry. error: authentication failed or timed out", 'antigravity'), { kind: 'signin', reason: 'Antigravity sign-in expired' });
  assert.deepEqual(agent.classifyFailure('exited 3: error: Individual quota reached. Please upgrade your subscription', 'antigravity'), { kind: 'limit', reason: 'Antigravity usage limit' });
  assert.equal(c('spawn /x/claude ENOENT').kind, 'missing');
  assert.equal(c('model at capacity').kind, 'other');
  assert.equal(c('local subscription runner timed out or overflowed after 600000ms').kind, 'other');
});

test('expired sign-in: the job is offered to another machine; if taken, no stand-in runs here', async () => {
  process.env.CLAUDE_CLI_PATH = counted('claude-expired', `echo '${expired}'; exit 1`);
  process.env.CODEX_CLI_PATH = counted('codex-a', `cat <<'EOF'\n${codexOk}\nEOF`);
  const offers = [];
  await assert.rejects(run({ beforeFallback: async o => { offers.push(o); return 'Mac mini'; } }), err => err.handedOff && err.to === 'Mac mini');
  assert.deepEqual(offers.map(o => [o.runner, o.kind, o.reason]), [['claude', 'signin', 'Claude sign-in expired']]);
  assert.equal(calls('codex-a'), 0, 'no stand-in model when another machine takes it');
  assert.equal(agent.availableRunners().claude, false, 'reported unavailable while it is broken here');
  assert.equal(agent.runnerHealth().claude.reason, 'Claude sign-in expired');

  // The next Claude job does not spawn the broken CLI again; it goes straight to the offer.
  const before = calls('claude-expired');
  await assert.rejects(run({ beforeFallback: async () => true }), err => err.handedOff);
  assert.equal(calls('claude-expired'), before);
});

test('no other machine can take it: stand-in runs and the receipt says why', async () => {
  process.env.CLAUDE_CLI_PATH = script('claude-expired2', `echo '${expired}'; exit 1`);
  process.env.CODEX_CLI_PATH = script('codex-b', `cat <<'EOF'\n${codexOk}\nEOF`);
  const r = await run({ beforeFallback: async () => false });
  assert.deepEqual([r.runner, r.fallbackFrom, r.fallbackReason], ['codex', 'claude/sonnet', 'Claude sign-in expired']);
  assert.match(r.fallbackError, /^claude\/sonnet: .*Failed to authenticate/);
});

test('a model-side failure goes to the stand-in without a hand-off, and leaves the machine healthy', async () => {
  process.env.CLAUDE_CLI_PATH = script('claude-busy', `echo '${JSON.stringify({ type: 'result', is_error: true, result: 'model at capacity' })}'; exit 1`);
  process.env.CODEX_CLI_PATH = script('codex-c', `cat <<'EOF'\n${codexOk}\nEOF`);
  let offered = false;
  const r = await run({ beforeFallback: async () => { offered = true; return true; } });
  assert.equal(offered, false);
  assert.equal(r.fallbackReason, 'exited 1: model at capacity');
  assert.deepEqual(agent.runnerHealth(), {});
});

test('/models lanes path hands off the same way', async () => {
  process.env.CLAUDE_CLI_PATH = script('claude-limit', `echo '${JSON.stringify({ type: 'result', is_error: true, result: 'usage_limit_reached: hit your 5-hour limit · resets 7:30pm (Europe/Dublin)' })}'; exit 1`);
  process.env.CODEX_CLI_PATH = script('codex-d', `cat <<'EOF'\n${codexOk}\nEOF`);
  const lanes = [{ runner: 'claude', model: 'sonnet' }, { runner: 'codex', model: 'gpt-5.6-luna' }];
  const offers = [];
  await assert.rejects(run({ config: { ...config(), lanes }, beforeFallback: async o => { offers.push(o.reason); return true; } }), err => err.handedOff);
  assert.deepEqual(offers, ['Claude usage limit (resets 7:30pm)']);
});

test('release: the job goes back for a live worker that can run the model, and stays away from the one that gave it up', () => {
  const ts = 1796558400;
  const health = { claude: { ok: false, kind: 'signin', reason: 'Claude sign-in expired', since: ts - 60, until: ts + 540 } };
  jobs.claim({ workerId: 'dev-server-fast', available: { claude: false, codex: true }, health, ts });
  const q = jobs.enqueue({ feature: 'crm_atomise', dedupeKey: 'crm:fake-1', payload: { meta: { sourceId: 'fake' } } });
  const got = jobs.claim({ workerId: 'dev-server-fast', available: { claude: false, codex: true }, health, ts }).jobs[0];
  assert.equal(got.id, q.jobId);

  // Nobody else live: stays with this worker (it will use its stand-in).
  assert.deepEqual(jobs.release({ jobId: got.id, claimToken: got.claim_token, workerId: 'dev-server-fast', runner: 'claude', reason: 'Claude sign-in expired', ts }),
    { ok: true, released: false, why: 'no other live worker can run claude' });

  // The Mac is live with a working Claude: hand it over.
  routes.seen('mac:fake', { claude: true, codex: true }, ts);
  const rel = jobs.release({ jobId: got.id, claimToken: got.claim_token, workerId: 'dev-server-fast', runner: 'claude', reason: 'Claude sign-in expired', ts });
  assert.deepEqual([rel.released, rel.to], [true, 'Mac mini']);
  const row = db.hub().prepare('SELECT status, attempts, claimed_by, payload FROM subscription_agent_jobs WHERE id = ?').get(got.id);
  assert.deepEqual([row.status, row.attempts, row.claimed_by], ['pending', 0, null], 'a hand-off is not a failed attempt');
  assert.deepEqual(JSON.parse(row.payload).handoffs, [{ from: 'dev-server-fast', runner: 'claude', reason: 'Claude sign-in expired', at: ts }]);

  assert.equal(jobs.claim({ workerId: 'dev-server-fast', available: { claude: false, codex: true }, health, ts: ts + 5 }).jobs.length, 0, 'not straight back to the broken worker');
  assert.equal(jobs.claim({ workerId: 'mac:fake', available: { claude: true }, ts: ts + 6 }).jobs[0].id, got.id);

  const w = routes.workers(ts + 10).find(x => x.id === 'dev-server-fast');
  assert.deepEqual(w.health.claude, { kind: 'signin', reason: 'Claude sign-in expired', since: ts - 60, until: ts + 540 });
  assert.equal(w.available.claude, false);
});

test('the standby worker takes a job the primary handed off, even while the primary is active', () => {
  const ts = 1796558400;
  routes.seen('mac:fake', { claude: false, codex: true }, ts);
  routes.seen('dev-server-failover', { claude: true }, ts);
  const q = jobs.enqueue({ feature: 'crm_atomise', dedupeKey: 'crm:fake-2', payload: { meta: { standing: 'x' } } });
  const other = jobs.enqueue({ feature: 'crm_atomise', dedupeKey: 'crm:fake-3', payload: { meta: { standing: 'y' } } });
  const standbyArgs = { workerId: 'dev-server-failover', available: { claude: true }, onlyWhenPrimarySilentSec: 120, primaryPrefix: 'mac:' };
  assert.deepEqual(jobs.claim({ ...standbyArgs, ts: ts + 1 }), { ok: true, jobs: [], standby: true });

  const got = jobs.claim({ workerId: 'mac:fake', available: { claude: false, codex: true }, ts: ts + 2 }).jobs[0];
  assert.equal(got.id, q.jobId);
  assert.equal(jobs.release({ jobId: got.id, claimToken: got.claim_token, workerId: 'mac:fake', runner: 'claude', reason: 'Claude usage limit', ts: ts + 3 }).released, true);
  const taken = jobs.claim({ ...standbyArgs, ts: ts + 4 });
  assert.equal(taken.jobs[0].id, q.jobId, 'handed-off job is taken');
  assert.notEqual(taken.jobs[0].id, other.jobId);
});

test('a job moves between machines at most twice', () => {
  const ts = 1796558400;
  for (const id of ['w1', 'w2', 'w3']) routes.seen(id, { claude: true }, ts);
  const q = jobs.enqueue({ feature: 'crm_atomise', dedupeKey: 'crm:fake-4', payload: { meta: { standing: 'z' } } });
  let released = 0;
  for (const id of ['w1', 'w2', 'w3']) {
    const got = jobs.claim({ workerId: id, available: { claude: true }, ts: ts + released + 1 }).jobs[0];
    assert.equal(got.id, q.jobId);
    if (jobs.release({ jobId: got.id, claimToken: got.claim_token, workerId: id, runner: 'claude', reason: 'r', ts: ts + released + 1 }).released) released++;
    else break;
  }
  assert.equal(released, 2);
});
