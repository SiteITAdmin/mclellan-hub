'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sent-'));
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
const { crm, now, setting, setSetting } = require('../lib/crm/db');
const outlook = require('../lib/crm/outlook');
const config = require('../lib/crm/config');
const sources = require('../lib/crm/sources');
const atoms = require('../lib/crm/atoms');
const promises = require('../lib/crm/promises');
const tasks = require('../lib/crm/tasks');
let seq = 0;
function source(text, direction = 'out', space = 'work') {
  return sources.admitSource({ space, kind: 'email', origin: 'test', externalId: `email-${++seq}`,
    title: 'Figures', direction, text, occurredAt: now(), participants: [] }).source;
}
function atom(s, statement, spec, extra = {}, refs = []) {
  atoms.applyAtoms(s.id, [{ statement, quote: s.text, kind: 'promise', confidence: 'high', promise: spec, ...extra }], refs);
  return extra.same_as || crm().prepare('SELECT id FROM atoms WHERE statement = ?').get(statement).id;
}
const request = { direction: 'owed_to_me', who: 'Jane Example', action: 'send the figures', is_request: true, certainty: 'clear' };

test('Sent flow format uses recipients and file title, and never reads quoted headers as sender', () => {
  const raw = 'jane@example.com;ben@example.com <html><body><p>Please send the figures.</p><div>From: Someone Else</div><div>Sent: Monday</div><p>I will do it.</p></body></html>';
  assert.equal(outlook.parseOutlookFile(raw), null);
  const p = outlook.parseOutlookFile(raw, { sent: true, title: 'Figures' });
  assert.equal(p.from.email, config.workAddresses()[0]);
  assert.equal(p.subject, 'Figures');
  assert.equal(p.to.length, 2);
  assert.equal(p.receivedAt, null);
  const s = outlook.admitOutlookEmail(p, { fileId: 'bare-sent', fileCreatedAt: now() }).source;
  assert.equal(s.direction, 'out');
  assert.doesNotMatch(s.text_fresh, /I will do it/);
  assert.equal(outlook.parseOutlookFile('<html>No recipients</html>', { sent: true }), null);
});

test('Sent has its own cursor, accepts octet-stream, paginates ties, and imports only once', async () => {
  const stamp = new Date().toISOString();
  setSetting('outlook_cursor', new Date(Date.now() + 86400000).toISOString());
  const queries = [];
  const drive = { files: {
    list: async q => {
      queries.push(q);
      if (q.q.includes(config.outlookFolderId())) return { data: { files: [] } };
      assert.match(q.q, /application\/octet-stream/);
      assert.match(q.q, /createdTime >=/);
      return { data: { files: [{ id: q.pageToken ? 'sent-2' : 'sent-1', name: 'Sent subject', createdTime: stamp }],
        ...(q.pageToken ? {} : { nextPageToken: 'page-two' }) } };
    },
    get: async q => ({ data: `jane@example.com <html><p>Please send the new report ${q.fileId}.</p></html>` }),
  } };
  const first = await outlook.runOutlookCapture({ drive });
  assert.equal(first.admitted, 2);
  assert.equal(setting('outlook_sent_cursor'), stamp);
  assert.equal(queries.length, 3);
  const second = await outlook.runOutlookCapture({ drive });
  assert.equal(second.admitted, 0);
  assert.equal(second.duplicate, 2);
  const bad = { files: { list: async q => ({ data: { files: q.q.includes(config.outlookSentFolderId()) ? [{ id: 'broken', createdTime: stamp }] : [] } }),
    get: async () => ({ data: 'not an email' }) } };
  await assert.rejects(outlook.runOutlookCapture({ drive: bad }), /Cannot read Outlook Sent/);
  assert.match(crm().prepare("SELECT last_error FROM job_runs WHERE name = 'outlook_capture'").get().last_error, /Cannot read/);
  assert.equal(setting('outlook_sent_cursor'), stamp);
});

