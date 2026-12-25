'use strict';

const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const ejs = require('ejs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-promise-review-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/crm/db');
const { crm, now } = db;
const sources = require('../lib/crm/sources');
const atoms = require('../lib/crm/atoms');
const promises = require('../lib/crm/promises');
const digest = require('../lib/crm/digest-narrative');
const planner = require('../lib/crm/planner');
const review = require('../lib/crm/promise-review');

beforeEach(() => { db._reset(); fs.rmSync(process.env.CRM_DB_PATH, { force: true }); });
after(() => { db._reset(); fs.rmSync(tmp, { recursive: true, force: true }); });

function chat(kind, messages) {
  const d = crm();
  const fresh = messages.map(([me, body]) => `[12:00] ${me ? 'Douglas' : 'Sam'}: ${body}`).join('\n');
  const source = sources.admitSource({ space: 'personal', kind, origin: kind, externalId: 'mixed', rawRef: 'chat',
    title: 'Sam', fresh, text: fresh + '\n--- Earlier in this chat ---\n[10:30] Sam: I will send the old contract.',
    occurredAt: now() }).source;
  if (kind === 'whatsapp') d.prepare("INSERT INTO whatsapp_chats(chat_id,status,space) VALUES ('chat','approved','personal')").run();
  messages.forEach(([me, body], i) => {
    if (kind === 'whatsapp') d.prepare(`INSERT INTO whatsapp_messages(chat_id,message_id,from_me,body,sent_at,source_id)
      VALUES ('chat',?,?,?,?,?)`).run(String(i), me, body, now(), source.id);
    else d.prepare(`INSERT INTO imessage_messages(id,chat_id,space,participants,sender,from_me,body,sent_at,received_at,source_id)
      VALUES (?,'chat','personal','[]','Sam',?,?,?,?,?)`).run(String(i), me, body, now(), now(), source.id);
  });
  return source;
}
const item = (statement, quote, direction, action, is_request = false) => ({
  statement, quote, kind: 'promise', confidence: 'high', promise: { who: 'Sam', direction, action, is_request, certainty: 'clear' },
});

for (const kind of ['whatsapp', 'imessage']) test(kind + ' mixed speakers retain requests, show possible double counting and never rewrite the ledger', async () => {
  const ask = 'Could you check the printer?', reply = 'Yes, I will check the printer.', mine = 'I will bring the cable.';
  const s = chat(kind, [[1, ask], [0, reply], [1, mine]]);
  atoms.applyAtoms(s.id, [
    item('Douglas asked Sam to check the printer.', ask, 'owed_to_me', 'check the printer', true),
    item('Sam agreed to check the printer.', reply, 'owed_to_me', 'check the printer'),
    item('Douglas will bring the cable.', mine, 'mine', 'bring the cable'),
  ]);
  const before = crm().prepare('SELECT * FROM promises').all();
  const ledger = promises.ledger('personal');
  assert.equal(ledger.owed.length, 2);
  assert.equal(ledger.owed.find(p => p.quote === ask).is_request, 1);
  assert.equal(ledger.owed.find(p => p.quote === reply).quote_by, 'in');
  assert.equal(ledger.mine[0].quote_by, 'out');
  assert.equal(ledger.mine[0].review, undefined);
  assert.ok(ledger.owed.every(p => p.review.includes('Both sides')));
  const html = await ejs.renderFile(path.join(__dirname, '../views/crm/_waiting.ejs'), { list: ledger.owed, back: '/crm/personal', space: 'personal' });
  assert.match(html, /Requests you made/);
  assert.match(html, /You wrote/);
  assert.match(html, /Incoming message/);
  assert.doesNotMatch(html, /Sam will/);
  assert.deepEqual(crm().prepare('SELECT * FROM promises').all(), before);
  assert.deepEqual(promises.ledger('work').owed, []);
});

test('a chat question and a meeting request are weak evidence of a commitment from the other person', () => {
  const question = 'Do you have the ticket?';
  const s = chat('whatsapp', [[1, question], [0, 'Let me look.']]);
  const chatRow = { source_id: s.id, source_kind: s.kind, quote: question, quote_verified: 1,
    direction: 'owed_to_me', certainty: 'unsure', is_request: 0 };
  const request = { ...chatRow, is_request: 1 };
  const meeting = { ...chatRow, source_kind: 'meeting', quote: 'Are you comfortable checking with the supplier?' };
  const offer = { ...meeting, quote: 'I can check with the supplier.' };
  review.inspect('personal', [chatRow, request, meeting, offer]);
  assert.match(chatRow.review, /your request/);
  assert.equal(request.review, undefined);
  assert.match(meeting.review, /whether they agreed/);
  assert.equal(meeting.quote_by, null);
  assert.equal(offer.review, undefined);
});

