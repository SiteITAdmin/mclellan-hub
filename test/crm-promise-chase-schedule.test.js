'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-promise-chase-schedule-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const { crm, _reset } = require('../lib/crm/db');
const promises = require('../lib/crm/promises');
const tasks = require('../lib/crm/tasks');
const { epoch } = require('../lib/crm/planner');

const christmas = '2026-12-25';
const monday = '2026-12-28';
const tuesday = '2026-12-29';
const created = Date.parse('2026-12-25T10:53:28Z') / 1000;
const legacyReflow = Date.parse('2026-12-25T12:45:57Z') / 1000;
const poll = epoch('2026-12-27');

beforeEach(() => { _reset(); fs.rmSync(process.env.CRM_DB_PATH, { force: true }); });
after(() => { _reset(); fs.rmSync(tmp, { recursive: true, force: true }); });

function promise(id, space, { direction = 'owed_to_me', due = null } = {}) {
  const db = crm();
  db.prepare("INSERT INTO atoms (id, space, statement, said_at) VALUES (?, ?, 'Send the quote', ?)").run(id, space, created);
  db.prepare(`INSERT INTO promises (atom_id, space, direction, action, due, certainty, state, said_at)
    VALUES (?, ?, ?, 'Send the quote', ?, 'clear', 'open', ?)`).run(id, space, direction, due, created);
}

function priorChase(id, { space = 'work', changed = legacyReflow, revision = 2, chaseDue, edited = false } = {}) {
  const db = crm();
  promise(id, space);
  const snapshot = db.prepare(`INSERT INTO sources (id, space, kind, origin, external_id, occurred_at, text)
    VALUES (?, ?, 'task', 'crm_task', ?, ?, ?)`);
  snapshot.run(`${id}-first`, space, `${id}:first`, created, `Send the quote\n\nDue date: ${christmas}`);
  snapshot.run(`${id}-current`, space, `${id}:current`, changed, `${edited ? 'Review' : 'Send'} the quote\n\nDue date: ${monday}`);
  db.prepare(`INSERT INTO tasks (id, space, title, due, origin, revision, created_at, updated_at, source_id)
    VALUES (?, ?, 'Send the quote', ?, 'promise', ?, ?, ?, ?)`).run(id, space, monday, revision, created, changed, `${id}-current`);
  db.prepare('UPDATE promises SET task_id = ? WHERE atom_id = ?').run(id, id);
  db.prepare(`INSERT INTO effects (id, module, entity_id, operation, status, request)
    VALUES (?, 'crm_promises', ?, 'task.create', 'done', ?)`).run(`${id}-create`, id, JSON.stringify({ atomId: id, direction: 'owed_to_me', chaseDue }));
}

test('new chase deadlines use the space-specific holiday schedule and keep the original promise due date', () => {
  promise('work', 'work', { due: christmas });
  promise('personal', 'personal');
  promise('promised', 'work', { direction: 'mine', due: monday });
  assert.equal(promises.makeTask('work', epoch(monday)).due, tuesday);
  assert.equal(promises.makeTask('personal', epoch(monday)).due, monday);
  assert.equal(promises.makeTask('promised', epoch(monday)).due, monday);
  assert.equal(promises.get('work').due, christmas);
});

test('reflows only untouched automatic Work chase dates and records the resulting revision', async () => {
  priorChase('work-legacy');
  priorChase('work-new', { revision: 1, chaseDue: monday });
  priorChase('work-manual', { changed: legacyReflow + 1 });
  priorChase('work-edited', { edited: true });
  priorChase('work-later-revision', { revision: 3 });
  priorChase('personal', { space: 'personal' });

  await promises.run({ t: poll });
  await promises.run({ t: poll });
  for (const id of ['work-legacy', 'work-new']) assert.equal(tasks.get(id).due, tuesday);
  for (const id of ['work-manual', 'work-edited', 'work-later-revision', 'personal']) assert.equal(tasks.get(id).due, monday);
  const reflows = () => crm().prepare(`SELECT entity_id AS id, json_extract(request, '$.legacy') AS legacy,
    json_extract(result, '$.revision') AS revision FROM effects WHERE operation = 'task.reschedule' ORDER BY entity_id, revision`).all();
  assert.deepEqual(reflows(), [
    { id: 'work-legacy', legacy: 1, revision: 3 },
    { id: 'work-new', legacy: 0, revision: 2 },
  ]);

  tasks.edit('work-new', { due: tuesday });
  crm().prepare(`INSERT INTO calendar_events (id, calendar_id, space, title, start_at, end_at, all_day, solo)
    VALUES ('leave', 'primary', 'personal', 'Annual leave', ?, ?, 1, 1)`).run(epoch(tuesday), epoch('2026-12-30'));
  await promises.run({ t: poll });
  assert.equal(tasks.get('work-legacy').due, '2026-12-30', 'the receipt preserves attribution through future calendar changes');
  assert.equal(tasks.get('work-new').due, tuesday, 'a date set explicitly stays even when its value is unchanged');
  assert.equal(reflows().length, 3);
});