test('requests stay unconfirmed, persist, and repeated requests do not duplicate or promote them', async () => {
  const id = atom(source('Please send the figures by Friday.'), 'Douglas asked Jane for the figures.', request);
  assert.equal(promises.get(id).certainty, 'unsure');
  assert.equal(promises.get(id).is_request, 1);
  const repeat = source('Please send the figures by Friday.');
  atom(repeat, 'Douglas again asked Jane for the figures.', request, { same_as: id }, [id]);
  assert.equal(promises.get(id).is_request, 1);
  crm().prepare('UPDATE promises SET said_at = ? WHERE atom_id = ?').run(now() - 30 * 86400, id);
  await promises.run();
  assert.equal(promises.get(id).state, 'open');
  assert.equal(promises.get(id).task_id, null);
  const rendered = require('ejs').renderFile;
  const html = await rendered(path.join(__dirname, '../views/crm/_promises.ejs'), { list: promises.ledger('work').owed,
    none: '', space: 'work', back: '/crm/work' });
  assert.match(html, /Awaiting response/);
  assert.doesNotMatch(html, /Jane Example will/);
});

test('acceptance supersedes a request and leaves one confirmed commitment', () => {
  const id = atom(source('Please send the licence quote.'), 'Douglas asked Jane for the licence quote.', { ...request, action: 'send the licence quote' });
  const confirmed = atom(source('I will send the licence quote tomorrow.', 'in'), 'Jane agreed to send the licence quote tomorrow.',
    { ...request, action: 'send the licence quote', is_request: false }, { supersedes: id }, [id]);
  assert.equal(promises.get(id).state, 'untracked');
  assert.equal(promises.get(confirmed).certainty, 'clear');
  assert.equal(promises.get(confirmed).is_request, 0);
  assert.equal(promises.ledger('work').owed.filter(p => [id, confirmed].includes(p.atom_id)).length, 1);
});

test('same-as acceptance can confirm a request, but unverified or outgoing assertions cannot', () => {
  const id = atom(source('Please send the budget.'), 'Douglas asked Jane for the budget.', { ...request, action: 'send the budget' });
  const spec = { ...request, is_request: false, action: 'send the budget' };
  const sent = source('Jane will send the budget.');
  promises.confirmRequest(id, spec, sent, { verified: true, quote: sent.text });
  assert.equal(promises.get(id).is_request, 1);
  const reply = source('I will send the budget.', 'in');
  promises.confirmRequest(id, spec, reply, { verified: false, quote: reply.text });
  assert.equal(promises.get(id).is_request, 1);
  atom(reply, 'Jane will send the budget.', spec, { same_as: id }, [id]);
  assert.equal(promises.get(id).is_request, 0);
});

test('delivery closes requests directly; likely evidence waits; sent evidence closes only the linked task', () => {
  const req = atom(source('Please send the safety report.'), 'Douglas asked Jane for the safety report.', { ...request, action: 'send the safety report' });
  const delivered = source('Here is the safety report.', 'in');
  atoms.applyAtoms(delivered.id, [], [req], [{ id: req, quote: delivered.text, certainty: 'clear' }]);
  assert.equal(promises.get(req).state, 'kept');
  const own = atom(source('I will email Jane the proposal.'), 'Douglas will email Jane the proposal.',
    { direction: 'mine', who: 'Jane Example', action: 'email Jane the proposal', certainty: 'clear' });
  const linked = promises.makeTask(own);
  const other = tasks.create('work', { title: 'Obtain approval for the proposal' });
  const evidence = source('Here is the proposal as promised.');
  const fulfillment = { id: own, quote: evidence.text, certainty: 'likely' };
  atoms.applyAtoms(evidence.id, [], [own], [fulfillment]);
  assert.equal(tasks.get(linked.id).status, 'needsAction');
  assert.equal(promises.get(own).looks_done_source_id, evidence.id);
  atoms.applyAtoms(evidence.id, [], [own], [{ ...fulfillment, quote: 'invented completion', certainty: 'clear' }]);
  assert.equal(tasks.get(linked.id).status, 'needsAction');
  atoms.applyAtoms(source(evidence.text, 'out', 'personal').id, [], [own], [{ ...fulfillment, certainty: 'clear' }]);
  assert.equal(tasks.get(linked.id).status, 'needsAction');
  atoms.applyAtoms(evidence.id, [], [own], [{ ...fulfillment, certainty: 'clear' }]);
  assert.equal(tasks.get(linked.id).status, 'completed');
  assert.ok(tasks.get(linked.id).completed_at);
  assert.equal(tasks.get(other.id).status, 'needsAction');
  assert.equal(promises.closed('work').find(p => p.atom_id === own).closing_source_id, evidence.id);
});

