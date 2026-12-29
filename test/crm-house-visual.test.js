'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const express = require('express');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-visual-'));
process.env.CRM_DB_PATH = path.join(dir, 'crm.db');
process.env.HUB_DB_PATH = path.join(dir, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';

const house = require('../lib/crm/house');
const listing = require('../lib/crm/house/listing');
const visual = require('../lib/crm/house/visual');
const jevVisual = require('../lib/crm/house/jev/visual');
const { openClient, decodeQuestions, MODEL } = require('../lib/crm/jev/client');
const subJobs = require('../lib/subscription-agent-jobs');
const crmDb = require('../lib/crm/db');
const hubDb = require('../lib/db');

const home = path.join(dir, 'worker');
const config = path.join(home, '.config/mclellan-hub/house');
fs.mkdirSync(config, { recursive: true });
fs.writeFileSync(path.join(config, 'typesafe.key'), 'fake-visual-key');

after(() => {
  crmDb._reset();
  hubDb._reset?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function makeJpeg(w = 400, h = 300, background = '#c8d6c2') {
  return sharp({ create: { width: w, height: h, channels: 3, background } }).jpeg().toBuffer();
}

function makeImg(n) {
  return { url: `https://media.daft.ie/visual-test-${n}.jpg` };
}

test('client.askCustom supports score decoding, UUID asset substitution, cache reuse, and budgetUsed', async () => {
  let calls = 0;
  const imgA = await makeJpeg(320, 240, '#aabbcc');
  const refLike = await makeJpeg(300, 300, '#ddeeff');
  const fetcher = async (target, opts) => {
    calls++;
    assert.equal(target, 'https://api.typesafe.ai/v1/systemone');
    assert.equal(opts.headers['TypeSafe-Danger-Zone-Images'], 'true');
    const body = JSON.parse(opts.body);
    assert.equal(body.model, MODEL);
    const assetKeys = Object.keys(body.assets);
    assert.equal(assetKeys.length, 2, 'Only referenced assets should be sent');
    // Every asset key must appear in serialized state or questions.
    const serialized = JSON.stringify({ state: body.state, questions: body.questions });
    for (const k of assetKeys) assert.ok(serialized.includes(k), `Asset key ${k} missing from payload`);
    assert.doesNotMatch(serialized, /__IMG_PHOTO__|__REF_LIKE_0__|__UNUSED__/);
    return {
      ok: true,
      json: async () => ({
        model: MODEL,
        usage: { input_tokens: 4200 },
        answers: {
          taste_match: { type: 'score', score: 2.25, confidence: 0.88 },
          stove: { type: 'noul', noul: 0.82 },
        },
      }),
    };
  };

  const questions = {
    taste_match: {
      type: 'score',
      instructions: 'Rate `photo` match.',
      criteria: ['Poor', 'Weak', 'Good', { description: 'Ideal', examples: ['__REF_LIKE_0__'] }],
    },
    stove: { type: 'noul', instructions: 'Is there a stove in `photo`?' },
  };

  const c1 = openClient({ home, fetcher, limit: 200_000 });
  const r1 = await c1.askCustom({
    questions,
    state: { photo: '__IMG_PHOTO__' },
    assets: {
      __IMG_PHOTO__: { buf: imgA, mime: 'image/jpeg' },
      __REF_LIKE_0__: { buf: refLike, mime: 'image/jpeg' },
      __UNUSED__: { buf: refLike, mime: 'image/jpeg' },
    },
  });
  assert.equal(r1.taste_match.score, 2.25);
  assert.equal(r1.taste_match.max, 3);
  assert.equal(r1.taste_match.normalized, 0.75);
  assert.equal(r1.stove, 0.82);
  assert.equal(c1.budgetUsed().tokens, 4200);
  assert.equal(c1.budgetUsed().limit, 200_000);
  c1.close();

  // Identical photo/question/ref hits 180-day SQLite cache.
  const c2 = openClient({ home, fetcher, limit: 200_000 });
  const r2 = await c2.askCustom({
    questions,
    state: { photo: '__IMG_PHOTO__' },
    assets: {
      __IMG_PHOTO__: { buf: imgA, mime: 'image/jpeg' },
      __REF_LIKE_0__: { buf: refLike, mime: 'image/jpeg' },
      __UNUSED__: { buf: refLike, mime: 'image/jpeg' },
    },
  });
  assert.equal(r2.taste_match.score, 2.25);
  assert.equal(c2.stats.cached, 1);
  assert.equal(calls, 1);
  c2.close();

  // Out-of-range score is rejected.
  assert.throws(() => decodeQuestions({ s: { type: 'score', criteria: ['a', 'b'] } }, {
    model: MODEL,
    answers: { s: { type: 'score', score: 2.5, confidence: 0.9 } },
  }), /Invalid Jev answer/);
});

test('jev visual runner handles extreme/small dimensions, rear-garden-only privacy, taste_only, and custom queries', async () => {
  const narrow = await makeJpeg(100, 900);
  const loadedNarrow = await jevVisual.loadVisualPhoto(makeImg(1), 1, async () => narrow, 800);
  const nMeta = await sharp(loadedNarrow.buf).metadata();
  assert.ok(nMeta.width >= 280 && nMeta.width <= 1568);
  assert.ok(nMeta.height >= 280 && nMeta.height <= 1568);

  const tiny = await makeJpeg(120, 100);
  const loadedTiny = await jevVisual.loadVisualPhoto(makeImg(2), 2, async () => tiny, 800);
  const tMeta = await sharp(loadedTiny.buf).metadata();
  assert.ok(tMeta.width >= 280 && tMeta.height >= 280);

  // Rear garden privacy must ignore front exterior and let heavily_overlooked dominate.
  const agg = jevVisual.aggregateVisualProfile([
    {
      number: 1, scene: 'outside',
      traits: {
        outside_view: { value: 'front_exterior', confidence: 0.95 },
        garden_privacy: { value: 'private', confidence: 0.95 },
        garden_size: { value: 'generous', confidence: 0.9 },
        off_street_parking: { value: 'driveway_multi', confidence: 0.92 },
        side_entrance: 0.85,
        garden_shed_or_outbuilding: 0.1,
        exterior_condition: { value: 'well_kept', confidence: 0.8 },
      },
    },
    {
      number: 2, scene: 'outside',
      traits: {
        outside_view: { value: 'rear_garden', confidence: 0.9 },
        garden_privacy: { value: 'heavily_overlooked', confidence: 0.85 },
        garden_size: { value: 'modest', confidence: 0.8 },
        off_street_parking: { value: 'not_applicable', confidence: 0.9 },
        side_entrance: 0.1,
        garden_shed_or_outbuilding: 0.9,
        exterior_condition: { value: 'average', confidence: 0.7 },
      },
    },
    {
      number: 3, scene: 'kitchen_utility',
      traits: {
        kitchen_quality: { value: 'modern_ready', confidence: 0.92 },
        dishwasher_space: { value: 'dishwasher_visible', confidence: 0.88 },
        utility_room: 0.2,
        kitchen_island_or_dining: 0.81,
        kitchen_light: { value: 'bright', confidence: 0.87 },
      },
    },
    {
      number: 4, scene: 'other_inside',
      traits: {
        room_kind: { value: 'home_office', confidence: 0.9 },
        usable_home_office: 0.92,
        two_desk_space: 0.84,
        refurbishment_level: { value: 'turnkey', confidence: 0.9 },
        natural_light: { value: 'bright', confidence: 0.88 },
        window_glazing: { value: 'modern_glazing', confidence: 0.86 },
        open_plan_living: 0.8,
      },
    },
  ]);
  assert.equal(agg.outside.garden_privacy.value, 'heavily_overlooked');
  assert.deepEqual(agg.outside.garden_privacy.photos, [2]);
  assert.equal(agg.outside.parking.value, 'driveway_multi');
  assert.deepEqual(agg.outside.side_entrance.photos, [1]);
  assert.equal(agg.outside.shed.present, true);
  assert.equal(agg.kitchen.dishwasher.value, 'dishwasher_visible');
  assert.equal(agg.interior.two_desk_space.present, true);
  assert.equal(agg.summary_scores.refurb_rank, 0);

  // Full run skips non_photo and runs taste_only without calling trait bundles.
  const imgBuf = await makeJpeg(400, 300);
  const likeBuf = await makeJpeg(320, 240, '#efefef');
  const seenBundles = [];
  const createClient = () => ({
    stats: { model: MODEL, calls: 0, cached: 0, tokens: 0, warning: '' },
    budgetUsed: () => ({ tokens: 12345, limit: 100_000_000 }),
    close() {},
    async ask() { return { scene: { value: 'other_inside', confidence: 0.9 } }; },
    async askCustom({ questions, assets }) {
      const keys = Object.keys(questions);
      seenBundles.push(keys.join(','));
      if (keys.includes('taste_match')) {
        assert.ok(Object.keys(assets).length >= 2);
        return { taste_match: { score: 2.7, max: 3, normalized: 0.9, confidence: 0.85 } };
      }
      if (keys.includes('kitchen_quality')) {
        return {
          kitchen_quality: { value: 'modern_ready', confidence: 0.9 },
          dishwasher_space: { value: 'space_likely', confidence: 0.8 },
          utility_room: 0.1, kitchen_island_or_dining: 0.9,
          kitchen_light: { value: 'bright', confidence: 0.9 },
        };
      }
      if (keys.includes('custom_hit')) return { custom_hit: 0.91 };
      return {};
    },
  });

  const fullRes = await jevVisual.runTask({
    subtask: 'property',
    mode: 'full',
    images: [makeImg(1), makeImg(2)],
    scenes: { 1: 'kitchen_utility', 2: 'non_photo' },
    source: { advertiser: 'TestAgent' },
    refs: { kitchen: [{ id: 'r1', stance: 'like', label: 'bright', mime: 'image/jpeg', data: likeBuf.toString('base64') }] },
  }, { fetchImage: async () => imgBuf, createClient });
  assert.equal(fullRes.stats.skipped_plans, 1);
  assert.equal(fullRes.stats.scanned, 1);
  assert.equal(fullRes.taste.overall_score, 90);
  assert.equal(fullRes.stats.budget_tokens, 12345);

  seenBundles.length = 0;
  const tasteOnlyRes = await jevVisual.runTask({
    subtask: 'property',
    mode: 'taste_only',
    images: [makeImg(1), makeImg(2)],
    existingPhotos: fullRes.profile.photos,
    refs: { kitchen: [{ id: 'r1', stance: 'like', label: 'bright', mime: 'image/jpeg', data: likeBuf.toString('base64') }] },
  }, { fetchImage: async () => imgBuf, createClient });
  assert.equal(tasteOnlyRes.profile, null);
  assert.deepEqual(seenBundles, ['taste_match']);
  assert.equal(tasteOnlyRes.taste.categories.kitchen.score, 90);

  const qRes = await jevVisual.runTask({
    subtask: 'custom_query',
    queryId: 'q1',
    scene: 'kitchen_utility',
    question: 'Is there a Belfast sink?',
    images: [makeImg(1), makeImg(2)],
    scenes: { 1: 'kitchen_utility', 2: 'non_photo' },
  }, { fetchImage: async () => imgBuf, createClient });
  assert.equal(qRes.matched, true);
  assert.equal(qRes.matched_photos[0].number, 1);
});

test('visual module manages refs, queries, worker queue, scrubbing, chaining, and multi-facet filtering', async () => {
  const db = crmDb.crm();
  const p1 = house.saveProperty({ title: 'Oak House, Dublin 14', address: '1 Oak Road, Dublin 14', url: 'https://www.daft.ie/for-sale/oak/111111', asking_price: 450000, beds: 3, baths: 1, confirmed_baths: 2 });
  const p2 = house.saveProperty({ title: 'Pine Cottage, Wicklow', address: '2 Pine Lane, Wicklow', url: 'https://www.daft.ie/for-sale/pine/222222', asking_price: 340000, beds: 2, baths: 2 });
  listing.saveListingData(db, p1.id, p1.url, { images: [makeImg(1), makeImg(2)], ber: 'B2', property_type: 'Semi-D' }, [], { kind: 'gas' }, 100);
  listing.saveListingData(db, p2.id, p2.url, { images: [makeImg(3)], ber: 'F', property_type: 'Terrace' }, [], { kind: 'oil' }, 100);

  // Reference image upload normalisation & cap enforcement.
  const smallRef = await makeJpeg(160, 120, '#88aa88');
  const r1 = await visual.addRef({ category: 'kitchen', stance: 'like', label: 'Shaker', buffer: smallRef });
  const storedRef = visual.getRef(r1.id);
  const rm = await sharp(storedRef.data).metadata();
  assert.ok(rm.width >= 280 && rm.height >= 280 && rm.width <= 640 && rm.height <= 640);
  await visual.addRef({ category: 'kitchen', stance: 'like', label: '2', buffer: smallRef });
  await visual.addRef({ category: 'kitchen', stance: 'like', label: '3', buffer: smallRef });
  await assert.rejects(() => visual.addRef({ category: 'kitchen', stance: 'like', label: '4', buffer: smallRef }), /up to 3/);

  // Priority & capability gating.
  const qJob = visual.queueProperty(p1.id, { interactive: true, jobs: subJobs });
  assert.equal(qJob.status, 'waiting');
  assert.equal(subJobs.claim({ workerId: 'mac:legacy', maxPriority: 30, capabilities: ['daft'] }).jobs.length, 0);
  const claimed = subJobs.claim({ workerId: 'dev-server-fast', maxPriority: 30, capabilities: ['daft', 'daft_visual'] }).jobs;
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].feature, 'crm_house_visual');
  assert.equal(subJobs.priorityFor(claimed[0].feature, { meta: {} }), 14);
  assert.equal(subJobs.priorityFor(claimed[0].feature, { meta: { background: true } }), 29);

  const outputP1 = {
    kind: 'daft_visual',
    mode: 'full',
    profile: {
      kitchen: { quality: { value: 'modern_ready', confidence: 0.9, photos: [1] }, dishwasher: { value: 'dishwasher_visible', confidence: 0.9, photos: [1] }, utility_room: { present: true, score: 0.85, photos: [1] }, photo_count: 1 },
      washroom: { walk_in_shower: { present: true, score: 0.9, photos: [2] }, quality: { value: 'modern_ready', confidence: 0.9, photos: [2] }, photo_count: 1 },
      outside: { garden_privacy: { value: 'private', confidence: 0.9, photos: [2] }, parking: { value: 'driveway_single', confidence: 0.9, photos: [1] }, photo_count: 1 },
      interior: { usable_home_office: { present: true, score: 0.9, photos: [2] }, two_desk_space: { present: true, score: 0.88, photos: [2] }, refurbishment_level: { value: 'turnkey', confidence: 0.9, photos: [2] }, natural_light: { value: 'bright', confidence: 0.9, photos: [2] }, photo_count: 1 },
      photos: [{ number: 1, scene: 'kitchen_utility', view: 'kitchen_utility', summary_tags: ['modern_ready'] }],
      summary_scores: { refurb_rank: 0, base_visual_score: 88 },
    },
    taste: { overall_score: 84, categories: { kitchen: { score: 84, best_photo: 1, photos_checked: 1 } } },
    stats: { scanned: 2, total: 2, budget_tokens: 99000, budget_limit: 100_000_000 },
  };
  await subJobs.complete({ jobId: claimed[0].id, claimToken: claimed[0].claim_token, output: JSON.stringify(outputP1) });
  visual.collectPending({ jobs: subJobs });

  // Refs base64 scrubbed from hub.db job payload.
  const scrubbedPayload = JSON.parse(hubDb.hub().prepare('SELECT payload FROM subscription_agent_jobs WHERE id = ?').get(claimed[0].id).payload);
  assert.equal(scrubbedPayload.refs, undefined);
  assert.equal(visual.summaryStats().budgetTokens, 99000);

  // Create custom query & advance queue -> p2 & p1 get seeded.
  const customQ = visual.createQuery({ label: 'Wood stove', question: 'Is there a wood-burning stove?', scene: 'all_photos', scope: 'active', jobs: subJobs, useWorker: false });
  assert.equal(customQ.seeded, 2);
  const adv = visual.advanceQueue({ jobs: subJobs, useWorker: true });
  assert.equal(adv.kind, 'custom_query');
  const qClaim = subJobs.claim({ workerId: 'dev-server-fast', maxPriority: 30, capabilities: ['daft_visual'] }).jobs[0];
  await subJobs.complete({
    jobId: qClaim.id,
    claimToken: qClaim.claim_token,
    output: JSON.stringify({ kind: 'daft_visual_query', query_id: customQ.id, matched: qClaim.payload.propertyId === p1.id, max_score: 0.9, matched_photos: [{ number: 2, score: 0.9 }], checked_photos: 2 }),
  });
  visual.collectPending({ jobs: subJobs });

  // Add completed visual profile for p2 (oil + extensive_refurb).
  db.prepare(`INSERT INTO house_visual_profiles (property_id, version, gallery_hash, refs_hash, status, profile_json, taste_json, stats_json, updated_at)
    VALUES (?, 1, ?, ?, 'done', ?, ?, '{}', 200)`).run(
    p2.id,
    visual.galleryHash([makeImg(3)]),
    visual.refsHash(),
    JSON.stringify({
      kitchen: { quality: { value: 'needs_replacing', confidence: 0.9, photos: [1] }, photo_count: 1 },
      washroom: { walk_in_shower: { present: false, score: 0.2, photos: [1] }, photo_count: 1 },
      outside: { garden_privacy: { value: 'heavily_overlooked', confidence: 0.85, photos: [1] }, photo_count: 1 },
      interior: { refurbishment_level: { value: 'extensive_refurb', confidence: 0.9, photos: [1] }, photo_count: 1 },
      photos: [{ number: 1, scene: 'other_inside', view: 'living_area', summary_tags: [] }],
      summary_scores: { refurb_rank: 3, base_visual_score: 26 },
    }),
    JSON.stringify({ overall_score: 25, categories: {} }),
  );

  // Filter checks.
  const allProps = house.dashboard().properties;
  const turnkeyRes = visual.filterAndRank(allProps, { preset: 'turnkey' });
  assert.deepEqual(turnkeyRes.results.map(r => r.property.id), [p1.id]);
  assert.ok(turnkeyRes.activeChips.some(c => c.label === 'Bright interior'));

  const refurbRes = visual.filterAndRank(allProps, { preset: 'refurb_value' });
  assert.deepEqual(refurbRes.results.map(r => r.property.id), [p2.id]);

  const bathsRes = visual.filterAndRank(allProps, { realTwoBaths: '1', excludeOil: '1' });
  assert.deepEqual(bathsRes.results.map(r => r.property.id), [p1.id]);

  const tasteRes = visual.filterAndRank(allProps, { minTaste: '70', sort: 'taste_desc' });
  assert.deepEqual(tasteRes.results.map(r => r.property.id), [p1.id]);

  // Express HTTP routes: auth redirect, /house/filter, ref image ETag, /house/properties/:id summary.
  const unauthApp = express();
  unauthApp.use(require('../routes/house'));
  const unauthSrv = unauthApp.listen(0, '127.0.0.1');
  await once(unauthSrv, 'listening');
  try {
    const res = await fetch(`http://127.0.0.1:${unauthSrv.address().port}/house/filter`, { redirect: 'manual' });
    assert.equal(res.status, 302);
  } finally {
    unauthSrv.close();
  }

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    req.portfolioUser = 'douglas';
    req.session = { adminUser: 'douglas' };
    next();
  });
  app.use(require('../routes/house'));
  const srv = app.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  try {
    const origin = `http://127.0.0.1:${srv.address().port}`;
    const filterHtml = await (await fetch(`${origin}/house/filter?preset=turnkey`)).text();
    assert.match(filterHtml, /Advanced photo filter/);
    assert.match(filterHtml, /Oak House, Dublin 14/);
    assert.doesNotMatch(filterHtml, /Pine Cottage, Wicklow/);
    assert.match(filterHtml, /84% taste/);

    const imgRes = await fetch(`${origin}/house/filter/refs/${r1.id}/image`);
    assert.equal(imgRes.status, 200);
    const etag = imgRes.headers.get('etag');
    assert.ok(etag);
    const notMod = await fetch(`${origin}/house/filter/refs/${r1.id}/image`, { headers: { 'If-None-Match': etag } });
    assert.equal(notMod.status, 304);

    // Same-origin POST guard.
    const crossPost = await fetch(`${origin}/house/filter/pause`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'paused=1',
      redirect: 'manual',
    });
    assert.equal(crossPost.status, 403);

    // Property dossier renders deep visual summary.
    const propHtml = await (await fetch(`${origin}/house/properties/${p1.id}`)).text();
    assert.match(propHtml, /Deep visual analysis/);
    assert.match(propHtml, /Taste match 84%/);
    assert.match(propHtml, /Space for 2 desks/);
    assert.match(propHtml, /Pin a gallery photo as a taste reference/);
  } finally {
    srv.close();
  }
});
