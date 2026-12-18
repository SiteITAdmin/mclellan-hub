'use strict';
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-tasks-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/crm/db');
const tasks = require('../lib/crm/tasks');
const sync = require('../lib/crm/tasks-sync');
const copy = x => JSON.parse(JSON.stringify(x));
let api;

function fakeGoogle() {
  let n = 0;
  const lists = [{ id: 'old', title: 'My Tasks' }, { id: 'work', title: 'Work' }, { id: 'personal', title: 'Personal' }];
  const rows = { old: [], work: [], personal: [] }, calls = [];
  const version = t => ({ ...t, etag: `v${++n}`, updated: new Date().toISOString() });
  const add = (list, fields) => { const t = version({ id: `g${++n}`, title: 'Google task', notes: '', status: 'needsAction', ...fields }); rows[list].push(t); return t; };
  const find = p => rows[p.tasklist].find(t => t.id === p.task);
  const check = (p, o) => { if (o?.headers?.['If-Match'] !== find(p).etag) throw Object.assign(new Error('Precondition Failed'), { code: 412 }); };
  return { rows, lists, calls, add, version,
    tasklists: {
      list: async p => { const start = Number(p.pageToken || 0); return { data: { items: copy(lists.slice(start, start + 2)), nextPageToken: start + 2 < lists.length ? String(start + 2) : undefined } }; },
      insert: async p => { calls.push(['list.insert', copy(p)]); const t = { id: `list${++n}`, ...p.requestBody }; lists.push(t); rows[t.id] = []; return { data: t }; },
      patch: async p => { calls.push(['list.patch', copy(p)]); const l = lists.find(x => x.id === p.tasklist); if (!l) throw Object.assign(new Error('Not found'), { code: 404 }); Object.assign(l, p.requestBody); return { data: copy(l) }; },
    },
    tasks: {
      list: async p => { assert.equal(p.showCompleted, true); assert.equal(p.showHidden, true); assert.equal(p.showDeleted, true); const start = Number(p.pageToken || 0), all = rows[p.tasklist]; return { data: { items: copy(all.slice(start, start + 2)), nextPageToken: start + 2 < all.length ? String(start + 2) : undefined } }; },
      get: async p => { const t = find(p); if (!t) throw Object.assign(new Error('Not found'), { code: 404 }); return { data: copy(t) }; },
      insert: async p => { calls.push(['insert', copy(p)]); return { data: copy(add(p.tasklist, { ...p.requestBody, ...(p.parent ? { parent: p.parent } : {}) })) }; },
      patch: async (p, o) => { calls.push(['patch', copy(p)]); check(p, o); Object.assign(find(p), version(p.requestBody)); return { data: copy(find(p)) }; },
      move: async p => {
        calls.push(['move', copy(p)]);
        const list = rows[p.tasklist];
        const idx = list.findIndex(t => t.id === p.task);
        if (idx < 0) throw Object.assign(new Error('Not found'), { code: 404 });
        const item = list[idx];
        const prevParent = item.parent;
        const dest = p.destinationTasklist || p.tasklist;
        if (dest !== p.tasklist) {
          list.splice(idx, 1);
          rows[dest].push(item);
          // Simulate Google moving subtasks along with a moved parent task.
          for (let i = list.length - 1; i >= 0; i--) {
            if (list[i].parent === item.id) {
              const [child] = list.splice(i, 1);
              Object.assign(child, version({}));
              rows[dest].push(child);
            }
          }
        }
        if (p.parent) item.parent = p.parent;
        else delete item.parent;
        // Real Google Tasks bumps a parent's ETag when a subtask is attached or detached.
        if (prevParent && prevParent !== item.parent) {
          const oldP = list.find(t => t.id === prevParent);
          if (oldP) Object.assign(oldP, version({}));
        }
        if (item.parent && item.parent !== prevParent) {
          const newP = rows[dest].find(t => t.id === item.parent);
          if (newP) Object.assign(newP, version({}));
        }
        Object.assign(item, version({}));
        return { data: copy(item) };
      },
      delete: async (p, o) => {
        calls.push(['delete', copy(p)]);
        check(p, o);
        const item = find(p);
        Object.assign(item, version({ deleted: true }));
        if (item.parent) {
          const par = rows[p.tasklist].find(t => t.id === item.parent);
          if (par) Object.assign(par, version({}));
        }
        // Simulate Google deleting subtasks when their parent is deleted.
        for (const child of rows[p.tasklist]) {
          if (child.parent === item.id && !child.deleted) Object.assign(child, version({ deleted: true }));
        }
        return { data: {} };
      },
    },
  };
}
beforeEach(() => { db._reset(); fs.rmSync(process.env.CRM_DB_PATH, { force: true }); api = fakeGoogle(); });
after(() => { db._reset(); fs.rmSync(tmp, { recursive: true, force: true }); });
const run = () => sync.run({ api });

