'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-mcp-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';

const db = require('../lib/crm/db');
const hubDb = require('../lib/db');
const mcpKeys = require('../lib/crm/mcp-keys');
const tasks = require('../lib/crm/tasks');
const sources = require('../lib/crm/sources');
const atoms = require('../lib/crm/atoms');
const promises = require('../lib/crm/promises');
const wa = require('../lib/crm/whatsapp');
const currentBrief = require('../lib/crm/current-brief');
const house = require('../lib/crm/house');
const mcpRouter = require('../routes/mcp');
const crmRouter = require('../routes/crm');
const { uuid } = require('../lib/id');

function resetDbs() {
  db._reset();
  fs.rmSync(process.env.CRM_DB_PATH, { force: true });
  hubDb.hub().prepare('DELETE FROM flights').run();
}

beforeEach(() => {
  resetDbs();
  mcpRouter._resetRateLimits();
});

after(() => {
  db._reset();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function startServer(t) {
  const app = express();
  app.set('trust proxy', 1);
  app.set('views', path.resolve(__dirname, '../views'));
  app.set('view engine', 'ejs');
  const globalJson = express.json({ limit: '10mb' });
  app.use((req, res, next) => {
    if (mcpRouter.isMcpPath(req.path)) return next();
    return globalJson(req, res, next);
  });
  app.use(mcpRouter.mcpJsonErrorHandler);
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    req.portfolioUser = 'douglas';
    req.session = { adminUser: req.get('test-owner') };
    next();
  });
  app.use(mcpRouter);
  app.use(crmRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

function seedWhatsapp(id, name, space = 'personal', self = false) {
  const now = db.now();
  const m = {
    chat_id: id,
    chat_name: name,
    is_self: self,
    is_group: !self,
    sender_name: 'Jess',
    sender_phone: '353870000123',
    sent_at: now - 120,
    message_id: 'msg-1',
    body: 'Meet on Saturday at noon for coffee',
  };
  wa.receive(m);
  wa.decide(id, { action: 'approve', space });
  wa.receive(m);
  wa.receive({ ...m, message_id: 'msg-2', from_me: true, sender_name: '', body: 'Sounds good, see you Saturday', sent_at: now - 60 });
  wa.settle(now + 600);
  return db.crm().prepare('SELECT source_id FROM whatsapp_messages WHERE chat_id = ?').get(id).source_id;
}

function seedPromise(space, action = 'Send project update', who = 'Sarah') {
  const src = sources.addNote({ space, text: `I will ${action} to ${who} by Friday.` });
  atoms.applyAtoms(src.id, [{ statement: `Douglas will ${action}`, quote: `I will ${action}`, kind: 'promise', confidence: 'high' }]);
  const atomId = db.crm().prepare('SELECT atom_id FROM atom_sources WHERE source_id = ? LIMIT 1').get(src.id).atom_id;
  promises.register(atomId, { direction: 'mine', who, action, due: null, certainty: 'clear' }, src, { verified: true, quote: `I will ${action}` });
  return { atomId, sourceId: src.id };
}

test('key lifecycle: create, hash, prefix, pause/resume, edit spaces/scopes, revoke', () => {
  const { key, record } = mcpKeys.createKey({ name: 'Meta Muse' });
  assert.match(key, /^hub_mcp_[\w-]{43}$/);
  assert.equal(key.length, 51);
  assert.equal(record.key_prefix, key.slice(0, 14) + '…');
  assert.deepEqual(record.spaces, ['personal', 'work']);
  assert.deepEqual(record.scopes, ['core', 'whatsapp', 'notes_projects', 'life']);
  assert.equal(record.paused, false);
  assert.equal(record.status, 'active');

  const rawRow = db.crm().prepare('SELECT * FROM mcp_keys WHERE id = ?').get(record.id);
  assert.ok(!rawRow.key_hash.includes(key));
  assert.equal(rawRow.key_hash.length, 64);

  const edited = mcpKeys.updateKey(record.id, {
    name: 'Meta Muse Personal',
    spaces: ['personal'],
    scopes: ['core', 'whatsapp', 'money'],
  });
  assert.equal(edited.name, 'Meta Muse Personal');
  assert.deepEqual(edited.spaces, ['personal']);
  assert.deepEqual(edited.scopes, ['core', 'whatsapp', 'money']);

  const paused = mcpKeys.updateKey(record.id, { paused: true });
  assert.equal(paused.paused, true);
  assert.equal(paused.status, 'paused');

  const resumed = mcpKeys.updateKey(record.id, { paused: false });
  assert.equal(resumed.paused, false);
  assert.equal(resumed.status, 'active');

  const revoked = mcpKeys.revokeKey(record.id);
  assert.ok(revoked.revoked_at);
  assert.equal(revoked.status, 'revoked');
  assert.throws(() => mcpKeys.updateKey(record.id, { name: 'Nope' }), /Revoked keys cannot be edited/);

  assert.equal(mcpKeys.listKeys().length, 1);
  assert.equal(mcpKeys.activeKeyCount(), 0);
});

test('auth edge cases: header variants, errors, pause switches, and revocation', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const { key, record } = mcpKeys.createKey({ name: 'Auth Test' });

  const post = (headers, body = { jsonrpc: '2.0', id: 1, method: 'ping' }) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  // Valid header variants including double Bearer
  for (const headers of [
    { Authorization: 'Bearer ' + key },
    { Authorization: 'bearer ' + key },
    { Authorization: 'Bearer Bearer ' + key },
    { Authorization: key },
    { 'X-API-Key': key },
  ]) {
    const res = await post(headers);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { jsonrpc: '2.0', id: 1, result: {} });
  }

  // 401 failure codes
  const wrongKey = key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A');
  const badCases = [
    [{}, 'missing_key'],
    [{ Authorization: 'Bearer ' + key, 'X-API-Key': key }, 'multiple_credentials'],
    [{ Authorization: 'Bearer not_a_valid_key' }, 'invalid_format'],
    [{ Authorization: 'Bearer ' + key.slice(0, -1) }, 'invalid_format'],
    [{ 'X-API-Key': wrongKey }, 'invalid_key'],
  ];
  for (const [headers, expectedCode] of badCases) {
    const res = await post(headers);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), 'Bearer realm="McLellan Hub MCP"');
    const data = await res.json();
    assert.equal(data.code, expectedCode);
    assert.doesNotMatch(JSON.stringify(data), /hub_mcp_/);
  }

  // Key pause -> 503
  mcpKeys.updateKey(record.id, { paused: true });
  const pausedRes = await post({ Authorization: 'Bearer ' + key });
  assert.equal(pausedRes.status, 503);
  assert.equal((await pausedRes.json()).code, 'key_paused');
  mcpKeys.updateKey(record.id, { paused: false });

  // Global pause -> 503 for valid key, still 401 for invalid key
  mcpKeys.setPaused(true);
  const globalRes = await post({ Authorization: 'Bearer ' + key });
  assert.equal(globalRes.status, 503);
  assert.equal((await globalRes.json()).code, 'mcp_paused');
  assert.equal((await post({ Authorization: 'Bearer ' + wrongKey })).status, 401);
  mcpKeys.setPaused(false);

  // Revoked key -> 401 key_revoked
  mcpKeys.revokeKey(record.id);
  const revRes = await post({ Authorization: 'Bearer ' + key });
  assert.equal(revRes.status, 401);
  assert.equal((await revRes.json()).code, 'key_revoked');
});

test('MCP Streamable HTTP lifecycle: initialize, notifications, ping, tools/list, tools/call, batch, GET 405, DELETE 204, invalid JSON -32700', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const { key } = mcpKeys.createKey({ name: 'Lifecycle Client' });
  const auth = { Authorization: 'Bearer ' + key };

  // GET -> 405 with Allow: POST, DELETE, OPTIONS
  const getRes = await fetch(url, { method: 'GET', headers: auth });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('allow'), 'POST, DELETE, OPTIONS');

  // DELETE -> 204
  const delRes = await fetch(url, { method: 'DELETE', headers: auth });
  assert.equal(delRes.status, 204);

  // Malformed JSON -> HTTP 400 + JSON-RPC -32700
  const badJsonRes = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: '{"jsonrpc":"2.0", broken',
  });
  assert.equal(badJsonRes.status, 400);
  const badJson = await badJsonRes.json();
  assert.equal(badJson.error.code, -32700);
  assert.equal(badJsonRes.headers.get('mcp-protocol-version'), '2025-03-26');

  // initialize negotiates protocolVersion and echoes MCP-Protocol-Version
  const initRes = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', clientInfo: { name: 'test', version: '1.0' } },
    }),
  });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.headers.get('mcp-protocol-version'), '2025-11-25');
  assert.match(initRes.headers.get('cache-control'), /no-store/);
  const initData = await initRes.json();
  assert.equal(initData.result.protocolVersion, '2025-11-25');
  assert.deepEqual(initData.result.capabilities, { tools: { listChanged: false } });
  assert.equal(initData.result.serverInfo.name, 'mclellan-hub');
  assert.ok(initData.result.instructions.length > 20);

  // notifications/initialized -> 202 empty body
  const notifRes = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25', ...auth },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notifRes.status, 202);
  assert.equal(await notifRes.text(), '');

  // Legacy batch (2025-03-26) with notification + ping + tools/list
  const batchRes = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-03-26', ...auth },
    body: JSON.stringify([
      { jsonrpc: '2.0', method: 'notifications/cancelled' },
      { jsonrpc: '2.0', id: 'p1', method: 'ping' },
      { jsonrpc: '2.0', id: 'l1', method: 'tools/list' },
    ]),
  });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.headers.get('mcp-protocol-version'), '2025-03-26');
  const batchData = await batchRes.json();
  assert.equal(batchData.length, 2);
  assert.deepEqual(batchData[0], { jsonrpc: '2.0', id: 'p1', result: {} });
  const toolNames = batchData[1].result.tools.map(x => x.name);
  assert.ok(toolNames.includes('hub_today'));
  assert.ok(toolNames.includes('hub_whatsapp_search'));
  assert.ok(toolNames.includes('hub_boox_summary'));
  assert.ok(toolNames.includes('hub_house_dashboard'));
  assert.ok(!toolNames.includes('hub_money_summary'), 'money scope must be off by default');
  assert.ok(!toolNames.includes('hub_task_create'), 'write scope must be off by default');

  // Unknown method -> -32601
  const unkRes = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'resources/list' }),
  });
  assert.equal(unkRes.status, 200);
  assert.equal((await unkRes.json()).error.code, -32601);
});

