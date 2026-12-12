'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-muse-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/crm/db');
const wa = require('../lib/crm/whatsapp');
const muse = require('../lib/crm/muse-whatsapp');
const atoms = require('../lib/crm/atoms');
const endpoint = '/api/crm/muse/whatsapp';

beforeEach(() => {
  db._reset();
  fs.rmSync(process.env.CRM_DB_PATH, { force: true });
});
after(() => {
  db._reset();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const t = db.now();
function seed(id, name, space = 'personal', self = false) {
  const m = { chat_id: id, chat_name: name, is_self: self, is_group: !self, sender_name: 'Jess',
    sender_phone: '353870000123', sent_at: t - 120, message_id: 'private-id', body: 'Meet on Saturday at noon' };
  wa.receive(m);
  wa.decide(id, { action: 'approve', space });
  wa.receive(m);
  wa.receive({ ...m, message_id: 'second', from_me: true, sender_name: '', body: 'Yes, see you then', sent_at: t - 60 });
  wa.settle(t + 600);
  return db.crm().prepare('SELECT source_id FROM whatsapp_messages WHERE chat_id=?').get(id).source_id;
}

test('settled texts, opaque chat lookup, literal filters, time boundaries and paging', () => {
  const key = muse.issueKey();
  const search = params => muse.search(params, key);
  seed('private@g.us', 'Weekend plans');
  wa.receive({ chat_id: 'private@g.us', is_group: true, body: 'still settling', message_id: 'new' });
  const chats = search({ view: 'chats', query: 'weekend' });
  assert.equal(chats.capture, 'possibly_stale');
  assert.equal(chats.results.length, 1);
  const chat = chats.results[0].chat;
  assert.match(chat, /^[a-f0-9]{24}$/);
  wa.heartbeat({ whatsapp: 'connected' });
  const first = search({ view: 'messages', chat, limit: 1 });
  assert.equal(first.capture, 'connected');
  assert.equal(first.results[0].from_me, true);
  assert.equal(first.next_offset, 1);
  const second = search({ view: 'messages', offset: first.next_offset });
  assert.equal(second.results[0].sender, 'Jess');
  assert.equal(second.next_offset, null);
  const range = search({ view: 'messages', since: second.results[0].at, until: first.results[0].at, query: 'SATURDAY' });
  assert.deepEqual(range.results, second.results);
  assert.doesNotMatch(JSON.stringify([first, second, chats]), /private|353870000123|still settling/);
  assert.deepEqual(search({ view: 'messages', query: '%' }).results, []);
  assert.deepEqual(search({ view: 'messages', chat: '0'.repeat(24) }).results, []);
});

test('each view rechecks both spaces, approval, source provenance and self chat', () => {
  const key = muse.issueKey();
  const source = seed('allowed', 'Allowed');
  seed('work', 'Work only', 'work');
  seed('self', 'My notes', 'personal', true);
  seed('old', 'Formerly Work', 'work');
  wa.decide('old', { action: 'approve', space: 'personal' });
  seed('ignored', 'Ignored');
  wa.decide('ignored', { action: 'ignore' });
  seed('waiting', 'Waiting');
  wa.decide('waiting', { action: 'waiting' });
  seed('moved', 'Moved');
  wa.decide('moved', { action: 'approve', space: 'work' });
  seed('earlier', 'Previous approval');
  db.crm().prepare("UPDATE whatsapp_chats SET decided_at=? WHERE chat_id='earlier'").run(t + 5);
  for (const { id } of db.crm().prepare('SELECT id FROM sources').all()) {
    atoms.applyAtoms(id, [{ statement: 'Agreed to meet on Saturday ' + id, quote: 'Meet on Saturday at noon', kind: 'fact' }]);
  }
  for (const view of ['chats', 'messages', 'knowledge']) {
    const results = muse.search({ view }, key).results;
    assert.equal(results.length, view === 'messages' ? 2 : 1);
    assert.ok(results.every(item => item.name === 'Allowed'));
  }
  for (const mutation of ["readable=0", "origin='gmail'", "kind='note'", "raw_ref='other'", "space='work'"]) {
    db.crm().exec('SAVEPOINT change');
    db.crm().prepare('UPDATE sources SET ' + mutation + ' WHERE id=?').run(source);
    for (const view of ['chats', 'messages', 'knowledge']) assert.deepEqual(muse.search({ view }, key).results, []);
    db.crm().exec('ROLLBACK TO change; RELEASE change');
  }
  wa.decide('allowed', { action: 'ignore' });
  for (const view of ['chats', 'messages', 'knowledge']) assert.deepEqual(muse.search({ view }, key).results, []);
});

test('knowledge requires active single-source evidence in the actual message body', () => {
  const key = muse.issueKey();
  const id = seed('one', 'Family');
  const other = seed('two', 'Other', 'work');
  db.crm().prepare("UPDATE sources SET text=text||' Earlier in this chat: Private context' WHERE id=?").run(id);
  atoms.applyAtoms(id, ['Saturday lunch', 'Merged detail', 'Old agreement', 'Earlier context', 'Unsupported statement'].map((statement, i) => ({
    statement, kind: 'fact', quote: i === 3 ? 'Private context' : i === 4 ? 'Unverified quote' : 'Meet on Saturday at noon',
  })));
  db.crm().prepare("INSERT INTO atom_sources(atom_id,source_id) SELECT id,? FROM atoms WHERE statement='Merged detail'").run(other);
  db.crm().prepare("UPDATE atoms SET status='superseded' WHERE statement='Old agreement'").run();
  const results = muse.search({ view: 'knowledge' }, key).results;
  assert.deepEqual(results.map(x => x.statement), ['Saturday lunch']);
  assert.equal(results[0].quote, 'Meet on Saturday at noon');
  assert.equal(results[0].text, undefined);
  db.crm().prepare("UPDATE whatsapp_messages SET body='Meet on Saturday at noon' WHERE chat_id='one' AND message_id='second'").run();
  assert.deepEqual(muse.search({ view: 'knowledge', until: new Date((t - 80) * 1000).toISOString() }, key).results, [],
    'a time filter cannot turn an ambiguous quote into proof of who said it');
});

test('connector header formats validate the same secret and failures only return safe codes', async t => {
  const app = express();
  app.use(express.json(), require('../routes/muse-whatsapp'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + endpoint;
  const request = headers => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ view: 'chats' }) });
  const key = muse.issueKey();
  seed('one', 'Family');
  const expected = muse.search({ view: 'chats' }, key);
  for (const headers of [{ authorization: 'bearer ' + key }, { authorization: 'Bearer Bearer ' + key },
    { authorization: key }, { 'X-API-Key': key }]) {
    const r = await request(headers);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), expected);
  }
  const wrong = key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A');
  for (const [headers, code] of [[{}, 'missing_key'], [{ authorization: key, 'X-API-Key': key }, 'multiple_credentials'],
    [{ authorization: 'Bearer ' + key.slice(0, -1) }, 'invalid_key_format'], [{ 'X-API-Key': wrong }, 'key_not_recognised']]) {
    const response = await request(headers);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate'), /^Bearer /);
    const data = await response.json();
    assert.equal(data.code, code);
    assert.doesNotMatch(JSON.stringify(data), /muse_wa_|Family/);
  }
  muse.revoke();
  assert.equal((await request({ 'X-API-Key': key })).status, 401);
});

