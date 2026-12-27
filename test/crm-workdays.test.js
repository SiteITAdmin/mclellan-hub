'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-workdays-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
const { crm, _reset } = require('../lib/crm/db');
const { addDays, epoch } = require('../lib/crm/planner');
const workdays = require('../lib/crm/workdays');

test.after(() => {
  _reset();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Irish public holidays match the WRC calendar across years', () => {
  const holidays = {
    '2026': ['01-01', '02-02', '03-17', '04-06', '05-04', '06-01', '08-03', '10-26', '12-25', '12-26'],
    '2027': ['01-01', '02-01', '03-17', '03-29', '05-03', '06-07', '08-02', '10-25', '12-25', '12-26'],
  };
  for (const [year, expected] of Object.entries(holidays)) {
    const dates = [];
    for (let date = `${year}-01-01`; date.startsWith(year); date = addDays(date, 1)) {
      if (workdays.isPublicHoliday(date)) dates.push(date.slice(5));
    }
    assert.deepEqual(dates, expected);
  }
  assert.equal(workdays.isPublicHoliday('2030-02-01'), true);
  assert.equal(workdays.isPublicHoliday('2030-02-04'), false);
  assert.equal(workdays.isWorkingDay('2026-04-03'), true);
});

test('Work skips Monday carryovers while Personal can use bank holidays', () => {
  for (const date of ['2026-12-25', '2026-12-26', '2026-12-28', '2027-01-01', '2027-12-27', '2028-01-03', '2029-03-19', '2030-03-18']) {
    assert.equal(workdays.isWorkingDay(date, 'work'), false, date);
    assert.equal(workdays.isWorkingDay(date, 'personal'), true, date);
  }
  assert.equal(workdays.isWorkingDay('2026-12-27', 'personal'), false);
  assert.equal(workdays.isWorkingDay('2027-12-28', 'work'), true);
  assert.equal(workdays.nextWorkingDay('2026-12-25', 'work'), '2026-12-29');
  assert.equal(workdays.nextWorkingDay('2026-12-25', 'personal'), '2026-12-25');
  assert.deepEqual([...workdays.nonWorkingDays('2026-12-25', '2026-12-30', 'personal')], ['2026-12-27']);
});

test('confirmed calendar leave is based on Dublin dates, including transparent and multi-day entries', () => {
  const insert = crm().prepare(`
    INSERT INTO calendar_events
      (id, calendar_id, space, title, start_at, end_at, all_day, busy, solo, event_type, event_status)
    VALUES (?, 'primary', 'personal', ?, ?, ?, ?, 0, ?, ?, ?)
  `);
  function event(id, title, from, to, { allDay = 1, solo = 1, type = 'default', status = 'confirmed' } = {}) {
    insert.run(id, title, epoch(from), epoch(to), allDay, solo, type, status);
  }
  event('1', 'Douglas – Annual Leave', '2027-03-26', '2027-03-30');
  event('2', 'On a break', '2027-03-30', '2027-03-31', { type: 'outOfOffice' });
  event('3', 'Annual Leave – Jane', '2027-03-31', '2027-04-01');
  event('4', 'Annual Leave', '2027-04-01', '2027-04-02', { status: 'tentative' });
  event('5', 'Annual Leave', '2027-04-02', '2027-04-03', { allDay: 0 });
  event('6', 'Bank holiday (observed)', '2027-04-05', '2027-04-06');
  assert.deepEqual([...workdays.nonWorkingDays('2027-03-25', '2027-04-03')].sort(), [
    '2027-03-26', '2027-03-27', '2027-03-28', '2027-03-29', '2027-03-30',
  ]);
  assert.equal(workdays.nextWorkingDay('2027-03-26'), '2027-03-31');
  assert.equal(workdays.nextWorkingDay('2027-03-26', 'personal'), '2027-03-31', 'annual leave applies to both spaces');
  assert.equal(workdays.isWorkingDay('2027-04-05', 'work'), false);
  assert.equal(workdays.isWorkingDay('2027-04-05', 'personal'), true);
  assert.equal(workdays.isDayOff('2027-04-03'), false);
  crm().prepare('DELETE FROM calendar_events WHERE id IN (?, ?)').run('1', '2');
  assert.equal(workdays.nextWorkingDay('2027-03-26'), '2027-03-26');
});

test('Christmas replans untouched Hub chase dates and retains agreed and edited due dates', async () => {
  const promises = require('../lib/crm/promises');
  const db = crm();
  const christmas = '2026-12-25';
  const at = epoch(christmas, 9 * 60);
  const atom = db.prepare("INSERT INTO atoms (id, space, statement, said_at) VALUES (?, 'work', 'Send the quote', ?)");
  const task = db.prepare("INSERT INTO tasks (id, space, title, due, origin, revision, created_at) VALUES (?, 'work', 'Send the quote', ?, 'promise', ?, ?)");
  const promise = db.prepare(`
    INSERT INTO promises (atom_id, space, direction, action, due, certainty, state, said_at, task_id)
    VALUES (?, 'work', ?, 'Send the quote', ?, 'clear', 'open', ?, ?)
  `);
  const effect = db.prepare(`
    INSERT INTO effects (id, module, entity_id, operation, status, request)
    VALUES (?, 'crm_promises', ?, 'task.create', 'done', ?)
  `);
  for (const [id, direction, revision] of [['auto', 'owed_to_me', 1], ['edited', 'owed_to_me', 2], ['agreed', 'mine', 1]]) {
    atom.run(id, at);
    task.run(id, christmas, revision, at);
    promise.run(id, direction, direction === 'mine' ? christmas : null, at, id);
    effect.run(id, id, JSON.stringify({ atomId: id, direction }));
  }
  await promises.run({ t: at });
  await promises.run({ t: at });
  const dates = db.prepare('SELECT id, due FROM tasks ORDER BY id').all();
  assert.deepEqual(dates, [
    { id: 'agreed', due: christmas }, { id: 'auto', due: '2026-12-29' }, { id: 'edited', due: christmas },
  ]);
});