test('two-way create, edit, date clear, complete, reopen, delete; effects attributed and repeat passes idle', async () => {
  const t = tasks.create('work', { title: 'Send figures', due: '2026-11-02' });
  await run();
  let local = tasks.get(t.id), remote = api.rows.work[0];
  assert.ok(local.google_id);
  assert.match(remote.notes, new RegExp(`/crm/work/tasks/${t.id}`));
  assert.equal(remote.due, '2026-11-02T00:00:00.000Z');
  await run(); assert.equal(api.calls.length, 1);
  tasks.edit(t.id, { notes: 'Bring licence numbers', due: null });
  await run(); assert.equal(remote.due, null); assert.match(remote.notes, /Bring licence numbers/);
  Object.assign(remote, api.version({ title: 'Google title', status: 'completed', hidden: true }));
  await run(); assert.equal(tasks.get(t.id).title, 'Google title'); assert.equal(tasks.get(t.id).status, 'completed');
  tasks.edit(t.id, { status: 'needsAction' }); await run(); assert.equal(remote.status, 'needsAction');
  tasks.edit(t.id, { status: 'completed' }); await run(); assert.equal(remote.status, 'completed');
  tasks.edit(t.id, { status: 'deleted' }); await run(); assert.equal(remote.deleted, true);
  await run(); assert.equal(tasks.list('work').length, 0);
  assert.ok(db.crm().prepare('SELECT * FROM effects').all().every(e => e.module === 'crm_tasks_sync' && e.status === 'done'));
});

test('Google imports all pages, including cleared completed tasks, without writes; old lists untouched', async () => {
  for (let i = 0; i < 5; i++) api.add('work', { title: `Remote ${i}`, ...(i === 4 ? { status: 'completed', hidden: true } : {}) });
  api.add('old', { title: 'Do not import' });
  api.add('personal', { title: 'Personal task' });
  await run();
  assert.equal(tasks.list('work').length, 4); assert.equal(tasks.list('work', { status: 'completed' }).length, 1);
  assert.equal(tasks.list('personal').length, 1); assert.equal(api.calls.length, 0);
  const imported = tasks.list('personal')[0]; tasks.edit(imported.id, { title: 'Changed here' }); await run();
  assert.equal(api.rows.personal[0].title, 'Changed here');
});

test('a start date is Hub scheduling input and survives Google changes to the task', async () => {
  const remote = api.add('personal', { title: 'Call when the quote arrives', due: '2027-01-15T00:00:00.000Z' });
  await run();
  const [task] = tasks.list('personal');
  assert.equal(task.start_date, null);
  for (const invalid of ['2027-02-29', '2027-01-01T00:00:00Z', ['2027-01-01']]) {
    assert.throws(() => tasks.edit(task.id, { start_date: invalid }), /valid start date/);
  }
  const saved = tasks.edit(task.id, { start_date: '2027-01-12', original_start_date: '' });
  assert.equal(saved.revision, task.revision);
  assert.equal(saved.source_id, task.source_id);
  assert.throws(() => tasks.edit(task.id, { start_date: '2027-01-11', original_start_date: '' }), /start date changed/);
  await run();
  assert.deepEqual(api.calls, []);
  Object.assign(remote, api.version({ due: '2027-01-18T00:00:00.000Z' }));
  await run();
  assert.equal(tasks.get(task.id).start_date, '2027-01-12');
  assert.equal(tasks.get(task.id).due, '2027-01-18');
});

test('independent changes merge; same-field conflict preserves the Hub value for review', async () => {
  const t = tasks.create('work', { title: 'Baseline', notes: 'Original' }); await run();
  const r = api.rows.work[0];
  tasks.edit(t.id, { title: 'Hub title' }); Object.assign(r, api.version({ notes: 'Google notes' }));
  await run(); assert.equal(r.title, 'Hub title'); assert.match(r.notes, /Google notes/);
  tasks.edit(t.id, { title: 'Hub conflicting title' }); Object.assign(r, api.version({ title: 'Google conflicting title' }));
  await run(); assert.equal(tasks.get(t.id).title, 'Google conflicting title');
  assert.equal(JSON.parse(tasks.get(t.id).conflict).title.hub, 'Hub conflicting title');
  tasks.edit(t.id, { title: 'Chosen final title' }); await run(); assert.equal(tasks.get(t.id).conflict, '');
});

test('remote deletion wins over queued local edits and stays terminal; missing tombstone confirmed with GET', async () => {
  const t = tasks.create('work', { title: 'Terminal' }); await run();
  tasks.edit(t.id, { title: 'Stale edit' }); api.rows.work.splice(0, 1);
  await run(); assert.equal(tasks.get(t.id).status, 'deleted');
  await run(); assert.equal(api.calls.filter(c => c[0] === 'insert').length, 1);
  assert.throws(() => tasks.edit(t.id, { status: 'needsAction' }), /deleted/);
});

test('a failed page cannot trigger missing-task deletes or writes; Personal still syncs', async () => {
  const t = tasks.create('work', { title: 'Keep me' }); await run(); tasks.edit(t.id, { title: 'Queued' });
  const original = api.tasks.list;
  api.tasks.list = async p => { if (p.tasklist === 'work') throw new Error('network down'); return original(p); };
  tasks.create('personal', { title: 'Personal still runs' });
  await assert.rejects(run(), /network down/);
  assert.equal(tasks.get(t.id).status, 'needsAction'); assert.equal(api.rows.work[0].title, 'Keep me');
  assert.equal(api.rows.personal.length, 1); assert.match(require('../lib/crm/runs').all().tasks_sync.last_error, /network down/);
});

test('lost create response recovers by marker; local edit while request was in flight survives', async () => {
  const t = tasks.create('work', { title: 'Original request' });
  const insert = api.tasks.insert;
  api.tasks.insert = async p => { await insert(p); tasks.edit(t.id, { title: 'Edited during request' }); throw new Error('socket hang up'); };
  await assert.rejects(run(), /socket hang up/); assert.equal(tasks.get(t.id).google_id, null);
  api.tasks.insert = insert;
  await run(); assert.equal(api.rows.work.length, 1); assert.equal(api.rows.work[0].title, 'Edited during request');
  assert.equal(tasks.get(t.id).revision, tasks.get(t.id).synced_revision);
});