test('corrected standard export wins over a headerless duplicate', async () => {
  const stamp = new Date().toISOString();
  const body = '<html><p>Please send the corrected figures.</p></html>';
  const drive = { files: {
    list: async q => ({ data: { files: q.q.includes(config.outlookSentFolderId()) ? [
      { id: 'legacy-copy', name: 'Corrected figures', createdTime: stamp, mimeType: 'application/octet-stream' },
      { id: 'standard-copy', name: 'export.html', createdTime: stamp, mimeType: 'text/html' },
    ] : [] } }),
    get: async q => ({ data: q.fileId === 'legacy-copy' ? `jane@example.com ${body}`
      : `FROM: ${config.workAddresses()[0]}\nTO: jane@example.com\nSUBJECT: Corrected figures\nRECEIVED: ${stamp}\nMESSAGE:\n${body}` }),
  } };
  const result = await outlook.runOutlookCapture({ drive });
  assert.equal(result.admitted, 1);
  assert.equal(result.duplicate, 1);
  assert.equal(crm().prepare("SELECT raw_ref FROM sources WHERE title = 'Corrected figures'").get().raw_ref, 'standard-copy');
});

test('ordinary tasks use verified email evidence and stale task revisions cannot close', () => {
  const evidence = require('../lib/crm/task-email-evidence');
  const t = tasks.create('work', { title: 'Send the invoice to Jane' });
  const unrelated = tasks.create('work', { title: 'Receive payment from Jane' });
  const s = source('Here is the invoice as promised.');
  const packet = atoms.buildPacket(s);
  assert.ok(packet.relatedIds.includes(evidence.ref(t)));
  atoms.applyAtoms(s.id, [], packet.relatedIds, [{ id: evidence.ref(t), quote: s.text, certainty: 'clear' }]);
  assert.equal(tasks.get(t.id).status, 'completed');
  assert.equal(tasks.get(unrelated.id).status, 'needsAction');
  assert.equal(tasks.detail(tasks.get(t.id)).emailEvidence[0].source_id, s.id);
  tasks.edit(t.id, { status: 'needsAction' });
  atoms.applyAtoms(s.id, [], packet.relatedIds, [{ id: evidence.ref(t), quote: s.text, certainty: 'clear' }]);
  assert.equal(tasks.get(t.id).status, 'needsAction');
  const current = tasks.get(t.id);
  atoms.applyAtoms(s.id, [], [evidence.ref(current)], [{ id: evidence.ref(current), quote: s.text, certainty: 'clear' }]);
  assert.equal(tasks.get(t.id).status, 'needsAction', 'reopened task rejects the same evidence');
  const maybe = source('That invoice should be sent now.');
  atoms.applyAtoms(maybe.id, [], [evidence.ref(current)], [{ id: evidence.ref(current), quote: maybe.text, certainty: 'likely' }]);
  assert.equal(tasks.get(t.id).status, 'needsAction');
  evidence.reject(t.id, maybe.id);
  assert.ok(!evidence.forTask(t.id).some(e => e.source_id === maybe.id));
  const changed = source('I sent the revised invoice.');
  const ref = evidence.ref(tasks.get(t.id));
  tasks.edit(t.id, { title: 'Send a completely different invoice' });
  atoms.applyAtoms(changed.id, [], [ref], [{ id: ref, quote: changed.text, certainty: 'clear' }]);
  assert.equal(tasks.get(t.id).status, 'needsAction');
});