test('scope filtering, space isolation, and cross-space IDOR protection', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';

  const workTask = tasks.create('work', { title: 'Confidential board deck', notes: 'Work only' }, 'hub');
  const personalTask = tasks.create('personal', { title: 'Book dentist', notes: 'Personal only' }, 'hub');
  const workPersonId = uuid();
  db.crm().prepare('INSERT INTO people (id, space, name) VALUES (?, ?, ?)').run(workPersonId, 'work', 'Work Colleague');
  const workProjectId = uuid();
  db.crm().prepare('INSERT INTO projects (id, space, name, name_norm) VALUES (?, ?, ?, ?)').run(workProjectId, 'work', 'Hospital Rollout', 'hospital rollout');
  currentBrief.save('personal', { priorities: 'Focus on family', mine: 'Mortgage decision' });
  hubDb.hub().prepare(`
    INSERT INTO flights (id, user, flight_number, airline, direction, flight_date, status)
    VALUES (?, 'douglas', 'FR808', 'Ryanair', 'DUB-EDI', '2026-12-20', 'completed')
  `).run(uuid());
  const prop = house.saveProperty({ title: '12 Oak Lane', address: '12 Oak Lane, Dublin', stage: 'shortlist', asking: 550000 });

  const call = async (apiKey, method, params = {}) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  };

  // Personal-only, default read-only scopes
  const { key: personalKey } = mcpKeys.createKey({
    name: 'Personal Only',
    spaces: ['personal'],
    scopes: ['core', 'notes_projects', 'life'],
  });

  const listed = await call(personalKey, 'tools/list');
  const names = listed.tools.map(x => x.name);
  assert.ok(!names.includes('hub_boox_summary'), 'Work-only BOOX tool must not be listed for Personal-only key');
  assert.ok(!names.includes('hub_whatsapp_search'), 'whatsapp scope not granted');
  assert.ok(!names.includes('hub_money_summary'), 'money scope not granted');
  assert.ok(!names.includes('hub_task_create'), 'write scope not granted');
  assert.ok(names.includes('hub_house_dashboard'));
  assert.ok(names.includes('hub_flights_list'));

  // Space enum on multi-space tools must be restricted strictly to ['personal']
  const tasksListSchema = listed.tools.find(x => x.name === 'hub_tasks_list').inputSchema;
  assert.deepEqual(tasksListSchema.properties.space.enum, ['personal']);

  // Can read Personal task, brief, flights, house
  const okTask = await call(personalKey, 'tools/call', { name: 'hub_task_get', arguments: { space: 'personal', id: personalTask.id } });
  assert.equal(okTask.isError, false);
  assert.equal(okTask.structuredContent.title, 'Book dentist');

  const okBrief = await call(personalKey, 'tools/call', { name: 'hub_brief_get', arguments: { space: 'personal' } });
  assert.equal(okBrief.isError, false);
  assert.equal(okBrief.structuredContent.priorities, 'Focus on family');

  const okFlights = await call(personalKey, 'tools/call', { name: 'hub_flights_list', arguments: { limit: 5 } });
  assert.equal(okFlights.isError, false);
  assert.equal(okFlights.structuredContent.flights[0].flight_number, 'FR808');

  const okHouse = await call(personalKey, 'tools/call', { name: 'hub_house_property', arguments: { id: prop.id } });
  assert.equal(okHouse.isError, false);
  assert.equal(okHouse.structuredContent.property.title, '12 Oak Lane');

  const okHouseDash = await call(personalKey, 'tools/call', { name: 'hub_house_dashboard', arguments: {} });
  assert.equal(okHouseDash.isError, false);
  assert.equal(okHouseDash.structuredContent.counts.properties, 1);

  // Exercise remaining core & notes_projects read tools on Personal
  for (const [toolName, args] of [
    ['hub_today', { space: 'personal' }],
    ['hub_search', { space: 'personal', query: 'dentist', limit: 5 }],
    ['hub_calendar', { space: 'personal', range: 'soon' }],
    ['hub_tasks_list', { space: 'personal', status: 'needsAction', limit: 10 }],
    ['hub_promises_list', { space: 'personal', limit: 10 }],
    ['hub_people_list', { space: 'personal', limit: 10 }],
    ['hub_upcoming_dates', { space: 'personal' }],
    ['hub_keep_in_touch', { space: 'personal' }],
    ['hub_projects_list', { space: 'personal' }],
    ['hub_reports_list', { space: 'personal', limit: 5 }],
  ]) {
    const r = await call(personalKey, 'tools/call', { name: toolName, arguments: args });
    assert.equal(r.isError, false, `${toolName} should succeed: ${r.content?.[0]?.text}`);
  }

  // Cross-space IDOR attempts must fail cleanly!
  const idorWorkTask = await call(personalKey, 'tools/call', { name: 'hub_task_get', arguments: { space: 'personal', id: workTask.id } });
  assert.equal(idorWorkTask.isError, true);
  assert.doesNotMatch(idorWorkTask.content[0].text, /Confidential board deck/);

  const workSpaceReq = await call(personalKey, 'tools/call', { name: 'hub_tasks_list', arguments: { space: 'work' } });
  assert.equal(workSpaceReq.isError, true);
  assert.match(workSpaceReq.content[0].text, /forbidden_space/);

  const booxReq = await call(personalKey, 'tools/call', { name: 'hub_boox_summary', arguments: {} });
  assert.equal(booxReq.isError, true);
  assert.match(booxReq.content[0].text, /forbidden_space/);

  const idorPerson = await call(personalKey, 'tools/call', { name: 'hub_person_get', arguments: { space: 'personal', id: workPersonId } });
  assert.equal(idorPerson.isError, true);

  const idorProject = await call(personalKey, 'tools/call', { name: 'hub_project_get', arguments: { space: 'personal', id: workProjectId } });
  assert.equal(idorProject.isError, true);

  // Read-only key cannot call write tools or money tool
  const writeAttempt = await call(personalKey, 'tools/call', { name: 'hub_task_create', arguments: { space: 'personal', title: 'Blocked' } });
  assert.equal(writeAttempt.isError, true);
  assert.match(writeAttempt.content[0].text, /forbidden_scope/);

  const moneyAttempt = await call(personalKey, 'tools/call', { name: 'hub_money_summary', arguments: {} });
  assert.equal(moneyAttempt.isError, true);
  assert.match(moneyAttempt.content[0].text, /forbidden_scope/);

  // Money opt-in works for Personal key with money scope
  const { key: moneyKey } = mcpKeys.createKey({ name: 'Money Opt-In', spaces: ['personal'], scopes: ['money'] });
  const moneyOk = await call(moneyKey, 'tools/call', { name: 'hub_money_summary', arguments: {} });
  assert.equal(moneyOk.isError, false);
  assert.equal(moneyOk.structuredContent.space, 'personal');

  // Work-only key cannot access Personal-only money/house/whatsapp, CAN access hub_boox_summary
  const { key: workOnlyKey } = mcpKeys.createKey({
    name: 'Work Only',
    spaces: ['work'],
    scopes: ['core', 'whatsapp', 'notes_projects', 'life', 'money'],
  });
  const workToolNames = (await call(workOnlyKey, 'tools/list')).tools.map(x => x.name);
  assert.ok(workToolNames.includes('hub_boox_summary'));
  assert.ok(!workToolNames.includes('hub_whatsapp_search'));
  assert.ok(!workToolNames.includes('hub_house_dashboard'));
  assert.ok(!workToolNames.includes('hub_money_summary'));

  const booxOk = await call(workOnlyKey, 'tools/call', { name: 'hub_boox_summary', arguments: {} });
  assert.equal(booxOk.isError, false);
  assert.equal(booxOk.structuredContent.space, 'work');
});

test('hub_whatsapp_search respects approved Personal chats and WhatsApp pause switch', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';

  seedWhatsapp('family@g.us', 'Family Chat', 'personal', false);
  seedWhatsapp('work@g.us', 'Work Chat', 'work', false);
  seedWhatsapp('self@s.whatsapp.net', 'My Self Notes', 'personal', true);

  const { key } = mcpKeys.createKey({ name: 'WA Client', spaces: ['personal'], scopes: ['whatsapp'] });
  const callWa = async args => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hub_whatsapp_search', arguments: args } }),
    });
    return (await res.json()).result;
  };

  const chatsRes = await callWa({ view: 'chats' });
  assert.equal(chatsRes.isError, false);
  assert.equal(chatsRes.structuredContent.results.length, 1);
  assert.equal(chatsRes.structuredContent.results[0].name, 'Family Chat');
  const opaqueChat = chatsRes.structuredContent.results[0].chat;
  assert.match(opaqueChat, /^[a-f0-9]{24}$/);

  const msgsRes = await callWa({ view: 'messages', chat_id: opaqueChat, query: 'coffee' });
  assert.equal(msgsRes.isError, false);
  assert.equal(msgsRes.structuredContent.results.length, 1);
  assert.match(msgsRes.structuredContent.results[0].text, /Saturday at noon/);

  // Pausing WhatsApp blocks hub_whatsapp_search immediately
  wa.setPaused(true);
  const pausedRes = await callWa({ view: 'chats' });
  assert.equal(pausedRes.isError, true);
  assert.match(pausedRes.content[0].text, /whatsapp_paused/);
  wa.setPaused(false);
});

test('safe write tools with write scope + cross-space write protection + audit log redaction', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';

  const workTask = tasks.create('work', { title: 'Protected Work Task' }, 'hub');
  const personalPromise = seedPromise('personal', 'send plumber invoice', 'John');
  const workPromise = seedPromise('work', 'send Q4 forecast', 'CFO');

  const { key, record } = mcpKeys.createKey({
    name: 'Personal Writer',
    spaces: ['personal'],
    scopes: ['core', 'write'],
  });

  const callTool = async (name, args) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return (await res.json()).result;
  };

  // hub_task_create
  const secretMarker = 'SUPER_PRIVATE_ARG_998877';
  const created = await callTool('hub_task_create', {
    space: 'personal',
    title: 'Buy milk',
    due_date: '2027-01-10',
    notes: secretMarker,
    minutes: 15,
  });
  assert.equal(created.isError, false);
  const newTaskId = created.structuredContent.task.id;
  assert.equal(created.structuredContent.task.title, 'Buy milk');
  assert.equal(created.structuredContent.task.minutes, 15);

  // hub_task_update
  const updated = await callTool('hub_task_update', {
    space: 'personal',
    id: newTaskId,
    status: 'completed',
    title: 'Buy oat milk',
  });
  assert.equal(updated.isError, false);
  assert.equal(updated.structuredContent.task.status, 'completed');
  assert.equal(updated.structuredContent.task.title, 'Buy oat milk');

  // Cannot delete via hub_task_update (non-destructive)
  const delAttempt = await callTool('hub_task_update', { space: 'personal', id: newTaskId, status: 'deleted' });
  assert.equal(delAttempt.isError, true);

  // Cannot update a Work task using Personal-only key
  const crossUpdate = await callTool('hub_task_update', { space: 'personal', id: workTask.id, title: 'Hijacked' });
  assert.equal(crossUpdate.isError, true);
  assert.equal(tasks.get(workTask.id).title, 'Protected Work Task');

  // hub_note_add
  const noteRes = await callTool('hub_note_add', {
    space: 'personal',
    title: 'Plumber visit',
    text: 'Boiler serviced and pressure checked.',
  });
  assert.equal(noteRes.isError, false);
  assert.equal(noteRes.structuredContent.source.space, 'personal');
  assert.equal(noteRes.structuredContent.source.title, 'Plumber visit');

  // hub_promise_decide: keep (with pending evidence) then done on Personal, rejected on Work
  const pendingEvSrc = sources.addNote({ space: 'personal', text: 'Invoice draft prepared for John.' });
  db.crm().prepare("UPDATE promises SET looks_done_source_id = ?, looks_done_quote = 'Invoice draft prepared' WHERE atom_id = ?")
    .run(pendingEvSrc.id, personalPromise.atomId);
  const keepRes = await callTool('hub_promise_decide', { space: 'personal', id: personalPromise.atomId, action: 'keep' });
  assert.equal(keepRes.isError, false);
  assert.equal(keepRes.structuredContent.promise.state, 'open');

  const doneRes = await callTool('hub_promise_decide', { space: 'personal', id: personalPromise.atomId, action: 'done' });
  assert.equal(doneRes.isError, false);
  assert.equal(doneRes.structuredContent.promise.state, 'kept');

  const crossPromise = await callTool('hub_promise_decide', { space: 'personal', id: workPromise.atomId, action: 'done' });
  assert.equal(crossPromise.isError, true);
  assert.equal(promises.get(workPromise.atomId).state, 'open');

  // Verify usage counters and audit log contain zero secrets or raw arguments
  const updatedKey = mcpKeys.getKey(record.id);
  assert.equal(updatedKey.call_count, 8);
  assert.ok(updatedKey.last_used_at);

  const audit = mcpKeys.recentAudit(20);
  assert.equal(audit.length, 8);
  const serializedAudit = JSON.stringify(audit);
  assert.doesNotMatch(serializedAudit, new RegExp(key));
  assert.doesNotMatch(serializedAudit, new RegExp(secretMarker));
  assert.doesNotMatch(serializedAudit, /Buy oat milk|Boiler serviced/);
});