test('uncertain create with no remote match pauses, never blindly inserts again', async () => {
  const t = tasks.create('work', { title: 'Uncertain' }); let attempts = 0;
  api.tasks.insert = async () => { attempts++; throw new Error('timeout'); };
  await assert.rejects(run(), /timeout/); await assert.rejects(run(), /Automatic recreation is paused/);
  assert.equal(attempts, 1); assert.match(tasks.get(t.id).sync_error, /duplicate/);
});

test('ETag blocks mid-sync remote edits; a later pass merges the newer copy', async () => {
  const t = tasks.create('work', { title: 'First' }); await run(); tasks.edit(t.id, { title: 'Hub new' });
  const patch = api.tasks.patch;
  api.tasks.patch = async (p, o) => { Object.assign(api.rows.work[0], api.version({ title: 'Google race' })); return patch(p, o); };
  await assert.rejects(run(), /Google changed/); assert.equal(api.rows.work[0].title, 'Google race');
  api.tasks.patch = patch; await run(); assert.equal(tasks.get(t.id).title, 'Google race');
  assert.match(tasks.get(t.id).conflict, /Hub new/);
});

test('successful write acknowledgements preserve edits made while awaiting Google', async () => {
  const t = tasks.create('work', { title: 'Original' });
  const insert = api.tasks.insert;
  api.tasks.insert = async p => { const r = await insert(p); tasks.edit(t.id, { title: 'Later edit' }); return r; };
  await run(); assert.equal(tasks.get(t.id).title, 'Later edit'); assert.equal(tasks.detail(tasks.get(t.id)).pending, true);
  await run(); assert.equal(api.rows.work[0].title, 'Later edit'); assert.equal(tasks.detail(tasks.get(t.id)).pending, false);
});

test('list reuse, missing-list refusal, duplicate names, and lost list-create recovery', async () => {
  await run(); api.lists.splice(api.lists.findIndex(l => l.id === 'work'), 1);
  await assert.rejects(run(), /list is missing/); assert.equal(api.calls.length, 0);
  db.crm().prepare('DELETE FROM settings').run(); api.lists.push({ id: 'p2', title: 'Personal' });
  await assert.rejects(run(), /More than one/);
  api.lists.splice(api.lists.findIndex(l => l.id === 'p2'), 1);
  db.crm().prepare('DELETE FROM settings').run(); api.lists.splice(api.lists.findIndex(l => l.title === 'Work'), 1);
  db.crm().prepare('DELETE FROM effects').run();
  const insert = api.tasklists.insert;
  api.tasklists.insert = async p => { await insert(p); throw new Error('lost list reply'); };
  await assert.rejects(run(), /lost list reply/); api.tasklists.insert = insert;
  await run(); assert.equal(api.lists.filter(l => l.title === 'Work').length, 1);
});

test('one sync lease across processes and stale leases expire', async () => {
  db.setSetting('tasks_sync_lock', JSON.stringify({ token: 'other', until: db.now() + 60 }));
  assert.deepEqual(await run(), { busy: true });
  db.setSetting('tasks_sync_lock', JSON.stringify({ token: 'dead', until: db.now() - 1 }));
  await run(); assert.equal(db.setting('tasks_sync_lock'), null);
});

test('task context derives from current task evidence, belongs to one space, and reaches organisation and department', () => {
  const identity = require('../lib/crm/identity'), orgs = require('../lib/crm/orgs'), review = require('../lib/crm/review');
  const org = orgs.createOrg('work', 'Example Hospital');
  const p = identity.createPerson({ space: 'work', name: 'Alice Sample', orgId: org.id });
  const dept = orgs.addUnit(org.id, { name: 'IT' }); orgs.setPersonUnit(p.id, dept.id);
  const project = review.createProject('work', 'Migration');
  const other = review.createProject('personal', 'Home');
  assert.throws(() => tasks.create('work', { title: 'Bad link', projectId: other.id }), /same space/);
  assert.throws(() => tasks.create('work', { title: 'Bad date', due: '2026-02-30' }), /valid due date/);
  const t = tasks.create('work', { title: 'Ask Alice Sample about Migration', personId: p.id, projectId: project.id });
  assert.equal(tasks.list('work', { orgId: org.id }).length, 1);
  assert.equal(tasks.list('work', { unitId: dept.id }).length, 1);
  const auto = tasks.create('work', { title: 'Alice Sample will send the Migration figures' });
  require('../lib/crm/atoms').applyAtoms(auto.source_id, [{ statement: 'Alice Sample will send the Migration figures', quote: 'Alice Sample will send the Migration figures', kind: 'promise', confidence: 'high', people: ['Alice Sample'], projects: ['Migration'] }]);
  assert.equal(tasks.list('work', { personId: p.id }).length, 2);
  assert.equal(tasks.list('work', { projectId: project.id }).length, 2);
  tasks.edit(auto.id, { title: 'Book a taxi' }); assert.equal(tasks.list('work', { personId: p.id }).length, 1);
  assert.throws(() => tasks.edit(t.id, { title: 'Stale browser', revision: 0 }), /Reload/);
});

