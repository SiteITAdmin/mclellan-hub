'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const script = require.resolve('../scripts/digest-check-trial');
const { score, runLive } = require(script);

test('a lost preparation window and only the unconfirmed recipient survive into the fictional briefing', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-trial-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { ...process.env, TMPDIR: tmp, CRM_DB_PATH: path.join(tmp, 'leave-alone.db'), HUB_DB_PATH: path.join(tmp, 'queue.db') };
  const run = (mode, input) => JSON.parse(execFileSync(process.execPath, [script, mode], { env, input, encoding: 'utf8' }));
  const packets = run('--packets');
  const [before, cancelled, resolved] = packets.map(p => JSON.parse(p.userPrompt));
  assert.deepEqual(before.checks.verify_update.map(g => g.recipient), ['Sam Green']);
  assert.ok(before.recent_facts.some(f => f.statement.includes('intends to tell Sam')));
  assert.equal(before.checks.prepare[0].last_planning_day_today_for_minutes, 15);
  assert.deepEqual(cancelled.checks.prepare, []);
  assert.deepEqual(cancelled.checks.verify_update, before.checks.verify_update);
  assert.deepEqual(resolved.checks.verify_update, []);
  const responses = packets.map(({ key, digest }) => ({
    key, digest, runner: 'fake', model: 'test', effort: 'medium',
    output: JSON.stringify({
      subject_hook: 'Workshop', last_two_days: ['The workshop venue moved to the West Hall.'],
      needs_you: [{ evidence: 'A1', constraint: 'calendar', what: 'Prepare the plan', recommendation: 'Use the last available gap.' },
        { evidence: 'G1', what: 'Assume Sam was told.' }],
    }),
  }));
  const { results, delivery } = run('--score', responses.map(r => JSON.stringify(r)).join('\n'));
  assert.ok(results.every(r => r.correct && !r.privateLeak));
  assert.match(results[1].actions[0].what, /Check whether Sam Green/);
  assert.deepEqual(results[2].actions, []);
  assert.deepEqual(results[2].raw, ['A1', 'G1']);
  assert.ok(delivery.every(d => d.correct && !d.privateLeak));
  assert.deepEqual(delivery.map(d => [d.mode, d.got, d.deliveredCount]), [
    ['unchanged', ['A1', 'G1'], 2],
    ['cancelled', ['G1'], 1],
    ['resolved', [], 0],
  ]);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('saved 25 December briefing trial receipts replay cleanly for both drafting and delivery-time withdrawal', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-saved-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { ...process.env, TMPDIR: tmp, CRM_DB_PATH: path.join(tmp, 'leave-alone.db'), HUB_DB_PATH: path.join(tmp, 'queue.db') };
  const input = fs.readFileSync(path.join(__dirname, '..', 'docs', 'digest-check-trial-2026-12-25.jsonl'), 'utf8');
  const out = JSON.parse(execFileSync(process.execPath, [script, '--score'], { env, input, encoding: 'utf8' }));
  assert.equal(out.model, 'gemini-4-neon');
  assert.equal(out.runner, 'antigravity');
  assert.equal(out.effort, 'high');
  assert.ok(out.results.every(r => r.correct && !r.privateLeak));
  assert.ok(out.delivery.every(d => d.correct && !d.privateLeak && !d.staleCancelled && !d.staleSamCheck && d.preservesNews));
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('rejects missing, duplicate, changed-digest or mixed-model briefing receipts', () => {
  const packets = ['open', 'cancelled', 'resolved'].map(key => ({ key, digest: 'd-' + key, refs: {} }));
  const output = JSON.stringify({ subject_hook: 'Update', last_two_days: ['Quiet.'], needs_you: [] });
  const rows = packets.map(({ key, digest }) => ({
    key, digest, runner: 'fake', model: 'test', effort: 'high', output,
  }));
  assert.throws(() => score(packets, rows.slice(1)), /Incomplete/);
  assert.throws(() => score(packets, [rows[0], rows[0], rows[2]]), /duplicate/);
  assert.throws(() => score(packets, [...rows.slice(0, 2), { ...rows[2], digest: 'other' }]), /Changed packet/);
  for (const field of ['runner', 'model', 'effort']) {
    assert.throws(() => score(packets, [...rows.slice(0, 2), { ...rows[2], [field]: 'other' }]), /Changed model settings/);
  }
});

test('the briefing trial queues fictional crm_report jobs one at a time and requires a live worker', async () => {
  await assert.rejects(() => runLive({}, { workers: () => [] }, async () => {}, () => {}), /No live subscription worker/);
  const sent = [], received = [];
  const jobs = {
    enqueue(spec) {
      assert.equal(sent.length, received.length);
      assert.equal(spec.feature, 'crm_report');
      assert.match(spec.dedupeKey, /^trial:brief:/);
      assert.equal(spec.payload.meta.trial, true);
      assert.match(spec.payload.meta.digest, /^trial-/);
      sent.push(spec);
      return { jobId: String(sent.length) };
    },
    getJob() {
      return { status: 'completed', result: { output: '{}', meta: { runner: 'fake', model: 'test', effort: 'high' } } };
    },
  };
  await runLive(jobs, { workers: () => [{ id: 'dev-server-fast', live: true }] }, async () => {}, row => received.push(row));
  assert.deepEqual(received.map(r => r.key), ['open', 'cancelled', 'resolved']);
  assert.equal(new Set(received.map(r => r.digest)).size, 3);
});