test('CRM settings UI (/crm/mcp): auth, CSRF, one-time key display with setup snippets, pause/edit/revoke', async t => {
  const base = await startServer(t);

  // Unauthenticated redirects to login
  const unauth = await fetch(base + '/crm/mcp', { redirect: 'manual' });
  assert.equal(unauth.status, 302);

  // Cross-origin POST rejected with 403
  const csrf = await fetch(base + '/crm/mcp/keys', {
    method: 'POST',
    headers: { 'test-owner': 'douglas', origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'name=Bad&spaces=personal&scopes=core',
    redirect: 'manual',
  });
  assert.equal(csrf.status, 403);

  // Owner creates key -> one-time page with Cache-Control: private, no-store and Meta Muse / Grok / T3 snippets
  const createRes = await fetch(base + '/crm/mcp/keys', {
    method: 'POST',
    headers: { 'test-owner': 'douglas', origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'name=GrokBot&spaces=personal&spaces=work&scopes=core&scopes=life',
  });
  assert.equal(createRes.status, 200);
  assert.match(createRes.headers.get('cache-control'), /no-store/);
  const keyHtml = await createRes.text();
  const match = keyHtml.match(/hub_mcp_[\w-]{43}/);
  assert.ok(match, 'plaintext key shown once');
  const createdKey = match[0];
  assert.match(keyHtml, /Meta Muse/);
  assert.match(keyHtml, /grok\.com\/connectors/);
  assert.match(keyHtml, /\/api\/mcp/);

  // GET /crm/mcp never exposes plaintext key, shows prefix and actions
  const listRes = await fetch(base + '/crm/mcp', { headers: { 'test-owner': 'douglas' } });
  assert.equal(listRes.status, 200);
  const listHtml = await listRes.text();
  assert.ok(!listHtml.includes(createdKey), 'plaintext key must never reappear');
  assert.ok(listHtml.includes(createdKey.slice(0, 14) + '…'));
  assert.match(listHtml, /GrokBot/);

  // GET /crm/settings includes link to /crm/mcp
  const settingsRes = await fetch(base + '/crm/settings', { headers: { 'test-owner': 'douglas' } });
  assert.equal(settingsRes.status, 200);
  assert.match(await settingsRes.text(), /\/crm\/mcp/);

  // Global pause via UI
  const pauseRes = await fetch(base + '/crm/mcp/pause', {
    method: 'POST',
    headers: { 'test-owner': 'douglas', origin: base },
    redirect: 'manual',
  });
  assert.equal(pauseRes.status, 303);
  assert.equal(mcpKeys.isPaused(), true);

  // Resume via UI
  const resumeRes = await fetch(base + '/crm/mcp/resume', {
    method: 'POST',
    headers: { 'test-owner': 'douglas', origin: base },
    redirect: 'manual',
  });
  assert.equal(resumeRes.status, 303);
  assert.equal(mcpKeys.isPaused(), false);

  // Revoke key via UI
  const keyId = mcpKeys.listKeys()[0].id;
  const revRes = await fetch(`${base}/crm/mcp/keys/${keyId}/revoke`, {
    method: 'POST',
    headers: { 'test-owner': 'douglas', origin: base },
    redirect: 'manual',
  });
  assert.equal(revRes.status, 303);
  assert.equal(mcpKeys.getKey(keyId).status, 'revoked');
});


// ── Security & MCP compliance regression tests (H1-H6, M1-M9, L1-L5) ───────

async function rpcCall(url, apiKey, method, params = {}, extraHeaders = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey, ...extraHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, headers: res.headers, json, text };
}

test('H1: generic MCP tools exclude WhatsApp/self-chat, unauthorized BOOX, and cross-space moved chats', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const now = db.now();
  const planner = require('../lib/crm/planner');
  const today = planner.dublinDate();
  const soonDate = planner.addDays(today, 3);

  // Seed approved Personal WhatsApp chat + fact + promise + date from WhatsApp
  const waSrcId = seedWhatsapp('family-h1@g.us', 'Family Chat', 'personal', false);
  atoms.applyAtoms(waSrcId, [
    { statement: 'SecretWhatsAppToken family picnic planned', quote: 'Meet on Saturday at noon for coffee', kind: 'fact', confidence: 'high' },
    { statement: 'SecretWhatsAppDate renewal', quote: 'Meet on Saturday at noon for coffee', kind: 'date', confidence: 'high', valid_from: soonDate },
    { statement: 'Douglas will bring SecretWhatsAppCake', quote: 'Sounds good, see you Saturday', kind: 'promise', confidence: 'high' },
  ]);
  const waPromiseAtom = db.crm().prepare("SELECT id FROM atoms WHERE statement LIKE '%SecretWhatsAppCake%'").get();
  const waSrc = db.crm().prepare('SELECT * FROM sources WHERE id = ?').get(waSrcId);
  promises.register(waPromiseAtom.id, { direction: 'mine', who: 'Jess', action: 'bring SecretWhatsAppCake', due: null, certainty: 'clear' }, waSrc, { verified: true, quote: 'Sounds good, see you Saturday' });

  // Seed WhatsApp self-chat note
  const selfSrcId = seedWhatsapp('self-h1@s.whatsapp.net', 'My Self Notes', 'personal', true);
  db.crm().prepare("UPDATE sources SET text = 'SecretSelfChatToken private reminder', title = 'SecretSelfChatToken' WHERE id = ?").run(selfSrcId);
  sources.indexSource(selfSrcId);

  // Seed normal non-WhatsApp Personal note so search still returns permitted data
  const normalSrc = sources.addNote({ space: 'personal', text: 'PermittedNoteToken garden fence quote received' });
  atoms.applyAtoms(normalSrc.id, [
    { statement: 'PermittedNoteToken fence costs 500 euro', quote: 'PermittedNoteToken garden fence quote received', kind: 'fact', confidence: 'high' },
  ]);

  // Seed Work BOOX source + fact
  const booxSrc = sources.admitSource({
    space: 'work', kind: 'note', origin: 'boox', externalId: 'boox-h1-1',
    title: 'BOOX Work Daily', occurredAt: now - 300, text: 'SecretBooxToken hospital architecture notes', isHistory: false,
  }).source;
  atoms.applyAtoms(booxSrc.id, [
    { statement: 'SecretBooxToken architecture approved', quote: 'SecretBooxToken hospital architecture notes', kind: 'fact', confidence: 'high' },
  ]);

  // Personal key WITH core + whatsapp: generic tools must STILL exclude WhatsApp & self-chat
  const { key: personalCoreWaKey } = mcpKeys.createKey({
    name: 'Personal Core+WA',
    spaces: ['personal'],
    scopes: ['core', 'whatsapp'],
  });

  const waSearchRes = await rpcCall(url, personalCoreWaKey, 'tools/call', {
    name: 'hub_search', arguments: { space: 'personal', query: 'SecretWhatsAppToken' },
  });
  assert.equal(waSearchRes.json.result.isError, false);
  assert.equal(waSearchRes.json.result.structuredContent.facts.length, 0);
  assert.equal(waSearchRes.json.result.structuredContent.sources.length, 0);

  const coffeeSearchRes = await rpcCall(url, personalCoreWaKey, 'tools/call', {
    name: 'hub_search', arguments: { space: 'personal', query: 'coffee' },
  });
  assert.equal(coffeeSearchRes.json.result.structuredContent.sources.length, 0);

  const selfSearchRes = await rpcCall(url, personalCoreWaKey, 'tools/call', {
    name: 'hub_search', arguments: { space: 'personal', query: 'SecretSelfChatToken' },
  });
  assert.equal(selfSearchRes.json.result.structuredContent.sources.length, 0);

  // Permitted note IS returned
  const okSearchRes = await rpcCall(url, personalCoreWaKey, 'tools/call', {
    name: 'hub_search', arguments: { space: 'personal', query: 'PermittedNoteToken' },
  });
  assert.equal(okSearchRes.json.result.structuredContent.sources.length, 1);
  assert.equal(okSearchRes.json.result.structuredContent.facts.length, 1);

  // Promises, upcoming dates, and today exclude WhatsApp-derived items
  const promRes = await rpcCall(url, personalCoreWaKey, 'tools/call', {
    name: 'hub_promises_list', arguments: { space: 'personal' },
  });
  assert.doesNotMatch(JSON.stringify(promRes.json.result.structuredContent), /SecretWhatsAppCake/);

  const datesRes = await rpcCall(url, personalCoreWaKey, 'tools/call', {
    name: 'hub_upcoming_dates', arguments: { space: 'personal', days: 14 },
  });
  assert.doesNotMatch(JSON.stringify(datesRes.json.result.structuredContent), /SecretWhatsAppDate/);

  const todayRes = await rpcCall(url, personalCoreWaKey, 'tools/call', {
    name: 'hub_today', arguments: { space: 'personal' },
  });
  assert.doesNotMatch(JSON.stringify(todayRes.json.result.structuredContent), /SecretWhatsAppToken|SecretWhatsAppCake|SecretSelfChatToken/);

  // Work core-only key (NO notes_projects) must NOT see BOOX sources or facts
  const { key: workCoreOnlyKey } = mcpKeys.createKey({
    name: 'Work Core Only',
    spaces: ['work'],
    scopes: ['core'],
  });
  const booxBlocked = await rpcCall(url, workCoreOnlyKey, 'tools/call', {
    name: 'hub_search', arguments: { space: 'work', query: 'SecretBooxToken' },
  });
  assert.equal(booxBlocked.json.result.structuredContent.sources.length, 0);
  assert.equal(booxBlocked.json.result.structuredContent.facts.length, 0);

  // Work key WITH core + notes_projects CAN see Work BOOX sources & facts
  const { key: workFullKey } = mcpKeys.createKey({
    name: 'Work Full',
    spaces: ['work'],
    scopes: ['core', 'notes_projects'],
  });
  const booxAllowed = await rpcCall(url, workFullKey, 'tools/call', {
    name: 'hub_search', arguments: { space: 'work', query: 'SecretBooxToken' },
  });
  assert.equal(booxAllowed.json.result.structuredContent.sources.length, 1);
  assert.equal(booxAllowed.json.result.structuredContent.facts.length, 1);
});

test('H2: cross-space linked meeting omitted on task & Busy blocks strip event_id and cross-space metadata', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const planner = require('../lib/crm/planner');
  const taskMeetings = require('../lib/crm/task-meetings');
  const today = planner.dublinDate();
  const startAt = planner.epoch(today) + 10 * 3600;
  const endAt = startAt + 3600;
  const workEventId = 'evt-work-secret-999';

  db.crm().prepare(`
    INSERT INTO calendar_events (id, calendar_id, space, title, start_at, end_at, all_day, busy, solo, link, seen_at)
    VALUES (?, 'work-cal', 'work', 'Secret Executive Layoff Review', ?, ?, 0, 1, 0, '', ?)
  `).run(workEventId, startAt, endAt, db.now());

  const personalTask = tasks.create('personal', { title: 'Prepare follow-up notes' }, 'hub');
  taskMeetings.link(personalTask.id, workEventId, startAt - 7200);

  const { key: personalOnlyKey } = mcpKeys.createKey({
    name: 'Personal Only H2',
    spaces: ['personal'],
    scopes: ['core'],
  });
  const { key: bothSpacesKey } = mcpKeys.createKey({
    name: 'Both Spaces H2',
    spaces: ['personal', 'work'],
    scopes: ['core'],
  });

  // Personal-only key must NOT see the Work meeting title or event_id on the Personal task
  const taskGetRes = await rpcCall(url, personalOnlyKey, 'tools/call', {
    name: 'hub_task_get', arguments: { space: 'personal', id: personalTask.id },
  });
  assert.equal(taskGetRes.json.result.isError, false);
  assert.equal(taskGetRes.json.result.structuredContent.meeting, null);
  assert.doesNotMatch(JSON.stringify(taskGetRes.json.result.structuredContent), /Secret Executive Layoff Review|evt-work-secret-999/);

  const tasksListRes = await rpcCall(url, personalOnlyKey, 'tools/call', {
    name: 'hub_tasks_list', arguments: { space: 'personal' },
  });
  assert.equal(tasksListRes.json.result.structuredContent.tasks[0].meeting, null);

  // Key with BOTH spaces CAN see the linked meeting
  const bothTaskRes = await rpcCall(url, bothSpacesKey, 'tools/call', {
    name: 'hub_task_get', arguments: { space: 'personal', id: personalTask.id },
  });
  assert.equal(bothTaskRes.json.result.structuredContent.meeting.title, 'Secret Executive Layoff Review');
  assert.equal(bothTaskRes.json.result.structuredContent.meeting.event_id, workEventId);

  // hub_calendar on Personal must show Work event only as opaque Busy with NO id / event_id / space / title
  const calRes = await rpcCall(url, personalOnlyKey, 'tools/call', {
    name: 'hub_calendar', arguments: { space: 'personal', range: 'day', date: today },
  });
  const busyItems = calRes.json.result.structuredContent.days[0].items.filter(i => i.type === 'busy');
  assert.equal(busyItems.length, 1);
  assert.equal(busyItems[0].title, 'Busy');
  assert.equal(busyItems[0].id, undefined);
  assert.equal(busyItems[0].event_id, undefined);
  assert.equal(busyItems[0].space, undefined);
  assert.doesNotMatch(JSON.stringify(busyItems[0]), /evt-work-secret-999|Secret Executive|work/i);
});

test('H3: Work-only keys cannot list or invoke hub_flights_list; Personal keys audit space=personal', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';

  hubDb.hub().prepare(`
    INSERT INTO flights (id, user, flight_number, airline, direction, flight_date, status)
    VALUES (?, 'douglas', 'EI101', 'Aer Lingus', 'DUB-LHR', '2027-02-14', 'scheduled')
  `).run(uuid());

  const { key: workKey } = mcpKeys.createKey({ name: 'Work Life H3', spaces: ['work'], scopes: ['life'] });
  const listRes = await rpcCall(url, workKey, 'tools/list');
  assert.ok(!listRes.json.result.tools.some(x => x.name === 'hub_flights_list'));

  const callWork = await rpcCall(url, workKey, 'tools/call', { name: 'hub_flights_list', arguments: {} });
  assert.equal(callWork.json.result.isError, true);
  assert.match(callWork.json.result.content[0].text, /forbidden_space/);

  const { key: personalKey } = mcpKeys.createKey({ name: 'Personal Life H3', spaces: ['personal'], scopes: ['life'] });
  const callPersonal = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_flights_list', arguments: {} });
  assert.equal(callPersonal.json.result.isError, false);
  assert.equal(callPersonal.json.result.structuredContent.space, 'personal');
  assert.equal(callPersonal.json.result.structuredContent.flights[0].flight_number, 'EI101');

  const latestAudit = mcpKeys.recentAudit(1)[0];
  assert.equal(latestAudit.tool_name, 'hub_flights_list');
  assert.equal(latestAudit.space, 'personal');
  assert.equal(latestAudit.ok, true);
});

