'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-jev-'));
process.env.CRM_DB_PATH = path.join(dir, 'crm.db');
process.env.HUB_DB_PATH = path.join(dir, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';
const house = require('../lib/crm/house');
const listing = require('../lib/crm/house/listing');
const tracker = require('../lib/crm/house/tracker');
const { openClient } = require('../lib/crm/jev/client');
const { screen } = require('../lib/crm/house/jev');
const url = 'https://www.daft.ie/for-sale/test/1234567';
const image = i => ({ url: 'https://media.daft.ie/' + i + '.jpg' });
const images = Array.from({ length: 30 }, (_, i) => image(i + 1));
const home = path.join(dir, 'worker');
const config = path.join(home, '.config/mclellan-hub/house');
fs.mkdirSync(config, { recursive: true });
fs.writeFileSync(path.join(config, 'typesafe.key'), 'fake-private-key');
after(() => {
  require('../lib/crm/db')._reset();
  fs.rmSync(dir, { recursive: true, force: true });
});

function answers(questions, scene = 'other_inside') {
  const values = { scene, room_identity: 'different', bathing_fixture: 'separate_shower', washroom_coverage: 'partial', tank_shape: 'none' };
  return Object.fromEntries(Object.entries(questions).map(([id,q]) => [id, q.type === 'choice'
    ? { type: 'choice', choice: values[id], confidence: 0.9 } : { type: 'noul', noul: 0.02 }]));
}

test('Jev sends only attributed listing fields and bytes, caches by content, limits spend and stops on auth errors', async () => {
  let calls = 0;
  const fetcher = async (target, options) => {
    calls++;
    assert.equal(target, 'https://api.typesafe.ai/v1/systemone');
    assert.equal(options.headers.Authorization, 'Bearer fake-private-key');
    assert.equal(options.headers['TypeSafe-Danger-Zone-Images'], 'true');
    assert.equal(options.redirect, 'error');
    const req = JSON.parse(options.body);
    assert.deepEqual(Object.keys(req.state).sort(), ['photo', 'source']);
    assert.ok(req.assets[req.state.photo].data_base64);
    assert.doesNotMatch(options.body, /fake-private-key|secret address/);
    return { ok: true, json: async () => ({ model: req.model, answers: answers(req.questions), usage: { input_tokens: 3000 } }) };
  };
  const ask = (c, byte) => c.ask('photo', [{ buf: Buffer.from([byte]), mime: 'image/jpeg' }], { publisher: 'Daft.ie' });
  const a = openClient({ home, fetcher });
  assert.equal((await ask(a, 1)).scene.value, 'other_inside');
  a.close();
  const b = openClient({ home, fetcher, limit: 69000 });
  await ask(b, 1);
  assert.equal(b.stats.cached, 1);
  assert.ok(await ask(b, 2));
  assert.equal(await ask(b, 3), null);
  assert.match(b.stats.warning, /budget/);
  assert.equal(calls, 2);
  b.close();
  const c = openClient({ home, fetcher: async () => ({ ok: false, status: 402 }) });
  assert.equal(await ask(c, 4), null);
  assert.equal(await ask(c, 5), null);
  assert.equal(c.stats.calls, 1);
  assert.match(c.stats.warning, /402/);
  assert.ok(await ask(c, 1));
  c.close();
});

test('full gallery feeds only selected attachments, matches rooms, remaps evidence and schedules changed photos', async () => {
  const p = house.saveProperty({ title: 'secret address', url, baths: 1, confirmed_baths: 2 });
  const ld = { url, images, description: 'One bathroom listed', seller_agency: 'Agent', baths: 1 };
  let payload;
  const jobs = { enqueue: job => { payload = job.payload; return { jobId: 'inspection' }; } };
  await listing.inspect(p, { jobs, useWorker: true });
  const fake = await sharp({ create: { width: 360, height: 240, channels: 3, background: '#ffeeee' } }).webp().toBuffer();
  const createClient = () => ({
    stats: { calls: 0, cached: 0, tokens: 0, model: 'test' }, close() {},
    budgetUsed: () => ({ tokens: 77777, limit: 100_000_000 }),
    async ask(type, photos, source) {
      this.stats.calls++;
      assert.equal(source.advertiser, 'Agent');
      assert.doesNotMatch(JSON.stringify(source), /secret address|confirmed_baths/);
      const n = photos[0].number;
      assert.equal(photos[0].mime, 'image/jpeg');
      const scene = n === 30 ? 'non_photo' : n === 29 ? 'outside' : [17, 26].includes(n) ? 'washroom' : 'other_inside';
      const raw = answers(require('../lib/crm/house/jev/' + type + '.json'), scene);
      return Object.fromEntries(Object.entries(raw).map(([k,a]) => [k,a.type === 'choice' ? { value: a.choice, confidence: a.confidence } : a.noul]));
    },
  });
  let selection;
  const result = await listing.runDaftInspectTask(payload, {
    fetchListing: async () => ld, fetchImage: async () => fake,
    screenGallery: async (l, opts) => {
      const out = await screen(l, { ...opts, createClient });
      selection = out.receipt.selected;
      return out;
    },
    runModel: async ({ documents, userPrompt }) => {
      assert.equal(documents.length, 12);
      assert.match(userPrompt, /confirmed 2/);
      assert.match(userPrompt, /One bathroom listed/);
      assert.match(userPrompt, /different/);
      return { runner: 'test', model: 'vision', text: JSON.stringify({
        bathroom_evidence: [{ photo: selection.indexOf(26) + 1, observation: 'Shower' }],
        heating_evidence: [{ photo: selection.indexOf(29) + 1, observation: 'Yard' }],
      }) };
    },
  });
  assert.equal(result.output.gallery.scanned, 30);
  assert.equal(result.output.gallery.pairs.length, 1);
  assert.ok(selection.includes(17) && selection.includes(26) && selection.includes(29) && !selection.includes(30));
  assert.doesNotMatch(JSON.stringify(result.output.gallery), /base64|data_base64/);
  jobs.getJob = () => ({ status: 'completed', result: { output: JSON.stringify(result.output), meta: result.meta } });
  const saved = listing.collect(p.id, { jobs });
  assert.equal(saved.images.length, 30);
  assert.equal(saved.photo_result.bathroom_evidence[0].photo, 26);
  assert.equal(saved.photo_result.heating_evidence[0].photo, 29);
  assert.equal(saved.photo_result.gallery.scanned, 30);
  assert.equal(saved.photo_result.gallery.budget_tokens, 77777);
  assert.equal(require('../lib/crm/db').setting('house_jev_budget_tokens'), '77777');
  assert.equal(require('../lib/crm/db').setting('house_jev_budget_limit'), '100000000');
  const app = require('express')();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use((req, res, next) => {
    req.portfolioUser = 'douglas';
    req.session = { adminUser: 'douglas' };
    next();
  });
  app.use(require('../routes/house'));
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port + '/house/properties';
    const detail = await (await fetch(origin + '/' + p.id)).text();
    assert.match(detail, /Jev screened 30 of 30/);
    assert.match(detail, /You confirmed 2/);
    assert.match(detail, /Photo 26/);
    assert.match(detail, /Photos 17 and 26/);
    assert.match(await (await fetch(origin + '?minBaths=2')).text(), /Bathrooms confirmed by you/);
    assert.doesNotMatch(await (await fetch(origin + '?minBaths=3')).text(), /Bathrooms confirmed by you/);
  } finally { server.close(); }
  tracker.applyListingCheckResult(p.id, { status: 'active', listing: ld });
  assert.equal(listing.get(p).photo_status, 'done');
  const changed = { ...ld, images: [...images.slice(0, -1), image(31)] };
  tracker.applyListingCheckResult(p.id, { status: 'active', listing: changed });
  assert.equal(listing.get(p).photo_status, 'idle');
  assert.equal(tracker.getForProperty(p.id).assess_listing_at, null);
  assert.equal(house.getProperty(p.id).confirmed_baths, 2);
  assert.equal(listing.get(p).baths, 1);
  const updated = house.saveProperty({ title: p.title, url, baths: 1 }, p.id);
  assert.equal(updated.confirmed_baths, 2);
  assert.equal(house.saveProperty({ ...updated, confirmed_baths: '' }, p.id).confirmed_baths, null);
});