test('Current and Starting later split open tasks at Dublin midnight, even within a Job', t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-06-10T23:15:00Z')); // 11 June in Dublin
  const create = (title, start_date) => tasks.create('work', { title, start_date });
  create('Anytime');
  create('Yesterday', '2026-06-10');
  const today = create('Today', '2026-06-11');
  const later = create('Tomorrow', '2026-06-12');
  const job = require('../lib/crm/task-jobs').fromHelp(today.id, { id: 'new', title: 'Workshop', with: [later.id] });
  assert.ok(job);
  const titles = filter => tasks.list('work', { filter }).map(task => task.title).sort();
  assert.deepEqual(titles(), ['Anytime', 'Today', 'Tomorrow', 'Yesterday']);
  assert.deepEqual(titles('current'), ['Anytime', 'Today', 'Yesterday']);
  assert.deepEqual(titles('deferred'), ['Tomorrow']);
});

test('task screens and forms render, enforce space/auth/origin, escape text and preserve rejected input', async () => {
  const express = require('express'); const app = express();
  app.set('views', path.join(__dirname, '../views')); app.set('view engine', 'ejs'); app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => { req.portfolioUser = 'douglas'; req.session = { adminUser: req.headers['x-no-auth'] ? null : 'douglas' }; next(); });
  app.use(require('../routes/crm'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const t = tasks.create('work', { title: '<script>alert(1)</script>' });
    for (const route of ['/crm/work/tasks', '/crm/personal/tasks', '/crm/work/tasks?status=completed', '/crm/work/tasks/new', `/crm/work/tasks/${t.id}`]) {
      const r = await fetch(base + route); assert.equal(r.status, 200, route); assert.match(await r.text(), /<h1/);
    }
    const html = await (await fetch(base + `/crm/work/tasks/${t.id}`)).text(); assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.equal((await fetch(base + `/crm/personal/tasks/${t.id}`)).status, 404);
    assert.equal((await fetch(base + '/crm/work/tasks', { headers: { 'x-no-auth': '1' }, redirect: 'manual' })).status, 302);
    const post = (route, data, origin = base) => fetch(base + route, { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data), redirect: 'manual' });
    assert.equal((await post(`/crm/work/tasks/${t.id}/complete`, {}, 'https://evil.invalid')).status, 403);
    assert.equal((await post(`/crm/personal/tasks/${t.id}/complete`, {})).status, 404);
    const bad = await post('/crm/work/tasks', { title: 'Keep my draft', due: 'invalid' }); assert.equal(bad.status, 400); assert.match(await bad.text(), /Keep my draft/);
    assert.equal((await post(`/crm/work/tasks/${t.id}/complete`, { revision: t.revision })).status, 302); assert.equal(tasks.get(t.id).status, 'completed');
    const planner = require('../lib/crm/planner');
    const start = planner.addDays(planner.local(db.now()).date, 45);
    const added = await post('/crm/work/tasks', { title: 'Wait for the workshop', start_date: start });
    assert.equal(added.status, 302);
    const taskPage = added.headers.get('location');
    const id = taskPage.split('/').pop();
    assert.equal(tasks.get(id).start_date, start);
    assert.match(await (await fetch(base + taskPage)).text(), new RegExp(`name="start_date" value="${start}"`));
    assert.match(await (await fetch(base + '/crm/work/tasks?filter=deferred')).text(), /Wait for the workshop/);
    tasks.create('work', { title: 'Prepare workshop slides' });
    const open = await (await fetch(base + '/crm/work/tasks?q=workshop')).text();
    assert.match(open, /aria-current="page">Open<\/a>/);
    assert.match(open, /Wait for the workshop/);
    assert.match(open, /href="\/crm\/work\/tasks\?filter=current&amp;q=workshop"\s*>Current<\/a>/);
    const current = await (await fetch(base + '/crm/work/tasks?filter=current&q=workshop')).text();
    assert.match(current, /aria-current="page">Current<\/a>/);
    assert.match(current, /name="filter" value="current"/);
    assert.match(current, /Prepare workshop slides/);
    assert.doesNotMatch(current, /Wait for the workshop/);
    const taskRow = new RegExp(`class="what" href="${taskPage}"`);
    assert.doesNotMatch(await (await fetch(base + '/crm/work')).text(), taskRow);
    assert.match(await (await fetch(base + '/crm/work/tasks/review')).text(), /Clear start date/);
    assert.equal((await post('/crm/work/tasks/review', { task: id, do: 'clear-start', original_start_date: start })).status, 302);
    assert.equal(tasks.get(id).start_date, null);
    assert.match(await (await fetch(base + '/crm/work')).text(), taskRow);
    assert.equal((await post(taskPage + '/edit', { title: 'Wait for the workshop', start_date: start, original_start_date: '' })).status, 302);
    assert.equal(tasks.get(id).start_date, start);
    const later = planner.addDays(start, 7);
    assert.equal((await post('/crm/work/tasks/review', { task: id, do: 'start', start_date: later, original_start_date: start })).status, 302);
    assert.equal(tasks.get(id).start_date, later);
  } finally { await new Promise(r => server.close(r)); }
});


test('full-size imported Google notes survive completion without truncation', async () => {
  api.add('work', { notes: 'a'.repeat(8192) }); await run();
  const t = tasks.list('work')[0]; tasks.edit(t.id, { status: 'completed' }); await run();
  assert.equal(api.rows.work[0].notes.length, 8192); assert.equal(api.rows.work[0].status, 'completed');
});