test('H4: unchecked checkbox groups on /crm/mcp create & update fail cleanly without silent defaults/preservation', async t => {
  const base = await startServer(t);

  // Create with NO spaces -> rejected, zero keys created
  const createNoSpaces = await fetch(base + '/crm/mcp/keys', {
    method: 'POST',
    headers: { 'test-owner': 'douglas', origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'name=NoSpacesKey&scopes=core',
    redirect: 'manual',
  });
  assert.equal(createNoSpaces.status, 303);
  assert.equal(mcpKeys.listKeys().length, 0);

  // Create with NO scopes -> rejected, zero keys created
  const createNoScopes = await fetch(base + '/crm/mcp/keys', {
    method: 'POST',
    headers: { 'test-owner': 'douglas', origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'name=NoScopesKey&spaces=personal',
    redirect: 'manual',
  });
  assert.equal(createNoScopes.status, 303);
  assert.equal(mcpKeys.listKeys().length, 0);

  // Create valid key, then attempt update with cleared spaces or cleared scopes -> rejected, original grants unchanged
  const { record } = mcpKeys.createKey({ name: 'EditTarget', spaces: ['personal'], scopes: ['core'] });
  const updNoScopes = await fetch(`${base}/crm/mcp/keys/${record.id}/update`, {
    method: 'POST',
    headers: { 'test-owner': 'douglas', origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'name=RenamedOnly&spaces=personal',
    redirect: 'manual',
  });
  assert.equal(updNoScopes.status, 303);
  assert.equal(mcpKeys.getKey(record.id).name, 'EditTarget');

  const updNoSpaces = await fetch(`${base}/crm/mcp/keys/${record.id}/update`, {
    method: 'POST',
    headers: { 'test-owner': 'douglas', origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'name=RenamedOnly2&scopes=core',
    redirect: 'manual',
  });
  assert.equal(updNoSpaces.status, 303);
  assert.equal(mcpKeys.getKey(record.id).name, 'EditTarget');

  // Partial-update pause/resume routes still work cleanly
  const pauseRes = await fetch(`${base}/crm/mcp/keys/${record.id}/pause`, {
    method: 'POST',
    headers: { 'test-owner': 'douglas', origin: base },
    redirect: 'manual',
  });
  assert.equal(pauseRes.status, 303);
  assert.equal(mcpKeys.getKey(record.id).paused, true);
});

test('H5: core-only hub_today does not leak Money/House data and never mutates money_budgets', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const planner = require('../lib/crm/planner');
  const today = planner.dublinDate();
  const prevMonthDate = planner.addDays(today, -35);

  // Seed House viewing tomorrow + pending email suggestion
  house.saveEvent({ kind: 'viewing', title: 'Viewing 42 Secret Grove', status: 'confirmed', day: planner.addDays(today, 1), time: '14:00' });
  db.crm().prepare(`
    INSERT INTO house_events (id, state, kind, title, status, occurred_at, updated_at)
    VALUES (?, 'suggested', 'offer', 'Suggested House Update', 'pending', ?, ?)
  `).run(uuid(), db.now(), db.now());

  // Seed Money transactions so budget.ensureMonth() WOULD create rows if called
  db.crm().prepare(`
    INSERT INTO money_transactions (id, account, posted_on, description, merchant, merchant_norm, amount_cents, category, kind, status, dup_key, dup_n)
    VALUES (?, 'AIB', ?, 'TESCO DUBLIN', 'Tesco', 'tesco', -25000, 'Groceries', 'spend', 'new', 'dup-h5-1', 0)
  `).run(uuid(), prevMonthDate);
  db.crm().prepare(`
    INSERT INTO money_transactions (id, account, posted_on, description, merchant, merchant_norm, amount_cents, category, kind, status, dup_key, dup_n)
    VALUES (?, 'AIB', ?, 'TESCO DUBLIN', 'Tesco', 'tesco', -30000, 'Groceries', 'spend', 'confirmed', 'dup-h5-2', 0)
  `).run(uuid(), today);

  assert.equal(db.crm().prepare('SELECT COUNT(*) AS n FROM money_budgets').get().n, 0);

  const { key: coreOnlyKey } = mcpKeys.createKey({ name: 'Core Only H5', spaces: ['personal'], scopes: ['core'] });
  const res = await rpcCall(url, coreOnlyKey, 'tools/call', { name: 'hub_today', arguments: { space: 'personal' } });
  assert.equal(res.json.result.isError, false);
  const data = res.json.result.structuredContent;
  assert.deepEqual(data.personal_tools, []);
  assert.doesNotMatch(JSON.stringify(data), /House hunting|viewing|Over budget|transaction|Groceries/i);
  assert.equal(db.crm().prepare('SELECT COUNT(*) AS n FROM money_budgets').get().n, 0, 'hub_today must never mutate money_budgets');
});

test('H6 & M6: 256KB body limit, 413/415/400 errors, XFF non-bypass, per-key & batch-weighted rate limits, modern batch rejection', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const { key } = mcpKeys.createKey({ name: 'Rate & Limit Test', spaces: ['personal'], scopes: ['core'] });
  const { key: key2 } = mcpKeys.createKey({ name: 'Second Key', spaces: ['personal'], scopes: ['core'] });

  // Unauthenticated huge body -> 401 before parsing
  const bigBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(300 * 1024) });
  const unauthBig = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: bigBody,
  });
  assert.equal(unauthBig.status, 401);

  // Authenticated >256KB body -> 413 Payload Too Large
  const authBig = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: bigBody,
  });
  assert.equal(authBig.status, 413);
  assert.equal((await authBig.json()).error.code, -32700);

  // Unsupported Content-Type -> 415
  const badCt = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Authorization: 'Bearer ' + key },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  assert.equal(badCt.status, 415);

  // M6: unsupported MCP-Protocol-Version -> 400
  const badVer = await rpcCall(url, key, 'ping', {}, { 'MCP-Protocol-Version': '2099-01-01' });
  assert.equal(badVer.status, 400);
  assert.equal(badVer.json.error.code, -32600);

  // M6 & H6: batch rejected on 2025-06-18 and 2025-11-25
  for (const modernVer of ['2025-06-18', '2025-11-25']) {
    const batchModern = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': modernVer, Authorization: 'Bearer ' + key },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
    });
    assert.equal(batchModern.status, 400, `batch must be rejected on ${modernVer}`);
    assert.equal((await batchModern.json()).error.code, -32600);
  }

  // Legacy batch > 10 rejected with 400
  const bigBatch = Array.from({ length: 11 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'ping' }));
  const overBatchRes = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-03-26', Authorization: 'Bearer ' + key },
    body: JSON.stringify(bigBatch),
  });
  assert.equal(overBatchRes.status, 400);
  assert.equal((await overBatchRes.json()).error.code, -32600);

  // H6: X-Forwarded-For spoofing cannot bypass IP rate limit, AND batches charge EVERY item
  mcpRouter._resetRateLimits();
  const batch10 = Array.from({ length: 10 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'ping' }));
  for (let i = 0; i < 6; i += 1) {
    // Vary spoofed leftmost XFF while nginx's real appended IP (203.0.113.50) stays constant
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-03-26',
        Authorization: 'Bearer ' + (i % 2 === 0 ? key : key2),
        'X-Forwarded-For': `198.51.100.${i + 1}, 203.0.113.50`,
      },
      body: JSON.stringify(batch10),
    });
    assert.equal(r.status, 200, `batch ${i + 1} should succeed (60 total ops)`);
  }
  // 61st op from same real IP (even with new spoofed XFF and second key) MUST 429
  const ipLimited = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + key2,
      'X-Forwarded-For': '198.51.100.250, 203.0.113.50',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }),
  });
  assert.equal(ipLimited.status, 429);

  // H6: per-key rate limit enforced even when caller rotates real IPs
  mcpRouter._resetRateLimits();
  for (let i = 0; i < 6; i += 1) {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-03-26',
        Authorization: 'Bearer ' + key,
        'X-Forwarded-For': `203.0.113.${i + 1}`,
      },
      body: JSON.stringify(batch10),
    });
    assert.equal(r.status, 200);
  }
  const keyLimited = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + key,
      'X-Forwarded-For': '203.0.113.200',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'ping' }),
  });
  assert.equal(keyLimited.status, 429);
});

test('M1: populated hub_person_get & hub_project_get combine added + fromFacts safely with H1 filtering', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const facts = require('../lib/crm/facts');

  const personId = uuid();
  db.crm().prepare('INSERT INTO people (id, space, name, role) VALUES (?, ?, ?, ?)').run(personId, 'personal', 'Alice Byrne', 'Architect');
  const projAddedId = uuid();
  const projFromFactId = uuid();
  db.crm().prepare('INSERT INTO projects (id, space, name, name_norm) VALUES (?, ?, ?, ?)').run(projAddedId, 'personal', 'House Extension', 'house extension');
  db.crm().prepare('INSERT INTO projects (id, space, name, name_norm) VALUES (?, ?, ?, ?)').run(projFromFactId, 'personal', 'Garden Studio', 'garden studio');

  facts.addMember(projAddedId, personId, 'personal');
  const src = sources.addNote({ space: 'personal', text: 'Alice Byrne reviewed the Garden Studio drawings.' });
  atoms.applyAtoms(src.id, [
    { statement: 'Alice Byrne reviewed Garden Studio plans', quote: 'Alice Byrne reviewed the Garden Studio drawings.', kind: 'fact', confidence: 'high' },
  ]);
  const atomRow = db.crm().prepare("SELECT id FROM atoms WHERE statement LIKE '%Garden Studio%'").get();
  facts.addPerson(atomRow.id, personId, 'personal');
  facts.addProject(atomRow.id, projFromFactId, 'personal');

  const { key } = mcpKeys.createKey({ name: 'M1 Reader', spaces: ['personal'], scopes: ['core', 'notes_projects'] });

  const personRes = await rpcCall(url, key, 'tools/call', {
    name: 'hub_person_get', arguments: { space: 'personal', id: personId },
  });
  assert.equal(personRes.json.result.isError, false);
  const pProjNames = personRes.json.result.structuredContent.projects.map(p => p.name).sort();
  assert.deepEqual(pProjNames, ['Garden Studio', 'House Extension']);

  const projectRes = await rpcCall(url, key, 'tools/call', {
    name: 'hub_project_get', arguments: { space: 'personal', id: projFromFactId },
  });
  assert.equal(projectRes.json.result.isError, false);
  assert.deepEqual(projectRes.json.result.structuredContent.people.map(x => x.name), ['Alice Byrne']);
});

test('M2: hub_money_summary maps real fields, validates YYYY-MM, distinguishes historical months, and never writes DB', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const moneyCommon = require('../lib/crm/money/common');
  const today = moneyCommon.dublinDay();
  const thisMonth = moneyCommon.monthOf(today);
  const prevMonth = moneyCommon.addMonths(thisMonth, -1);
  const futureRenewal = moneyCommon.addDays(today, 5);

  // Seed current month & previous month transactions
  db.crm().prepare(`
    INSERT INTO money_transactions (id, account, posted_on, description, merchant, merchant_norm, amount_cents, category, kind, status, dup_key, dup_n)
    VALUES (?, 'AIB', ?, 'TESCO', 'Tesco', 'tesco', -45000, 'Groceries', 'spend', 'confirmed', 'm2-tx-1', 0)
  `).run(uuid(), today);
  db.crm().prepare(`
    INSERT INTO money_transactions (id, account, posted_on, description, merchant, merchant_norm, amount_cents, category, kind, status, dup_key, dup_n)
    VALUES (?, 'AIB', ?, 'LIDL', 'Lidl', 'lidl', -12000, 'Groceries', 'spend', 'new', 'm2-tx-2', 0)
  `).run(uuid(), `${prevMonth}-01`);

  // Seed a subscription charged 25 days ago so next monthly renewal is within 14 days
  const lastChargeOn = moneyCommon.addDays(today, -25);
  db.crm().prepare(`
    INSERT INTO money_subscriptions (id, merchant, merchant_norm, amount_cents, cadence, next_due, last_charge_on, first_seen, status, origin, basis)
    VALUES (?, 'Spotify', 'spotify', 1199, 'monthly', ?, ?, ?, 'active', 'transactions', 'recurring')
  `).run(uuid(), futureRenewal, lastChargeOn, `${prevMonth}-01`);

  const { key } = mcpKeys.createKey({ name: 'M2 Money Key', spaces: ['personal'], scopes: ['money'] });

  // First call with ZERO rows in money_budgets must NOT insert any rows!
  assert.equal(db.crm().prepare('SELECT COUNT(*) AS n FROM money_budgets').get().n, 0);
  const zeroWriteRes = await rpcCall(url, key, 'tools/call', { name: 'hub_money_summary', arguments: {} });
  assert.equal(zeroWriteRes.json.result.isError, false);
  assert.equal(db.crm().prepare('SELECT COUNT(*) AS n FROM money_budgets').get().n, 0, 'hub_money_summary must never write to money_budgets');

  // Now seed an explicit budget row and verify real field mappings
  db.crm().prepare(`
    INSERT INTO money_budgets (month, category, planned_cents, source, basis, base_cents, base_source, base_basis, updated_at)
    VALUES (?, 'Groceries', 40000, 'you', 'test', 40000, 'you', 'test', ?)
  `).run(thisMonth, db.now());

  const res = await rpcCall(url, key, 'tools/call', { name: 'hub_money_summary', arguments: {} });
  const data = res.json.result.structuredContent;
  assert.equal(data.budget.month, thisMonth);
  assert.equal(data.budget.is_current_month, true);
  assert.equal(data.budget.over.length, 1);
  assert.equal(data.budget.over[0].planned_cents, 40000);
  assert.equal(data.budget.over[0].spent_cents, 45000);
  assert.equal(data.budget.rows[0].planned_cents, 40000);
  assert.equal(data.budget.rows[0].left_cents, -5000);
  assert.equal(data.subscriptions.proven_count, 1);
  assert.equal(data.subscriptions.upcoming_renewals.length, 1);
  assert.match(data.subscriptions.upcoming_renewals[0].next_due, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(data.subscriptions.upcoming_renewals[0].next_due >= today);
  assert.equal(data.ledger.month_total_cents, 45000);
  assert.equal(data.ledger.prev_same_day_cents, 12000);
  assert.equal(data.ledger.unchecked_transactions, 1);
  assert.ok(Array.isArray(data.ledger.by_month) && data.ledger.by_month.length === 6);

  // Historical month distinguishes historical budget from current spending
  const histRes = await rpcCall(url, key, 'tools/call', { name: 'hub_money_summary', arguments: { month: prevMonth } });
  const histData = histRes.json.result.structuredContent;
  assert.equal(histData.budget.month, prevMonth);
  assert.equal(histData.budget.is_current_month, false);
  assert.equal(histData.ledger.current_month, thisMonth);
  assert.equal(histData.ledger.requested_month.month, prevMonth);
  assert.equal(histData.ledger.requested_month.total_cents, 12000);

  // Invalid calendar months rejected
  for (const badMonth of ['2026-99', '2026-00', '2026-13', 'abcd-01']) {
    const badRes = await rpcCall(url, key, 'tools/call', { name: 'hub_money_summary', arguments: { month: badMonth } });
    assert.equal(badRes.json.result.isError, true, `month ${badMonth} must be rejected`);
    assert.match(badRes.json.result.content[0].text, /invalid_argument/);
  }
});

test('M3: write-only key blocked from no-op read on hub_task_update & gets minimal ack on task/promise writes', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';

  const secretTask = tasks.create('personal', { title: 'Private Medical Follow-Up', notes: 'Secret clinic PIN 4455' }, 'hub');
  const secretPromise = seedPromise('personal', 'send confidential salary details', 'HR');

  // Write-only key (NO core scope)
  const { key: writeOnlyKey } = mcpKeys.createKey({ name: 'Write Only M3', spaces: ['personal'], scopes: ['write'] });

  // No-op update must fail
  const noopRes = await rpcCall(url, writeOnlyKey, 'tools/call', {
    name: 'hub_task_update', arguments: { space: 'personal', id: secretTask.id },
  });
  assert.equal(noopRes.json.result.isError, true);
  assert.match(noopRes.json.result.content[0].text, /invalid_argument/);

  // Real update succeeds with minimal ack only (NO task object / private title / notes)
  const updRes = await rpcCall(url, writeOnlyKey, 'tools/call', {
    name: 'hub_task_update', arguments: { space: 'personal', id: secretTask.id, status: 'completed' },
  });
  assert.equal(updRes.json.result.isError, false);
  assert.deepEqual(updRes.json.result.structuredContent, {
    ok: true,
    id: secretTask.id,
    space: 'personal',
    updated_fields: ['status'],
  });
  assert.doesNotMatch(JSON.stringify(updRes.json.result), /Private Medical|Secret clinic PIN/);

  // Promise decide succeeds with minimal ack only (NO promise action text)
  const promRes = await rpcCall(url, writeOnlyKey, 'tools/call', {
    name: 'hub_promise_decide', arguments: { space: 'personal', id: secretPromise.atomId, action: 'done' },
  });
  assert.equal(promRes.json.result.isError, false);
  assert.equal(promRes.json.result.structuredContent.ok, true);
  assert.equal(promRes.json.result.structuredContent.state, 'kept');
  assert.equal(promRes.json.result.structuredContent.promise, undefined);
  assert.doesNotMatch(JSON.stringify(promRes.json.result), /confidential salary/);
});

