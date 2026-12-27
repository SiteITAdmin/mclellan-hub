'use strict';
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-turn-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const db = require('../lib/crm/db'), tasks = require('../lib/crm/tasks'), turn = require('../lib/crm/turn');
const crm = () => db.crm();
beforeEach(() => { db._reset(); fs.rmSync(process.env.CRM_DB_PATH, { force: true }); });
after(() => { db._reset(); fs.rmSync(tmp, { recursive: true, force: true }); });

// December is GMT, so these are Dublin wall-clock hours. 7 Dec 2026 is a Monday.
const at = (date, hh = 12, mm = 0) => Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), hh, mm) / 1000;
const MON = '2026-12-07';

function seed() {
  crm().prepare("INSERT INTO krisp_intake (id, raw_json, title, transcript, readable, occurred_at) VALUES ('k1', '{}', 'Budget call with Aoife Kelly', 'x', 1, ?)").run(at('2026-12-04'));
  const late = tasks.create('work', { title: 'Send the Beacon SharePoint quote to Mary Byrne', due: '2026-12-03' });
  tasks.create('work', { title: 'Undated thing', due: null });
  tasks.create('personal', { title: 'Book the dentist', due: '2026-12-20' });
  crm().prepare("INSERT INTO review_items (id, kind, item_key, space, payload) VALUES ('r1', 'person', 'person:email:sean@supplier.ie', 'work', ?)")
    .run(JSON.stringify({ kind: 'email', value: 'sean@supplier.ie', name: 'Seán Supplier' }));
  crm().prepare("INSERT INTO whatsapp_chats (chat_id, name, is_group, is_self, status, last_seen) VALUES ('c1@g.us', 'Cousins', 1, 0, 'waiting', ?)").run(at('2026-12-06'));
  return { late };
}

test('the queue gathers only what needs Douglas, blocking things first, and late steps but not undated ones', () => {
  seed();
  const { items, errors } = turn.items(at(MON, 9));
  assert.deepEqual(errors, []);
  assert.deepEqual(items.map(i => i.kind), ['rec', 'late', 'who', 'wa']);
  const late = items.find(i => i.kind === 'late');
  assert.equal(late.space, 'work');
  assert.deepEqual(late.actions.map(a => a.label), ['Today', 'Tomorrow', 'Next week', 'Done', 'Drop']);
  assert.equal(late.actions[0].action, '/crm/work/tasks/review');
  assert.ok(late.actions[0].fields.revision, 'carries the task revision so a stale card cannot overwrite');
  assert.ok(items.find(i => i.kind === 'who').actions.some(a => a.fields?.action === 'vendor'));
  assert.deepEqual(items.find(i => i.kind === 'wa').actions.map(a => a.fields.space || a.fields.action), ['work', 'personal', 'ignore']);
});

test('an item leaving the queue is logged as cleared; a module that fails to read never counts as cleared', () => {
  const { late } = seed();
  const t = at(MON, 9);
  turn.refresh(t, { opened: true });
  assert.equal(turn.cachedCount(), 4);
  tasks.edit(late.id, { due: '2026-12-08', revision: tasks.get(late.id).revision });
  crm().prepare("UPDATE whatsapp_chats SET status = 'approved', space = 'personal'").run();
  const house = require('../lib/crm/house');
  const real = house.dashboard;
  const wa = require('../lib/crm/whatsapp'), realList = wa.list;
  wa.list = () => { throw new Error('bridge table locked'); };
  try {
    const r = turn.refresh(t + 120);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].kind, 'wa');
  } finally { wa.list = realList; house.dashboard = real; }
  let log = crm().prepare('SELECT kind, ref FROM turn_log').all();
  assert.deepEqual(log.map(l => l.kind), ['late'], 'the unreadable WhatsApp chats are not counted as cleared');
  turn.refresh(t + 240);
  log = crm().prepare('SELECT kind FROM turn_log ORDER BY id').all().map(l => l.kind);
  assert.deepEqual(log, ['late', 'wa']);
  assert.equal(turn.caused(at(MON, 0)).lines.join(', '), '1 late step given a new day, 1 chat now kept');
});

