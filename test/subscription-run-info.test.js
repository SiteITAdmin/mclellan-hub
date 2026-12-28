'use strict';
// Model id + token capture from each CLI, and what started each model job.
// Fake data only: output shapes copied from real CLI runs on 6 Dec 2026
// (claude 2.1.336, codex-cli 0.174.0, grok 1.0.100) with the text replaced.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-info-'));
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/db');
const agent = require('../lib/subscription-agent');
const jobs = require('../lib/subscription-agent-jobs');
const origin = require('../lib/job-origin');
const routes = require('../lib/model-routes');
const { resolveFeatureRunner } = require('../lib/feature-runners');

const keys = ['CLAUDE_CLI_PATH', 'CODEX_CLI_PATH', 'GROK_CLI_PATH'];
const original = Object.fromEntries(keys.map(k => [k, process.env[k]]));
beforeEach(() => db.hub().exec('DELETE FROM subscription_agent_jobs;'));
after(() => {
  for (const k of keys) { if (original[k] === undefined) delete process.env[k]; else process.env[k] = original[k]; }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const claudeJson = JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, result: 'fake answer',
  usage: { input_tokens: 2, cache_creation_input_tokens: 2642, cache_read_input_tokens: 100, output_tokens: 6, output_tokens_details: { thinking_tokens: 3 } },
  modelUsage: {
    'claude-haiku-4-5': { inputTokens: 50, outputTokens: 1 },
    'claude-sonnet-5-5': { inputTokens: 2, outputTokens: 6, canonicalModel: 'claude-sonnet-5-5' },
  },
});
const grokJson = JSON.stringify({
  text: 'fake answer', stopReason: 'end_turn', type: 'result', is_error: false, result: 'fake answer',
  usage: { input_tokens: 10074, cache_read_input_tokens: 8832, cache_creation_input_tokens: 0, output_tokens: 32, reasoning_tokens: 31 },
  modelUsage: { 'grok-4.7-build': { inputTokens: 10074, outputTokens: 32 } },
});
const codexJsonl = [
  { type: 'thread.started', thread_id: 't1' },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'fake answer' } },
  { type: 'turn.completed', usage: { input_tokens: 15808, cached_input_tokens: 9984, output_tokens: 5, reasoning_output_tokens: 2 } },
].map(e => JSON.stringify(e)).join('\n');

test('Claude: the exact model id and tokens come from the result, not the alias', () => {
  const cfg = { runner: 'claude', model: 'sonnet' };
  assert.equal(agent.textFromOutput(cfg, claudeJson), 'fake answer');
  assert.deepEqual(agent.runInfoFromOutput(cfg, claudeJson), {
    modelId: 'claude-sonnet-5-5',
    usage: { inputTokens: 2744, cachedInputTokens: 100, outputTokens: 6, reasoningTokens: 3 },
  });
  // Attachment calls use stream-json: init line, then a result line.
  const stream = [JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }),
    JSON.stringify({ type: 'result', result: 'x', usage: { input_tokens: 10, output_tokens: 4 } })].join('\n');
  assert.deepEqual(agent.runInfoFromOutput({ runner: 'claude', model: 'opus' }, stream),
    { modelId: 'claude-opus-5-5', usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 4, reasoningTokens: 0 } });
});

test('Grok: model id and tokens, input counted with its cache reads', () => {
  assert.deepEqual(agent.runInfoFromOutput({ runner: 'grok', model: 'grok-4.7' }, grokJson), {
    modelId: 'grok-4.7-build',
    usage: { inputTokens: 18906, cachedInputTokens: 8832, outputTokens: 32, reasoningTokens: 31 },
  });
});

test('Codex: --json events give the answer and the tokens; plain text still works', () => {
  const cfg = { runner: 'codex', model: 'gpt-5.6-luna' };
  const args = agent.commandFor(cfg, 'sys').args;
  assert.ok(args.includes('--json'));
  assert.ok(!args.includes('--search') && args.includes('web_search="disabled"'), 'web search stays off unless allowTools is set');
  assert.equal(args.at(-1), '-', 'stdin marker stays last so --image flags can go before it');
  const searchArgs = agent.commandFor({ ...cfg, allowTools: true }, 'sys').args;
  assert.deepEqual(searchArgs.slice(0, 2), ['--search', 'exec'], 'allowTools turns on Codex live web search');
  assert.ok(!searchArgs.includes('web_search="disabled"'));
  assert.equal(agent.textFromOutput(cfg, codexJsonl), 'fake answer');
  assert.deepEqual(agent.runInfoFromOutput(cfg, codexJsonl), {
    modelId: 'gpt-5.6-luna',
    usage: { inputTokens: 15808, cachedInputTokens: 9984, outputTokens: 5, reasoningTokens: 2 },
  });
  // An answer that is itself JSON is not an event stream.
  const plainJson = '{"readable":true,"transactions":[]}';
  assert.equal(agent.textFromOutput(cfg, plainJson), plainJson);
  assert.deepEqual(agent.runInfoFromOutput(cfg, plainJson), { modelId: 'gpt-5.6-luna', usage: null });
  const failed = [{ type: 'turn.started' }, { type: 'turn.failed', error: { message: 'usage limit reached' } }].map(e => JSON.stringify(e)).join('\n');
  assert.throws(() => agent.textFromOutput(cfg, failed), /Codex did not finish: usage limit reached/);
});