test('M4, M5, M7, L1, L2: audit allowlisting, Origin 403, schema enforcement, JSON-RPC edge cases, Accept 406 & Allow sync', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const { key } = mcpKeys.createKey({ name: 'Compliance Client', spaces: ['personal'], scopes: ['core', 'write'] });

  // M5: disallowed Origin -> 403; allowed production & loopback origins -> 200
  const evilOrigin = await rpcCall(url, key, 'ping', {}, { Origin: 'https://evil.example' });
  assert.equal(evilOrigin.status, 403);
  const prodOrigin = await rpcCall(url, key, 'ping', {}, { Origin: 'https://douglas.mclellan.scot' });
  assert.equal(prodOrigin.status, 200);
  const localOrigin = await rpcCall(url, key, 'ping', {}, { Origin: base });
  assert.equal(localOrigin.status, 200);

  // L2: Accept header validation + OPTIONS Allow consistency
  const badAccept = await rpcCall(url, key, 'ping', {}, { Accept: 'image/png' });
  assert.equal(badAccept.status, 406);
  const sseAccept = await rpcCall(url, key, 'ping', {}, { Accept: 'application/json, text/event-stream' });
  assert.equal(sseAccept.status, 200);
  const optRes = await fetch(url, { method: 'OPTIONS' });
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('allow'), 'POST, DELETE, OPTIONS');

  // L1 & M4: unknown tool returns JSON-RPC -32602 AND audit log allowlists tool_name='unknown', space=null
  const unkTool = await rpcCall(url, key, 'tools/call', {
    name: 'injected_fake_tool<script>',
    arguments: { space: 'injected_space_value' },
  });
  assert.equal(unkTool.status, 200);
  assert.equal(unkTool.json.error.code, -32602);
  const auditRow = mcpKeys.recentAudit(1)[0];
  assert.equal(auditRow.tool_name, 'unknown');
  assert.equal(auditRow.space, null);

  // L1: id: null rejected with 400 -32600
  const nullIdRes = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' }),
  });
  assert.equal(nullIdRes.status, 400);
  assert.equal((await nullIdRes.json()).error.code, -32600);

  // L1: notifications/* WITH an id rejected (not silently treated as notification)
  const notifWithId = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'notifications/initialized' }),
  });
  assert.equal(notifWithId.status, 400);
  assert.equal((await notifWithId.json()).error.code, -32600);

  // L1: initialize missing clientInfo / protocolVersion rejected with -32602
  const badInit = await rpcCall(url, key, 'initialize', { protocolVersion: '2025-11-25' });
  assert.equal(badInit.json.error.code, -32602);

  // L1: valid incoming JSON-RPC response -> 202; malformed incoming response -> 400
  const validClientResp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ jsonrpc: '2.0', id: 5, result: {} }),
  });
  assert.equal(validClientResp.status, 202);
  const malformedClientResp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ jsonrpc: '2.0', result: {} }),
  });
  assert.equal(malformedClientResp.status, 400);
  assert.equal((await malformedClientResp.json()).error.code, -32600);

  // M7: runtime JSON Schema rejects wrong types & extra properties before handler runs
  const badNotesType = await rpcCall(url, key, 'tools/call', {
    name: 'hub_task_create',
    arguments: { space: 'personal', title: 'Test', notes: { nested: 'object' } },
  });
  assert.equal(badNotesType.json.result.isError, true);
  assert.match(badNotesType.json.result.content[0].text, /invalid_argument/);

  const extraProp = await rpcCall(url, key, 'tools/call', {
    name: 'hub_tasks_list',
    arguments: { space: 'personal', unexpected_field: true },
  });
  assert.equal(extraProp.json.result.isError, true);
  assert.match(extraProp.json.result.content[0].text, /Unknown argument/);
});

test('M8: hub_promise_decide validates openAtomIds & never falls back blindly on stale evidence', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const { key } = mcpKeys.createKey({ name: 'M8 Writer', spaces: ['personal'], scopes: ['core', 'write'] });

  // Promise with stale/non-existent looks_done_source_id must fail cleanly and stay open
  const p1 = seedPromise('personal', 'send tax receipt', 'Accountant');
  db.crm().prepare("UPDATE promises SET looks_done_source_id = 'deleted-source-id', looks_done_quote = 'Done' WHERE atom_id = ?").run(p1.atomId);

  const staleDone = await rpcCall(url, key, 'tools/call', {
    name: 'hub_promise_decide', arguments: { space: 'personal', id: p1.atomId, action: 'done' },
  });
  assert.equal(staleDone.json.result.isError, true);
  assert.match(staleDone.json.result.content[0].text, /stale_evidence/);
  assert.equal(promises.get(p1.atomId).state, 'open', 'must NOT fall back to unconditional close');

  // Promise whose atom is inactive (not in openAtomIds) must fail with invalid_state
  const p2 = seedPromise('personal', 'confirm dentist slot', 'Clinic');
  db.crm().prepare("UPDATE atoms SET status = 'superseded' WHERE id = ?").run(p2.atomId);
  const inactiveRes = await rpcCall(url, key, 'tools/call', {
    name: 'hub_promise_decide', arguments: { space: 'personal', id: p2.atomId, action: 'done' },
  });
  assert.equal(inactiveRes.json.result.isError, true);
  assert.match(inactiveRes.json.result.content[0].text, /invalid_state/);

  // Valid looks_done evidence uses decideEvidence for both keep and done
  const p3 = seedPromise('personal', 'send invoice copy', 'Plumber');
  const replySrc = sources.addNote({ space: 'personal', text: 'Invoice copy sent and received today.' });
  db.crm().prepare("UPDATE promises SET looks_done_source_id = ?, looks_done_quote = 'Invoice copy sent' WHERE atom_id = ?").run(replySrc.id, p3.atomId);

  const keepRes = await rpcCall(url, key, 'tools/call', {
    name: 'hub_promise_decide', arguments: { space: 'personal', id: p3.atomId, action: 'keep' },
  });
  assert.equal(keepRes.json.result.isError, false);
  assert.equal(promises.get(p3.atomId).looks_done_source_id, null);
  assert.equal(db.crm().prepare("SELECT decision FROM promise_decisions WHERE atom_id = ?").get(p3.atomId).decision, 'kept_open');
});

test('M9 & L5: House tracker nonzero counts mapped accurately & internal tracking/error fields stripped', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';

  const pActive = house.saveProperty({ title: '1 Active Road', address: '1 Active Road, Dublin' });
  const pAgreed = house.saveProperty({ title: '2 Agreed Ave', address: '2 Agreed Ave, Dublin' });
  const pRemoved = house.saveProperty({ title: '3 Removed Close', address: '3 Removed Close, Dublin' });
  const pSold = house.saveProperty({ title: '4 Sold Lane', address: '4 Sold Lane, Dublin' });

  db.crm().prepare(`
    UPDATE house_listing_tracking
       SET listing_state = 'active', tracking_paused = 0, check_job_id = 'secret-job-1',
           last_snapshot_json = '{"raw":"internal"}', check_error = 'SQLITE internal stack'
     WHERE property_id = ?
  `).run(pActive.id);
  db.crm().prepare("UPDATE house_listing_tracking SET listing_state = 'sale_agreed' WHERE property_id = ?").run(pAgreed.id);
  db.crm().prepare("UPDATE house_listing_tracking SET listing_state = 'removed', sold_status = 'watching' WHERE property_id = ?").run(pRemoved.id);
  db.crm().prepare("UPDATE house_listing_tracking SET listing_state = 'sold', sold_status = 'found', sold_price = 620000 WHERE property_id = ?").run(pSold.id);
  db.setSetting('house_reader_error', 'Internal stack trace /srv/projects/secret');

  const { key } = mcpKeys.createKey({ name: 'House Life Key', spaces: ['personal'], scopes: ['life'] });
  const dashRes = await rpcCall(url, key, 'tools/call', { name: 'hub_house_dashboard', arguments: {} });
  assert.equal(dashRes.json.result.isError, false);
  const dash = dashRes.json.result.structuredContent;
  assert.deepEqual(dash.counts.tracker, {
    total: 4,
    active: 1,
    sale_agreed: 1,
    removed: 1,
    sold: 1,
  });
  assert.equal(dash.mail.has_error, true);
  assert.equal(dash.mail.error, undefined);
  assert.doesNotMatch(JSON.stringify(dash), /Internal stack trace/);

  const propRes = await rpcCall(url, key, 'tools/call', { name: 'hub_house_property', arguments: { id: pActive.id } });
  const tracking = propRes.json.result.structuredContent.property.tracking;
  assert.equal(tracking.listing_state, 'active');
  assert.equal(tracking.check_job_id, undefined);
  assert.equal(tracking.last_snapshot_json, undefined);
  assert.equal(tracking.check_error, undefined);
  assert.doesNotMatch(JSON.stringify(propRes.json.result.structuredContent), /secret-job-1|SQLITE internal stack/);
});

test('L3 & L4: task guidance fields, Work briefing headlines, and BOOX exact day window & single health pass', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const planner = require('../lib/crm/planner');
  const today = planner.dublinDate();
  const now = db.now();

  // L3: task_help guidance fields
  const workTask = tasks.create('work', { title: 'Review SharePoint access' }, 'hub');
  db.crm().prepare(`
    INSERT INTO task_help (task_id, space, task_print, evidence_print, status, help, refs, written_at, tried_at)
    VALUES (?, 'work', 'p1', 'e1', 'done', ?, '{}', ?, ?)
  `).run(workTask.id, JSON.stringify({
    gist: 'Check site permissions before sharing',
    should: { verdict: 'check', text: 'Verify owner approval first', refs: [] },
    behind: { text: '', refs: [] },
    options: [],
    recommend: '',
    have: [],
    steps: [{ text: 'Open SharePoint admin centre', refs: [] }],
    draft: null,
    missing: [],
  }), now, now);

  // L3: Work briefing headline
  db.crm().prepare(`
    INSERT INTO briefings (id, day, trigger, status, themes, items, created_at)
    VALUES (?, ?, 'auto', 'done', ?, ?, ?)
  `).run(
    uuid(),
    today,
    JSON.stringify([{ norm: 'm365', name: 'Microsoft 365', weight: 2, refs: [], searched: true }]),
    JSON.stringify([{ theme: 'm365', headline: 'Copilot governance update rolls out', summary: 'New tenant controls.', url: 'https://learn.microsoft.com/en-us/copilot', confidence: 'high', published: today }]),
    now,
  );

  // L4: BOOX missing note older than 3 hours should appear ONCE in health, not twice
  const oldOpenedAt = now - 5 * 3600;
  db.crm().prepare(`
    INSERT INTO effects (id, module, entity_id, operation, request, status, created_at, finished_at)
    VALUES ('boox-app:l4-test', 'boox_app', ?, 'day_note.open', '{}', 'done', ?, ?)
  `).run(`${today}:work`, oldOpenedAt, oldOpenedAt);

  const { key } = mcpKeys.createKey({ name: 'Work L3L4', spaces: ['work'], scopes: ['core', 'notes_projects'] });

  const taskRes = await rpcCall(url, key, 'tools/call', { name: 'hub_task_get', arguments: { space: 'work', id: workTask.id } });
  assert.equal(taskRes.json.result.isError, false);
  const g = taskRes.json.result.structuredContent.guidance;
  assert.equal(g.verdict, 'check');
  assert.equal(g.why, 'Verify owner approval first');
  assert.equal(g.gist, 'Check site permissions before sharing');
  assert.equal(g.next, 'Open SharePoint admin centre');
  assert.deepEqual(g.steps, ['Open SharePoint admin centre']);

  const todayRes = await rpcCall(url, key, 'tools/call', { name: 'hub_today', arguments: { space: 'work' } });
  assert.equal(todayRes.json.result.structuredContent.briefing_headlines[0].headline, 'Copilot governance update rolls out');

  const booxRes = await rpcCall(url, key, 'tools/call', { name: 'hub_boox_summary', arguments: { days: 7 } });
  const booxData = booxRes.json.result.structuredContent;
  assert.equal(booxData.window.from, planner.addDays(today, -6), 'days: 7 must cover exactly 7 inclusive days');
  assert.equal(booxData.window.to, today);
  const missingWarnings = booxData.health.filter(h => /hasn't reached Drive or the Hub yet/.test(h.text));
  assert.equal(missingWarnings.length, 1, 'booxApp.health() must not be duplicated');
});

// ── Re-verification regression tests (7 targeted findings) ─────────────────