test('all CRM projects get plain-named Google lists with collision disambiguation, reuse, and missing-list safety', async () => {
  const review = require('../lib/crm/review');
  api.lists.push({ id: 'existing-wds', title: 'Wicklow Dementia Support' });
  api.rows['existing-wds'] = [];

  const m365 = review.createProject('work', 'M365 Rollout');
  const wds = review.createProject('personal', 'Wicklow Dementia Support');
  const finWork = review.createProject('work', 'Finance');
  const finPersonal = review.createProject('personal', 'Finance');
  const workProj = review.createProject('work', 'Work');

  await run();
  const row = id => db.crm().prepare('SELECT * FROM projects WHERE id = ?').get(id);
  assert.equal(row(wds.id).google_list_id, 'existing-wds');
  assert.equal(row(m365.id).google_list_title, 'M365 Rollout');
  assert.equal(row(finWork.id).google_list_title, 'Finance (Work)');
  assert.equal(row(finPersonal.id).google_list_title, 'Finance (Personal)');
  assert.equal(row(workProj.id).google_list_title, 'Work (Work)');

  // Repeat pass creates nothing new.
  const callCount = api.calls.length;
  await run();
  assert.equal(api.calls.length, callCount);

  // Missing project list pauses that project visibly while other lists keep syncing.
  const m365ListId = row(m365.id).google_list_id;
  api.lists.splice(api.lists.findIndex(l => l.id === m365ListId), 1);
  const wdsTask = tasks.create('personal', { title: 'Draft WDS minutes', projectId: wds.id });
  await assert.rejects(run(), /M365 Rollout Google Tasks list is missing/);
  assert.equal(tasks.get(wdsTask.id).google_list_id, 'existing-wds');
  assert.equal(api.rows['existing-wds'].length, 1);
});

test('tasks route to project lists in both directions without ping-pong when unfiled', async () => {
  const review = require('../lib/crm/review');
  const m365 = review.createProject('work', 'M365 Rollout');
  const infra = review.createProject('work', 'Infrastructure');
  await run();
  const m365List = db.crm().prepare('SELECT google_list_id FROM projects WHERE id = ?').get(m365.id).google_list_id;
  const infraList = db.crm().prepare('SELECT google_list_id FROM projects WHERE id = ?').get(infra.id).google_list_id;

  // Hub create with project goes straight to the project's Google list.
  const t = tasks.create('work', { title: 'Audit Teams guests', projectId: m365.id });
  await run();
  assert.equal(tasks.get(t.id).google_list_id, m365List);
  assert.equal(api.rows[m365List].length, 1);
  assert.equal(api.rows.work.length, 0);

  // Changing project in Hub moves the task in Google via tasks.move.
  tasks.edit(t.id, { context: { projectId: infra.id } });
  await run();
  assert.equal(tasks.get(t.id).google_list_id, infraList);
  assert.equal(api.rows[m365List].length, 0);
  assert.equal(api.rows[infraList].length, 1);

  // Creating a task directly in a project list in Google imports it into that project with 0 write-backs.
  api.calls.length = 0;
  api.add(m365List, { title: 'Added on phone in M365' });
  await run();
  assert.equal(api.calls.length, 0);
  const imported = tasks.list('work', { projectId: m365.id });
  assert.equal(imported.length, 1);
  assert.equal(imported[0].title, 'Added on phone in M365');
  assert.equal(imported[0].context.projectId, m365.id);

  // Dragging a task from Work into a project list in Google files it under that project.
  const loose = tasks.create('work', { title: 'Check M365 licences' });
  await run();
  assert.equal(tasks.get(loose.id).google_list_id, 'work');
  const [movedItem] = api.rows.work.splice(0, 1);
  api.rows[m365List].push(movedItem);
  await run();
  assert.equal(tasks.get(loose.id).google_list_id, m365List);
  assert.equal(JSON.parse(tasks.get(loose.id).context).projectId, m365.id);
  assert.equal(tasks.get(loose.id).status, 'needsAction');

  // Single inferred atom_project routes automatically, and dragging back to Work in Google pins it unfiled (no ping-pong).
  const auto = tasks.create('work', { title: 'Review M365 Rollout security' });
  require('../lib/crm/atoms').applyAtoms(auto.source_id, [{
    statement: 'Review M365 Rollout security', quote: 'Review M365 Rollout security',
    kind: 'fact', confidence: 'high', people: [], projects: ['M365 Rollout'],
  }]);
  await run();
  assert.equal(tasks.get(auto.id).google_list_id, m365List);
  const autoIdx = api.rows[m365List].findIndex(r => r.id === tasks.get(auto.id).google_id);
  const [draggedBack] = api.rows[m365List].splice(autoIdx, 1);
  api.rows.work.push(draggedBack);
  await run();
  assert.equal(tasks.get(auto.id).google_list_id, 'work');
  assert.equal(tasks.get(auto.id).project_unfiled, 1);
  api.calls.length = 0;
  await run();
  assert.equal(api.calls.length, 0);
  assert.equal(tasks.get(auto.id).google_list_id, 'work');
});

