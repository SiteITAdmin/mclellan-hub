'use strict';

const assert = require('node:assert/strict');
const { after, beforeEach, test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-house-'));
process.env.CRM_DB_PATH = path.join(dir, 'crm.db');
process.env.HUB_DB_PATH = path.join(dir, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';

const db = require('../lib/crm/db');
const house = require('../lib/crm/house');
const mail = require('../lib/crm/house/mail');
const queue = require('../lib/subscription-agent-jobs');
const BASE = '/house';
const T = Date.parse('2026-11-18T10:00:00Z') / 1000;
const ROWAN = 'https://www.daft.ie/for-sale/house-6-rowan-grove-bray/5100001';
const ELM = 'https://www.daft.ie/for-sale/house-8-elm-place-delgany/5100002';

beforeEach(() => {
  db._reset();
  fs.rmSync(process.env.CRM_DB_PATH, { force: true });
});

after(() => {
  db._reset();
  fs.rmSync(dir, { recursive: true, force: true });
});

function capture(id, { body, links = [], thread = id, subject = 'House search', direction = 'received', at = T } = {}) {
  db.crm().prepare(`INSERT INTO house_mail
    (gmail_id, thread_id, subject, sender, occurred_at, body, links, direction, captured_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, thread, subject, 'Property alerts <alerts@example.ie>', at, body, JSON.stringify(links), direction, at);
}

function fakeJobs() {
  const queue = new Map();
  return {
    enqueue(job) {
      const id = `job${queue.size + 1}`;
      queue.set(id, { ...job, id, status: 'pending' });
      return { jobId: id };
    },
    getJob(id) { return queue.get(id); },
    last() { return Array.from(queue.values()).at(-1); },
    finish(findings) {
      Object.assign(this.last(), { status: 'completed', result: { output: JSON.stringify({ findings }) } });
    },
    fail() {
      Object.assign(this.last(), { status: 'failed', error: 'Synthetic provider failure' });
    },
  };
}

function listing(title, url, askingPrice, quote) {
  return {
    kind: 'listing', title, status: 'received', quote,
    listing: { title, address: title, url, asking_price: askingPrice, beds: 3 },
  };
}

test('the purchase record keeps mortgage and solicitor milestones alongside property viewings and offers', () => {
  house.saveProperty({ title: '6 Rowan Grove', address: '6 Rowan Grove, Bray', url: ROWAN, asking_price: '410000', beds: '3', status: 'shortlisted' });
  const [property] = house.dashboard().properties;
  assert.equal(property.asking_price, 410000);
  house.saveEvent({ kind: 'mortgage', title: 'Approval in principle', status: 'approved', day: '2026-11-18', amount: '375000', person: 'Example Bank' });
  house.saveEvent({ kind: 'legal', title: 'Solicitor instructed', status: 'appointed', person: 'Example Solicitors' });
  house.saveEvent({ kind: 'viewing', title: 'Saturday viewing', status: 'confirmed', property_id: property.id, day: '2026-11-21', time: '14:30' });
  house.saveEvent({ kind: 'offer', title: 'First offer', status: 'submitted', property_id: property.id, amount: '405000' });

  const events = Object.fromEntries(house.dashboard().events.map(event => [event.kind, event]));
  assert.equal(events.mortgage.amount, 375000);
  assert.equal(events.legal.status, 'appointed');
  assert.equal(events.viewing.day, '2026-11-21');
  assert.equal(events.viewing.time, '14:30');
  assert.equal(events.offer.property_id, property.id);
  house.saveEvent({ ...events.offer, status: 'declined' }, events.offer.id);
  house.saveEvent({ kind: 'offer', title: 'Second offer', status: 'submitted', property_id: property.id, amount: '412000' });
  const offers = house.dashboard().events.filter(event => event.kind === 'offer');
  assert.equal(offers.length, 2);
  assert.equal(offers.find(event => event.id === events.offer.id).status, 'declined');
  assert.equal(offers.find(event => event.title === 'Second offer').amount, 412000);
});

test('one Daft alert auto-saves multiple verified houses for assessment while rejecting fabricated findings', async () => {
  const rowan = listing('6 Rowan Grove, Bray', ROWAN, 410000, '6 Rowan Grove, Bray — 3 beds — €410,000');
  const elm = listing('8 Elm Place, Delgany', ELM, 465000, '8 Elm Place, Delgany — 3 beds — €465,000');
  const body = `${rowan.quote}\n${ROWAN}\n\n${elm.quote}\n${ELM}`;
  const message = { id: 'alert1', threadId: 'alert-thread' };
  const gmail = { users: { messages: {
    async list() { return { data: { messages: [message] } }; },
    async get() {
      return { data: {
        ...message, internalDate: String(T * 1000), labelIds: ['INBOX'],
        payload: {
          headers: [{ name: 'From', value: 'Property alerts <alerts@daft.ie>' }, { name: 'Subject', value: 'Two new property alerts' }],
          mimeType: 'text/plain', body: { data: Buffer.from(body).toString('base64url') },
        },
      } };
    },
  } } };
  const receipt = await mail.scan({ gmail, t: T });
  assert.equal(receipt.captured, 1);
  await house.readTick({ t: T + 60 });
  const [job] = queue.claim({ workerId: 'synthetic-house-reader' }).jobs;
  assert.equal(job.feature, 'crm_house_mail');
  assert.match(job.payload.userPrompt, /5100001/);
  assert.match(job.payload.userPrompt, /5100002/);
  const findings = [rowan, elm, { ...elm, title: 'Fabricated evidence', quote: 'No such quote in the email' },
    listing('Unverified listing', 'https://www.daft.ie/for-sale/house-other/5100003', 465000, elm.quote)];
  const completed = await queue.complete({ jobId: job.id, claimToken: job.claim_token, output: JSON.stringify({ findings }) });
  assert.equal(completed.ok, true);
  await house.readTick({ t: T + 120 });

  const confirmed = house.dashboard();
  assert.equal(confirmed.suggestions.length, 0);
  assert.equal(confirmed.properties.length, 2);
  assert.equal(confirmed.events.length, 2);
  const savedRowan = confirmed.properties.find(p => p.url === ROWAN);
  const savedElm = confirmed.properties.find(p => p.url === ELM);
  assert.equal(savedRowan.asking_price, 410000);
  assert.equal(savedElm.asking_price, 465000);
  assert.equal(savedRowan.tracking.assess_status, 'pending');
  assert.equal(savedRowan.tracking.listing_state, 'active');
  const rowanEvent = confirmed.events.find(event => event.property_id === savedRowan.id);
  assert.equal(rowanEvent.gmail_id, 'alert1');
  assert.equal(rowanEvent.quote, rowan.quote);
  assert.equal(db.crm().prepare('SELECT body FROM house_mail WHERE gmail_id = ?').get('alert1').body, null);
  assert.equal(queue.getJob(job.id).result, null);
});

test('outbound solicitor outreach is found as a request and a later reply sees the pending thread context', async () => {
  const contact = 'Avery Quinn <avery@example.ie>';
  const owner = 'Douglas <douglas@mclellan.scot>';
  const request = 'We’re buying an apartment and would like a quote for handling the legal work.';
  const confirmation = 'We confirm that we have been instructed and will act for you.';
  const threadId = 'legal-thread';
  const intro = { id: 'outreach', threadId };
  const reply = { id: 'engagement', threadId };
  const unrelated = { id: 'unrelated', threadId: 'unrelated-thread' };
  const messages = [intro];
  const fetched = [];
  const gmail = { users: { messages: {
    async list({ q }) {
      if (!q.includes('from:daft.ie')) return { data: { messages } };
      const findsOutreach = /\(in:sent \{[^}]*"buying an apartment"/.test(q) && !q.includes('-in:sent');
      return { data: { messages: findsOutreach ? [intro] : [] } };
    },
    async get({ id }) {
      fetched.push(id);
      const sent = id === intro.id;
      const body = sent ? request : `${confirmation}\n\nOn Wednesday, Douglas wrote:\n${request}`;
      return { data: {
        id, threadId, internalDate: String((sent ? T : T + 900) * 1000), labelIds: [sent ? 'SENT' : 'INBOX'],
        payload: {
          headers: [
            { name: 'From', value: sent ? owner : contact }, { name: 'To', value: sent ? contact : owner },
            { name: 'Subject', value: sent ? 'Could you send me a quote?' : 'Re: Could you send me a quote?' },
          ],
          mimeType: 'text/plain', body: { data: Buffer.from(body).toString('base64url') },
        },
      } };
    },
  } } };
  assert.equal((await mail.scan({ gmail, t: T })).captured, 1);
  const jobs = fakeJobs();
  await house.readTick({ jobs, t: T + 60 });
  const prompt = jobs.last().payload;
  const packet = JSON.parse(prompt.userPrompt);
  assert.equal(packet.message.direction, 'sent');
  assert.equal(packet.message.recipients, contact);
  assert.match(prompt.systemPrompt, /first outreach[^.]*status requested/i);
  assert.match(prompt.systemPrompt, /appointed only when engagement is confirmed/i);
  jobs.finish([{ kind: 'legal', title: 'Solicitor quote requested', status: 'requested', person: 'Avery Quinn', quote: request }]);
  await house.readTick({ jobs, t: T + 120 });
  assert.deepEqual(house.dashboard().suggestions.map(item => [item.status, item.source_direction]), [['requested', 'sent']]);

  messages.push(reply, unrelated);
  assert.equal((await mail.scan({ gmail, t: T + 900 })).captured, 1);
  assert.deepEqual(fetched, [intro.id, reply.id]);
  await house.readTick({ jobs, t: T + 960 });
  const followup = JSON.parse(jobs.last().payload.userPrompt);
  assert.equal(followup.message.body, confirmation);
  assert.deepEqual(followup.earlier_thread_findings.map(item => [item.state, item.status, item.quote]), [['suggested', 'requested', request]]);
  jobs.finish([{ kind: 'legal', title: 'Solicitor engagement confirmed', status: 'appointed', person: 'Avery Quinn', quote: confirmation }]);
  await house.readTick({ jobs, t: T + 1020 });
  assert.deepEqual(house.dashboard().suggestions.map(item => [item.gmail_id, item.status]), [[reply.id, 'appointed'], [intro.id, 'requested']]);
});

test('an alert seen again leaves one property while a changed asking price updates automatically and logs history', async () => {
  house.saveProperty({ title: '6 Rowan Grove, Bray', url: ROWAN, asking_price: '410000', status: 'shortlisted' });
  const jobs = fakeJobs();
  const expected = listing('6 Rowan Grove, Bray', ROWAN, 395000, '6 Rowan Grove, Bray — 3 beds — now €395,000');
  capture('price-change', { body: expected.quote, links: [ROWAN] });
  await house.readTick({ jobs, t: T + 60 });
  jobs.finish([expected]);
  await house.readTick({ jobs, t: T + 120 });
  const updated = house.dashboard();
  assert.equal(updated.suggestions.length, 0);
  assert.equal(updated.properties.length, 1);
  assert.equal(updated.properties[0].asking_price, 395000);
  assert.equal(updated.properties[0].status, 'shortlisted');
  assert.equal(updated.properties[0].tracking.latest_price_change.old_value, '410000');
  assert.equal(updated.properties[0].tracking.latest_price_change.new_value, '395000');

  capture('repeat-alert', { body: expected.quote, links: [ROWAN], at: T + 180 });
  await house.readTick({ jobs, t: T + 240 });
  jobs.finish([expected]);
  await house.readTick({ jobs, t: T + 300 });
  assert.equal(house.dashboard().suggestions.length, 0);
  assert.equal(house.dashboard().events.length, 1);
});

test('listing figures belong to their own quoted property and Daft can supply addresses without direct links', async () => {
  const jobs = fakeJobs();
  const quote = '6 Rowan Grove, Bray — 3 beds — €410,000';
  db.crm().prepare(`INSERT INTO house_mail
    (gmail_id, subject, sender, occurred_at, body, captured_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run('opaque', 'Daft sale alert', 'Daft <alerts@daft.ie>', T, `${quote}\n8 Elm Place, Delgany — €465,000`, T);
  await house.readTick({ jobs, t: T + 60 });
  jobs.finish([listing('6 Rowan Grove, Bray', '', 465000, quote)]);
  await house.readTick({ jobs, t: T + 120 });
  const [saved] = house.dashboard().properties;
  assert.equal(saved.address, '6 Rowan Grove, Bray');
  assert.equal(saved.asking_price, null);
  assert.equal(saved.beds, 3);
});

test('confirming a rescheduled viewing keeps the previous date in property history', async () => {
  house.saveProperty({ title: '6 Rowan Grove, Bray', address: '6 Rowan Grove', url: ROWAN });
  const [property] = house.dashboard().properties;
  house.saveEvent({ kind: 'viewing', title: 'Viewing at Rowan Grove', status: 'confirmed', property_id: property.id, day: '2026-11-21', time: '14:30' });
  const [original] = house.dashboard().events;
  const jobs = fakeJobs();
  const quote = 'Your viewing at 6 Rowan Grove has moved to 15:00 on 22 November 2026.';
  const received = original.occurred_at + 60;
  capture('viewing-moved', { body: quote, subject: 'Updated viewing time', at: received });
  await house.readTick({ jobs, t: received + 60 });
  jobs.finish([{
    kind: 'viewing', title: 'Viewing at Rowan Grove', status: 'confirmed', property_id: property.id,
    day: '2026-11-22', time: '15:00', replaces_id: original.id, quote,
  }]);
  await house.readTick({ jobs, t: received + 120 });
  const [suggestion] = house.dashboard().suggestions;
  assert.ok(suggestion);
  house.accept(suggestion.id, { property_id: property.id, replace_id: original.id });

  const current = house.dashboard();
  assert.deepEqual(current.events.map(event => [event.day, event.time, event.gmail_id]), [['2026-11-22', '15:00', 'viewing-moved']]);
  assert.ok(current.history.some(event => event.id === original.id && event.day === '2026-11-21' && event.superseded_at));
});

test('reader failures are visible and retry the original evidence', async () => {
  const jobs = fakeJobs();
  const at = Math.floor(Date.now() / 1000);
  const quote = 'Please arrange a call to discuss your mortgage application.';
  capture('mortgage-mail', { body: quote, at });
  for (let n = 0; n < 6 && !house.dashboard().mail.failed; n++) {
    await house.readTick({ jobs, t: at + n * 60 });
    if (jobs.last()?.status === 'pending') jobs.fail();
  }
  const stopped = house.dashboard();
  assert.equal(stopped.mail.failed, 1);
  assert.ok(stopped.mail.error);
  assert.equal(stopped.suggestions.length, 0);
  house.retryMail();
  assert.equal(house.dashboard().mail.waiting, 1);
  await house.readTick({ jobs, t: at + 400 });
  assert.match(jobs.last().payload.userPrompt, /discuss your mortgage application/);
  jobs.finish([{ kind: 'mortgage', title: 'Arrange a mortgage application call', status: 'requested', quote }]);
  await house.readTick({ jobs, t: at + 460 });
  assert.equal(house.dashboard().mail.failed, 0);
  assert.equal(house.dashboard().suggestions[0].gmail_id, 'mortgage-mail');
});

function serve({ signedIn = true } = {}) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  const session = signedIn ? { adminUser: 'douglas' } : {};
  app.use((req, res, next) => {
    req.portfolioUser = 'douglas';
    req.session = session;
    next();
  });
  app.use(require('../routes/crm'));
  app.use(require('../routes/house'));
  const server = app.listen(0);
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

test('house pages and write forms require the signed-in Personal workspace and same-origin posts', async () => {
  const denied = serve({ signedIn: false });
  const owner = serve();
  try {
    const anonymous = await fetch(denied.origin + BASE, { redirect: 'manual' });
    assert.equal(anonymous.status, 302);
    assert.equal(anonymous.headers.get('location'), '/admin/login');
    const work = await fetch(owner.origin + '/crm/work/house');
    assert.equal(work.status, 404);

    const property = new URLSearchParams({ title: '6 Rowan Grove', url: ROWAN, asking_price: '410000', status: 'shortlisted' });
    const rejected = await fetch(owner.origin + `${BASE}/properties`, {
      method: 'POST', headers: { origin: 'https://elsewhere.example' }, body: property, redirect: 'manual',
    });
    assert.equal(rejected.status, 403);
    assert.equal(house.dashboard().properties.length, 0);

    const submit = async (endpoint, fields) => {
      const res = await fetch(owner.origin + BASE + endpoint, {
        method: 'POST', headers: { origin: owner.origin }, body: new URLSearchParams(fields), redirect: 'manual',
      });
      assert.ok([302, 303].includes(res.status), await res.text());
    };
    await submit('/properties', property);
    const [saved] = house.dashboard().properties;
    assert.equal(saved.title, '6 Rowan Grove');
    await submit('/entry', {
      title: 'Saturday viewing', property_id: saved.id, kind: 'viewing', status: 'confirmed', day: '2026-11-21', time: '14:30',
    });
    const page = await fetch(owner.origin + `${BASE}/properties/${saved.id}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /6 Rowan Grove/);
    assert.match(html, /Saturday viewing/);
    assert.match(html, /14:30/);

    await submit('/properties', { title: '8 Elm Place', url: ELM, asking_price: '465000', status: 'researching' });
    const second = house.dashboard().properties.find(p => p.url === ELM);
    const comparison = new URL(`${BASE}/properties`, owner.origin);
    comparison.searchParams.append('compare', saved.id);
    comparison.searchParams.append('compare', second.id);
    const compared = await fetch(comparison);
    assert.equal(compared.status, 200);
    const comparisonHtml = await compared.text();
    assert.match(comparisonHtml, /Property comparison/);
    assert.match(comparisonHtml, /410,000/);
    assert.match(comparisonHtml, /465,000/);

    const jobs = fakeJobs();
    const quote = 'We confirm that we are instructed as your solicitor on the purchase.';
    capture('solicitor-mail', { body: quote, subject: 'Conveyancing for your purchase' });
    await house.readTick({ jobs, t: T + 60 });
    jobs.finish([{ kind: 'legal', title: 'Solicitor instructed', status: 'appointed', quote }]);
    await house.readTick({ jobs, t: T + 120 });
    const [suggestion] = house.dashboard().suggestions;
    const mailPage = await fetch(owner.origin + `${BASE}/mail`);
    assert.equal(mailPage.status, 200);
    const mailHtml = await mailPage.text();
    assert.match(mailHtml, /Solicitor instructed/);
    assert.match(mailHtml, /mail\.google\.com[^" ]*\/solicitor-mail/);
    await submit(`/mail/${suggestion.id}/accept`, { property_id: saved.id });
    assert.equal(house.dashboard().events.find(event => event.gmail_id === 'solicitor-mail').property_id, saved.id);

    for (const link of ['', '/properties', '/viewings-offers', '/purchase', '/mail', '/entry/new']) {
      const section = await fetch(owner.origin + BASE + link);
      assert.equal(section.status, 200, link || BASE);
    }
  } finally {
    denied.server.close();
    owner.server.close();
  }
});

test('Your turn opens House mail review and clears the card after the last decision', async () => {
  const { server, origin } = serve();
  const jobs = fakeJobs();
  const suggest = (id, finding) => {
    capture(id, { body: finding.quote });
    house.readTick({ jobs, t: T + 60 });
    jobs.finish([finding]);
    house.readTick({ jobs, t: T + 120 });
  };
  const get = path => fetch(origin + path);
  const submit = path => fetch(origin + path, {
    method: 'POST', headers: { Origin: origin }, body: new URLSearchParams(), redirect: 'manual',
  });
  try {
    suggest('solicitor', { kind: 'legal', title: 'Solicitor instructed', status: 'appointed',
      quote: 'We are instructed as your solicitor on the purchase.' });
    const [first] = house.dashboard().suggestions;
    const turnPage = await get('/crm/turn');
    assert.equal(turnPage.headers.get('cache-control'), 'private, no-store');
    const turnHtml = await turnPage.text();
    assert.match(turnHtml, /1 email update to confirm/);
    const reviewLink = turnHtml.match(/href="([^"]+)">Review update<\/a>/)?.[1];
    assert.equal(reviewLink, '/house/mail?from=turn#house-review');

    const reviewHtml = await (await get(reviewLink)).text();
    assert.match(reviewHtml, /id="house-review"/);
    assert.match(reviewHtml, /href="\/crm\/turn">Back to Your turn<\/a>/);
    const accept = reviewHtml.match(/class="house-review-confirm" action="([^"]+)"/)?.[1];
    assert.equal(accept, `/house/mail/${first.id}/accept?from=turn`);
    assert.equal(house.pendingReviewCount(), 1, 'opening review leaves the suggestion pending');

    suggest('mortgage', { kind: 'mortgage', title: 'Mortgage application call', status: 'requested',
      quote: 'Please arrange a call to discuss your mortgage application.' });
    const confirmed = await submit(accept);
    assert.equal(confirmed.headers.get('location'), reviewLink);
    assert.equal(house.pendingReviewCount(), 1, 'another update is still waiting');

    const stale = await submit(`/house/mail/${first.id}/dismiss?from=turn`);
    assert.equal(stale.headers.get('location'), '/house/mail?from=turn');
    const remainingHtml = await (await get(stale.headers.get('location'))).text();
    assert.match(remainingHtml, /This email update is no longer waiting for review/);
    assert.equal(house.dashboard().events.find(event => event.id === first.id)?.state, 'confirmed');
    const dismiss = remainingHtml.match(/action="([^"]+\/dismiss\?from=turn)"/)?.[1];
    assert.ok(dismiss);
    const dismissed = await submit(dismiss);
    assert.equal(dismissed.headers.get('location'), '/crm/turn');

    const clearedHtml = await (await get(dismissed.headers.get('location'))).text();
    assert.match(clearedHtml, /Nothing is waiting on you/);
    assert.doesNotMatch(clearedHtml, /data-turn-key="house:mail"/);
    const state = await (await get('/crm/turn/state')).json();
    assert.equal(state.count, 0);
    assert.equal(state.score.cleared, 1, 'the grouped house card clears once');
  } finally { server.close(); }
});

test('Daft alerts extract and save bathroom counts, backfill legacy properties, and flag unpopulated filter exclusions', async () => {
  const jobs = fakeJobs();
  const quote = '114 Briarfield Road, Kilbarrack, Dublin 5 €365,000 3 Bed · 2 Bath · 104 m² · Terrace';
  capture('daft-baths', { body: `${quote}\n${ROWAN}`, links: [ROWAN] });
  await house.readTick({ jobs, t: T + 60 });
  // Model omits baths in JSON; groundedListing still extracts verified baths from the verbatim quote.
  jobs.finish([{
    kind: 'listing', title: '114 Briarfield Road, Kilbarrack, Dublin 5', status: 'received', quote,
    listing: { title: '114 Briarfield Road, Kilbarrack, Dublin 5', address: '114 Briarfield Road, Kilbarrack, Dublin 5', url: ROWAN, asking_price: 365000, beds: 3, area: 104 },
  }]);
  await house.readTick({ jobs, t: T + 120 });

  const saved = house.dashboard().properties.find(p => p.url === ROWAN);
  assert.equal(saved.baths, 2);

  // Legacy property imported before baths extraction: baths is NULL, quote has 3 Bath.
  const legacy = house.saveProperty({ title: '21 Melville Court, Finglas', address: '21 Melville Court, Finglas, Dublin 11', url: ELM, asking_price: '360000', beds: '3' });
  assert.equal(legacy.baths, null);
  db.crm().prepare(`INSERT INTO house_events (id, state, property_id, kind, title, status, quote, occurred_at, updated_at)
    VALUES ('legacy-evt', 'confirmed', ?, 'listing', 'Daft alert', 'received', ?, ?, ?)`)
    .run(legacy.id, '21 Melville Court, Finglas, Dublin 11 €360,000 3 Bed · 3 Bath · 92 m²', T, T);
  // Property with an explicit manual bathroom count must not be overwritten by backfill.
  const manual = house.saveProperty({ title: '9 Manual Lane', address: '9 Manual Lane, Dublin 4', asking_price: '380000', beds: '2', baths: '1' });
  db.crm().prepare(`INSERT INTO house_events (id, state, property_id, kind, title, status, quote, occurred_at, updated_at)
    VALUES ('manual-evt', 'confirmed', ?, 'listing', 'Daft alert', 'received', ?, ?, ?)`)
    .run(manual.id, '9 Manual Lane, Dublin 4 €380,000 2 Bed · 2 Bath', T, T);
  // Property with no bath info at all stays NULL.
  house.saveProperty({ title: 'Unknown Bath House', address: '1 Mystery Road, Dublin 6', asking_price: '350000', beds: '3' });

  // Reopen DB to trigger startup migration backfillHouseBaths.
  db._reset();
  const props = house.dashboard().properties;
  assert.equal(props.find(p => p.id === legacy.id).baths, 3);
  assert.equal(props.find(p => p.id === manual.id).baths, 1);
  assert.equal(props.find(p => p.title === 'Unknown Bath House').baths, null);

  const owner = serve();
  try {
    const resBaths = await fetch(`${owner.origin}${BASE}/properties?minBaths=2`);
    assert.equal(resBaths.status, 200);
    const bathsHtml = await resBaths.text();
    assert.match(bathsHtml, /114 Briarfield Road/);
    assert.match(bathsHtml, /21 Melville Court/);
    assert.doesNotMatch(bathsHtml, /9 Manual Lane/);
    assert.doesNotMatch(bathsHtml, /Unknown Bath House/);
    assert.match(bathsHtml, /2 shown · 1 hidden without bathroom count/);

    const resCommute = await fetch(`${owner.origin}${BASE}/properties?maxCommute=30`);
    assert.equal(resCommute.status, 200);
    const commuteHtml = await resCommute.text();
    assert.match(commuteHtml, /0 shown · 4 hidden without commute estimate/);
  } finally {
    owner.server.close();
  }
});

test('new development schemes are never stored, while a single unit in a scheme and price drops still are', async () => {
  const daft = require('../lib/crm/house/daft');
  const SCHEME = 'https://www.daft.ie/new-home-for-sale/canal-gardens-luttrellstown-dublin-15/6513616';
  const UNIT = 'https://www.daft.ie/new-home-for-sale/the-coot-3-bedroom-house-canal-gardens-luttrellstown-dublin-15/6541171';
  assert.equal(daft.isDevelopmentScheme({ url: SCHEME }), true);
  assert.equal(daft.isDevelopmentScheme({ url: UNIT }), false);
  assert.equal(daft.isDevelopmentScheme({ url: 'https://www.daft.ie/new-home-for-sale/1-bedroom-apartment-canal-gardens-luttrellstown-dublin-15/6712555' }), false);
  assert.equal(daft.isDevelopmentScheme({ url: ROWAN }), false);
  assert.equal(daft.isDevelopmentScheme({ text: 'Canal Gardens, Luttrellstown — From €320,000 — 1, 2, 3 & 4 bed' }), true);
  assert.equal(daft.isDevelopmentScheme({ text: 'Hampden Hill, Donabate — 3 & 4 bed homes' }), true);
  assert.equal(daft.isDevelopmentScheme({ text: 'Citywest Park — New homes from €365,000' }), true);
  assert.equal(daft.isDevelopmentScheme({ text: '6 Rowan Grove, Bray — price reduced from €430,000 to €410,000 — 3 bed, 2 bath' }), false);

  assert.throws(() => house.saveProperty({ title: 'Canal Gardens, Luttrellstown, Dublin 15', url: SCHEME }), /new development scheme/);
  assert.throws(() => house.saveProperty({ title: 'Canal Gardens — 1, 2, 3 & 4 bed', url: '' }), /new development scheme/);
  assert.equal(house.dashboard().properties.length, 0);
  house.saveProperty({ title: 'The Coot, Canal Gardens, Luttrellstown', url: UNIT, asking_price: '550000', beds: '3' });
  assert.equal(house.dashboard().properties.length, 1, 'a priced unit in a scheme is a real house');

  const jobs = fakeJobs();
  const schemeQuote = 'Canal Gardens, Luttrellstown, Dublin 15 — From €320,000 — 1, 2, 3 & 4 bed';
  const houseQuote = '6 Rowan Grove, Bray — 3 beds — €410,000';
  db.crm().prepare(`INSERT INTO house_mail (gmail_id, subject, sender, occurred_at, body, captured_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run('scheme-alert', 'Daft sale alert', 'Daft <alerts@daft.ie>', T, `${schemeQuote}\n${houseQuote}`, T);
  await house.readTick({ jobs, t: T + 60 });
  jobs.finish([
    { kind: 'listing', title: 'Canal Gardens, Luttrellstown, Dublin 15', status: 'received', quote: schemeQuote,
      listing: { title: 'Canal Gardens, Luttrellstown, Dublin 15', address: 'Canal Gardens, Luttrellstown, Dublin 15', url: '', asking_price: 320000 } },
    listing('6 Rowan Grove, Bray', '', 410000, houseQuote),
  ]);
  await house.readTick({ jobs, t: T + 120 });
  assert.deepEqual(
    house.dashboard().properties.map(p => p.title).sort(),
    ['6 Rowan Grove, Bray', 'The Coot, Canal Gardens, Luttrellstown'],
    'the scheme is never stored while the single unit and regular house are',
  );
});

test('relisted Daft properties auto-update exact matches, resume active tracking, and clear cleanly in Mail review', async () => {
  const tracker = require('../lib/crm/house/tracker');
  const OLD_URL = 'https://www.daft.ie/for-sale/13-briarfield-road-kilbarrack-dublin-5/6737492';
  const NEW_URL = 'https://www.daft.ie/for-sale/13-briarfield-road-kilbarrack-dublin-5/6747221';
  const ALT_URL = 'https://www.daft.ie/for-sale/13-briarfield-road-kilbarrack-dublin-5/6749999';
  const CUBES_1 = 'https://www.daft.ie/for-sale/the-cubes-beacon-south-quarter-sandyford-dublin-18/6800001';
  const CUBES_2 = 'https://www.daft.ie/for-sale/the-cubes-beacon-south-quarter-sandyford-dublin-18/6800002';

  // 1. Exact saved house previously marked removed is auto-relisted when a new Daft ID arrives.
  const saved = house.saveProperty({
    title: '13 Briarfield Road, Kilbarrack, Dublin 5',
    address: '13 Briarfield Road, Kilbarrack, Dublin 5',
    url: OLD_URL,
    asking_price: '375000',
    beds: '3',
    baths: '1',
    area: '75',
  });
  tracker.recordExternalRemoval(saved.id, { reason: 'Daft redirected off the listing page.', t: T });
  assert.equal(tracker.getForProperty(saved.id).listing_state, 'removed');
  assert.equal(tracker.getForProperty(saved.id).sold_status, 'watching');

  const jobs = fakeJobs();
  const relistQuote = '13 Briarfield Road, Kilbarrack, Dublin 5 €369,000 3 Bed · 1 Bath · 75 m² · Terrace';
  capture('relist-auto', { body: `${relistQuote}\n${NEW_URL}`, links: [NEW_URL], at: T + 60 });
  await house.readTick({ jobs, t: T + 120 });
  jobs.finish([{
    kind: 'listing',
    title: 'Daft listing update: 13 Briarfield Road, Kilbarrack',
    status: 'received',
    property_id: saved.id,
    details: 'The alert links to a different Daft listing URL for the saved address.',
    quote: relistQuote,
    listing: {
      title: '13 Briarfield Road, Kilbarrack, Dublin 5',
      address: '13 Briarfield Road, Kilbarrack, Dublin 5',
      url: NEW_URL,
      asking_price: 369000,
      beds: 3,
      baths: 1,
      area: 75,
    },
  }]);
  await house.readTick({ jobs, t: T + 180 });

  assert.equal(house.dashboard().suggestions.length, 0, 'unambiguous relisting auto-saves without clogging Mail review');
  const updated = house.getProperty(saved.id);
  assert.equal(updated.url, NEW_URL);
  assert.equal(updated.daft_id, '6747221');
  assert.equal(updated.asking_price, 369000);
  const trAfter = tracker.getForProperty(saved.id);
  assert.equal(trAfter.listing_state, 'active');
  assert.equal(trAfter.sold_status, 'idle');
  assert.equal(trAfter.removed_at, null);
  assert.ok(trAfter.next_check_at > 0);
  assert.ok(trAfter.changes.some(c => c.kind === 'relisted' && c.summary.includes('#6737492 → #6747221')));
  assert.ok(trAfter.changes.some(c => c.kind === 'price_change' && c.old_value === '375000' && c.new_value === '369000'));

  // 2. An ambiguous Daft URL update (building address without unit number, or already-queued suggestion)
  // goes to Mail review and can either replace the existing Daft listing OR save as a new property.
  const cubes = house.saveProperty({
    title: 'The Cubes, Beacon South Quarter, Sandyford, Dublin 18',
    address: 'The Cubes, Beacon South Quarter, Sandyford, Dublin 18',
    url: CUBES_1,
    asking_price: '390000',
    beds: '2',
  });
  tracker.recordExternalRemoval(cubes.id, { reason: 'Listing removed.', t: T + 200 });

  const cubesQuote = 'The Cubes, Beacon South Quarter, Sandyford, Dublin 18 €395,000 2 Bed';
  capture('relist-ambig', { body: `${cubesQuote}\n${CUBES_2}`, links: [CUBES_2], at: T + 240 });
  await house.readTick({ jobs, t: T + 300 });
  jobs.finish([{
    kind: 'listing',
    title: 'Daft listing update: The Cubes',
    status: 'received',
    property_id: cubes.id,
    details: 'The alert links to a different Daft listing URL for the saved address.',
    quote: cubesQuote,
    listing: {
      title: 'The Cubes, Beacon South Quarter, Sandyford, Dublin 18',
      address: 'The Cubes, Beacon South Quarter, Sandyford, Dublin 18',
      url: CUBES_2,
      asking_price: 395000,
      beds: 2,
    },
  }]);
  await house.readTick({ jobs, t: T + 360 });
  assert.equal(house.dashboard().suggestions.length, 1, 'unitless building address waits for confirmation');

  const owner = serve();
  try {
    const [sug] = house.dashboard().suggestions;
    const mailHtml = await (await fetch(`${owner.origin}${BASE}/mail?from=turn`)).text();
    assert.match(mailHtml, /replace its saved Daft listing \(#6800001 → #6800002\)/);
    assert.match(mailHtml, /<option value="new"/);

    const res = await fetch(`${owner.origin}${BASE}/mail/${sug.id}/accept?from=turn`, {
      method: 'POST',
      headers: { Origin: owner.origin },
      body: new URLSearchParams({ property_id: cubes.id }),
      redirect: 'manual',
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/crm/turn');
    assert.equal(house.pendingReviewCount(), 0);
    assert.equal(house.getProperty(cubes.id).daft_id, '6800002');
    assert.equal(tracker.getForProperty(cubes.id).listing_state, 'active');

    // 3. Choosing "Save as new property" creates a distinct property without altering the existing one.
    const altQuote = '13 Briarfield Road, Kilbarrack, Dublin 5 €380,000 4 Bed';
    capture('relist-new-prop', { body: `${altQuote}\n${ALT_URL}`, links: [ALT_URL], at: T + 400 });
    await house.readTick({ jobs, t: T + 460 });
    jobs.finish([{
      kind: 'listing',
      title: 'Daft listing update: 13 Briarfield Road (4 bed)',
      status: 'received',
      property_id: saved.id,
      quote: altQuote,
      listing: {
        title: '13 Briarfield Road, Kilbarrack, Dublin 5',
        address: '13 Briarfield Road, Kilbarrack, Dublin 5',
        url: ALT_URL,
        asking_price: 380000,
        beds: 4,
      },
    }]);
    await house.readTick({ jobs, t: T + 520 });
    const [sugNew] = house.dashboard().suggestions;
    assert.ok(sugNew, 'bed count mismatch waits in Mail review');

    const resNew = await fetch(`${owner.origin}${BASE}/mail/${sugNew.id}/accept?from=turn`, {
      method: 'POST',
      headers: { Origin: owner.origin },
      body: new URLSearchParams({ property_id: 'new' }),
      redirect: 'manual',
    });
    assert.equal(resNew.status, 302);
    assert.equal(house.pendingReviewCount(), 0);
    assert.equal(house.getProperty(saved.id).daft_id, '6747221', 'original property kept its Daft listing');
    assert.ok(house.dashboard().properties.some(p => p.daft_id === '6749999' && p.id !== saved.id), 'new property created');
  } finally {
    owner.server.close();
  }
});