test('Re-verify 1 (H1): blocked WhatsApp/BOOX/cross-space tasks excluded from tasks, today, calendar, search, and updates', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const planner = require('../lib/crm/planner');
  const today = planner.dublinDate();
  const now = db.now();
  const startAt = planner.epoch(today) + 11 * 3600;
  const endAt = startAt + 1800;

  // 1) WhatsApp self-chat task (origin='whatsapp', creates crm_task snapshot source via tasks.js:56)
  const selfChatTask = tasks.create('personal', {
    title: 'SelfChatSecretTaskToken buy birthday gift',
    notes: 'SelfChatSecretNotesToken from WhatsApp self-chat',
  }, 'whatsapp');
  // Also extract an atom from the self-chat task's crm_task snapshot source
  atoms.applyAtoms(selfChatTask.source_id, [
    { statement: 'SelfChatSecretAtomToken gift budget 100 euro', quote: 'SelfChatSecretTaskToken buy birthday gift', kind: 'fact', confidence: 'high' },
  ]);

  // 2) Task created from a WhatsApp promise (origin='promise', context.sourceId=waSrc, embeds WA quote in notes)
  const waSrcId = seedWhatsapp('family-task-h1@g.us', 'Family Task Chat', 'personal', false);
  atoms.applyAtoms(waSrcId, [
    { statement: 'Douglas will bring WaPromiseTaskSecretToken cake', quote: 'Sounds good, see you Saturday', kind: 'promise', confidence: 'high' },
  ]);
  const waPromAtom = db.crm().prepare("SELECT id FROM atoms WHERE statement LIKE '%WaPromiseTaskSecretToken%'").get();
  const waSrc = db.crm().prepare('SELECT * FROM sources WHERE id = ?').get(waSrcId);
  promises.register(waPromAtom.id, {
    direction: 'mine', who: 'Jess', action: 'bring WaPromiseTaskSecretToken cake', due: null, certainty: 'clear',
  }, waSrc, { verified: true, quote: 'Sounds good, see you Saturday' });
  const waPromiseTask = promises.makeTask(waPromAtom.id, now);

  // 3) Personal task linked to a cross-space Work source
  const workNoteSrc = sources.addNote({ space: 'work', text: 'CrossSpaceWorkSourceSecret quarterly board memo' });
  const crossSpaceTask = tasks.create('personal', { title: 'CrossSpaceTaskSecret follow up' }, 'hub');
  db.crm().prepare('UPDATE tasks SET context = ? WHERE id = ?')
    .run(JSON.stringify({ sourceId: workNoteSrc.id }), crossSpaceTask.id);

  // 4) Permitted Personal task
  const okPersonalTask = tasks.create('personal', { title: 'PermittedPersonalTaskToken renew passport' }, 'hub');

  // Schedule plan_blocks for today on BOTH blocked WhatsApp task and permitted task
  db.crm().prepare('INSERT INTO plan_blocks (id, task_id, space, start_at, end_at, pinned, late) VALUES (?, ?, ?, ?, ?, 0, 0)')
    .run('blk-wa-self', selfChatTask.id, 'personal', startAt, endAt);
  db.crm().prepare('INSERT INTO plan_blocks (id, task_id, space, start_at, end_at, pinned, late) VALUES (?, ?, ?, ?, ?, 0, 0)')
    .run('blk-wa-prom', waPromiseTask.id, 'personal', startAt + 1800, endAt + 1800);
  db.crm().prepare('INSERT INTO plan_blocks (id, task_id, space, start_at, end_at, pinned, late) VALUES (?, ?, ?, ?, ?, 0, 0)')
    .run('blk-ok-pers', okPersonalTask.id, 'personal', startAt + 3600, endAt + 3600);

  // 5) Work BOOX-backed task (unauthorized for Work core-only key, allowed for Work core+notes_projects)
  const booxSrc = sources.admitSource({
    space: 'work', kind: 'note', origin: 'boox', externalId: 'boox-task-h1',
    title: 'BOOX Work Page', occurredAt: now - 300, text: 'BooxTaskSecretToken review Intune policy', isHistory: false,
  }).source;
  const booxTask = tasks.create('work', {
    title: 'BooxTaskSecretToken review Intune',
    context: { sourceId: booxSrc.id },
  }, 'hub');
  const okWorkTask = tasks.create('work', { title: 'PermittedWorkTaskToken check backup' }, 'hub');

  const { key: personalKey } = mcpKeys.createKey({ name: 'Personal H1 Tasks', spaces: ['personal'], scopes: ['core', 'whatsapp', 'write'] });
  const { key: workCoreKey } = mcpKeys.createKey({ name: 'Work Core Only Tasks', spaces: ['work'], scopes: ['core'] });
  const { key: workFullKey } = mcpKeys.createKey({ name: 'Work Full Tasks', spaces: ['work'], scopes: ['core', 'notes_projects'] });

  // hub_tasks_list excludes all 3 blocked personal tasks
  const listRes = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_tasks_list', arguments: { space: 'personal' } });
  assert.equal(listRes.json.result.isError, false);
  const listed = listRes.json.result.structuredContent;
  assert.equal(listed.total, 1);
  assert.deepEqual(listed.tasks.map(x => x.id), [okPersonalTask.id]);
  assert.doesNotMatch(JSON.stringify(listed), /SelfChatSecret|WaPromiseTaskSecret|CrossSpaceTaskSecret/);

  // hub_task_get rejects each blocked task with not_found
  for (const blockedId of [selfChatTask.id, waPromiseTask.id, crossSpaceTask.id]) {
    const getRes = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_task_get', arguments: { space: 'personal', id: blockedId } });
    assert.equal(getRes.json.result.isError, true);
    assert.match(getRes.json.result.content[0].text, /not_found/);
  }

  // hub_task_update rejects blocked WhatsApp task with not_found
  const updBlocked = await rpcCall(url, personalKey, 'tools/call', {
    name: 'hub_task_update', arguments: { space: 'personal', id: selfChatTask.id, title: 'Hijack' },
  });
  assert.equal(updBlocked.json.result.isError, true);
  assert.match(updBlocked.json.result.content[0].text, /not_found/);

  // hub_today excludes blocked tasks from tasks, counts.open_tasks, AND day.items (planned blocks)
  const todayRes = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_today', arguments: { space: 'personal' } });
  const todayData = todayRes.json.result.structuredContent;
  assert.equal(todayData.counts.open_tasks, 1);
  assert.deepEqual(todayData.tasks.map(x => x.id), [okPersonalTask.id]);
  assert.deepEqual(todayData.day.items.filter(i => i.type === 'task').map(i => i.id), [okPersonalTask.id]);
  assert.doesNotMatch(JSON.stringify(todayData), /SelfChatSecret|WaPromiseTaskSecret|CrossSpaceTaskSecret/);

  // hub_calendar excludes blocked task blocks too
  const calRes = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_calendar', arguments: { space: 'personal', range: 'day', date: today } });
  assert.deepEqual(calRes.json.result.structuredContent.days[0].items.filter(i => i.type === 'task').map(i => i.id), [okPersonalTask.id]);

  // hub_search excludes crm_task snapshot sources & atoms for blocked WhatsApp tasks
  const searchSelf = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_search', arguments: { space: 'personal', query: 'SelfChatSecretTaskToken' } });
  assert.equal(searchSelf.json.result.structuredContent.sources.length, 0);
  assert.equal(searchSelf.json.result.structuredContent.facts.length, 0);

  const searchAtom = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_search', arguments: { space: 'personal', query: 'SelfChatSecretAtomToken' } });
  assert.equal(searchAtom.json.result.structuredContent.facts.length, 0);

  // Work core-only key excludes BOOX task; Work core+notes_projects includes it
  const workCoreList = await rpcCall(url, workCoreKey, 'tools/call', { name: 'hub_tasks_list', arguments: { space: 'work' } });
  assert.deepEqual(workCoreList.json.result.structuredContent.tasks.map(x => x.id), [okWorkTask.id]);
  const workCoreGet = await rpcCall(url, workCoreKey, 'tools/call', { name: 'hub_task_get', arguments: { space: 'work', id: booxTask.id } });
  assert.equal(workCoreGet.json.result.isError, true);

  const workFullList = await rpcCall(url, workFullKey, 'tools/call', { name: 'hub_tasks_list', arguments: { space: 'work' } });
  assert.equal(workFullList.json.result.structuredContent.total, 2);
});