test('jobs sync two-way as Google parent tasks with subtasks, completion, rename, add/remove, and safe dissolve', async () => {
  const review = require('../lib/crm/review');
  const taskJobs = require('../lib/crm/task-jobs');
  const m365 = review.createProject('work', 'M365 Rollout');
  await run();
  const m365List = db.crm().prepare('SELECT google_list_id FROM projects WHERE id = ?').get(m365.id).google_list_id;

  const t1 = tasks.create('work', { title: 'Audit group owners', projectId: m365.id });
  const t2 = tasks.create('work', { title: 'Lock draft folder permissions' });
  const jobId = db.crm().prepare('SELECT id FROM task_jobs').get()?.id;
  assert.equal(jobId, undefined);
  const job = (() => {
    const id = require('../lib/id').uuid();
    db.crm().prepare("INSERT INTO task_jobs (id, space, title, goal, made_by) VALUES (?, 'work', 'Fix NCHD roster permissions', 'Only leads can edit draft rosters', 'model')").run(id);
    return taskJobs.get(id);
  })();
  taskJobs.addByHand(t1.id, job.id);
  taskJobs.addByHand(t2.id, job.id);

  await run();
  const syncedJob = taskJobs.get(job.id);
  assert.ok(syncedJob.google_id);
  assert.equal(syncedJob.google_list_id, m365List);
  // Both subtasks sit under the Job parent in the project list, and the Job parent is NOT imported as a regular task.
  assert.equal(tasks.get(t1.id).google_list_id, m365List);
  assert.equal(tasks.get(t2.id).google_list_id, m365List);
  assert.equal(JSON.parse(tasks.get(t1.id).remote_json).parent, syncedJob.google_id);
  assert.equal(JSON.parse(tasks.get(t2.id).remote_json).parent, syncedJob.google_id);
  assert.equal(tasks.list('work').length, 2);

  // Repeat pass is completely idle.
  api.calls.length = 0;
  await run();
  assert.equal(api.calls.length, 0);

  // Renaming the Job parent in Google updates the Hub job and locks Douglas's name.
  const jobRemote = api.rows[m365List].find(r => r.id === syncedJob.google_id);
  Object.assign(jobRemote, api.version({ title: 'Lock down NCHD rosters' }));
  await run();
  assert.equal(taskJobs.get(job.id).title, 'Lock down NCHD rosters');
  assert.equal(taskJobs.get(job.id).title_by, 'douglas');

  // Adding a subtask under the Job parent in Google imports it into the Job and project.
  api.add(m365List, { title: 'Email roster leads', parent: syncedJob.google_id });
  await run();
  const importedStep = tasks.list('work').find(x => x.title === 'Email roster leads');
  assert.ok(importedStep);
  assert.equal(importedStep.job_id, job.id);
  assert.equal(importedStep.context.projectId, m365.id);

  // Dragging a subtask out of the Job parent in Google takes it out permanently.
  const t2Remote = api.rows[m365List].find(r => r.id === tasks.get(t2.id).google_id);
  delete t2Remote.parent;
  Object.assign(t2Remote, api.version({}));
  await run();
  assert.equal(tasks.get(t2.id).job_id, null);
  assert.ok(db.crm().prepare('SELECT 1 FROM job_removals WHERE task_id = ? AND job_id = ?').get(t2.id, job.id));

  // Completing all remaining subtasks completes the Job parent; reopening one reopens the Job parent.
  tasks.edit(t1.id, { status: 'completed' });
  tasks.edit(importedStep.id, { status: 'completed' });
  await run();
  assert.equal(api.rows[m365List].find(r => r.id === syncedJob.google_id).status, 'completed');
  tasks.edit(t1.id, { status: 'needsAction' });
  await run();
  assert.equal(api.rows[m365List].find(r => r.id === syncedJob.google_id).status, 'needsAction');

  // Dissolving a job (no completed members and <2 total) promotes surviving subtask FIRST, then deletes parent without losing the child!
  tasks.edit(importedStep.id, { status: 'deleted' });
  await run();
  assert.equal(taskJobs.get(job.id).google_id, null);
  assert.equal(tasks.get(t1.id).status, 'needsAction');
  const surviving = api.rows[m365List].find(r => r.id === tasks.get(t1.id).google_id);
  assert.ok(surviving && !surviving.deleted);
  assert.equal(surviving.parent, undefined);
});

test('manual non-job subtasks in Google are preserved untouched, and move constraint errors surface without aborting other tasks', async () => {
  const parent = api.add('work', { title: 'Manual parent' });
  const child = api.add('work', { title: 'Manual child', parent: parent.id });
  await run();
  const childLocal = tasks.list('work').find(t => t.google_id === child.id);
  tasks.edit(childLocal.id, { notes: 'Still a manual subtask' });
  await run();
  assert.equal(api.rows.work.find(r => r.id === child.id).parent, parent.id);

  // A 400 move constraint (e.g. repeating task) records sync_error on that task while another task still syncs.
  const review = require('../lib/crm/review');
  const p = review.createProject('work', 'Migration');
  const stuck = tasks.create('work', { title: 'Weekly repeating check' });
  const ok = tasks.create('work', { title: 'Normal task' });
  await run();
  tasks.edit(stuck.id, { context: { projectId: p.id } });
  tasks.edit(ok.id, { title: 'Normal task updated' });
  const origMove = api.tasks.move;
  api.tasks.move = async params => {
    if (params.task === tasks.get(stuck.id).google_id) throw Object.assign(new Error('Recurrent tasks cannot be moved between lists'), { code: 400 });
    return origMove(params);
  };
  await assert.rejects(run(), /repeating or assigned/);
  assert.match(tasks.get(stuck.id).sync_error, /repeating or assigned/);
  assert.equal(api.rows.work.find(r => r.id === tasks.get(ok.id).google_id).title, 'Normal task updated');
});

