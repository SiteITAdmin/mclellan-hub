'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-digest-narrative-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';

const db = require('../lib/crm/db');
const identity = require('../lib/crm/identity');
const sources = require('../lib/crm/sources');
const atoms = require('../lib/crm/atoms');
const planner = require('../lib/crm/planner');
const narrative = require('../lib/crm/digest-narrative');
const brief = require('../lib/crm/current-brief');

const DAY = 86400;
const at = (date, h, m = 0) => planner.epoch(date, h * 60 + m);
const THU = '2026-11-19', FRI = '2026-11-20', SAT = '2026-11-21', MON = '2026-11-23';

let seq = 0;

function fakeJobs() {
  const map = new Map(), list = [];
  return {
    list,
    enqueue(spec) { const id = `job-${++seq}`; const job = { id, status: 'pending', ...spec, result: null }; map.set(id, job); list.push(job); return { jobId: id }; },
    getJob(id) { return map.get(id) || null; },
    complete(id, output, meta = { runner: 'claude', model: 'opus' }) { Object.assign(map.get(id), { status: 'completed', result: { output: typeof output === 'string' ? output : JSON.stringify(output), meta } }); },
    fail(id, error) { Object.assign(map.get(id), { status: 'failed', error }); },
    last() { return list[list.length - 1] || null; },
  };
}

function fakeMailer() {
  const sent = [];
  return { sent, mail: { user: 'douglas@mclellan.scot', mailer: { sendMail: async m => { sent.push(m); return { messageId: `msg-${sent.length}` }; } } } };
}

function seedActivity(space, t) {
  const d = db.crm();
  const work = space === 'work';
  d.prepare('INSERT OR IGNORE INTO projects (id, space, name, name_norm, about) VALUES (?, ?, ?, ?, ?)')
    .run(`proj-${space}`, space, work ? 'M365 Rollout' : 'House Hunt', work ? 'm365 rollout' : 'house hunt', work ? 'Rollout of M365' : 'Finding a house');
  const email = work ? 'ken@beaconhospital.ie' : 'agent@daft.ie';
  if (!identity.personForAddress('email', email)) {
    const personId = `per-${space}`;
    d.prepare('INSERT INTO people (id, space, name) VALUES (?, ?, ?)').run(personId, space, work ? 'Ken Murray' : 'Alex Agent');
    identity.linkIdentifier(personId, 'email', email);
  }
  const src = sources.admitSource({
    space, kind: 'email', origin: work ? 'outlook' : 'gmail', externalId: `ext-${++seq}`, title: work ? 'Re: M365 Governance' : 'Viewing Saturday',
    occurredAt: t - 12 * 3600, direction: 'out',
    text: work ? 'F3 licences cannot do 24-hour Teams chat deletion; minimum is 30 days.' : 'Confirmed viewing at 11am Saturday.',
    participants: [
      { role: 'from', email: work ? 'douglas.mclellan@beaconhospital.ie' : 'douglas@mclellan.scot', name: 'Douglas McLellan' },
      { role: 'to', email, name: work ? 'Ken Murray' : 'Alex Agent' },
    ],
  }).source;
  d.prepare("UPDATE sources SET atomise_status = 'done' WHERE id = ?").run(src.id);
  atoms.applyAtoms(src.id, [{
    statement: work ? 'F3 licences cannot delete Teams chat after 24 hours; the minimum is 30 days.' : 'House viewing confirmed for 11am on Saturday.',
    kind: 'decision', quote: work ? 'F3 licences cannot do 24-hour Teams chat deletion' : 'Confirmed viewing at 11am Saturday',
    people: [], projects: [work ? 'M365 Rollout' : 'House Hunt'], topics: [work ? 'm365 governance' : 'house viewing'], confidence: 'high',
  }]);
  // The fact was learned before this morning.
  d.prepare('UPDATE atoms SET created_at = ? WHERE space = ?').run(t - 6 * 3600, space);
  d.prepare("INSERT INTO tasks (id, space, title, origin, status, due, completed_at, created_at) VALUES (?, ?, ?, 'manual', 'completed', NULL, ?, ?)")
    .run(`done-${space}-${++seq}`, space, work ? 'Close legal tickets 137462 and 137654' : 'Send payslips to broker', t - 3600, t - DAY);
  d.prepare("INSERT INTO tasks (id, space, title, origin, status, due, created_at) VALUES (?, ?, ?, 'manual', 'needsAction', ?, ?)")
    .run(`open-${space}`, space, work ? 'Check remaining internal Aptvision addresses' : 'Confirm viewing directions', planner.local(t).date, t - 2 * DAY);
  d.prepare(`INSERT INTO calendar_events (id, calendar_id, space, title, start_at, end_at, all_day, busy, solo, link, seen_at)
    VALUES (?, 'cal-1', ?, ?, ?, ?, 0, 1, 0, '', ?)`).run(`ev-${space}-${++seq}`, space, work ? 'Team Call' : 'Mortgage Call', t + 3 * 3600, t + 4 * 3600, t);
}

function news(day, items, themes = [{ norm: 'teams retention', name: 'Microsoft Teams retention', why: 'Your 24-hour Teams chat retention question for the governance meeting.', weight: 3, searched: true }]) {
  db.crm().prepare("INSERT INTO briefings (id, day, trigger, status, themes, items, created_at, finished_at) VALUES (?, ?, 'auto', 'done', ?, ?, ?, ?)")
    .run(`b-${day}`, day, JSON.stringify(themes), JSON.stringify(items), at(day, 6), at(day, 6, 30));
}
const newsItem = o => ({ theme: 'teams retention', headline: 'Copilot leaves legacy Teams retention policies', summary: 'From January Copilot interactions get their own retention location.',
  action: 'Review retention policies.', published: '2026-11-12', source: 'Microsoft 365 Message Center', url: 'https://learn.microsoft.com/mc1481313', quote: 'Copilot interactions move.',
  kind: 'change', confidence: 'high', ...o });

const workPart = (o = {}) => ({
  subject_hook: 'F3 Teams limit flagged before governance',
  needs_you: [{ what: 'Check the Aptvision addresses', recommendation: 'Do it before the Team Call so the list is current.', deadline: THU, deadline_confirmed: true, evidence: 'T1' }],
  last_two_days: ['You flagged the **F3** 30-day minimum to Ken.'],
  coming_up: ['**Team Call** this morning.'],
  m365: [{ item: 'N1', text: 'Copilot interactions leave legacy Teams retention in January, which bears on your 24-hour retention question.' }],
  week_in_view: '',
  ...o,
});
const personalPart = (o = {}) => ({
  subject_hook: 'Saturday viewing confirmed',
  needs_you: [{ what: 'Confirm viewing directions', recommendation: 'Text Alex today.', deadline: THU, deadline_confirmed: true, evidence: 'T1' }],
  last_two_days: ['Viewing confirmed with **Alex Agent**.'],
  coming_up: ['**Mortgage Call** later today.'],
  m365: [], week_in_view: '',
  ...o,
});