test('a day counts once the queue is empty and Douglas looked or answered; the score keeps weeks and a run on target', () => {
  const t = at(MON, 9);
  turn.refresh(t);
  assert.equal(turn.score(t).days, 0, 'an empty queue nobody looked at is not a cleared day');
  turn.refresh(t, { opened: true });
  assert.equal(turn.score(t).days, 1);
  // Last week: four cleared days and 6 answers, so on target for 4.
  for (const d of ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']) crm().prepare('INSERT INTO turn_days (day, opened_at, cleared_at) VALUES (?, 1, 1)').run(d);
  for (let i = 0; i < 6; i++) crm().prepare("INSERT INTO turn_log (key, kind, ref, day, cleared_at) VALUES ('late:x', 'late', 'x', '2026-12-01', 1)").run();
  crm().prepare("INSERT INTO turn_log (key, kind, ref, day, cleared_at) VALUES ('late:y', 'late', 'y', ?, ?)").run(MON, t);
  const s = turn.score(t);
  assert.equal(s.target, 4);
  assert.equal(s.days, 1);
  assert.equal(s.cleared, 1);
  assert.equal(s.best, 6);
  assert.equal(s.weeksOnTarget, 1);
  assert.equal(turn.bar(s), '▮▯▯▯');
  assert.deepEqual(s.weekDays.map(d => d.cleared), [true, false, false, false, false, false, false]);
  turn.setTarget(1);
  assert.equal(turn.score(t).weeksOnTarget, 2, 'this week counts once it reaches the target');
  assert.throws(() => turn.setTarget(9));
});

test('the work-inbox reminder carries counts and the score only: no titles, names, spaces or CRM path', () => {
  seed();
  const s = turn.score(at(MON, 10));
  const m = turn.reminder(4, 6, { ...s, best: 31, weeksOnTarget: 2 });
  assert.equal(m.subject, '4 to clear · about 6 min');
  const all = `${m.subject}\n${m.text}\n${m.html}`;
  for (const leak of ['Beacon', 'SharePoint', 'Mary', 'Aoife', 'Seán', 'Cousins', 'Work', 'Personal', 'crm', 'CRM', 'task', 'Hub']) assert.ok(!all.includes(leak), `does not mention ${leak}`);
  assert.match(m.text, /https:\/\/douglas\.mclellan\.scot\/go/);
  assert.match(m.text, /This week ▯▯▯▯ 0 of 4 days · 0 cleared/);
  assert.match(m.text, /Best week: 31 cleared · 2 weeks in a row on target/);
});

test('the reminder goes on weekdays from 10:00 at the first moment no meeting is on, by 15:00 regardless, once, and never late', async () => {
  seed();
  const sent = [];
  const mail = async (raw, m) => { sent.push(m); return 'gm1'; };
  crm().prepare("INSERT INTO calendar_events (id, calendar_id, space, title, start_at, end_at) VALUES ('e1', 'c', 'work', 'Steering group', ?, ?)").run(at(MON, 10), at(MON, 16));
  assert.equal((await turn.tick({ t: at('2026-12-06', 11), mail })).waiting, 'outside hours', 'not at weekends');
  assert.equal((await turn.tick({ t: at(MON, 9, 58), mail })).waiting, 'outside hours');
  assert.equal((await turn.tick({ t: at(MON, 10, 30), mail })).waiting, 'in a meeting');
  const r = await turn.tick({ t: at(MON, 15, 0), mail });
  assert.equal(r.sent, '4 to clear · about 5 min', 'a recording, a sender to identify and two one-tap cards');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'douglas.mclellan@beaconhospital.ie');
  assert.equal(sent[0].from, 'douglas@mclellan.scot');
  assert.equal((await turn.tick({ t: at(MON, 15, 2), mail })).waiting, 'already sent today');
  assert.equal(crm().prepare("SELECT status FROM effects WHERE module = 'crm_turn_nudge'").get().status, 'done');
  // Tuesday: no meeting, queue cleared earlier that day.
  crm().prepare("INSERT INTO turn_days (day, opened_at, cleared_at) VALUES ('2026-12-08', 1, 1)").run();
  assert.equal((await turn.tick({ t: at('2026-12-08', 10, 5), mail })).waiting, 'cleared today');
  // Wednesday after 17:00: too late to be useful.
  assert.equal((await turn.tick({ t: at('2026-12-09', 17, 1), mail })).waiting, 'outside hours');
  assert.equal(sent.length, 1);
});