test('the sorter receives the actual speaker instead of assuming every mixed conversation is incoming email', () => {
  const words = 'Please send the schedule.';
  const s = chat('whatsapp', [[1, words], [0, 'Which week?']]);
  atoms.applyAtoms(s.id, [{ kind: 'promise', statement: 'Douglas asked Sam for the schedule.', quote: words, confidence: 'high' }]);
  let sent;
  promises.enqueueClassify({ enqueue(spec) { sent = spec.payload; return { jobId: 'fake' }; } });
  assert.match(JSON.parse(sent.userPrompt).source, /whatsapp.*Douglas wrote/);
  const id = JSON.parse(sent.userPrompt).id;
  promises.applyClassified([id], [{ id, direction: 'owed_to_me', who: 'Sam', action: 'send the schedule', is_request: true }]);
  assert.equal(promises.get(id).is_request, 1);
});

test('earlier context cannot create a new obligation, and identical wording does not identify a speaker', () => {
  const quote = 'Please check the booking.';
  const s = chat('imessage', [[1, quote], [0, quote]]);
  assert.equal(review.quoteDirection(s, quote), null);
  atoms.applyAtoms(s.id, [item('Sam will send the old contract.', 'I will send the old contract.', 'owed_to_me', 'send the old contract')]);
  assert.equal(crm().prepare('SELECT COUNT(*) n FROM promises').get().n, 0);
  assert.match(crm().prepare('SELECT atomise_error FROM sources WHERE id=?').get(s.id).atomise_error, /new messages/);
});

test('an incoming promise attributed to Douglas flags the conflicting quote without flipping it or creating a task', async () => {
  const text = 'I will send the map.';
  const s = sources.admitSource({ kind: 'email', origin: 'gmail', externalId: 'x', space: 'personal', direction: 'in', text, occurredAt: now() }).source;
  atoms.applyAtoms(s.id, [item('Douglas will send Sam the map.', text, 'mine', 'send the map')]);
  const [p] = promises.ledger('personal').mine;
  assert.match(p.review, /speaker/);
  assert.equal(p.certainty, 'unsure');
  assert.equal(p.task_id, null);
  const { payload, refs } = digest.packet('personal', planner.epoch('2026-12-22', 450));
  assert.equal(payload.promises.you_owe[0].unavailable, true);
  assert.equal(refs.P1.blocked, true);
  assert.equal(promises.get(p.atom_id).direction, 'mine');
});
for (const kind of ['whatsapp','imessage']) test(kind+' only an unambiguous direct commitment can qualify for a chase', async ()=>{
  const text = 'I will send you the venue directions tomorrow.';
  const s = chat(kind,[[1,'Could you send the venue directions?'],[0,text]]);
  const d = crm();
  if (kind==='imessage') d.prepare("UPDATE imessage_messages SET participants='[{}]'").run();
  const read = (quote=text) => {
    atoms.applyAtoms(s.id,[item('Sam will send the venue directions.',quote,'owed_to_me','send the venue directions')]);
    return promises.ledger('personal').owed[0];
  };
  const table = kind+'_messages';
  for (const change of [
    () => d.exec('UPDATE '+table+' SET from_me=1'),
    () => d.prepare('UPDATE '+table+' SET body=?').run(text),
    () => d.prepare('UPDATE '+table+' SET body=? WHERE from_me=0').run(text+' Only if I have time.'),
    () => d.prepare('UPDATE '+table+' SET body=? WHERE from_me=0').run(text+' Subject to approval.'),
    () => d.exec(kind==='imessage' ? "UPDATE imessage_messages SET participants='[{},{}]'" : 'UPDATE whatsapp_chats SET is_group=1'),
  ]) {
    d.exec('SAVEPOINT change');
    change();
    assert.equal(read().certainty,'unsure');
    d.exec('ROLLBACK TO change; RELEASE change');
  }
  const p = read();
  assert.equal(p.certainty,'clear');
  assert.equal(p.task_id,null);
  d.prepare('UPDATE promises SET final_checked_at=? WHERE atom_id=?').run(now(),p.atom_id);
  await promises.run({t:promises.chaseAt(p)+1});
  assert.ok(promises.get(p.atom_id).task_id);
});