test('richer managed notes include help, meeting wait, people, project, and job, auto-push on help update, and strip cleanly on read-back', async () => {
  const identity = require('../lib/crm/identity'), review = require('../lib/crm/review');
  const alice = identity.createPerson({ space: 'work', name: 'Alice Sample' });
  const proj = review.createProject('work', 'Migration');
  const t = tasks.create('work', { title: 'Send migration sign-off', notes: 'Original user note', personId: alice.id, projectId: proj.id });
  await run();
  const projList = db.crm().prepare('SELECT google_list_id FROM projects WHERE id = ?').get(proj.id).google_list_id;
  let remote = api.rows[projList].find(r => r.id === tasks.get(t.id).google_id);
  assert.match(remote.notes, /Original user note/);
  assert.match(remote.notes, /People: Alice Sample/);
  assert.match(remote.notes, /Project: Migration/);

  // Simulate task_help finishing later -> metadata change pushes rich Next/Check lines automatically once!
  db.crm().prepare(`INSERT INTO task_help (task_id, space, task_print, evidence_print, status, help, written_at, tried_at)
    VALUES (?, 'work', 'p', 'e', 'done', ?, ?, ?)`).run(
    t.id,
    JSON.stringify({
      gist: 'Confirm migration sign-off with Alice',
      should: { verdict: 'check', text: 'Check whether IT already signed off on Tuesday', refs: [] },
      have: [], steps: [{ text: 'Open the sign-off email and verify the date', refs: [] }], draft: null, missing: [],
    }),
    db.now(), db.now()
  );
  await run();
  remote = api.rows[projList].find(r => r.id === tasks.get(t.id).google_id);
  assert.match(remote.notes, /Check: Check whether IT already signed off on Tuesday/);
  assert.match(remote.notes, /Next: Open the sign-off email and verify the date/);

  // Repeat pass is completely idle.
  api.calls.length = 0;
  await run();
  assert.equal(api.calls.length, 0);

  // User edits notes in Google above the managed block -> Hub keeps only the user text cleanly.
  Object.assign(remote, api.version({ notes: `Edited on phone\n\n${tasks.managedBlock(tasks.get(t.id))}` }));
  await run();
  assert.equal(tasks.get(t.id).notes, 'Edited on phone');
});

test('instant push coalesces rapid edits, retries when busy, ignores start_date-only edits, and respects HUB_DISABLE_JOBS=1', async () => {
  // Disabled by default under HUB_DISABLE_JOBS=1
  assert.equal(sync.pushSoon(), false);

  let runsCount = 0;
  let returnBusyOnce = false;
  sync._configurePush({
    force: true, debounceMs: 25, maxWaitMs: 80, busyRetryMs: 25,
    runner: async () => {
      runsCount += 1;
      if (returnBusyOnce) { returnBusyOnce = false; return { busy: true }; }
      return run();
    },
  });
  try {
    const t = tasks.create('work', { title: 'Burst 1' });
    tasks.edit(t.id, { title: 'Burst 2' });
    tasks.edit(t.id, { title: 'Burst 3' });
    await new Promise(r => setTimeout(r, 120));
    assert.equal(runsCount, 1);
    assert.equal(api.rows.work[0].title, 'Burst 3');

    // start_date-only edit does NOT trigger pushSoon.
    tasks.edit(t.id, { start_date: '2027-01-20' });
    await new Promise(r => setTimeout(r, 70));
    assert.equal(runsCount, 1);

    // If sync is busy when push fires, it retries automatically once the lock frees.
    returnBusyOnce = true;
    tasks.edit(t.id, { title: 'Edited while busy' });
    await new Promise(r => setTimeout(r, 150));
    assert.equal(runsCount, 3);
    assert.equal(api.rows.work[0].title, 'Edited while busy');
  } finally {
    sync._resetPush();
  }
});

test('job moves to a project list with its subtasks, meeting waits appear in rich notes, and cross-space moves protect promises', async () => {
  const review = require('../lib/crm/review'), taskJobs = require('../lib/crm/task-jobs'), taskMeetings = require('../lib/crm/task-meetings');
  const m365 = review.createProject('work', 'M365 Rollout');
  const t1 = tasks.create('work', { title: 'Check licence count' });
  const t2 = tasks.create('work', { title: 'Review renewal quote' });
  const jobId = require('../lib/id').uuid();
  db.crm().prepare("INSERT INTO task_jobs (id, space, title, goal, made_by) VALUES (?, 'work', 'Renew M365 licences', 'Confirm seat count and quote', 'model')").run(jobId);
  taskJobs.addByHand(t1.id, jobId);
  taskJobs.addByHand(t2.id, jobId);
  await run();
  assert.equal(taskJobs.get(jobId).google_list_id, 'work');

  // Already-completed historical jobs never create new parent tasks in Google.
  const oldJobId = require('../lib/id').uuid();
  db.crm().prepare("INSERT INTO task_jobs (id, space, title, made_by) VALUES (?, 'work', 'Old finished job', 'model')").run(oldJobId);
  const done1 = tasks.create('work', { title: 'Old done 1', status: 'completed' });
  const done2 = tasks.create('work', { title: 'Old done 2', status: 'completed' });
  taskJobs.addByHand(done1.id, oldJobId);
  taskJobs.addByHand(done2.id, oldJobId);
  await run();
  assert.equal(taskJobs.get(oldJobId).google_id, null);

  // Assign project to both tasks -> Job parent and subtasks move cleanly to M365 Rollout list.
  tasks.edit(t1.id, { context: { projectId: m365.id } });
  tasks.edit(t2.id, { context: { projectId: m365.id } });
  await run();
  const m365List = db.crm().prepare('SELECT google_list_id FROM projects WHERE id = ?').get(m365.id).google_list_id;
  assert.equal(taskJobs.get(jobId).google_list_id, m365List);
  assert.equal(tasks.get(t1.id).google_list_id, m365List);
  assert.equal(tasks.get(t2.id).google_list_id, m365List);
  assert.equal(JSON.parse(tasks.get(t1.id).remote_json).parent, taskJobs.get(jobId).google_id);

  // Hold a task waiting for a meeting -> rich notes include the Waiting line.
  const waitingTask = tasks.create('work', { title: 'Sign off budget' });
  taskMeetings.hold(waitingTask.id);
  await run();
  const waitingRemote = api.rows.work.find(r => r.id === tasks.get(waitingTask.id).google_id);
  assert.match(waitingRemote.notes, /Waiting: Needs a meeting booked first/);

  // Cross-space drag in Google: plain task moves cleanly; promise-linked task refuses with visible sync_error.
  const free = tasks.create('work', { title: 'Buy birthday card' });
  const promised = tasks.create('work', { title: 'Send contract to legal' });
  const atomId = require('../lib/id').uuid();
  db.crm().prepare("INSERT INTO atoms (id, space, statement, kind, confidence, said_at) VALUES (?, 'work', 'Send contract', 'promise', 'high', ?)").run(atomId, db.now());
  db.crm().prepare("INSERT INTO promises (atom_id, space, direction, who, action, certainty, state, said_at, task_id) VALUES (?, 'work', 'mine', 'Legal', 'send contract', 'clear', 'open', ?, ?)").run(atomId, db.now(), promised.id);
  await run();
  const moveBetween = (taskRow, fromList, toList) => {
    const idx = api.rows[fromList].findIndex(r => r.id === taskRow.google_id);
    const [item] = api.rows[fromList].splice(idx, 1);
    api.rows[toList].push(item);
  };
  moveBetween(tasks.get(free.id), 'work', 'personal');
  moveBetween(tasks.get(promised.id), 'work', 'personal');
  await assert.rejects(run(), /tied to a work promise/);
  assert.equal(tasks.get(free.id).space, 'personal');
  assert.equal(tasks.get(promised.id).space, 'work');
  assert.match(tasks.get(promised.id).sync_error, /tied to a work promise/);
});