test('Unreadable output never breaks a job: configured model, no usage', () => {
  for (const runner of ['claude', 'grok', 'codex', 'antigravity', 'opencode']) {
    assert.deepEqual(agent.runInfoFromOutput({ runner, model: 'm' }, 'not json at all\n{broken'), { modelId: 'm', usage: null });
  }
});

test('a full run through fake CLIs returns modelId and usage, including after a fallback', async () => {
  const script = (name, out) => {
    const p = path.join(tmp, name);
    fs.writeFileSync(p, `#!/bin/bash\ncat >/dev/null\ncat <<'EOF'\n${out}\nEOF\n`, { mode: 0o755 });
    return p;
  };
  process.env.CLAUDE_CLI_PATH = script('claude', claudeJson);
  process.env.CODEX_CLI_PATH = script('codex', codexJsonl);
  const config = { ...resolveFeatureRunner('crm_atomise'), feature: 'crm_atomise' };
  const a = await agent.runSubscriptionText({ feature: 'crm_atomise', systemPrompt: 's', userPrompt: 'u', force: true, timeoutMs: 10000, config });
  assert.deepEqual([a.text, a.model, a.modelId, a.usage.outputTokens], ['fake answer', 'sonnet', 'claude-sonnet-5-5', 6]);

  process.env.CLAUDE_CLI_PATH = script('claude-down', JSON.stringify({ type: 'result', is_error: true, result: 'Failed to authenticate' }));
  const b = await agent.runSubscriptionText({ feature: 'crm_atomise', systemPrompt: 's', userPrompt: 'u', force: true, timeoutMs: 10000, config });
  assert.deepEqual([b.runner, b.modelId, b.usage.inputTokens, b.fallbackFrom], ['codex', 'gpt-5.6-luna', 15808, 'claude/sonnet']);
});

test('Codex reports JSONL model refusal even with stderr warnings and cools down only that model', async t => {
  agent.resetHealth();
  t.after(() => agent.resetHealth());
  const unsupported = "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.";
  const failureEvents = [
    { type: 'error', message: 'request failed' },
    { type: 'turn.failed', error: { message: unsupported } },
  ].map(event => JSON.stringify(event)).join('\n');
  const executable = path.join(tmp, 'codex-model-refusal');
  fs.writeFileSync(executable, `#!/bin/bash
cat >/dev/null
case "$*" in
  *'--model gpt-6.2-sol '*)
    echo 'Warning: use --effort instead' >&2
    cat <<'EOF'
${failureEvents}
EOF
    exit 1
    ;;
esac
cat <<'EOF'
${codexJsonl}
EOF
`, { mode: 0o755 });
  process.env.CODEX_CLI_PATH = executable;

  const failures = [];
  const options = {
    feature: 'crm_atomise', systemPrompt: 's', userPrompt: 'u', timeoutMs: 10000,
    config: {
      ...resolveFeatureRunner('crm_atomise'),
      lanes: [{ runner: 'codex', model: 'gpt-6.2-sol' }, { runner: 'codex', model: 'gpt-6-luna' }],
    },
    beforeFallback: failure => { failures.push(failure); return false; },
  };
  const result = await agent.runSubscriptionText(options);
  assert.deepEqual(failures, [{ runner: 'codex', model: 'gpt-6.2-sol', kind: 'unsupported', reason: 'ChatGPT model unsupported on this machine' }]);
  assert.equal(result.model, 'gpt-6-luna');
  assert.ok(result.fallbackError.includes(unsupported));
  assert.doesNotMatch(result.fallbackError, /use --effort/);
  assert.equal(agent.availableRunners().codex, true);
  assert.ok(agent.runnerHealth().models['codex/gpt-6.2-sol'] > Date.now() / 1000);
  assert.equal(agent.runnerHealth().models['codex/gpt-6-luna'], undefined);

  const repeated = await agent.runSubscriptionText(options);
  assert.equal(repeated.model, 'gpt-6-luna');
  assert.match(repeated.fallbackError, /not retried on this machine until/);
});