test('self-addressed Outlook mail is admitted as a Work note preserving blockquotes and embedded headers', () => {
  const me = config.workAddresses()[0];
  const raw = [
    `FROM: ${me}`,
    `TO: ${me}`,
    'SUBJECT: Review',
    `RECEIVED: ${new Date(now() * 1000).toISOString()}`,
    '',
    'MESSAGE:',
    '<html><body><p>Record of work today.</p><blockquote>Key conclusion: Entra configuration is the source of truth.</blockquote><p>From: Colleague<br>Sent: Monday<br>After header detail remains preserved.</p></body></html>',
  ].join('\n');
  const parsed = outlook.parseOutlookFile(raw);
  const res = outlook.admitOutlookEmail(parsed, { fileId: 'self-note-1', fileCreatedAt: now() });
  assert.equal(res.created, true);
  assert.equal(res.source.space, 'work');
  assert.equal(res.source.kind, 'note');
  assert.equal(res.source.direction, null);
  assert.equal(res.source.atomise_status, 'pending');
  assert.equal(crm().prepare('SELECT COUNT(*) AS n FROM source_addresses WHERE source_id = ?').get(res.source.id).n, 0);
  const prompt = atoms.buildPacket(res.source).userPrompt;
  assert.match(prompt, /Key conclusion: Entra configuration is the source of truth\./);
  assert.match(prompt, /After header detail remains preserved\./);
});

test('self-addressed Outlook Inbox and Sent copies deduplicate across same or separate runs in either order', async () => {
  const me = config.workAddresses()[0];
  const baseMs = Date.now() - 10 * 86400 * 1000;
  const iso = offsetSec => new Date(baseMs + offsetSec * 1000).toISOString();
  const body = '<html><body><p>Daily Copilot work review covering Conditional Access and Gift Register testing.</p></body></html>';
  const makeRaw = offsetSec => `FROM: ${me}\nTO: ${me}\nSUBJECT: Today\nRECEIVED: ${iso(offsetSec)}\n\nMESSAGE:\n${body}`;

  // Case 1: Inbox + Sent in the same capture run.
  setSetting('outlook_cursor', iso(0));
  setSetting('outlook_sent_cursor', iso(0));
  const sameRunDrive = { files: {
    list: async q => ({ data: { files: q.q.includes(config.outlookFolderId())
      ? [{ id: 'self-inbox-1', name: 'inbox.html', createdTime: iso(10), mimeType: 'text/html' }]
      : [{ id: 'self-sent-1', name: 'sent.html', createdTime: iso(6), mimeType: 'text/html' }] } }),
    get: async q => ({ data: makeRaw(q.fileId === 'self-inbox-1' ? 10 : 6) }),
  } };
  const r1 = await outlook.runOutlookCapture({ drive: sameRunDrive });
  assert.equal(r1.admitted, 1);
  assert.equal(r1.duplicate, 1);
  assert.equal(crm().prepare("SELECT COUNT(*) AS n FROM sources WHERE origin = 'outlook' AND kind = 'note' AND title = 'Today'").get().n, 1);

  // Case 2: Sent-first in one run, then Inbox in the next run.
  const body2 = '<html><body><p>Second Copilot review sent first before Inbox delivery arrived.</p></body></html>';
  const makeRaw2 = offsetSec => `FROM: ${me}\nTO: ${me}\nSUBJECT: Today-Order2\nRECEIVED: ${iso(offsetSec)}\n\nMESSAGE:\n${body2}`;
  setSetting('outlook_cursor', iso(200));
  setSetting('outlook_sent_cursor', iso(100));
  const sentOnlyDrive = { files: {
    list: async q => ({ data: { files: q.q.includes(config.outlookSentFolderId())
      ? [{ id: 'self-sent-2', name: 'sent2.html', createdTime: iso(110), mimeType: 'text/html' }]
      : [] } }),
    get: async () => ({ data: makeRaw2(110) }),
  } };
  const r2 = await outlook.runOutlookCapture({ drive: sentOnlyDrive });
  assert.equal(r2.admitted, 1);
  const inboxLaterDrive = { files: {
    list: async q => ({ data: { files: q.q.includes(config.outlookFolderId())
      ? [{ id: 'self-inbox-2', name: 'inbox2.html', createdTime: iso(214), mimeType: 'text/html' }]
      : [] } }),
    get: async () => ({ data: makeRaw2(114) }),
  } };
  const r3 = await outlook.runOutlookCapture({ drive: inboxLaterDrive });
  assert.equal(r3.admitted, 0);
  assert.equal(r3.duplicate, 1);
  assert.equal(crm().prepare("SELECT COUNT(*) AS n FROM sources WHERE origin = 'outlook' AND kind = 'note' AND title = 'Today-Order2'").get().n, 1);
});