beforeEach(() => { db._reset(); fs.rmSync(process.env.CRM_DB_PATH, { force: true }); seq = 0; });
after(() => { db._reset(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('windows: new means since the last email sent for that space, so Monday Work reaches back to Friday morning', () => {
  // No email yet: two days back, Monday Work from Friday.
  assert.equal(narrative.windows('personal', at(THU, 7, 30)).backFrom, '2026-11-17');
  assert.equal(narrative.windows('work', at(MON, 7, 30)).backFrom, FRI);
  // Work last went out on Friday at 07:31; the weekend emails were Personal only.
  db.crm().prepare("INSERT INTO digest_drafts (id, space, day, kind, trigger, status, created_at, sent_at) VALUES ('w', 'work', ?, 'daily', 'auto', 'done', ?, ?)").run(FRI, at(FRI, 7), at(FRI, 7, 31));
  const mon = narrative.windows('work', at(MON, 7, 30));
  assert.equal(mon.backStart, at(FRI, 7, 31));
  assert.equal(mon.lastSentAt, at(FRI, 7, 31));
  // Friday Work looks ahead through Monday.
  assert.equal(narrative.windows('work', at(FRI, 7, 30)).forwardUntil, MON);
  assert.equal(narrative.windows('personal', at(FRI, 7, 30)).forwardUntil, '2026-11-22');
});

test('packet: one space only, things already told are marked, evidence is keyed, and only Work sees Microsoft 365 items', () => {
  const t = at(THU, 7, 30);
  seedActivity('work', t);
  seedActivity('personal', t);
  news(THU, [newsItem()]);
  db.crm().prepare("INSERT INTO digest_drafts (id, space, day, kind, trigger, status, created_at, sent_at, body_json) VALUES ('w0', 'work', '2026-11-18', 'daily', 'auto', 'done', ?, ?, ?)")
    .run(t - DAY, t - DAY, JSON.stringify({ last_two_days: ['Yesterday you met Ken.'], coming_up: [], needs_you: [], m365: [] }));

  const w = narrative.packet('work', t), p = narrative.packet('personal', t);
  const wj = JSON.stringify(w.payload), pj = JSON.stringify(p.payload);
  assert.ok(wj.includes('F3 licences cannot delete Teams chat'));
  assert.ok(!wj.includes('House viewing') && !wj.includes('Mortgage Call'));
  assert.ok(pj.includes('House viewing confirmed') && !pj.includes('M365 Rollout'));
  assert.equal(w.payload.last_email.text, 'Yesterday you met Ken.');
  assert.equal(w.payload.recent_facts[0].told, undefined, 'learned after the last email, so new');
  assert.equal(w.payload.open_tasks[0].key, 'T1');
  assert.equal(w.refs.T1.path, '/crm/work/tasks/open-work');
  assert.equal(w.refs.T1.due, THU);
  assert.equal(w.payload.m365_candidates[0].key, 'N1');
  assert.match(w.payload.m365_candidates[0].why_it_matters_to_him, /24-hour Teams chat retention/);
  assert.ok(!wj.includes('https://learn.microsoft.com/mc1481313'), 'the model never sees a link to copy');
  assert.equal(p.payload.m365_candidates, undefined);
  assert.equal(w.quiet, false);

  // A fact learned before the last email is marked as told.
  db.crm().prepare('UPDATE digest_drafts SET sent_at = ? WHERE id = ?').run(t - 60, 'w0');
  assert.equal(narrative.packet('work', t).payload.recent_facts[0].told, true);
});

test('where he is crosses over: his own away entries and flights reach the other part, nothing else does', () => {
  const t = at(THU, 7, 30);
  seedActivity('work', t);
  const add = (id, space, title, from, toExclusive) => db.crm().prepare(`INSERT INTO calendar_events (id, calendar_id, space, title, start_at, end_at, all_day, busy, solo, link, seen_at)
    VALUES (?, 'primary', ?, ?, ?, ?, 1, 0, 0, '', ?)`).run(id, space, title, planner.epoch(from), planner.epoch(toExclusive), t);
  add('away', 'personal', 'Douglas In Scotland', FRI, '2026-11-23');
  add('kai', 'personal', 'Kai Barcelona', FRI, '2026-11-22');
  add('bday', 'personal', "Mum's birthday", FRI, SAT);
  require('../lib/db').hub().prepare(`INSERT INTO flights (id, user, flight_number, airline, direction, flight_date, scheduled_dep, scheduled_arr, status)
    VALUES ('f1', 'douglas', 'FR812', 'Ryanair', 'DUB-EDI', ?, '07:05', '08:10', 'scheduled'), ('f2', 'someone', 'FR1', 'Ryanair', 'DUB-STN', ?, '09:00', '10:00', 'scheduled')`).run(FRI, FRI);

  const where = narrative.packet('work', t).payload.whereabouts;
  assert.deepEqual(where.away, [{ away: 'Douglas In Scotland', from: 'Fri 20 Nov', to: 'Sun 22 Nov' }], 'last day, not the exclusive end');
  assert.deepEqual(where.flights, [{ day: 'Fri 20 Nov', route: 'DUB-EDI', flight: 'FR812', departs: '07:05', arrives: '08:10' }]);
  const wj = JSON.stringify(narrative.packet('work', t).payload);
  assert.ok(!wj.includes('Kai Barcelona') && !wj.includes('birthday'), 'other people and other personal entries stay in Personal');
  // Personal already has its own calendar, so it gets only the flights.
  seedActivity('personal', t);
  const p = narrative.packet('personal', t).payload;
  assert.equal(p.whereabouts.away, undefined);
  assert.equal(p.whereabouts.flights.length, 1);
  assert.match(p.upcoming_calendar.find(e => e.title === 'Douglas In Scotland').end, /last day Sun 22 Nov/);
  assert.match(narrative.SYSTEM_PROMPT, /whereabouts/);
});

test('current brief: priorities and decisions pass through; a deferral hides until its date and then lapses', () => {
  const t = at(THU, 7, 30);
  assert.equal(brief.forDraft('personal', t), null, 'optional: nothing when empty');
  assert.throws(() => brief.save('personal', { defer_what: ['Conveyancing replies'], defer_until: [''] }, t), /Give a date/);
  brief.save('personal', { priorities: 'Dad first', mine: 'Christmas plans', defer_what: ['Conveyancing replies', 'Old thing', ''], defer_until: ['2026-12-01', '2026-11-10', ''] }, t);
  const b = brief.forDraft('personal', t);
  assert.equal(b.priorities, 'Dad first');
  assert.deepEqual(b.deferred, [{ what: 'Conveyancing replies', until: '2026-12-01' }], 'a deferral already past is dropped on save');
  assert.equal(brief.forDraft('personal', at('2026-12-01', 7)).deferred, undefined, 'it lapses on its date');
  assert.equal(brief.forDraft('work', t), null, 'each space keeps its own');
  seedActivity('personal', t);
  assert.equal(narrative.packet('personal', t).payload.current_brief.priorities, 'Dad first');
});

test('drifting people (once a WhatsApp nudge) are named only when newly drifting, or on Friday', () => {
  const t = at(THU, 7, 30);
  seedActivity('personal', t);
  db.crm().prepare("INSERT INTO people (id, space, name, cadence_days, created_at) VALUES ('d1', 'personal', 'Old Friend', 14, ?)").run(t - 60 * DAY);
  assert.deepEqual(narrative.packet('personal', t).payload.drifting_contacts.map(d => d.name), ['Old Friend']);
  db.crm().prepare("INSERT INTO digest_drafts (id, space, day, kind, trigger, status, created_at, sent_at, body_json) VALUES ('p0', 'personal', '2026-11-18', 'daily', 'auto', 'done', ?, ?, ?)")
    .run(t - DAY, t - DAY, JSON.stringify({ drift: ['Old Friend'] }));
  assert.equal(narrative.packet('personal', t).payload.drifting_contacts, undefined, 'already named in the last email');
  assert.deepEqual(narrative.packet('personal', at(FRI, 7, 30)).payload.drifting_contacts.map(d => d.name), ['Old Friend']);
});

test('validate: evidence must be real, a deadline is confirmed only when the data says so, and an over-long part is sent back', () => {
  const refs = { T1: { path: '/crm/work/tasks/a', label: 'Task A', due: THU }, N1: { news: { url: 'https://learn.microsoft.com/x', url_key: 'learn.microsoft.com/x', source: 'MS', kind: 'change' } } };
  const body = narrative.validate({
    subject_hook: 'Hook here',
    needs_you: [
      { what: 'Real one', recommendation: 'Do it.', deadline: THU, deadline_confirmed: true, evidence: 'T1' },
      { what: 'Claims confirmed', recommendation: 'Hmm.', deadline: '2026-11-25', deadline_confirmed: true, evidence: 'T1' },
      { what: 'No evidence', recommendation: 'x', deadline: '', evidence: 'T9' },
    ],
    last_two_days: ['A day.'], coming_up: ['Next.'],
    m365: [{ item: 'N1', text: 'Tied to your work.' }, { item: 'N7', text: 'Invented.' }],
  }, refs, 'work');
  assert.deepEqual(body.needs_you.map(n => [n.what, n.confirmed]), [['Real one', true], ['Claims confirmed', false]]);
  assert.equal(body.needs_you[0].evidence.path, '/crm/work/tasks/a');
  assert.deepEqual(body.m365.map(m => m.url), ['https://learn.microsoft.com/x']);
  assert.throws(() => narrative.validate({ subject_hook: 'x', needs_you: [], last_two_days: [], coming_up: [] }, refs, 'work'), /empty/);
  const long = Array(260).fill('word').join(' ');
  assert.throws(() => narrative.validate({ subject_hook: 'x', last_two_days: [long], coming_up: [] }, refs, 'personal'), /over its 140/);
});

test('compose: one email, Needs you ranked across both spaces, Microsoft 365 linked, whole units dropped over the cap', () => {
  const t = at(THU, 7, 30);
  const need = (space, what, deadline, confirmed) => ({ space, what, recommendation: 'Do it.', deadline, confirmed, evidence: { path: `/crm/${space}/tasks/x` } });
  const work = { subject_hook: 'Work hook', needs_you: [need('work', 'Suggested work thing', THU, false), need('work', 'No date work thing', '', false)],
    last_two_days: ['Work story with <b>tags</b>.'], coming_up: ['Work ahead.'],
    m365: [1, 2, 3].map(i => ({ text: `M365 item ${i}`, url: `https://learn.microsoft.com/${i}`, url_key: `k${i}`, source: 'MS', published: '2026-11-12' })), week_in_view: '' };
  const personal = { subject_hook: 'Personal hook', needs_you: [need('personal', 'Confirmed personal thing', '2026-11-20', true)], last_two_days: ['Personal story.'], coming_up: ['Personal ahead.'] };
  const out = narrative.compose({ work, personal }, t, { house: ['1 item waiting'] });
  assert.equal(out.subject, 'Thu 19 Nov — Confirmed personal thing', 'a confirmed deadline within 48 hours leads, whichever space');
  assert.ok(out.text.indexOf('Personal: **') < 0 && out.text.indexOf('Personal: Confirmed personal thing') < out.text.indexOf('Work: Suggested work thing'));
  assert.match(out.text, /Due Fri 20 Nov/);
  assert.match(out.text, /Suggested by Thu 19 Nov/);
  assert.ok(out.text.indexOf('Work: the last two days') < out.text.indexOf('Microsoft 365 for your work'));
  assert.ok(out.text.indexOf('Microsoft 365 for your work') < out.text.indexOf('\nPersonal\n'));
  assert.match(out.text, /MS, Thu 12 Nov: https:\/\/learn\.microsoft\.com\/1/);
  assert.match(out.text, /Work Today: .*\/crm\/work · Personal Today: .*\/crm\/personal/);
  assert.match(out.text, /Worth a look in the Hub: 1 item waiting/);
  assert.ok(out.html.includes('&lt;b&gt;tags&lt;/b&gt;'));
  assert.equal(out.m365.length, 3);
  assert.ok(!/What's biting/.test(out.text));

  const padded = { ...work, last_two_days: [Array(590).fill('w').join(' ')] };
  const trimmed = narrative.compose({ work: padded, personal }, t);
  assert.equal(trimmed.m365.length, 2, 'the third M365 item goes first');
  assert.ok(!trimmed.text.includes('Personal ahead.'), 'then the Personal look-ahead');
  assert.ok(trimmed.text.includes('Personal story.'));
});

test('a weekday morning: Personal drafts first, Work waits for the news search, one email goes at 07:30 and M365 items count as delivered', async () => {
  const t0 = at(THU, 7, 30);
  seedActivity('work', t0);
  seedActivity('personal', t0);
  db.crm().prepare("INSERT INTO briefings (id, day, trigger, status, created_at) VALUES ('b-run', ?, 'auto', 'search', ?)").run(THU, at(THU, 6));
  const jobs = fakeJobs();
  const { sent, mail } = fakeMailer();

  assert.deepEqual((await narrative.tick({ jobs, t: at(THU, 6, 30), mail })).started, [], 'nothing before 06:45');
  assert.deepEqual((await narrative.tick({ jobs, t: at(THU, 6, 46), mail })).started, ['personal']);
  assert.match(jobs.last().payload.systemPrompt, /ONE PART of Douglas McLellan's morning email/);
  jobs.complete(jobs.last().id, personalPart());
  const r2 = await narrative.tick({ jobs, t: at(THU, 6, 50), mail });
  assert.equal(r2.collected.done, true);
  assert.deepEqual(r2.started, [], 'Work waits while the news search is still running');

  // The briefing finishes with one item; Work starts and sees it.
  db.crm().prepare('DELETE FROM briefings').run();
  news(THU, [newsItem()]);
  assert.deepEqual((await narrative.tick({ jobs, t: at(THU, 7, 0), mail })).started, ['work']);
  assert.equal(JSON.parse(jobs.last().payload.userPrompt).m365_candidates.length, 1);
  jobs.complete(jobs.last().id, workPart());
  await narrative.tick({ jobs, t: at(THU, 7, 10), mail });
  assert.equal(sent.length, 0, 'not before 07:30');

  const r = await narrative.tick({ jobs, t: t0, mail });
  assert.equal(r.sent.kind, 'email');
  assert.equal(sent.length, 1, 'one email for both spaces');
  const m = sent[0];
  assert.match(m.subject, /^Thu 19 Nov — Check the Aptvision addresses/);
  assert.match(m.text, /Needs you\n- Work: Check the Aptvision addresses.*Due Thu 19 Nov\. Evidence: .*\/crm\/work\/tasks\/open-work/);
  assert.match(m.text, /- Personal: Confirm viewing directions/);
  assert.match(m.text, /Microsoft 365 for your work\n- Copilot interactions leave legacy Teams retention/);
  assert.match(m.text, /https:\/\/learn\.microsoft\.com\/mc1481313/);
  assert.match(m.text, /\nPersonal\nViewing confirmed with Alex Agent\./);
  assert.ok(narrative.get('work', THU).sent_at && narrative.get('personal', THU).sent_at);
  assert.deepEqual(require('../lib/crm/briefing').forEmail(t0 + 60), [], 'a sent M365 item is not offered again');

  assert.equal((await narrative.tick({ jobs, t: t0 + 120, mail })).sent, null);
  assert.equal(sent.length, 1, 'never twice');
});

test('Work starts at 07:15 without the news search; one part failing still sends the other with a one-line note', async () => {
  const t0 = at(THU, 7, 30);
  seedActivity('work', t0);
  seedActivity('personal', t0);
  const jobs = fakeJobs();
  const { sent, mail } = fakeMailer();
  await narrative.tick({ jobs, t: at(THU, 6, 46), mail });
  for (let i = 0; i < 3; i++) { jobs.fail(jobs.last().id, 'Claude CLI busy'); await narrative.tick({ jobs, t: at(THU, 6, 50 + i), mail }); }
  assert.equal(narrative.get('personal', THU).status, 'failed');
  assert.deepEqual((await narrative.tick({ jobs, t: at(THU, 7, 0), mail })).started, [], 'no briefing yet, so Work waits');
  assert.deepEqual((await narrative.tick({ jobs, t: at(THU, 7, 16), mail })).started, ['work']);
  jobs.complete(jobs.last().id, workPart({ m365: [] }));
  await narrative.tick({ jobs, t: at(THU, 7, 20), mail });
  await narrative.tick({ jobs, t: t0, mail });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /^The Personal part couldn't be written this morning \(Claude CLI busy/);
  assert.match(sent[0].text, /Work: the last two days/);
  assert.match(narrative.health('personal', t0).map(h => h.text).join(' '), /Personal part of the morning email.*couldn't be written/);
});

test('at 09:30 a part still writing is given up and the ready part goes; with nothing ready, a three-line note', async () => {
  const t0 = at(THU, 7, 30);
  seedActivity('work', t0);
  seedActivity('personal', t0);
  const jobs = fakeJobs();
  const { sent, mail } = fakeMailer();
  await narrative.tick({ jobs, t: at(THU, 6, 46), mail });
  jobs.complete(jobs.last().id, personalPart());
  await narrative.tick({ jobs, t: at(THU, 7, 16), mail });
  assert.equal(narrative.get('work', THU).status, 'writing');
  await narrative.tick({ jobs, t: at(THU, 7, 40), mail });
  assert.equal(sent.length, 0, 'waits for Work while there is time');
  // The Mac is slow but still inside its 20 minutes at 09:30.
  db.crm().prepare("UPDATE digest_drafts SET queued_at = ? WHERE space = 'work'").run(at(THU, 9, 20));
  await narrative.tick({ jobs, t: at(THU, 9, 30), mail });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /The Work part couldn't be written this morning \(Not ready by 09:30\)/);
  assert.equal(narrative.get('work', THU).status, 'failed');

  // Another morning where nothing is ready at all.
  db._reset(); fs.rmSync(process.env.CRM_DB_PATH, { force: true });
  seedActivity('personal', at(SAT, 7, 30));
  const j2 = fakeJobs(), m2 = fakeMailer();
  await narrative.tick({ jobs: j2, t: at(SAT, 6, 46), mail: m2.mail });
  for (let i = 0; i < 3; i++) { j2.fail(j2.last().id, 'Mac offline'); await narrative.tick({ jobs: j2, t: at(SAT, 6, 50 + i), mail: m2.mail }); }
  await narrative.tick({ jobs: j2, t: at(SAT, 7, 30), mail: m2.mail });
  assert.equal(m2.sent.length, 1);
  assert.match(m2.sent[0].subject, /^Sat 21 Nov — morning email couldn't be written \(Personal\)/);
  assert.equal(m2.sent[0].text.split('\n').length, 3);
});

test('a quiet morning sends nothing unless something is broken; weekends are Personal only', async () => {
  // In a fresh database the iMessage reader has never checked in, which counts as broken.
  const broken = fakeMailer();
  await narrative.tick({ jobs: fakeJobs(), t: at('2026-11-18', 6, 46), mail: broken.mail });
  await narrative.tick({ jobs: fakeJobs(), t: at('2026-11-18', 7, 30), mail: broken.mail });
  assert.equal(broken.sent.length, 1);
  assert.match(broken.sent[0].subject, /something in the Hub needs a look/);
  assert.match(broken.sent[0].text, /iMessage reader has not checked in/);

  db.crm().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('imessage_paused', '1')").run();
  const jobs = fakeJobs();
  const { sent, mail } = fakeMailer();
  await narrative.tick({ jobs, t: at(THU, 6, 46), mail });
  await narrative.tick({ jobs, t: at(THU, 6, 48), mail });
  assert.equal(jobs.list.length, 0, 'nothing to write, so no model job');
  assert.equal(narrative.get('personal', THU).error, narrative.QUIET);
  const r = await narrative.tick({ jobs, t: at(THU, 7, 30), mail });
  assert.equal(r.sent.silent, true);
  assert.equal(sent.length, 0);
  assert.equal(narrative.outcome().status, 'silent');
  assert.deepEqual(narrative.health('work', at(THU, 11)).map(h => h.text), [], 'silence is not a failure');

  seedActivity('personal', at(SAT, 7, 30));
  seedActivity('work', at(SAT, 7, 30));
  const s = await narrative.tick({ jobs, t: at(SAT, 6, 46), mail });
  assert.deepEqual(s.started, ['personal']);
  const payload = JSON.parse(jobs.last().payload.userPrompt);
  assert.equal(payload.updates_only, true);
  assert.deepEqual(payload.open_tasks, []);
  assert.deepEqual(payload.promises.you_owe, []);
  assert.ok(payload.upcoming_calendar.length);
  jobs.complete(jobs.last().id, personalPart({ needs_you: [{ what: 'Send a task reminder', evidence: 'C1' }] }));
  await narrative.tick({ jobs, t: at(SAT, 7, 0), mail });
  assert.equal(narrative.get('work', SAT), null, 'no Work part at the weekend');
  await narrative.tick({ jobs, t: at(SAT, 7, 30), mail });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Mortgage Call/);
  assert.doesNotMatch(sent[0].text, /Work Today|Needs you|Send a task reminder/);
});

test('the morning email includes Personal actions on public holidays and pauses both spaces during annual leave', async () => {
  const christmas = '2026-12-25', stephensDay = '2026-12-26', observed = '2026-12-28';
  const leave = '2026-12-29', back = '2026-12-30';
  const jobs = fakeJobs();
  const { sent, mail } = fakeMailer();
  seedActivity('personal', at(christmas, 7, 30));
  seedActivity('work', at(christmas, 7, 30));
  db.crm().prepare(`INSERT INTO calendar_events (id, calendar_id, space, title, start_at, end_at, all_day)
    VALUES ('leave', 'primary', 'personal', 'Annual leave', ?, ?, 1)`).run(at(leave, 0), at(back, 0));

  for (const date of [christmas, stephensDay, observed]) {
    assert.deepEqual((await narrative.tick({ jobs, t: at(date, 6, 46), mail })).started, ['personal']);
    const job = jobs.last(), payload = JSON.parse(job.payload.userPrompt);
    assert.equal(payload.updates_only, undefined, date);
    assert.equal(payload.open_tasks[0].key, 'T1', date);
    jobs.complete(job.id, personalPart());
    const { sent: result } = await narrative.tick({ jobs, t: at(date, 7, 30), mail });
    assert.deepEqual(result.parts, ['personal']);
    assert.match(sent.at(-1).text, /Needs you\n- Confirm viewing directions/);
    assert.doesNotMatch(sent.at(-1).text, /Work Today|Your turn this week|Aptvision/);
    assert.equal(narrative.get('work', date), null);
  }

  assert.deepEqual((await narrative.tick({ jobs, t: at(leave, 6, 46), mail })).started, []);
  assert.equal((await narrative.tick({ jobs, t: at(leave, 9, 45), mail })).sent, null);
  assert.equal(narrative.get('personal', leave), null);
  assert.equal(narrative.get('work', leave), null);
  assert.equal(sent.length, 3);
  assert.equal(jobs.list.length, 3);
  assert.deepEqual((await narrative.tick({ jobs, t: at(back, 6, 46), mail })).started, ['personal']);
  jobs.complete(jobs.last().id, personalPart());
  assert.deepEqual((await narrative.tick({ jobs, t: at(back, 7, 16), mail })).started, ['work']);
});

test('a same-day Work closure frees the Personal draft and preserves manual previews', async () => {
  const jobs = fakeJobs();
  const { sent, mail } = fakeMailer();
  seedActivity('personal', at(THU, 7, 30));
  seedActivity('work', at(THU, 7, 30));
  const close = db.crm().prepare(`INSERT INTO calendar_events (id, calendar_id, space, title, start_at, end_at, all_day)
    VALUES (?, 'primary', 'work', 'Office closed', ?, ?, 1)`);

  for (const [day, trigger] of [[THU, 'auto'], [FRI, 'manual']]) {
    const work = narrative.start('work', { jobs, t: at(day, 6, 40), trigger });
    close.run(day, at(day, 0), at(planner.addDays(day, 1), 0));
    const { started } = await narrative.tick({ jobs, t: at(day, 6, 46), mail });
    assert.deepEqual(started, ['personal']);
    const state = narrative.get('work', day);
    if (trigger === 'auto') {
      assert.equal(state.error, 'Day off');
      assert.ok(!narrative.health('work', at(day, 8)).some(h => /couldn't be written/.test(h.text)));
    } else {
      assert.equal(state.status, 'writing');
      jobs.complete(work.job_id, workPart());
    }
    jobs.complete(narrative.get('personal', day).job_id, personalPart());
    await narrative.tick({ jobs, t: at(day, 7, 30), mail });
    assert.doesNotMatch(sent.at(-1).text, /Work Today|Your turn this week|Aptvision/);
  }
  assert.equal(sent.length, 2);
  assert.equal(narrative.get('work', FRI).status, 'done');
  assert.equal(narrative.get('work', FRI).sent_at, null);
});

test('a weekend news recap leaves Friday evidence eligible for Monday actions without retelling it', () => {
  const d = db.crm();
  seedActivity('personal', at(FRI, 18));
  d.prepare('DELETE FROM tasks').run();
  const draft = d.prepare(`INSERT INTO digest_drafts (id, space, day, kind, trigger, status, created_at, sent_at)
    VALUES (?, 'personal', ?, 'daily', 'auto', 'done', ?, ?)`);
  draft.run('weekday', FRI, at(FRI, 7), at(FRI, 7, 30));
  draft.run('weekend', SAT, at(SAT, 7), at(SAT, 7, 30));

  const { payload, refs, quiet } = narrative.packet('personal', at(MON, 7, 30));
  assert.equal(quiet, false);
  assert.equal(payload.only_if_action_needed, true);
  assert.equal(payload.recent_facts[0].told, true);
  assert.equal(payload.recent_facts[0].review_for_actions, true);
  assert.equal(narrative.validate({ needs_you: [] }, refs, 'personal'), null);
  assert.equal(narrative.validate(personalPart({ needs_you: [{ what: 'Confirm viewing directions', evidence: payload.recent_facts[0].key }] }), refs, 'personal').needs_you.length, 1);

  d.prepare(`INSERT INTO digest_drafts (id, space, day, kind, trigger, status, created_at, finished_at, error)
    VALUES ('reviewed', 'personal', ?, 'daily', 'auto', 'failed', ?, ?, ?)`).run(MON, at(MON, 7), at(MON, 7, 30), narrative.QUIET);
  assert.equal(narrative.packet('personal', at('2026-11-24', 7, 30)).quiet, true, 'evidence already reviewed quietly is not checked again');
});

test('a Saturday public holiday advances the Personal action review across a Sunday news recap', () => {
  const d = db.crm();
  const christmas = '2026-12-25', holiday = '2026-12-26', sunday = '2026-12-27', monday = '2026-12-28';
  seedActivity('personal', at(christmas, 18));
  d.prepare('DELETE FROM tasks').run();
  const draft = d.prepare(`INSERT INTO digest_drafts (id, space, day, kind, trigger, status, created_at, sent_at)
    VALUES (?, 'personal', ?, 'daily', 'auto', 'done', ?, ?)`);
  draft.run('holiday', holiday, at(holiday, 7), at(holiday, 7, 30));
  draft.run('weekend', sunday, at(sunday, 7), at(sunday, 7, 30));

  const mondayAt = at(monday, 7, 30);
  assert.equal(narrative.packet('personal', mondayAt).quiet, true, 'evidence already reviewed on the holiday is not reviewed again');
  d.prepare("UPDATE atoms SET created_at = ? WHERE space = 'personal'").run(at(holiday, 12));
  const pending = narrative.packet('personal', mondayAt);
  assert.equal(pending.quiet, false);
  assert.equal(pending.payload.only_if_action_needed, true);
  assert.equal(pending.payload.recent_facts[0].review_for_actions, true);
});

test('prepare today for Monday when Friday is full, without exposing the other diary or inventing a deadline', () => {
  const d = db.crm(), t = at(THU, 7);
  d.prepare("INSERT INTO job_runs (name, last_ok) VALUES ('calendar_sync', ?)").run(t);
  d.prepare(`INSERT INTO calendar_events (id,calendar_id,space,title,start_at,end_at)
    VALUES ('busy','one','personal','Private visit',?,?), ('go','two','work','Migration',?,?)`)
    .run(at(FRI, 8), at(FRI, 16), at(MON, 8), at(MON, 9));
  const { payload, refs, quiet } = narrative.packet('work', t);
  assert.equal(quiet, false);
  assert.equal(payload.only_if_action_needed, true);
  assert.doesNotMatch(JSON.stringify(payload), /Private visit/);
  const target = payload.checks.prepare[0];
  assert.equal(target.title, 'Migration');
  assert.equal(target.last_planning_day_today_for_minutes, 15);
  const action = { evidence: target.key, what: 'Check the migration plan', recommendation: 'Today is the last gap before Monday.',
    constraint: 'calendar', deadline: THU, deadline_confirmed: true };
  const draft = workPart({ needs_you: [action, action] });
  const result = narrative.validate(draft, refs, 'work');
  assert.equal(result.needs_you.length, 1);
  const out = narrative.compose({ work: result }, t);
  assert.match(out.text, /Planning hours: .*\/crm\/work\/calendar/);
  assert.doesNotMatch(out.text, /Due Thu|Suggested by/);
  assert.equal(narrative.validate({ needs_you: [] }, refs, 'work'), null);
  assert.equal(narrative.validate({ needs_you: [{ ...action, constraint: 'W56' }] }, refs, 'work'), null);
  assert.equal(narrative.packet('work', t + 1900).quiet, true, 'stale calendar');
  d.prepare("UPDATE calendar_events SET busy=0 WHERE id='busy'").run();
  assert.equal(narrative.packet('work', t).quiet, true, 'Friday is available again');
  d.prepare("UPDATE calendar_events SET event_status='cancelled' WHERE id='go'").run();
  assert.deepEqual(narrative.packet('work', t).payload.checks.prepare, []);
});

test('Personal viewing needs independent evidence to act early and disappears when superseded', () => {
  const t = at(THU, 7), d = db.crm();
  seedActivity('personal', t);
  d.prepare(`INSERT INTO house_events (id,kind,title,status,day,time,occurred_at,updated_at)
    VALUES ('house1','viewing','Willow Avenue','confirmed',?,'11:00',?,?)`).run(SAT, t, t);
  d.prepare("UPDATE tasks SET title='Obtain proof of funds' WHERE id='open-personal'").run();
  const { payload, refs } = narrative.packet('personal', t);
  const v = payload.checks.prepare.find(a => a.title === 'Willow Avenue');
  assert.ok(v);
  const action = { evidence: v.key, what: 'Request proof of funds', recommendation: 'Check today for Saturday.' };
  const part = constraint => narrative.validate(personalPart({ needs_you: [{ ...action, constraint }] }), refs, 'personal');
  assert.equal(part('calendar').needs_you.length, 0);
  assert.equal(part('T1').needs_you[0].support.path, '/crm/personal/tasks/open-personal');
  assert.equal(narrative.packet('work', t).payload.checks.prepare.some(a => a.title === v.title), false);
  d.prepare('UPDATE house_events SET superseded_at=?').run(t);
  assert.equal(narrative.packet('personal', t).payload.checks.prepare.some(a => a.title === v.title), false);
  assert.equal(narrative.packet('personal', at(SAT, 7)).payload.checks, undefined);
});

function changeExample(t) {
  const d = db.crm();
  const who = identity.createPerson({ space: 'work', name: 'Pat West' });
  identity.linkIdentifier(who.id, 'email', 'pat@example.org');
  identity.linkIdentifier(who.id, 'email', 'west@example.org');
  function email(text, when, email, direction = 'out') {
    const s = sources.admitSource({ space: 'work', kind: 'email', origin: 'outlook', externalId: 'message' + (++seq),
      occurredAt: when, direction, title: 'Rollout', text, participants: [{ role: direction === 'out' ? 'to' : 'from', email }] }).source;
    d.prepare("UPDATE sources SET atomise_status='done' WHERE id=?").run(s.id);
    return s;
  }
  const old = email('Teams launches on 23 November.', t - 10 * DAY, 'pat@example.org');
  const next = email('Teams launch moved to 26 November.', t - DAY, 'team@example.org', 'in');
  function record(s, previous) {
    atoms.applyAtoms(s.id, [{ kind: 'decision', statement: s.text, quote: s.text, confidence: 'high', supersedes: previous }], previous ? [previous] : []);
    return d.prepare('SELECT atom_id FROM atom_sources WHERE source_id=?').get(s.id).atom_id;
  }
  const first = record(old);
  const current = record(next, first);
  return { old, next, email, current, record };
}

test('changed plans use the actual previous recipient, verified words and later same-person exchanges', () => {
  const t = at(THU, 7), d = db.crm();
  const { old, next, email, current } = changeExample(t);
  email('I will let Pat know.', t - 300, 'team@example.org', 'in');
  const mail = email('Is it still the 23rd?', t - 100, 'west@example.org', 'in');
  const { payload, refs } = narrative.packet('work', t);
  assert.equal(payload.checks.verify_update.length, 1);
  const gap = payload.checks.verify_update[0];
  assert.equal(gap.recipient, 'Pat West');
  assert.equal(gap.previously_sent, old.text);
  assert.equal(gap.change_quote, next.text);
  assert.deepEqual(gap.recent_exchange_sample.map(m => m.words), [mail.text]);
  assert.deepEqual(narrative.packet('personal', t).payload.checks.verify_update, []);
  const body = narrative.validate(workPart({ needs_you: [{ evidence: gap.key, what: 'Nobody told Pat', recommendation: 'Nobody told Pat' }] }), refs, 'work');
  const out = narrative.compose({ work: body }, t);
  assert.match(out.text, /Check whether Pat West has the update/);
  assert.doesNotMatch(out.text, /Nobody told/);
  assert.ok(out.text.includes(next.text));
  for (const s of [old, next]) for (const content of [out.text, out.html]) assert.ok(content.includes('/crm/work/sources/' + s.id));
  const gaps = () => narrative.packet('work', t).payload.checks.verify_update;
  d.prepare("UPDATE sources SET atomise_status='held' WHERE id=?").run(next.id);
  assert.deepEqual(gaps(), []);
  d.prepare("UPDATE sources SET atomise_status='done' WHERE id=?").run(next.id);
  d.prepare("UPDATE sources SET text=? WHERE id=?").run('FYI\n-----Original Message-----\n' + old.text, old.id);
  assert.deepEqual(gaps(), [], 'forwarded history is not a communication');
  d.prepare("UPDATE sources SET text=? WHERE id=?").run(old.text, old.id);
  assert.equal(gaps().length, 1);
  const ack = email('Thanks, I have moved training to 26 November.', t - 50, 'west@example.org', 'in');
  d.prepare('INSERT INTO atom_sources (source_id,atom_id,quote,quote_verified) VALUES (?,?,?,1)').run(ack.id, current, ack.text);
  assert.deepEqual(gaps(), [], 'verified acknowledgement from the same person via an alias');
});

test('only checks actually included in the delivered email are retired', async () => {
  const jobs = fakeJobs(), t = at(THU, 7), { mail, sent } = fakeMailer();
  changeExample(t);
  const row = narrative.start('work', { jobs, t });
  const gap = JSON.parse(jobs.last().payload.userPrompt).checks.verify_update[0];
  jobs.complete(row.job_id, workPart({ needs_you: [{ evidence: gap.key }] }));
  assert.ok(narrative.collect(jobs, t + 1).done);
  assert.equal(narrative.packet('work', t + DAY).payload.checks.verify_update.length, 1);
  await narrative.send(at(THU, 7, 30), mail, ['work']);
  assert.match(sent[0].text, /Check whether Pat West/);
  assert.deepEqual(narrative.packet('work', t + DAY).payload.checks.verify_update, []);
});

test('a recipient reply after drafting withdraws the check before delivery, preserving other news', async () => {
  const jobs = fakeJobs(), t = at(THU, 7), { mail, sent } = fakeMailer();
  const { email, current } = changeExample(t);
  const row = narrative.start('work', { jobs, t });
  const gap = JSON.parse(jobs.last().payload.userPrompt).checks.verify_update[0];
  jobs.complete(row.job_id, workPart({ subject_hook: 'Check the date with Pat', needs_you: [{ evidence: gap.key }] }));
  assert.ok(narrative.collect(jobs, t + 1).done);
  const reply = email('Confirmed Teams launch on 26 November.', t + 1200, 'pat@example.org', 'in');
  db.crm().prepare('INSERT INTO atom_sources (source_id,atom_id,quote,quote_verified) VALUES (?,?,?,1)').run(reply.id, current, reply.text);
  await narrative.send(at(THU, 7, 30), mail, ['work']);
  assert.doesNotMatch(sent[0].text + sent[0].subject + sent[0].html, /Pat|Needs you/);
  assert.match(sent[0].text, /F3/);
  assert.deepEqual(JSON.parse(narrative.get('work', THU).body_json).delivered_checks, []);
});

test('a confirmed task takes priority over an early check and a displaced check remains eligible', async () => {
  const jobs = fakeJobs(), t = at(THU, 7), { mail, sent } = fakeMailer();
  changeExample(t);
  const row = narrative.start('work', { jobs, t });
  const gap = JSON.parse(jobs.last().payload.userPrompt).checks.verify_update[0];
  jobs.complete(row.job_id, workPart({ needs_you: [{ evidence: gap.key }] }));
  narrative.collect(jobs, t + 1);
  seedActivity('personal', t);
  const personal = narrative.start('personal', { jobs, t });
  const urgent = personalPart().needs_you[0];
  jobs.complete(personal.job_id, personalPart({ needs_you: ['One', 'Two', 'Three'].map(what => ({ ...urgent, what })) }));
  narrative.collect(jobs, t + 2);
  await narrative.send(at(THU, 7, 30), mail, ['personal', 'work']);
  assert.doesNotMatch(sent[0].text, /Check whether Pat/);
  const tomorrow = narrative.packet('work', t + DAY);
  assert.equal(tomorrow.payload.checks.verify_update.length, 1);
  assert.doesNotMatch(tomorrow.payload.last_email.text, /Check whether Pat/);
});

test('a changed commitment follows intermediate revisions, and verified sent mail resolves only its recipient', () => {
  const t = at(THU, 7);
  const { old, email, record, current } = changeExample(t);
  const d = db.crm();
  const cc = identity.createPerson({ space: 'work', name: 'Sam Green' });
  identity.linkIdentifier(cc.id, 'email', 'sam@example.org');
  d.prepare("INSERT INTO source_addresses (source_id,kind,value,role) VALUES (?,'email','sam@example.org','cc')").run(old.id);
  const last = email('Teams launch moved again to 28 November.', t - 500, 'team@example.org', 'in');
  const latest = record(last, current);
  const sent = email(last.text, t - 100, 'pat@example.org');
  d.prepare('INSERT INTO atom_sources (source_id,atom_id,quote,quote_verified) VALUES (?,?,?,1)').run(sent.id, latest, sent.text);
  const gaps = narrative.packet('work', t).payload.checks.verify_update;
  assert.deepEqual(gaps.map(g => [g.recipient, g.previously_sent, g.current]), [['Sam Green', old.text, last.text]]);
});

test('the last gap respects task length, pinned work, start dates, completion and the seven-day limit', () => {
  const d = db.crm(), t = at(THU, 7);
  d.prepare("INSERT INTO job_runs (name, last_ok) VALUES ('calendar_sync', ?)").run(t);
  const task = d.prepare("INSERT INTO tasks (id, space, title, origin, minutes, due, start_date) VALUES (?, 'work', ?, 'manual', ?, ?, ?)");
  task.run('large', 'Large', 60, MON, null);
  task.run('small', 'Small', 15, MON, null);
  task.run('later', 'Later', 30, MON, FRI);
  task.run('distant', 'Distant', 30, '2026-11-27', null);
  task.run('held', 'Pinned', 30, MON, null);
  d.prepare(`INSERT INTO plan_blocks (id,task_id,space,start_at,end_at,pinned) VALUES ('pin','held','work',?,?,1)`)
    .run(at(MON, 8), at(MON, 8, 30));
  d.prepare(`INSERT INTO calendar_events (id,calendar_id,space,title,start_at,end_at) VALUES
    ('f','two','personal','Friday',?,?), ('m','two','personal','Monday',?,?)`).run(at(FRI, 8), at(FRI, 16), at(MON, 9), at(MON, 16));
  const targets = () => narrative.packet('work', t).payload.checks.prepare.map(x => [x.title, x.last_planning_day_today_for_minutes]);
  assert.deepEqual(targets(), [['Large', 60], ['Small', undefined]]);
  d.prepare("UPDATE tasks SET status='completed' WHERE id='large'").run();
  assert.deepEqual(targets(), [['Small', undefined]]);
});

test('morning check audit records selection, omission, validation rejection, withdrawal, displacement and 30-day expiry per space', async () => {
  const d = db.crm(), t = at(THU, 7);
  d.prepare("INSERT INTO job_runs (name, last_ok) VALUES ('calendar_sync', ?)").run(t);
  // Two Work prepare candidates (A1 last-today, A2 not last-today) and one verify_update candidate (G1).
  d.prepare(`INSERT INTO calendar_events (id,calendar_id,space,title,start_at,end_at) VALUES
    ('fri-busy','one','personal','Private Friday',?,?),
    ('mon-go','two','work','Monday board prep',?,?),
    ('tue-later','two','work','Tuesday sync',?,?)`)
    .run(at(FRI, 8), at(FRI, 16), at(MON, 8), at(MON, 9), at('2026-11-24', 10), at('2026-11-24', 11));
  changeExample(t);

  // Attempt 1 fails -> recorded as failed/not_sent; attempt 2 selects G1, rejects A2 (bad calendar constraint), omits A1.
  const jobs = fakeJobs(), { mail } = fakeMailer();
  const row = narrative.start('work', { jobs, t });
  const userPrompt = JSON.parse(jobs.last().payload.userPrompt);
  const a1 = userPrompt.checks.prepare.find(x => x.title === 'Monday board prep');
  const a2 = userPrompt.checks.prepare.find(x => x.title === 'Tuesday sync');
  const g1 = userPrompt.checks.verify_update[0];
  assert.ok(a1 && a2 && g1);
  jobs.fail(row.job_id, 'temporary timeout');
  narrative.collect(jobs, t + 1);
  const retryRow = narrative.get('work', THU);
  assert.equal(retryRow.attempts, 2);
  jobs.complete(retryRow.job_id, workPart({
    needs_you: [
      { evidence: a2.key, constraint: 'calendar', what: 'Prep early', recommendation: 'Wrongly claims calendar constraint.' },
      { evidence: g1.key },
    ],
  }));
  narrative.collect(jobs, t + 2);
  await narrative.send(at(THU, 7, 30), mail, ['work']);

  const workAudit = narrative.checkAudit('work', { days: 14, t: at(THU, 8) });
  assert.deepEqual(narrative.checkAudit('personal', { days: 14, t: at(THU, 8) }), [], 'spaces stay strictly separate');
  const a1Row = workAudit.find(r => r.attempt === 2 && r.candidate_key === a1.key);
  const a2Row = workAudit.find(r => r.attempt === 2 && r.candidate_key === a2.key);
  const g1Row = workAudit.find(r => r.attempt === 2 && r.candidate_key === g1.key);
  const attempt1 = workAudit.filter(r => r.attempt === 1);
  assert.equal(attempt1.length, 3);
  assert.ok(attempt1.every(r => r.selection === 'failed' && r.delivery === 'not_sent'));
  assert.equal(a1Row.selection, 'omitted');
  assert.equal(a1Row.delivery, 'not_sent');
  assert.equal(a2Row.selection, 'rejected_invalid');
  assert.match(a2Row.selection_reason, /calendar constraint/);
  assert.equal(g1Row.selection, 'selected');
  assert.equal(g1Row.delivery, 'delivered');
  assert.equal(g1Row.prompt_version, narrative.VERSION);
  assert.match(g1Row.evidence_version, /^[a-f0-9]{64}$/);
  assert.match(g1Row.model, /claude\/opus/);
  assert.doesNotMatch(JSON.stringify(workAudit), /Teams launch|Private Friday|Monday board prep/, 'audit copies no message or event text');

  // Verify withdrawn_changed and displaced outcomes on a second day (Friday).
  const friT = at(FRI, 7);
  d.prepare("UPDATE job_runs SET last_ok = ? WHERE name = 'calendar_sync'").run(friT);
  const friJobs = fakeJobs();
  const friWork = narrative.start('work', { jobs: friJobs, t: friT });
  const friPrompt = JSON.parse(friJobs.last().payload.userPrompt);
  const friA = friPrompt.checks.prepare.find(x => x.title === 'Monday board prep');
  const friA2 = friPrompt.checks.prepare.find(x => x.title === 'Tuesday sync');
  assert.ok(friA && friA2);
  // Seed a task so A2 can be validly selected via dependency constraint while A1 is withdrawn via cancellation.
  seedActivity('work', friT);
  const friWork2 = narrative.start('work', { jobs: friJobs, t: friT + 1 });
  const friP2 = JSON.parse(friJobs.last().payload.userPrompt);
  const cand1 = friP2.checks.prepare.find(x => x.title === 'Monday board prep');
  const cand2 = friP2.checks.prepare.find(x => x.title === 'Tuesday sync');
  friJobs.complete(friWork2.job_id, workPart({
    needs_you: [
      { evidence: cand1.key, constraint: 'T1', what: 'Prep Monday board', recommendation: 'Check open task first.' },
      { evidence: cand2.key, constraint: 'T1', what: 'Prep Tuesday sync', recommendation: 'Check open task first.' },
    ],
  }));
  narrative.collect(friJobs, friT + 2);
  // Cancel Monday event so cand1 is withdrawn; fill Personal with 3 confirmed urgent items so cand2 is displaced.
  d.prepare("UPDATE calendar_events SET event_status='cancelled' WHERE id='mon-go'").run();
  seedActivity('personal', friT);
  const friPers = narrative.start('personal', { jobs: friJobs, t: friT + 3 });
  const urgent = { ...personalPart().needs_you[0], deadline: FRI };
  friJobs.complete(friPers.job_id, personalPart({ needs_you: ['One', 'Two', 'Three'].map(what => ({ ...urgent, what })) }));
  narrative.collect(friJobs, friT + 4);
  await narrative.send(at(FRI, 7, 30), fakeMailer().mail, ['personal', 'work']);

  const friAudit = narrative.checkAudit('work', { days: 14, t: at(FRI, 8) }).filter(r => r.day === FRI);
  const withdrawn = friAudit.find(r => r.check_id.startsWith('event:mon-go:'));
  const displaced = friAudit.find(r => r.check_id.startsWith('event:tue-later:'));
  assert.equal(withdrawn.delivery, 'withdrawn_changed');
  assert.match(withdrawn.delivery_reason, /changed before delivery/);
  assert.equal(displaced.delivery, 'displaced');
  assert.match(displaced.delivery_reason, /displaced/);

  // Short-lived audit rows older than 30 days are pruned on daily tick.
  await narrative.tick({ jobs: fakeJobs(), t: at('2026-12-25', 6) });
  assert.equal(d.prepare('SELECT COUNT(*) AS n FROM digest_check_audit WHERE day <= ?').get(FRI).n, 0);
});