test('a failed send is recorded, shows on Today, and is not retried the same day', async () => {
  seed();
  const t = at(MON, 11);
  await assert.rejects(turn.tick({ t, mail: async () => { throw new Error('invalid_grant'); } }), /Work-inbox reminder: invalid_grant/);
  assert.equal(crm().prepare("SELECT status FROM effects WHERE module = 'crm_turn_nudge'").get().status, 'uncertain');
  assert.match(turn.health(t).map(h => h.text).join(' '), /couldn't be sent: invalid_grant/);
  assert.equal((await turn.tick({ t: t + 120, mail: async () => 'x' })).waiting, 'already sent today');
});

test('Work holidays, the following Monday and annual leave silence the work-inbox reminder while the queue keeps updating', async () => {
  seed();
  crm().prepare(`INSERT INTO calendar_events (id, calendar_id, space, title, start_at, end_at, all_day)
    VALUES ('leave', 'primary', 'personal', 'Annual leave', ?, ?, 1)`).run(at('2026-12-29', 0), at('2026-12-31', 0));
  const sent = [];
  const mail = async (_, message) => { sent.push(message); return 'gm1'; };

  for (const date of ['2026-12-25', '2026-12-28', '2026-12-29', '2026-12-30']) {
    assert.equal((await turn.tick({ t: at(date), mail })).waiting, 'day off');
    assert.ok(turn.cachedCount() > 0);
  }
  assert.equal(sent.length, 0);
  await turn.tick({ t: at('2026-12-31'), mail });
  assert.equal(sent.length, 1);
});

test('the reminder coming back through the Outlook flow is skipped, even with a gateway tag on the subject', () => {
  const { admitOutlookEmail } = require('../lib/crm/outlook');
  const parsed = (from, subject) => ({ from: { email: from, name: 'Your turn' }, to: [{ email: 'douglas.mclellan@beaconhospital.ie', name: '' }], cc: [], subject, text: 'x', folder: 'inbox' });
  assert.deepEqual(admitOutlookEmail(parsed('douglas@mclellan.scot', '[EXTERNAL] 3 to clear · about 2 min'), { fileId: 'f1', fileCreatedAt: '' }), { skipped: 'hub_reminder' });
  assert.equal(turn.isReminder(parsed('mary@beaconhospital.ie', '3 to clear · about 2 min')), false, 'only from his own address');
  assert.equal(turn.isReminder(parsed('douglas@mclellan.scot', 'Dinner Friday?')), false);
});

test('what answers caused counts facts from a released recording; Friday’s line sums up the week', () => {
  const t = at('2026-12-11', 7, 30);
  const sources = require('../lib/crm/sources');
  const s = sources.admitSource({ space: 'work', kind: 'meeting', origin: 'krisp', externalId: 'k9', title: 'Call', text: 'x', occurredAt: t - 86400 }).source;
  crm().prepare('UPDATE sources SET atom_count = 7 WHERE id = ?').run(s.id);
  crm().prepare("INSERT INTO krisp_intake (id, raw_json, title, transcript, readable, status, space, source_ids) VALUES ('k9', '{}', 'Call', 'x', 1, 'classified', 'work', ?)").run(JSON.stringify([s.id]));
  crm().prepare("INSERT INTO turn_log (key, kind, ref, day, cleared_at) VALUES ('rec:k9', 'rec', 'k9', '2026-12-09', ?)").run(t - 2 * 86400);
  crm().prepare("INSERT INTO turn_days (day, opened_at, cleared_at) VALUES ('2026-12-09', 1, 1)").run();
  crm().prepare("INSERT INTO turn_items (key, kind, first_seen, last_seen) VALUES ('who:old', 'who', ?, ?)").run(t - 5 * 86400, t);
  assert.deepEqual(turn.caused(at(MON, 0), t).lines, ['7 facts learned', '1 recording released']);
  assert.equal(turn.weekLine(t), 'Your turn this week: 1 of 4 days cleared, 1 answered, which led to 7 facts learned, 1 recording released. The oldest thing waiting has been there 5 days.');
  const digest = require('../lib/crm/digest-narrative');
  const msg = digest.compose({ personal: { needs_you: [], last_two_days: ['Quiet week.'], coming_up: [] } }, t, { turn: turn.weekLine(t) });
  assert.match(msg.text, /Your turn this week: 1 of 4 days/);
  assert.match(msg.html, /\/crm\/turn/);
});

test('the Your turn screen renders a card per item with working forms, and the done state when empty', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(MON) * 1000 });
  const ejs = require('ejs');
  const file = path.join(__dirname, '..', 'views', 'crm', 'turn.ejs');
  const locals = { page: 'turn', space: null, title: 'Your turn', icon: require('../lib/crm/icons'), ago: require('../lib/crm/views').ago, fmt: () => '', hueStyle: () => '',
    switchWork: '/crm/work', switchPersonal: '/crm/personal', flash: null, krispWaiting: 0, inboxCount: 0, turnCount: 0, reviewAll: 0, whatsappWaiting: 0 };
  let html = await ejs.renderFile(file, { ...locals, turn: turn.view() });
  assert.match(html, /Done for today/);
  assert.doesNotMatch(html, /data-turn-done hidden/);
  seed();
  html = await ejs.renderFile(file, { ...locals, turn: turn.view() });
  assert.equal((html.match(/class="panel turn-card"/g) || []).length, 4);
  assert.match(html, /action="\/crm\/work\/tasks\/review" data-async="remove"/);
  assert.match(html, /name="do" value="nextweek"/);
  assert.match(html, /href="\/crm\/work\/meetings#m-k1"/);
});