test('self-addressed Outlook notes with the same subject on different days or different bodies stay distinct', () => {
  const me = config.workAddresses()[0];
  const day1 = new Date(Date.now() - 2 * 86400 * 1000).toISOString();
  const day2 = new Date(Date.now() - 1 * 86400 * 1000).toISOString();
  const a = outlook.admitOutlookEmail(outlook.parseOutlookFile(`FROM: ${me}\nTO: ${me}\nSUBJECT: Review\nRECEIVED: ${day1}\n\nMESSAGE:\n<p>Day one review summary.</p>`), { fileId: 'self-day-1' });
  const b = outlook.admitOutlookEmail(outlook.parseOutlookFile(`FROM: ${me}\nTO: ${me}\nSUBJECT: Review\nRECEIVED: ${day2}\n\nMESSAGE:\n<p>Day two review summary.</p>`), { fileId: 'self-day-2' });
  const c = outlook.admitOutlookEmail(outlook.parseOutlookFile(`FROM: ${me}\nTO: ${me}\nSUBJECT: Review\nRECEIVED: ${day2}\n\nMESSAGE:\n<p>Day two afternoon review summary.</p>`), { fileId: 'self-day-2b' });
  assert.equal(a.created, true);
  assert.equal(b.created, true);
  assert.equal(c.created, true);
  assert.notEqual(a.source.id, b.source.id);
  assert.notEqual(b.source.id, c.source.id);
});

test('long self-addressed Outlook notes split past MAX_FRESH and deduplicate Sent copies without extra parts', () => {
  const me = config.workAddresses()[0];
  const stamp = new Date(Date.now() - 5 * 86400 * 1000).toISOString();
  const para = (label, n) => `<p>${label} ${'word '.repeat(n)}end.</p>`;
  const longHtml = Array.from({ length: 14 }, (_, i) => para(`Section ${i + 1}:`, 420)).join('');
  const raw = `FROM: ${me}\nTO: ${me}\nSUBJECT: Long Review\nRECEIVED: ${stamp}\n\nMESSAGE:\n<html><body>${longHtml}</body></html>`;
  const parsed = outlook.parseOutlookFile(raw);
  assert.ok(parsed.text.length > atoms.MAX_FRESH);

  const first = outlook.admitOutlookEmail(parsed, { fileId: 'self-long-inbox' });
  assert.equal(first.created, true);
  assert.ok(first.sources && first.sources.length >= 2);
  assert.equal(first.sources[0].title, `Long Review (part 1 of ${first.sources.length})`);
  assert.equal(first.sources[1].title, `Long Review (part 2 of ${first.sources.length})`);
  assert.ok(first.sources.every(s => s.origin === 'outlook' && s.kind === 'note' && s.space === 'work'));

  const sentStamp = new Date(Date.parse(stamp) - 4000).toISOString();
  const sentParsed = outlook.parseOutlookFile(`FROM: ${me}\nTO: ${me}\nSUBJECT: Long Review\nRECEIVED: ${sentStamp}\n\nMESSAGE:\n<html><body>${longHtml}</body></html>`);
  const second = outlook.admitOutlookEmail(sentParsed, { fileId: 'self-long-sent' });
  assert.equal(second.created, false);
  assert.equal(second.source.id, first.sources[0].id);
  assert.equal(crm().prepare("SELECT COUNT(*) AS n FROM sources WHERE origin = 'outlook' AND kind = 'note' AND title LIKE 'Long Review (%'").get().n, first.sources.length);
});