function syncedPair(title) {
  const jobs = require('../lib/crm/task-jobs');
  const first = tasks.create('work', { title: title + ' one' });
  const second = tasks.create('work', { title: title + ' two' });
  const id = jobs.fromHelp(first.id, { id: 'new', title: 'Same name', with: [second.id] });
  return { id, first, second };
}

test('merging synced parents preserves completed and late Google children and retries failed moves before deletion', async () => {
  const jobs = require('../lib/crm/task-jobs');
  const old = syncedPair('Old'), keep = syncedPair('Kept');
  await run();
  const retired = jobs.get(old.id).google_id, parent = jobs.get(keep.id).google_id;
  const remote = t => api.rows.work.find(r => r.id === tasks.get(t.id).google_id);
  const a = remote(old.first), b = remote(old.second);
  tasks.edit(old.second.id, { status: 'completed' });
  await run();
  const job = jobs.forJob(old.id, 'work');
  jobs.merge('work', old.id, { version: job.version, keep: `${keep.id}:${job.choices[0].version}`, confirm: 'merge' });
  const late = api.add('work', { title: 'Late Google child', parent: retired });
  const move = api.tasks.move;
  api.tasks.move = p => { if (p.task === a.id) throw new Error('Try later'); return move(p); };
  await assert.rejects(run(), /Try later/);
  assert.equal(jobs.get(old.id).google_id, retired);
  assert.equal(a.parent, retired);
  assert.equal(b.status, 'completed');
  assert.equal(b.parent, undefined);
  assert.ok(!b.deleted);
  assert.equal(late.parent, parent);
  assert.equal(tasks.list('work').find(t => t.google_id === late.id).job_id, keep.id);
  api.tasks.move = move;
  await run();
  assert.equal(jobs.get(old.id).google_id, null);
  assert.equal(api.rows.work.find(t => t.id === retired).deleted, true);
  assert.equal(a.parent, parent);
  assert.ok(!a.deleted);
  assert.equal(tasks.get(old.first.id).google_id, a.id);
  assert.ok(a.notes.includes('/jobs/' + keep.id));
  assert.ok(b.notes.includes('/jobs/' + keep.id));
  api.calls.length = 0;
  await run();
  assert.equal(api.calls.length, 0);
  assert.equal(jobs.openJobs('work').length, 1);
});

test('moving out of a two-step Job promotes the remaining child safely and a move back can recreate the parent', async () => {
  const jobs = require('../lib/crm/task-jobs');
  const old = syncedPair('Old'), keep = syncedPair('Kept');
  await run();
  const retired = jobs.get(old.id).google_id, parent = jobs.get(keep.id).google_id;
  const move = (from, to) => {
    const option = jobs.choices('work', from).find(j => j.id === to);
    jobs.changeJob(old.first.id, 'work', { from, job: `${to}:${option.version}`, revision: tasks.get(old.first.id).revision });
  };
  move(old.id, keep.id);
  await run();
  assert.equal(jobs.get(old.id).google_id, null);
  assert.equal(JSON.parse(tasks.get(old.first.id).remote_json).parent, parent);
  assert.equal(JSON.parse(tasks.get(old.second.id).remote_json).parent, undefined);
  move(keep.id, old.id);
  await run();
  const replacement = jobs.get(old.id).google_id;
  assert.ok(replacement && replacement !== retired);
  assert.equal(JSON.parse(tasks.get(old.first.id).remote_json).parent, replacement);
  assert.equal(JSON.parse(tasks.get(old.second.id).remote_json).parent, replacement);
  await run();
  assert.equal(jobs.get(old.id).google_id, replacement);
  assert.equal(tasks.list('work').length, 4);
});