test('over HTTP: card buttons answer in JSON, the queue shrinks, and clearing it counts the day', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(MON) * 1000 });
  const express = require('express');
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { req.portfolioUser = 'douglas'; req.session = { adminUser: 'douglas' }; next(); });
  app.use(require('../routes/crm'));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  // As public/crm-enhance.js sends a data-async form.
  const press = (action, fields) => fetch(base + action, { method: 'POST', body: new URLSearchParams({ ...fields, back: '/crm/turn' }),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-Requested-With': 'fetch', Origin: base } });
  try {
    seed();
    const page = await (await fetch(`${base}/crm/turn`)).text();
    assert.match(page, /<strong data-turn-count>4<\/strong> to clear/);
    let state = await (await fetch(`${base}/crm/turn/state`)).json();
    assert.equal(state.count, 4);
    for (const card of turn.items().items.filter(i => ['late', 'who', 'wa'].includes(i.kind))) {
      const a = card.kind === 'late' ? card.actions.find(x => x.label === 'Next week') : card.kind === 'who' ? card.actions.find(x => x.label === 'Later') : card.actions.find(x => x.label === 'Keep in Personal');
      const res = await press(a.action, a.fields);
      const body = await res.json();
      assert.equal(res.status, 200, `${card.kind}: ${body.message}`);
      assert.equal(body.ok, true);
    }
    assert.equal(crm().prepare("SELECT status, space FROM whatsapp_chats").get().space, 'personal');
    state = await (await fetch(`${base}/crm/turn/state`)).json();
    assert.equal(state.count, 1, 'only the recording, which needs naming on its own screen');
    assert.equal(state.score.cleared, 3);
    assert.equal(state.score.days, 0);
    crm().prepare("UPDATE krisp_intake SET status = 'ignored'").run();
    state = await (await fetch(`${base}/crm/turn/state`)).json();
    assert.equal(state.count, 0);
    assert.equal(state.score.days, 1, 'today now counts');
    assert.match(await (await fetch(`${base}/crm/turn`)).text(), /Done for today[\s\S]*Your 4 answers this week led to 1 late step given a new day, 1 chat now kept/);
  } finally { server.close(); }
});