test('owner-only key lifecycle and authenticated read-only JSON requests', async t => {
  const app = express();
  app.set('views', path.resolve(__dirname, '../views'));
  app.set('view engine', 'ejs');
  app.use(express.json());
  app.use((req, res, next) => {
    req.portfolioUser = 'douglas';
    req.session = { adminUser: req.get('test-owner') };
    next();
  });
  app.use(require('../routes/muse-whatsapp'));
  app.use(require('../routes/crm'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const manage = (action, owner = 'douglas', origin = base) => fetch(base + '/crm/whatsapp/muse/' + action, {
    method: 'POST', headers: { 'test-owner': owner, origin }, redirect: 'manual',
  });
  const api = (key, body = { view: 'chats' }) => fetch(base + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify(body),
  });
  assert.equal((await api('disabled')).status, 401);
  assert.equal((await manage('create', 'someone')).status, 302);
  assert.equal((await manage('create', 'douglas', 'https://other.invalid')).status, 403);
  assert.equal(muse.enabled(), false);
  const created = await manage('create');
  assert.equal(created.status, 200);
  assert.match(created.headers.get('cache-control'), /no-store/);
  const html = await created.text();
  const key = html.match(/muse_wa_[\w-]{43}/)[0];
  assert.ok(html.includes(endpoint));
  assert.equal((await manage('create')).status, 303);
  assert.ok(!db.setting('muse_whatsapp_key_hash').includes(key));
  const page = await fetch(base + '/crm/whatsapp', { headers: { 'test-owner': 'douglas' } });
  assert.equal(page.status, 200);
  const content = await page.text();
  assert.ok(!content.includes(key));
  assert.match(content, /Revoke Muse key/);
  assert.equal((await api('hermes-secret')).status, 401);
  assert.equal((await api(db.setting('muse_whatsapp_key_hash'))).status, 401);
  assert.equal((await fetch(base + endpoint + '?key=' + key, { method: 'POST' })).status, 401);
  assert.equal((await fetch(base + endpoint, { headers: { Authorization: 'Bearer ' + key } })).status, 404);
  assert.equal((await fetch(base + endpoint, { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: 'test' })).status, 415);
  for (const bad of [{ view: 'send' }, { view: 'messages', space: 'work' }, { view: 'messages', since: 'yesterday' },
    { view: 'messages', limit: 31 }, { view: 'knowledge', chat: 'raw@g.us' }, { view: 'messages', offset: -1 }]) {
    assert.equal((await api(key, bad)).status, 400);
  }
  seed('one', 'Family');
  const before = db.crm().prepare('SELECT total_changes() n').get().n;
  const response = await api(key, { view: 'messages' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.equal((await response.json()).results.length, 2);
  assert.equal(db.crm().prepare('SELECT total_changes() n').get().n, before);
  wa.setPaused(true);
  assert.equal((await api(key)).status, 503);
  wa.setPaused(false);
  assert.equal((await manage('revoke')).status, 303);
  assert.equal((await api(key)).status, 401);
  assert.equal(muse.enabled(), false);
});