test('no Jev key still selects reviewable photos and reports unavailable coverage', async () => {
  const buf = await sharp({ create: { width: 400, height: 400, channels: 3, background: 'white' } }).png().toBuffer();
  const out = await screen({ images: [...images, { url: 'https://other.invalid/example' }] }, {
    fetchImage: async () => buf, createClient: () => { throw Error('missing'); }, maxPhotos: 12, maxBytes: 3000000,
  });
  assert.equal(out.receipt.scanned, 0);
  assert.equal(out.receipt.readable, 30);
  assert.match(out.receipt.warning, /unavailable/);
  assert.equal(out.documents.length, 12);
  assert.ok(out.receipt.selected.includes(30));
});

test('archived Daft gallery updates only the photo evidence and leaves the sold watch intact', async () => {
  const prop = house.saveProperty({ title: 'Archived home', url: 'https://www.daft.ie/for-sale/test/7654321', asking_price: 400000 });
  const ld = { url: prop.url, images: images.slice(0, 24), description: 'Original listing', ber: 'B3', baths: 1 };
  const db = require('../lib/crm/db').crm();
  listing.saveListingData(db, prop.id, prop.url, ld, [], {}, 101);
  let payload;
  const jobs = { enqueue: job => { payload = job.payload; return { jobId: 'old-listing' }; } };
  const options = { archivedImages: images, jobs, useWorker: true };
  await assert.rejects(listing.inspect(prop, options), /matching removed/);
  tracker.recordExternalRemoval(prop.id, { t: 102 });
  const before = tracker.getForProperty(prop.id);
  await assert.rejects(listing.inspect(prop, { ...options, archivedImages: [{ url: 'https://example.net/image.jpg' }] }), /public photo links/);
  await listing.inspect(prop, options);
  assert.equal(payload.requiresWorkerCapability, 'daft_archive');
  const result = await listing.runDaftInspectTask(payload, {
    checkListingStatus: () => assert.fail('must not fetch a removed listing'),
    screenGallery: async saved => {
      assert.equal(saved.images.length, 30);
      assert.equal(saved.description, ld.description);
      return { documents: [{}], receipt: { selected: [29], total: 30, scanned: 30 } };
    },
    runModel: async () => ({ text: JSON.stringify({ heating_evidence: [{ photo: 1, observation: 'Radiator' }] }) }),
  });
  jobs.getJob = () => ({ status: 'completed', result: { output: JSON.stringify(result.output) } });
  const saved = listing.collect(prop.id, { jobs });
  assert.equal(saved.photo_status, 'done');
  assert.equal(saved.photo_result.gallery.archived, true);
  assert.equal(saved.photo_result.heating_evidence[0].photo, 29);
  assert.equal(saved.images.length, 30);
  assert.equal(saved.fetched_at, 101);
  const after = tracker.getForProperty(prop.id);
  assert.equal(after.listing_state, 'removed');
  for (const key of ['removed_at', 'sold_next_check_at', 'sold_status', 'last_checked_at', 'last_snapshot_json', 'changes']) {
    assert.deepEqual(after[key], before[key]);
  }
});