test('each queued job records what started it', async () => {
  const originOf = id => JSON.parse(db.hub().prepare('SELECT payload FROM subscription_agent_jobs WHERE id = ?').get(id).payload).origin;
  const clicked = origin.run({ trigger: 'click', where: 'POST /crm/task/1/again' },
    () => jobs.enqueue({ feature: 'crm_atomise', dedupeKey: 'crm:task-help:1', payload: { meta: { taskHelp: '1' } } }));
  assert.deepEqual(originOf(clicked.jobId), { trigger: 'click', where: 'POST /crm/task/1/again' });

  // The context survives awaits inside the scheduled handler.
  const scheduled = await origin.run({ trigger: 'schedule', where: 'crm_atomise' }, async () => {
    await new Promise(r => setTimeout(r, 5));
    return jobs.enqueue({ feature: 'crm_atomise', dedupeKey: 'crm:standing:1', payload: { meta: {} } });
  });
  assert.deepEqual(originOf(scheduled.jobId), { trigger: 'schedule', where: 'crm_atomise' });

  const untagged = jobs.enqueue({ feature: 'crm_atomise', dedupeKey: 'crm:x', payload: { meta: {} } });
  assert.deepEqual(originOf(untagged.jobId), { trigger: 'other' });

  const req = (p, session = {}) => ({ method: 'POST', path: p, session });
  assert.equal(origin.forRequest(req('/crm/ask', { adminUser: 'douglas' })).trigger, 'click');
  assert.equal(origin.forRequest(req('/api/chat')).trigger, 'visitor');
  assert.equal(origin.forRequest(req('/api/krisp/webhook')).trigger, 'event');
  assert.equal(origin.forRequest(req('/api/crm/whatsapp/capture', { adminUser: 'douglas' })).trigger, 'event');
});

test('the scheduler tags its handlers as schedule', async () => {
  const scheduler = require('../lib/jobs');
  let seen = null;
  scheduler.handlers.__origin_probe = async () => { seen = origin.current(); };
  try {
    scheduler.scheduleJob('__origin_probe', {}, Math.floor(Date.now() / 1000) - 1);
    await scheduler.processJobs();
  } finally {
    delete scheduler.handlers.__origin_probe;
  }
  assert.deepEqual(seen, { trigger: 'schedule', where: '__origin_probe' });
});

test('model names carry their version when the job recorded one', () => {
  assert.equal(routes.modelIdLabel('claude-sonnet-5-5'), 'Claude Sonnet 5.5');
  assert.equal(routes.modelIdLabel('claude-opus-5-5'), 'Claude Opus 5.5');
  assert.equal(routes.modelIdLabel('claude-haiku-4-5-20251001'), 'Claude Haiku 4.5');
  assert.equal(routes.modelIdLabel('claude-opus-5'), 'Claude Opus 5');
  assert.equal(routes.modelIdLabel('gpt-5.6-luna'), 'GPT-5.6 Luna');
  assert.equal(routes.modelIdLabel('gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(routes.modelIdLabel('gpt-6.1-terra'), 'GPT-6.1 Terra');
  assert.equal(routes.modelIdLabel('gpt-6-luna'), 'GPT-6 Luna');
  assert.equal(routes.modelIdLabel('grok-4.7-build'), 'Grok 4.7');
  assert.equal(routes.modelIdLabel('gemini-4-neon'), 'Gemini 4 Neon');
  assert.equal(routes.modelIdLabel('sonnet'), null);
  assert.equal(routes.modelLabel('claude', 'sonnet', 'claude-sonnet-5-5'), 'Claude Sonnet 5.5');
  assert.equal(routes.modelLabel('claude', 'opus'), 'Claude Opus', 'older receipts keep the plain name');

  const add = (id, result) => db.hub().prepare(`INSERT INTO subscription_agent_jobs(id, feature, dedupe_key, payload, status, claimed_by, result_json, created_at, updated_at)
    VALUES(?, 'crm_atomise', ?, ?, 'completed', 'mac:test', ?, unixepoch(), unixepoch())`).run(id, id, JSON.stringify({ meta: { taskHelp: id } }), JSON.stringify({ meta: result }));
  add('v1', { runner: 'claude', model: 'opus', modelId: 'claude-opus-5-5' });
  add('v2', { runner: 'claude', model: 'opus' });
  assert.deepEqual(routes.activity().task_help.models, { 'Claude Opus 5.5': 1, 'Claude Opus': 1 });
});