test('Re-verify 2 (H1): task guidance, report gaps/sections, and project topics exclude blocked WhatsApp/BOOX provenance', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const now = db.now();
  const facts = require('../lib/crm/facts');

  // Seed WhatsApp source + atom, plus normal note source + atom
  const waSrcId = seedWhatsapp('family-gen-h1@g.us', 'Family Gen Chat', 'personal', false);
  atoms.applyAtoms(waSrcId, [
    { statement: 'WhatsAppGenSecretFact family holiday details', quote: 'Meet on Saturday at noon for coffee', kind: 'fact', confidence: 'high' },
  ]);
  const waAtomId = db.crm().prepare("SELECT id FROM atoms WHERE statement LIKE '%WhatsAppGenSecretFact%'").get().id;

  const okSrc = sources.addNote({ space: 'personal', text: 'PermittedGenFact garden shed delivery confirmed' });
  atoms.applyAtoms(okSrc.id, [
    { statement: 'PermittedGenFact shed arriving Tuesday', quote: 'PermittedGenFact garden shed delivery confirmed', kind: 'fact', confidence: 'high' },
  ]);
  const okAtomId = db.crm().prepare("SELECT id FROM atoms WHERE statement LIKE '%PermittedGenFact%'").get().id;

  // 2A) Task guidance referencing a blocked WhatsApp source in refs (even if gist/steps have no inline refs)
  const taskWithWaHelp = tasks.create('personal', { title: 'Plan Saturday logistics' }, 'hub');
  db.crm().prepare(`
    INSERT INTO task_help (task_id, space, task_print, evidence_print, status, help, refs, written_at, tried_at)
    VALUES (?, 'personal', 'p1', 'e1', 'done', ?, ?, ?, ?)
  `).run(
    taskWithWaHelp.id,
    JSON.stringify({
      gist: 'WhatsAppGuidanceSecret gist derived from chat',
      should: { verdict: 'do', text: 'WhatsAppGuidanceSecret reason', refs: [] },
      behind: { text: '', refs: [] },
      options: [],
      recommend: '',
      have: [],
      steps: [{ text: 'WhatsAppGuidanceSecret step 1', refs: [] }],
      draft: null,
      missing: [],
    }),
    JSON.stringify({ facts: { F1: waAtomId }, sources: { S1: waSrcId } }),
    now,
    now,
  );

  // Also test Work task whose guidance references a BOOX source (blocked for Work core-only, allowed for core+notes_projects)
  const booxSrc = sources.admitSource({
    space: 'work', kind: 'note', origin: 'boox', externalId: 'boox-help-h1',
    title: 'BOOX Help Note', occurredAt: now - 200, text: 'BooxHelpSecretToken migration notes', isHistory: false,
  }).source;
  const workTaskWithBooxHelp = tasks.create('work', { title: 'Finish migration checklist' }, 'hub');
  db.crm().prepare(`
    INSERT INTO task_help (task_id, space, task_print, evidence_print, status, help, refs, written_at, tried_at)
    VALUES (?, 'work', 'p1', 'e1', 'done', ?, ?, ?, ?)
  `).run(
    workTaskWithBooxHelp.id,
    JSON.stringify({
      gist: 'BooxGuidanceSecretToken from handwriting',
      should: { verdict: 'do', text: 'BooxGuidanceSecretToken why', refs: [{ source: booxSrc.id }] },
      behind: { text: '', refs: [] },
      options: [],
      recommend: '',
      have: [],
      steps: [{ text: 'BooxGuidanceSecretToken step', refs: [] }],
      draft: null,
      missing: [],
    }),
    JSON.stringify({ facts: {}, sources: { S1: booxSrc.id } }),
    now,
    now,
  );

  // 2B) Reports: report with mixed permitted + WhatsApp evidence (and WhatsApp task), plus empty-evidence report in WA space
  const waTask = tasks.create('personal', { title: 'WaReportTaskSecret' }, 'whatsapp');
  const mixedReportId = uuid();
  db.crm().prepare(`
    INSERT INTO reports (id, space, project_id, title, kind, question, date_from, date_to, status, request_key, evidence, coverage, result, created_at, finished_at)
    VALUES (?, 'personal', NULL, 'Personal Mixed Report', 'topic', 'What happened?', '2026-12-01', '2027-01-01', 'done', ?, ?, '{}', ?, ?, ?)
  `).run(
    mixedReportId,
    'rk-mixed-' + mixedReportId,
    JSON.stringify([
      { key: 'E1', type: 'fact', id: okAtomId, text: 'PermittedGenFact shed arriving Tuesday', sources: [{ id: okSrc.id, kind: 'note', title: okSrc.title }] },
      { key: 'E2', type: 'fact', id: waAtomId, text: 'WhatsAppGenSecretFact family holiday details', sources: [{ id: waSrcId, kind: 'whatsapp', title: 'Family Gen Chat' }] },
      { key: 'E3', type: 'task', id: waTask.id, text: 'WaReportTaskSecret', sources: [] },
    ]),
    JSON.stringify({
      sections: [{
        heading: 'Summary',
        paragraphs: [
          { kind: 'evidence', text: 'Permitted paragraph about shed delivery.', refs: ['E1'] },
          { kind: 'evidence', text: 'Blocked WhatsApp fact paragraph.', refs: ['E2'] },
          { kind: 'evidence', text: 'Blocked WhatsApp task paragraph.', refs: ['E3'] },
        ],
      }],
      gaps: ['WhatsAppGapSecret unresolved detail from family chat'],
    }),
    now,
    now,
  );

  const emptyEvReportId = uuid();
  db.crm().prepare(`
    INSERT INTO reports (id, space, project_id, title, kind, question, date_from, date_to, status, request_key, evidence, coverage, result, created_at, finished_at)
    VALUES (?, 'personal', NULL, 'Unprovenanced Report', 'topic', 'Any gaps?', '2026-12-01', '2027-01-01', 'done', ?, '[]', '{}', ?, ?, ?)
  `).run(
    emptyEvReportId,
    'rk-empty-' + emptyEvReportId,
    JSON.stringify({ sections: [], gaps: ['UnprovenancedGapSecret maybe from WhatsApp'] }),
    now,
    now,
  );

  const cleanWorkSrc = sources.addNote({ space: 'work', text: 'CleanWorkReportFact Q1 budget signed off' });
  atoms.applyAtoms(cleanWorkSrc.id, [
    { statement: 'CleanWorkReportFact Q1 budget signed off', quote: 'CleanWorkReportFact Q1 budget signed off', kind: 'fact', confidence: 'high' },
  ]);
  const cleanWorkAtomId = db.crm().prepare("SELECT id FROM atoms WHERE statement LIKE '%CleanWorkReportFact%'").get().id;
  const cleanWorkReportId = uuid();
  db.crm().prepare(`
    INSERT INTO reports (id, space, project_id, title, kind, question, date_from, date_to, status, request_key, evidence, coverage, result, created_at, finished_at)
    VALUES (?, 'work', NULL, 'Clean Work Report', 'topic', 'Q1 status?', '2026-12-01', '2027-01-01', 'done', ?, ?, '{}', ?, ?, ?)
  `).run(
    cleanWorkReportId,
    'rk-clean-' + cleanWorkReportId,
    JSON.stringify([
      { key: 'E1', type: 'fact', id: cleanWorkAtomId, text: 'CleanWorkReportFact Q1 budget signed off', sources: [{ id: cleanWorkSrc.id, kind: 'note', title: cleanWorkSrc.title }] },
    ]),
    JSON.stringify({
      sections: [{ heading: 'Q1', paragraphs: [{ kind: 'evidence', text: 'Budget signed off.', refs: ['E1'] }] }],
      gaps: ['PermittedWorkGap Q2 headcount not yet confirmed'],
    }),
    now,
    now,
  );

  // 2C) Project topics: WhatsApp-only topic excluded, permitted & shared topics retained with allowed counts only
  const projId = uuid();
  db.crm().prepare('INSERT INTO projects (id, space, name, name_norm) VALUES (?, ?, ?, ?)').run(projId, 'personal', 'Home Renovation', 'home renovation');
  facts.addProject(waAtomId, projId, 'personal');
  facts.addProject(okAtomId, projId, 'personal');
  const waOnlyTopicId = uuid();
  const okTopicId = uuid();
  const sharedTopicId = uuid();
  db.crm().prepare('INSERT INTO topics (id, space, name, name_norm) VALUES (?, ?, ?, ?)').run(waOnlyTopicId, 'personal', 'WhatsAppOnlyTopicSecret', 'whatsapponlytopicsecret');
  db.crm().prepare('INSERT INTO topics (id, space, name, name_norm) VALUES (?, ?, ?, ?)').run(okTopicId, 'personal', 'PermittedTopic', 'permittedtopic');
  db.crm().prepare('INSERT INTO topics (id, space, name, name_norm) VALUES (?, ?, ?, ?)').run(sharedTopicId, 'personal', 'SharedTopic', 'sharedtopic');
  db.crm().prepare('INSERT INTO atom_topics (atom_id, topic_id) VALUES (?, ?)').run(waAtomId, waOnlyTopicId);
  db.crm().prepare('INSERT INTO atom_topics (atom_id, topic_id) VALUES (?, ?)').run(waAtomId, sharedTopicId);
  db.crm().prepare('INSERT INTO atom_topics (atom_id, topic_id) VALUES (?, ?)').run(okAtomId, okTopicId);
  db.crm().prepare('INSERT INTO atom_topics (atom_id, topic_id) VALUES (?, ?)').run(okAtomId, sharedTopicId);

  const { key: personalKey } = mcpKeys.createKey({ name: 'Personal Gen H1', spaces: ['personal'], scopes: ['core', 'notes_projects', 'whatsapp'] });
  const { key: workCoreKey } = mcpKeys.createKey({ name: 'Work Core Gen H1', spaces: ['work'], scopes: ['core'] });
  const { key: workFullKey } = mcpKeys.createKey({ name: 'Work Full Gen H1', spaces: ['work'], scopes: ['core', 'notes_projects'] });

  // Verify 2A: WhatsApp-backed guidance omitted completely on task_get & tasks_list
  const waHelpGet = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_task_get', arguments: { space: 'personal', id: taskWithWaHelp.id } });
  assert.equal(waHelpGet.json.result.structuredContent.guidance, null);
  assert.equal(waHelpGet.json.result.structuredContent.help_next, null);
  assert.equal(waHelpGet.json.result.structuredContent.help_verdict, null);
  assert.doesNotMatch(JSON.stringify(waHelpGet.json.result.structuredContent), /WhatsAppGuidanceSecret/);

  const waHelpList = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_tasks_list', arguments: { space: 'personal' } });
  assert.doesNotMatch(JSON.stringify(waHelpList.json.result.structuredContent), /WhatsAppGuidanceSecret/);

  // Verify 2A (BOOX): blocked for Work core-only, visible for Work core+notes_projects
  const booxHelpBlocked = await rpcCall(url, workCoreKey, 'tools/call', { name: 'hub_task_get', arguments: { space: 'work', id: workTaskWithBooxHelp.id } });
  assert.equal(booxHelpBlocked.json.result.structuredContent.guidance, null);
  assert.doesNotMatch(JSON.stringify(booxHelpBlocked.json.result.structuredContent), /BooxGuidanceSecretToken/);

  const booxHelpAllowed = await rpcCall(url, workFullKey, 'tools/call', { name: 'hub_task_get', arguments: { space: 'work', id: workTaskWithBooxHelp.id } });
  assert.equal(booxHelpAllowed.json.result.structuredContent.guidance.gist, 'BooxGuidanceSecretToken from handwriting');

  // Verify 2B: Mixed report excludes blocked fact & task paragraphs and omits plain-text gaps
  const mixedRepRes = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_report_get', arguments: { space: 'personal', id: mixedReportId } });
  const mixedRep = mixedRepRes.json.result.structuredContent;
  assert.equal(mixedRep.sections.length, 1);
  assert.deepEqual(mixedRep.sections[0].paragraphs.map(p => p.text), ['Permitted paragraph about shed delivery.']);
  assert.deepEqual(mixedRep.gaps, []);
  assert.doesNotMatch(JSON.stringify(mixedRep), /WhatsAppGapSecret|Blocked WhatsApp/);

  // Empty-evidence report in space with WhatsApp sources omits plain-text gaps
  const emptyRepRes = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_report_get', arguments: { space: 'personal', id: emptyEvReportId } });
  assert.deepEqual(emptyRepRes.json.result.structuredContent.gaps, []);

  // Clean Work report keeps permitted gaps
  const cleanRepRes = await rpcCall(url, workFullKey, 'tools/call', { name: 'hub_report_get', arguments: { space: 'work', id: cleanWorkReportId } });
  assert.deepEqual(cleanRepRes.json.result.structuredContent.gaps, ['PermittedWorkGap Q2 headcount not yet confirmed']);

  // Verify 2C: Project topics exclude WhatsApp-only topic and count only allowed atoms
  const projRes = await rpcCall(url, personalKey, 'tools/call', { name: 'hub_project_get', arguments: { space: 'personal', id: projId } });
  const topics = projRes.json.result.structuredContent.topics;
  assert.doesNotMatch(JSON.stringify(topics), /WhatsAppOnlyTopicSecret/);
  assert.deepEqual(topics.map(x => ({ name: x.name, n: x.n })), [
    { name: 'PermittedTopic', n: 1 },
    { name: 'SharedTopic', n: 1 },
  ]);
});

test('Re-verify 3 (M3): no-op promise keep, no-op task update (no revision bump), and write-only task_create minimal ack', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';

  const projId = uuid();
  db.crm().prepare('INSERT INTO projects (id, space, name, name_norm) VALUES (?, ?, ?, ?)')
    .run(projId, 'personal', 'SecretProjectName999', 'secretprojectname999');

  const task = tasks.create('personal', { title: 'Existing Task', notes: 'Original notes', due: '2027-02-01' }, 'hub');
  tasks.setMinutes(task.id, 30);
  const initialRevision = tasks.get(task.id).revision;

  const prom = seedPromise('personal', 'send renewal form', 'Broker');

  const { key: writeOnlyKey } = mcpKeys.createKey({ name: 'Write Only Reverify3', spaces: ['personal'], scopes: ['write'] });
  const { key: coreWriteKey } = mcpKeys.createKey({ name: 'Core+Write Reverify3', spaces: ['personal'], scopes: ['core', 'write'] });

  // 1) hub_promise_decide action='keep' with NO pending completion evidence -> error
  const keepNoEv = await rpcCall(url, coreWriteKey, 'tools/call', {
    name: 'hub_promise_decide', arguments: { space: 'personal', id: prom.atomId, action: 'keep' },
  });
  assert.equal(keepNoEv.json.result.isError, true);
  assert.match(keepNoEv.json.result.content[0].text, /no_pending_evidence/);
  assert.equal(promises.get(prom.atomId).state, 'open');

  // 2) hub_task_update with unchanged values -> rejected with no_changes and revision NOT incremented
  const noopStatus = await rpcCall(url, writeOnlyKey, 'tools/call', {
    name: 'hub_task_update',
    arguments: {
      space: 'personal',
      id: task.id,
      status: 'needsAction',
      title: 'Existing Task',
      notes: 'Original notes',
      due_date: '2027-02-01',
      minutes: 30,
    },
  });
  assert.equal(noopStatus.json.result.isError, true);
  assert.match(noopStatus.json.result.content[0].text, /no_changes/);
  assert.equal(tasks.get(task.id).revision, initialRevision, 'task revision must NOT increment on no-op update');

  // 3) hub_task_create with write-only key + project_id returns ONLY { ok: true, id, space } (no project name/title)
  const createWriteOnly = await rpcCall(url, writeOnlyKey, 'tools/call', {
    name: 'hub_task_create',
    arguments: { space: 'personal', title: 'WriteOnlyTitleSecret', project_id: projId },
  });
  assert.equal(createWriteOnly.json.result.isError, false);
  const ack = createWriteOnly.json.result.structuredContent;
  assert.deepEqual(Object.keys(ack).sort(), ['id', 'ok', 'space']);
  assert.equal(ack.ok, true);
  assert.equal(ack.space, 'personal');
  assert.ok(typeof ack.id === 'string' && ack.id.length > 0);
  assert.doesNotMatch(JSON.stringify(createWriteOnly.json.result), /SecretProjectName999|WriteOnlyTitleSecret/);
});

test('Re-verify 4 (Medium): complete error sanitization in Calendar, BOOX, WhatsApp, and Money health/problems/summaries', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const now = db.now();

  // Seed raw provider error strings across Calendar, BOOX, WhatsApp, and Money
  db.crm().prepare(`
    INSERT INTO job_runs (name, last_started, last_ok, last_error, last_error_at)
    VALUES ('calendar_sync', ?, NULL, 'GAPI_RAW_SECRET token=ya29.leak123 host=internal.corp', ?)
  `).run(now - 60, now - 30);
  db.crm().prepare(`
    INSERT INTO job_runs (name, last_started, last_ok, last_error, last_error_at)
    VALUES ('boox_capture', ?, NULL, 'DRIVE_RAW_SECRET api_key=AIzaLeak999', ?)
  `).run(now - 60, now - 30);
  db.crm().prepare(`
    INSERT INTO job_runs (name, last_started, last_ok, last_error, last_error_at)
    VALUES ('money_ledger', ?, NULL, 'SQLITE_RAW_SECRET bank_token=tok_live_999', ?)
  `).run(now - 60, now - 30);
  db.setSetting('hermes_heartbeat', JSON.stringify({
    at: now - 10, whatsapp: 'disconnected', sent: 0, failed: 1,
    last_error: 'WA_BRIDGE_RAW_SECRET socket_err=ECONNREFUSED', last_error_at: now - 10, blocked_private: false,
  }));
  db.crm().prepare(`
    INSERT INTO money_uploads (id, account, filename, mime, bytes, sha256, status, error, created_at)
    VALUES (?, 'AIB', 'stmt.png', 'image/png', 100, 'sha-err-1', 'failed', 'RAW_UPLOAD_ERR iban=IE29AIBK931152', ?)
  `).run(uuid(), now - 60);
  db.crm().prepare(`
    INSERT INTO money_insights (id, period_from, period_to, packet_hash, status, error, created_at)
    VALUES (?, '2026-12-01', '2026-12-31', 'hash-err-1', 'failed', 'RAW_INSIGHT_ERR secret_prompt_detail', ?)
  `).run(uuid(), now - 60);

  const { key: fullKey } = mcpKeys.createKey({
    name: 'Full Sanitization Check',
    spaces: ['personal', 'work'],
    scopes: ['core', 'whatsapp', 'notes_projects', 'money'],
  });

  const personalToday = await rpcCall(url, fullKey, 'tools/call', { name: 'hub_today', arguments: { space: 'personal' } });
  const workToday = await rpcCall(url, fullKey, 'tools/call', { name: 'hub_today', arguments: { space: 'work' } });
  const booxSummary = await rpcCall(url, fullKey, 'tools/call', { name: 'hub_boox_summary', arguments: { days: 7 } });
  const moneySummary = await rpcCall(url, fullKey, 'tools/call', { name: 'hub_money_summary', arguments: {} });

  const combined = JSON.stringify([
    personalToday.json.result.structuredContent,
    workToday.json.result.structuredContent,
    booxSummary.json.result.structuredContent,
    moneySummary.json.result.structuredContent,
  ]);
  assert.doesNotMatch(combined, /GAPI_RAW_SECRET|DRIVE_RAW_SECRET|SQLITE_RAW_SECRET|WA_BRIDGE_RAW_SECRET|RAW_UPLOAD_ERR|RAW_INSIGHT_ERR|ya29\.leak123|AIzaLeak999|IE29AIBK931152|bridge\.log/);

  // Calendar health uses fixed safe status code & booleans
  const calErr = personalToday.json.result.structuredContent.health.find(h => h.code === 'calendar_sync_error');
  assert.ok(calErr);
  assert.equal(calErr.ok, false);
  assert.equal(calErr.has_error, true);

  // BOOX health uses fixed safe status code & booleans
  const booxErr = booxSummary.json.result.structuredContent.health.find(h => h.code === 'boox_capture_error');
  assert.ok(booxErr);
  assert.equal(booxErr.ok, false);
  assert.equal(booxErr.has_error, true);

  // Money problems use fixed safe status code & booleans (zero raw error text)
  const moneyProblems = moneySummary.json.result.structuredContent.problems;
  assert.ok(moneyProblems.length >= 2);
  for (const p of moneyProblems) {
    assert.equal(p.ok, false);
    assert.equal(p.has_error, true);
    assert.equal(p.summary, undefined);
    assert.equal(p.text, undefined);
  }
});