function selfNote(text, subject = 'Review') {
  const me = config.workAddresses()[0];
  return outlook.admitOutlookEmail({ from: { email: me, name: 'Douglas' }, to: [{ email: me, name: '' }], cc: [], subject,
    receivedAt: now(), messageId: `self-${++seq}`, conversationId: '', folder: 'inbox', text }, { fileId: `self-file-${seq}`, fileCreatedAt: now() }).source;
}
const row = statement => crm().prepare('SELECT * FROM atoms WHERE statement = ?').get(statement);
const isRecord = s => crm().prepare('SELECT work_record AS n FROM sources WHERE id = ?').get(s.id).n;

test('only self-addressed notes get the work-record rules, and the reply says what the note is', () => {
  assert.match(atoms.systemPromptFor(selfNote('We reviewed the widget policy together at length today.')), /work_record/);
  assert.equal(atoms.systemPromptFor(source('Widget policy attached.')), atoms.SYSTEM_PROMPT);
  assert.equal(atoms.parseModelReply('{"atoms":[],"work_record":true}').workRecord, true);
  assert.equal(atoms.parseModelReply('{"atoms":[],"work_record":false}').workRecord, false);
  assert.equal(atoms.parseModelReply('{"atoms":[]}').workRecord, null);
});

test('a work record keeps a decision only when its own words say who decided', () => {
  const s = selfNote('The position we reached was to keep blue widgets. Pat Example decided to retire red widgets in March.');
  atoms.applyAtoms(s.id, [
    { statement: 'Copilot recommended keeping blue widgets.', kind: 'decision', confidence: 'high', quote: 'The position we reached was to keep blue widgets.' },
    { statement: 'Copilot said green widgets were agreed.', kind: 'decision', confidence: 'high', quote: 'keep blue widgets', decided_by: 'Pat Example', decided_quote: 'Pat agreed on green widgets' },
    { statement: 'Pat Example decided to retire red widgets in March.', kind: 'decision', confidence: 'high', quote: 'Pat Example decided to retire red widgets in March.', decided_by: 'Pat Example', decided_quote: 'Pat Example decided to retire red widgets' },
  ], [], [], { workRecord: true });
  assert.equal(isRecord(s), 1);
  assert.deepEqual([row('Copilot recommended keeping blue widgets.').kind, row('Copilot recommended keeping blue widgets.').confidence], ['fact', 'medium']);
  assert.equal(row('Copilot said green widgets were agreed.').kind, 'fact');
  assert.deepEqual([row('Pat Example decided to retire red widgets in March.').kind, row('Pat Example decided to retire red widgets in March.').confidence], ['decision', 'high']);
});