test('Re-verify 5 (Low M4): strict ALLOWED_ERROR_CODES Set defaults unrecognized audit error codes to tool_error', () => {
  assert.ok(mcpKeys.ALLOWED_ERROR_CODES instanceof Set);
  assert.ok(mcpKeys.ALLOWED_ERROR_CODES.has('no_changes'));
  assert.ok(mcpKeys.ALLOWED_ERROR_CODES.has('no_pending_evidence'));
  assert.ok(mcpKeys.ALLOWED_ERROR_CODES.has('unknown_tool'));

  mcpKeys.recordAudit({ toolName: 'hub_task_update', space: 'personal', ok: false, durationMs: 5, errorCode: 'no_changes' });
  mcpKeys.recordAudit({ toolName: 'hub_task_update', space: 'personal', ok: false, durationMs: 5, errorCode: 'custom_unrecognized_snake_code' });
  mcpKeys.recordAudit({ toolName: 'hub_task_update', space: 'personal', ok: false, durationMs: 5, errorCode: 'bad code; DROP TABLE' });

  const rows = mcpKeys.recentAudit(3);
  assert.equal(rows[0].error_code, 'tool_error');
  assert.equal(rows[1].error_code, 'tool_error');
  assert.equal(rows[2].error_code, 'no_changes');
});

test('Re-verify 6 (Low M7/L1/L2): strict JSON-RPC envelope validation and Accept q-value specificity', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const { key } = mcpKeys.createKey({ name: 'Strict Envelope Key', spaces: ['personal'], scopes: ['core'] });
  const postRaw = (body, extraHeaders = {}) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, ...extraHeaders },
    body: JSON.stringify(body),
  });

  // Scalar / null / array params rejected with -32602
  for (const badParams of ['scalar', 123, true, null, []]) {
    const res = await postRaw({ jsonrpc: '2.0', id: 1, method: 'ping', params: badParams });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).error.code, -32602, `ping with params=${JSON.stringify(badParams)} must return -32602`);
  }

  // Explicit arguments: null on tools/call rejected with -32602
  const nullArgsRes = await postRaw({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'hub_tasks_list', arguments: null },
  });
  assert.equal(nullArgsRes.status, 200);
  assert.equal((await nullArgsRes.json()).error.code, -32602);

  // Mixed request+response envelopes rejected with HTTP 400 and -32600
  for (const mixed of [
    { jsonrpc: '2.0', id: 3, method: 'ping', result: {} },
    { jsonrpc: '2.0', id: 4, method: 'ping', error: { code: -32000, message: 'err' } },
    { jsonrpc: '2.0', method: 'notifications/initialized', result: {} },
  ]) {
    const res = await postRaw(mixed);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, -32600);
  }

  // Accept header q-value specificity
  for (const badAccept of [
    'application/json;q=0, */*',
    'application/*;q=0, */*',
    'application/json; q=0.0, */*; q=0.8',
    '*/*;q=0',
  ]) {
    const res = await postRaw({ jsonrpc: '2.0', id: 5, method: 'ping' }, { Accept: badAccept });
    assert.equal(res.status, 406, `Accept: ${badAccept} must return 406`);
  }

  const goodAccept = await postRaw({ jsonrpc: '2.0', id: 6, method: 'ping' }, { Accept: 'application/json;q=0.5, */*;q=0' });
  assert.equal(goodAccept.status, 200);
});

test('Re-verify 7 (Low L4): hub_boox_summary filters missing_notes strictly to [from, today] window', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const planner = require('../lib/crm/planner');
  const today = planner.dublinDate();
  const fiveDaysAgo = planner.addDays(today, -5);
  const now = db.now();
  const oldOpenedAt = now - 5 * 3600;

  db.crm().prepare(`
    INSERT INTO effects (id, module, entity_id, operation, request, status, created_at, finished_at)
    VALUES ('boox-app:win-today', 'boox_app', ?, 'day_note.open', '{}', 'done', ?, ?)
  `).run(`${today}:work`, oldOpenedAt, oldOpenedAt);
  db.crm().prepare(`
    INSERT INTO effects (id, module, entity_id, operation, request, status, created_at, finished_at)
    VALUES ('boox-app:win-old', 'boox_app', ?, 'day_note.open', '{}', 'done', ?, ?)
  `).run(`${fiveDaysAgo}:work`, oldOpenedAt, oldOpenedAt);

  const { key } = mcpKeys.createKey({ name: 'BOOX Window Key', spaces: ['work'], scopes: ['notes_projects'] });

  // 2-day window includes today, excludes 5 days ago
  const shortRes = await rpcCall(url, key, 'tools/call', { name: 'hub_boox_summary', arguments: { days: 2 } });
  const shortData = shortRes.json.result.structuredContent;
  assert.deepEqual(shortData.missing_notes.map(m => m.day), [today]);

  // 7-day window includes both
  const wideRes = await rpcCall(url, key, 'tools/call', { name: 'hub_boox_summary', arguments: { days: 7 } });
  const wideData = wideRes.json.result.structuredContent;
  assert.deepEqual(wideData.missing_notes.map(m => m.day).sort(), [fiveDaysAgo, today].sort());
});

test('H1 regression: task guidance omits gist/next/steps/why when refs.tasks.T1 references a WhatsApp-backed or cross-space sibling task (or blocked job)', async t => {
  const base = await startServer(t);
  const url = base + '/api/mcp';
  const now = db.now();

  // Seed a WhatsApp-backed sibling task, a cross-space Work task, and a permitted Personal sibling task
  const waSibling = tasks.create('personal', { title: 'WaSiblingSecretTask pick up birthday cake' }, 'whatsapp');
  const workSibling = tasks.create('work', { title: 'WorkSiblingSecretTask board memo' }, 'hub');
  const okSibling = tasks.create('personal', { title: 'Buy stamps' }, 'hub');

  // Task 1: clean Personal task whose task_help packet included the WhatsApp sibling via refs.tasks.T1
  const taskWithWaSiblingRef = tasks.create('personal', { title: 'Confirm weekend errands' }, 'hub');
  db.crm().prepare(`
    INSERT INTO task_help (task_id, space, task_print, evidence_print, status, help, refs, written_at, tried_at)
    VALUES (?, 'personal', 'p1', 'e1', 'done', ?, ?, ?, ?)
  `).run(
    taskWithWaSiblingRef.id,
    JSON.stringify({
      gist: 'WaSiblingGistSecret combine with cake pickup',
      should: { verdict: 'do', text: 'WaSiblingWhySecret needed before Saturday', refs: [] },
      behind: { text: '', refs: [] },
      options: [],
      recommend: '',
      have: [],
      steps: [{ text: 'WaSiblingStepSecret call bakery first', refs: [] }],
      draft: null,
      missing: [],
    }),
    JSON.stringify({ jobs: {}, facts: {}, sources: {}, tasks: { T1: waSibling.id }, promises: {} }),
    now,
    now,
  );

  // Task 2: clean Personal task whose task_help references a cross-space Work task via refs.tasks.T1
  const taskWithWorkSiblingRef = tasks.create('personal', { title: 'Weekend admin' }, 'hub');
  db.crm().prepare(`
    INSERT INTO task_help (task_id, space, task_print, evidence_print, status, help, refs, written_at, tried_at)
    VALUES (?, 'personal', 'p1', 'e1', 'done', ?, ?, ?, ?)
  `).run(
    taskWithWorkSiblingRef.id,
    JSON.stringify({
      gist: 'WorkSiblingGistSecret cross-space leak',
      should: { verdict: 'do', text: 'WorkSiblingWhySecret', refs: [] },
      behind: { text: '', refs: [] },
      options: [],
      recommend: '',
      have: [],
      steps: [{ text: 'WorkSiblingStepSecret', refs: [] }],
      draft: null,
      missing: [],
    }),
    JSON.stringify({ jobs: {}, facts: {}, sources: {}, tasks: { T1: workSibling.id }, promises: {} }),
    now,
    now,
  );

  // Task 3: clean Personal task whose task_help references a job containing a WhatsApp task via refs.jobs.J1
  const waJobId = uuid();
  db.crm().prepare('INSERT INTO task_jobs (id, space, title, made_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(waJobId, 'personal', 'WaJobSecretTitle', 'model', now, now);
  db.crm().prepare('UPDATE tasks SET job_id = ?, job_by = ? WHERE id = ?')
    .run(waJobId, 'model', waSibling.id);
  const taskWithWaJobRef = tasks.create('personal', { title: 'Check Saturday schedule' }, 'hub');
  db.crm().prepare(`
    INSERT INTO task_help (task_id, space, task_print, evidence_print, status, help, refs, written_at, tried_at)
    VALUES (?, 'personal', 'p1', 'e1', 'done', ?, ?, ?, ?)
  `).run(
    taskWithWaJobRef.id,
    JSON.stringify({
      gist: 'WaJobGistSecret from job context',
      should: { verdict: 'do', text: 'WaJobWhySecret', refs: [] },
      behind: { text: '', refs: [] },
      options: [],
      recommend: '',
      have: [],
      steps: [{ text: 'WaJobStepSecret', refs: [] }],
      draft: null,
      missing: [],
    }),
    JSON.stringify({ jobs: { J1: waJobId }, facts: {}, sources: {}, tasks: {}, promises: {} }),
    now,
    now,
  );

  // Task 4: clean Personal task whose task_help only references a permitted Personal sibling via refs.tasks.T1
  const taskWithOkSiblingRef = tasks.create('personal', { title: 'Post birthday card' }, 'hub');
  db.crm().prepare(`
    INSERT INTO task_help (task_id, space, task_print, evidence_print, status, help, refs, written_at, tried_at)
    VALUES (?, 'personal', 'p1', 'e1', 'done', ?, ?, ?, ?)
  `).run(
    taskWithOkSiblingRef.id,
    JSON.stringify({
      gist: 'Post card after buying stamps',
      should: { verdict: 'do', text: 'Quick errand with stamps', refs: [] },
      behind: { text: '', refs: [] },
      options: [],
      recommend: '',
      have: [],
      steps: [{ text: 'Pick up stamps at post office', refs: [] }],
      draft: null,
      missing: [],
    }),
    JSON.stringify({ jobs: {}, facts: {}, sources: {}, tasks: { T1: okSibling.id }, promises: {} }),
    now,
    now,
  );

  const { key: personalKey } = mcpKeys.createKey({
    name: 'Personal Sibling H1',
    spaces: ['personal'],
    scopes: ['core', 'whatsapp'],
  });
  const { key: bothSpacesKey } = mcpKeys.createKey({
    name: 'Both Spaces Sibling H1',
    spaces: ['personal', 'work'],
    scopes: ['core', 'whatsapp'],
  });

  // 1) WhatsApp-backed sibling in refs.tasks.T1 -> guidance (gist, next, steps, why) omitted completely
  const waSibRes = await rpcCall(url, personalKey, 'tools/call', {
    name: 'hub_task_get', arguments: { space: 'personal', id: taskWithWaSiblingRef.id },
  });
  assert.equal(waSibRes.json.result.isError, false);
  const waSibData = waSibRes.json.result.structuredContent;
  assert.equal(waSibData.guidance, null);
  assert.equal(waSibData.help_next, null);
  assert.equal(waSibData.help_verdict, null);
  assert.doesNotMatch(JSON.stringify(waSibData), /WaSiblingGistSecret|WaSiblingWhySecret|WaSiblingStepSecret/);

  // 2) Cross-space Work sibling in refs.tasks.T1 -> guidance omitted even for multi-space key querying Personal
  const workSibRes = await rpcCall(url, bothSpacesKey, 'tools/call', {
    name: 'hub_task_get', arguments: { space: 'personal', id: taskWithWorkSiblingRef.id },
  });
  assert.equal(workSibRes.json.result.isError, false);
  assert.equal(workSibRes.json.result.structuredContent.guidance, null);
  assert.doesNotMatch(JSON.stringify(workSibRes.json.result.structuredContent), /WorkSiblingGistSecret|WorkSiblingWhySecret|WorkSiblingStepSecret/);

  // 3) Job containing WhatsApp task in refs.jobs.J1 -> guidance omitted
  const waJobRes = await rpcCall(url, personalKey, 'tools/call', {
    name: 'hub_task_get', arguments: { space: 'personal', id: taskWithWaJobRef.id },
  });
  assert.equal(waJobRes.json.result.isError, false);
  assert.equal(waJobRes.json.result.structuredContent.guidance, null);
  assert.doesNotMatch(JSON.stringify(waJobRes.json.result.structuredContent), /WaJobGistSecret|WaJobWhySecret|WaJobStepSecret/);

  // 4) hub_tasks_list does not leak any blocked sibling/job guidance
  const listRes = await rpcCall(url, personalKey, 'tools/call', {
    name: 'hub_tasks_list', arguments: { space: 'personal' },
  });
  assert.doesNotMatch(
    JSON.stringify(listRes.json.result.structuredContent),
    /WaSiblingGistSecret|WaSiblingWhySecret|WaSiblingStepSecret|WorkSiblingGistSecret|WaJobGistSecret/,
  );

  // 5) Permitted Personal sibling in refs.tasks.T1 -> guidance IS preserved
  const okSibRes = await rpcCall(url, personalKey, 'tools/call', {
    name: 'hub_task_get', arguments: { space: 'personal', id: taskWithOkSiblingRef.id },
  });
  assert.equal(okSibRes.json.result.isError, false);
  const g = okSibRes.json.result.structuredContent.guidance;
  assert.equal(g.gist, 'Post card after buying stamps');
  assert.equal(g.why, 'Quick errand with stamps');
  assert.equal(g.next, 'Pick up stamps at post office');
  assert.deepEqual(g.steps, ['Pick up stamps at post office']);
});