test('a note in his own words keeps its decisions; a note the reader did not judge is treated as a work record', () => {
  const own = selfNote('I have decided to move the sprocket launch to May.', 'Sprockets');
  atoms.applyAtoms(own.id, [{ statement: 'Douglas decided to move the sprocket launch to May.', kind: 'decision', confidence: 'high', quote: 'I have decided to move the sprocket launch to May.' }], [], [], { workRecord: false });
  assert.equal(isRecord(own), 0);
  assert.equal(row('Douglas decided to move the sprocket launch to May.').kind, 'decision');
  const unsaid = selfNote('The sprocket launch should include a pilot group first.', 'Sprocket review');
  atoms.applyAtoms(unsaid.id, [{ statement: 'The sprocket launch will include a pilot group.', kind: 'decision', confidence: 'high', quote: 'The sprocket launch should include a pilot group first.' }]);
  assert.equal(isRecord(unsaid), 1);
  assert.equal(row('The sprocket launch will include a pilot group.').kind, 'fact');
});

test('a work record never replaces what an email said, but can replace an earlier work record', () => {
  const mail = source('We agreed that external gadget sharing is blocked.', 'in');
  atoms.applyAtoms(mail.id, [{ statement: 'External gadget sharing is blocked.', kind: 'decision', confidence: 'high', quote: mail.text }]);
  const mailAtom = row('External gadget sharing is blocked.').id;
  const first = selfNote('External gadget sharing should stay usable for partners.');
  atoms.applyAtoms(first.id, [{ statement: 'Copilot recommended keeping gadget sharing usable.', kind: 'fact', confidence: 'medium', quote: first.text, supersedes: mailAtom }], [mailAtom], [], { workRecord: true });
  assert.equal(crm().prepare('SELECT status FROM atoms WHERE id = ?').get(mailAtom).status, 'active');
  const old = row('Copilot recommended keeping gadget sharing usable.').id;
  const second = selfNote('External gadget sharing should be limited to named partners.');
  atoms.applyAtoms(second.id, [{ statement: 'Copilot recommended limiting gadget sharing to named partners.', kind: 'fact', confidence: 'medium', quote: second.text, supersedes: old }], [old], [], { workRecord: true });
  assert.equal(crm().prepare('SELECT status FROM atoms WHERE id = ?').get(old).status, 'superseded');
});

test('a real decision is not folded into a suggestion from a work record', () => {
  const s = selfNote('The recommendation was a monthly cog reminder sent to everyone.');
  atoms.applyAtoms(s.id, [{ statement: 'Copilot recommended a monthly cog reminder.', kind: 'fact', confidence: 'medium', quote: s.text }], [], [], { workRecord: true });
  const suggestion = row('Copilot recommended a monthly cog reminder.').id;
  const meeting = sources.admitSource({ space: 'work', kind: 'meeting', origin: 'test', externalId: `meeting-${++seq}`, title: 'Cogs',
    text: 'Pat: we are going with the monthly cog reminder.', occurredAt: now(), participants: [] }).source;
  atoms.applyAtoms(meeting.id, [{ statement: 'Pat decided on the monthly cog reminder.', kind: 'decision', confidence: 'high', quote: 'we are going with the monthly cog reminder', same_as: suggestion }], [suggestion]);
  assert.equal(row('Pat decided on the monthly cog reminder.').kind, 'decision');
});

test('a work record only suggests that a promise is done, and confirms no request', () => {
  const out = source('Jane, please send the turbine figures.');
  const id = atom(out, 'Douglas asked Jane Example to send the turbine figures.', { ...request, action: 'send the turbine figures' });
  const s = selfNote('Jane Example sent the turbine figures. Jane Example will send the turbine figures.');
  atoms.applyAtoms(s.id, [{ statement: 'Jane Example will send the turbine figures.', kind: 'promise', confidence: 'high', quote: 'Jane Example will send the turbine figures.', same_as: id,
    promise: { direction: 'owed_to_me', who: 'Jane Example', action: 'send the turbine figures', is_request: false, certainty: 'clear' } }], [id],
  [{ id, quote: 'Jane Example sent the turbine figures.', certainty: 'clear' }], { workRecord: true });
  const p = promises.get(id);
  assert.equal(p.state, 'open');
  assert.equal(p.is_request, 1);
  assert.equal(p.looks_done_source_id, s.id);
});
