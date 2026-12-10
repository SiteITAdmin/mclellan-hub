'use strict';

const assert = require('node:assert/strict');
const { after, beforeEach, test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-house-track-'));
process.env.CRM_DB_PATH = path.join(dir, 'crm.db');
process.env.HUB_DB_PATH = path.join(dir, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';

const db = require('../lib/crm/db');
const hubDb = require('../lib/db');
const house = require('../lib/crm/house');
const daft = require('../lib/crm/house/daft');
const tracker = require('../lib/crm/house/tracker');
const queue = require('../lib/subscription-agent-jobs');

const T = Date.parse('2026-12-10T10:00:00Z') / 1000;
const DAY = 86400;
const URL_A = 'https://www.daft.ie/for-sale/6-church-place-east-wall-dublin-3/6668240';
const URL_B = 'https://www.daft.ie/for-sale/30-belfry-downs-citywest-dublin-24/6668241';

beforeEach(() => {
  db._reset();
  fs.rmSync(process.env.CRM_DB_PATH, { force: true });
  hubDb.hub().prepare('DELETE FROM subscription_agent_jobs').run();
});

after(() => {
  db._reset();
  fs.rmSync(dir, { recursive: true, force: true });
});

function nextDataHtml(obj) {
  return `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(obj)}</script></body></html>`;
}

function makeDaftListing(overrides = {}) {
  return {
    id: 6668240,
    title: '6 Church Place, East Wall, Dublin 3, D03 Y276',
    seoFriendlyPath: '/for-sale/6-church-place-east-wall-dublin-3/6668240',
    price: '€365,000',
    state: 'PUBLISHED',
    sellingType: 'By Private Treaty',
    propertyType: 'Terraced',
    numBedrooms: '3 Bed',
    numBathrooms: '2 Bath',
    propertySize: '95 m²',
    ber: { rating: 'C2' },
    lastUpdateDate: '2026-12-10',
    description: 'Bright 3 bed terraced home with gas fired central heating and south-facing rear garden.',
    features: ['GFCH', 'Off-street parking'],
    facilities: ['Gas Fired Central Heating'],
    media: {
      images: [
        { size1200x1200: 'https://media.daft.ie/img1.jpg' },
        { size1200x1200: 'https://media.daft.ie/img2.jpg' },
        { size1200x1200: 'https://media.daft.ie/img3.jpg' },
      ],
    },
    point: { coordinates: [-6.235, 53.356] },
    seller: { branch: 'Sherry FitzGerald Drumcondra', name: 'Jane Doe', licenceNumber: '002183' },
    ...overrides,
  };
}

function serve() {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  const session = { adminUser: 'douglas' };
  app.use((req, res, next) => {
    req.portfolioUser = 'douglas';
    req.session = session;
    next();
  });
  app.use(require('../routes/house'));
  const server = app.listen(0);
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

test('parseListingStatusHtml distinguishes active, sale agreed, removed redirects/404s, and transient blocks', () => {
  const activeHtml = nextDataHtml({ page: '/property', props: { pageProps: { listing: makeDaftListing() } } });
  const active = daft.parseListingStatusHtml(activeHtml, { finalUrl: URL_A, httpStatus: 200 });
  assert.equal(active.status, 'active');
  assert.equal(active.listing.asking_price, 365000);
  assert.equal(active.listing.eircode, 'D03 Y276');
  assert.equal(active.listing.photo_count, 3);

  const saleAgreedHtml = nextDataHtml({
    page: '/property',
    props: { pageProps: { listing: makeDaftListing({ state: 'SALE_AGREED', price: 'Sale Agreed' }) } },
  });
  const agreed = daft.parseListingStatusHtml(saleAgreedHtml, { finalUrl: URL_A, httpStatus: 200 });
  assert.equal(agreed.status, 'sale_agreed');

  const notFound = daft.parseListingStatusHtml('', { finalUrl: URL_A, httpStatus: 404 });
  assert.equal(notFound.status, 'removed');

  const redirectedToSearch = daft.parseListingStatusHtml(
    nextDataHtml({ page: '/search', props: { pageProps: { listings: [] } } }),
    { finalUrl: 'https://www.daft.ie/property-for-sale/east-wall-dublin/terraced-houses', httpStatus: 200 },
  );
  assert.equal(redirectedToSearch.status, 'removed');

  const redirectedToSold = daft.parseListingStatusHtml('', {
    finalUrl: 'https://www.daft.ie/sold/6-church-place-east-wall-dublin-3/ABC123',
    httpStatus: 200,
  });
  assert.equal(redirectedToSold.status, 'removed');
  assert.equal(redirectedToSold.soldRedirectUrl, 'https://www.daft.ie/sold/6-church-place-east-wall-dublin-3/ABC123');

  assert.throws(
    () => daft.parseListingStatusHtml('<html><title>Security Check | Daft</title></html>', { finalUrl: URL_A, httpStatus: 200 }),
    /blocked/i,
  );
});

test('every new property is automatically assessed across listing, commute, broadband, and sold price estimate', async () => {
  const saved = house.saveProperty({
    title: '6 Church Place, East Wall, Dublin 3',
    address: '6 Church Place, East Wall, Dublin 3',
    url: URL_A,
    asking_price: '365000',
    beds: '3',
  });

  const parsedListing = daft.parseListingHtml(
    nextDataHtml({ page: '/property', props: { pageProps: { listing: makeDaftListing() } } }),
    URL_A,
  );

  // Synthetic fetchers for OSRM commute, Viatel broadband, Switcher deals, Daft Sold, and PPR.
  const fetcher = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('router.project-osrm.org')) {
      return {
        ok: true,
        async json() {
          return { routes: [{ distance: 12400, duration: 1320, legs: [{ steps: [{ ref: 'M50' }] }] }] };
        },
      };
    }
    if (s.includes('productchecker.viatel.com')) {
      if ((init.method || 'GET').toUpperCase() === 'GET') {
        return {
          ok: true,
          headers: { getSetCookie: () => ['ASP.NET_SessionId=abc; path=/'] },
          async text() {
            return '<input name="__VIEWSTATE" value="vs1"><input name="__VIEWSTATEGENERATOR" value="g1"><input name="__EVENTVALIDATION" value="ev1">';
          },
        };
      }
      return {
        ok: true,
        async text() {
          return '<div>The following broadband services are available</div><input id="hdnFieldType_0" value="SIRO 1000Mb FTTH">';
        },
      };
    }
    if (s.includes('switcher.ie/broadband/compare')) {
      return {
        ok: true,
        async text() {
          return `<div data-tid="result-row" class="c-result-row--vodafone">
            <img class="c-result-row__supplier-logo" alt="Vodafone logo">
            <div class="c-result-row__plan-name__supplier">Gigabit Broadband</div>
            <div class="c-result-row__plan-detail__value">1 Gb</div><div class="c-result-row__plan-detail__label">Speed (up to)*</div>
            <div class="c-result-row__plan-detail__value">Full Fibre</div><div class="c-result-row__plan-detail__label">Technology</div>
            <div class="c-result-row__plan-detail__value">12 months</div><div class="c-result-row__plan-detail__label">Contract</div>
            <div class="c-result-row__plan-detail__value">€420</div><div class="c-result-row__plan-detail__label">First-year cost</div>
            <span class="c-result-row__plan-detail__price-amount">€35</span>
          </div>`;
        },
      };
    }
    throw new Error(`Unexpected fetch: ${s}`);
  };

  const salesFor = async () => ({
    asOf: T,
    rows: [
      { address: '10 Church Place, East Wall, Dublin 3', county: 'Dublin', eircode: 'D03A111', day: '2026-09-10', sold: 375000, newBuild: false, url: 'https://www.propertypriceregister.ie/ppr1' },
      { address: '12 Church Place, East Wall, Dublin 3', county: 'Dublin', eircode: 'D03A222', day: '2026-08-14', sold: 382000, newBuild: false, url: 'https://www.propertypriceregister.ie/ppr2' },
      { address: '14 Church Place, East Wall, Dublin 3', county: 'Dublin', eircode: 'D03A333', day: '2026-07-03', sold: 390000, newBuild: false, url: 'https://www.propertypriceregister.ie/ppr3' },
    ],
  });

  const fetchSold = async () => ({ rows: [], areaSlug: 'east-wall-dublin', error: '' });
  const fakeJobs = {
    enabled: () => false,
    enqueue: () => ({ jobId: 'photo-job-1' }),
    getJob: id => id === 'photo-job-1' ? {
      status: 'completed',
      result: {
        output: JSON.stringify({
          heating_verdict: 'gas_likely',
          heating_confidence: 'high',
          heating_summary: 'Gas boiler visible in kitchen.',
          bathroom_verdict: 'two_plus_full',
          bathroom_confidence: 'high',
          full_bathrooms_visible: 2,
          wc_only_visible: 0,
          bathroom_summary: 'Two full bathrooms visible.',
          condition: 'good',
          condition_summary: 'Well maintained.',
        }),
        meta: { runner: 'claude', model: 'sonnet' },
      },
    } : null,
  };
  const fakeImage = async () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

  const common = {
    useWorker: false,
    fetchListing: async () => parsedListing,
    fetchImage: fakeImage,
    fetcher,
    salesFor,
    fetchSold,
    jobs: fakeJobs,
  };

  // Tick 1: queues listing & photo inspection (populates eircode, coords, baths, seller).
  const r1 = await tracker.tick({ ...common, t: T });
  assert.equal(r1.step, 'listing');

  // Tick 2: collects completed photo job, then runs commute.
  const r2 = await tracker.tick({ ...common, t: T + 60 });
  assert.equal(r2.collected, 1);
  assert.equal(r2.step, 'commute');

  // Tick 3: runs broadband (uses Eircode D03 Y276 discovered in step 1!).
  const r3 = await tracker.tick({ ...common, t: T + 120 });
  assert.equal(r3.step, 'broadband');
  assert.equal(r3.status, 'ok');

  // Tick 4: runs sold price estimate (valuation).
  const r4 = await tracker.tick({ ...common, t: T + 180 });
  assert.equal(r4.step, 'valuation');
  assert.equal(r4.status, 'ready');

  // Tick 5: nothing left to assess.
  const r5 = await tracker.tick({ ...common, t: T + 240 });
  assert.equal(r5.idle, true);

  const prop = house.dashboard().properties.find(p => p.id === saved.id);
  assert.equal(prop.eircode, 'D03 Y276');
  assert.equal(prop.baths, 2);
  assert.equal(prop.seller_agency, 'Sherry FitzGerald Drumcondra');
  assert.ok(prop.commute?.am_min > 0);
  assert.equal(prop.broadband?.status, 'ok');
  assert.equal(prop.broadband?.full_fibre, true);
  assert.equal(prop.has_valuation, true);
  assert.equal(prop.tracking.assess_status, 'complete');
});

test('daily tracking catches price drops, sale agreed, transient failures, removal, and weekly sold lookup', async () => {
  const saved = house.saveProperty({
    title: '6 Church Place, East Wall, Dublin 3',
    address: '6 Church Place, East Wall, Dublin 3',
    eircode: 'D03 Y276',
    url: URL_A,
    asking_price: '365000',
    beds: '3',
  });
  // Mark initial assessments done so we test the daily -> removed -> weekly sold lifecycle directly.
  db.crm().prepare(`UPDATE house_listing_tracking
    SET assess_status = 'complete', assess_listing_at = ?, assess_commute_at = ?, assess_broadband_at = ?, assess_valuation_at = ?,
        last_checked_at = ?, next_check_at = ?
    WHERE property_id = ?`).run(T, T, T, T, T, T + DAY, saved.id);

  // Day 1: Asking price drops €15,000 + selling agent changes.
  let currentListing = daft.parseListingHtml(
    nextDataHtml({
      page: '/property',
      props: {
        pageProps: {
          listing: makeDaftListing({
            price: '€350,000',
            seller: { branch: 'DNG Fairview', name: 'Alex Agent', licenceNumber: '009999' },
          }),
        },
      },
    }),
    URL_A,
  );
  const t1 = T + DAY + 10;
  const d1 = await tracker.tick({
    useWorker: false,
    checkListingStatus: async () => ({ status: 'active', listing: currentListing }),
    t: t1,
  });
  assert.equal(d1.action, 'daily_check');
  const afterD1 = house.dashboard().properties.find(p => p.id === saved.id);
  assert.equal(afterD1.asking_price, 350000);
  const tr1 = tracker.getForProperty(saved.id);
  assert.equal(tr1.listing_state, 'active');
  assert.ok(tr1.changes.some(c => c.kind === 'price_change' && c.old_value === '365000' && c.new_value === '350000'));
  assert.equal(tr1.next_check_at, t1 + DAY);

  // Day 2: Transient Daft block/503 error must NEVER falsely mark removed.
  const t2 = t1 + DAY + 10;
  const d2 = await tracker.tick({
    useWorker: false,
    checkListingStatus: async () => { throw new Error('Daft returned HTTP 503'); },
    t: t2,
  });
  assert.match(d2.error, /503/);
  const tr2 = tracker.getForProperty(saved.id);
  assert.equal(tr2.listing_state, 'active');
  assert.equal(tr2.check_failures, 1);
  assert.match(tr2.check_error, /503/);
  assert.equal(tr2.next_check_at, t2 + 2 * 3600);

  // Retry 2h later: Listing marked Sale Agreed on Daft.
  const t2b = t2 + 2 * 3600 + 5;
  await tracker.tick({
    useWorker: false,
    checkListingStatus: async () => ({
      status: 'sale_agreed',
      listing: { ...currentListing, daft_state: 'SALE_AGREED', price_text: 'Sale Agreed', asking_price: null },
    }),
    t: t2b,
  });
  const tr2b = tracker.getForProperty(saved.id);
  assert.equal(tr2b.listing_state, 'sale_agreed');
  assert.equal(tr2b.check_error, '');
  assert.ok(tr2b.changes.some(c => c.kind === 'status_change' && /Sale Agreed/i.test(c.summary)));

  // Day 3: Listing is removed from Daft -> stops daily checks, starts weekly sold watch!
  const t3 = t2b + DAY + 10;
  await tracker.tick({
    useWorker: false,
    checkListingStatus: async () => ({ status: 'removed', reason: 'Daft redirected off the listing page.' }),
    t: t3,
  });
  const tr3 = tracker.getForProperty(saved.id);
  assert.equal(tr3.listing_state, 'removed');
  assert.equal(tr3.removed_at, t3);
  assert.equal(tr3.next_check_at, 0, 'daily checks stop once removed');
  assert.equal(tr3.sold_status, 'watching');
  assert.equal(tr3.sold_asking_at_removal, 350000);
  assert.equal(tr3.sold_next_check_at, t3 + 7 * DAY, 'first weekly sold check scheduled 7 days after removal');

  // 3 days after removal: NOT due for weekly sold search yet.
  const idleMidWeek = await tracker.tick({
    useWorker: false,
    salesFor: async () => { throw new Error('should not search before 7 days'); },
    fetchSold: async () => { throw new Error('should not search before 7 days'); },
    t: t3 + 3 * DAY,
  });
  assert.equal(idleMidWeek.idle, true);

  // Week 1 after removal: still not in PPR or Daft Sold -> schedules next week!
  const w1 = t3 + 7 * DAY + 10;
  const s1 = await tracker.tick({
    useWorker: false,
    salesFor: async () => ({ asOf: w1, rows: [] }),
    fetchSold: async () => ({ rows: [], areaSlug: 'east-wall-dublin', error: '' }),
    t: w1,
  });
  assert.equal(s1.action, 'weekly_sold');
  assert.equal(s1.found, false);
  const trW1 = tracker.getForProperty(saved.id);
  assert.equal(trW1.sold_check_count, 1);
  assert.equal(trW1.sold_status, 'watching');
  assert.equal(trW1.sold_next_check_at, w1 + 7 * DAY);

  // Week 2 after removal: appears on Property Price Register (matched by Eircode) AND Daft Sold!
  const w2 = w1 + 7 * DAY + 10;
  const s2 = await tracker.tick({
    useWorker: false,
    salesFor: async () => ({
      asOf: w2,
      rows: [
        { address: '6 CHURCH PLACE, EAST WALL, DUBLIN 3', county: 'Dublin', eircode: 'D03Y276', day: '2026-12-22', sold: 385000, newBuild: false, url: 'https://www.propertypriceregister.ie/ppr-2026' },
      ],
    }),
    fetchSold: async () => ({
      rows: [
        {
          source_id: 'sold-6-church-place',
          county: 'Dublin',
          locality: 'East Wall',
          address: '6 Church Place, East Wall, Dublin 3',
          day: '2026-12-22',
          sold: 385000,
          asking: 350000,
          beds: 3,
          baths: 2,
          area: 95,
          property_type: 'Terraced',
          ber: 'C2',
          url: 'https://www.daft.ie/sold/6-church-place-east-wall-dublin-3/SOLD123',
        },
      ],
      areaSlug: 'east-wall-dublin',
      error: '',
    }),
    t: w2,
  });
  assert.equal(s2.action, 'weekly_sold');
  assert.equal(s2.found, true);

  const trFinal = tracker.getForProperty(saved.id);
  assert.equal(trFinal.listing_state, 'sold');
  assert.equal(trFinal.sold_status, 'found');
  assert.equal(trFinal.sold_price, 385000);
  assert.equal(trFinal.sold_date, '2026-12-22');
  assert.equal(trFinal.sold_source, 'both');
  assert.equal(trFinal.sold_url, 'https://www.daft.ie/sold/6-church-place-east-wall-dublin-3/SOLD123');
  assert.equal(trFinal.sold_next_check_at, 0);
  assert.ok(trFinal.changes.some(c => c.kind === 'sold_found' && /385,000/.test(c.summary) && /10% over asking/.test(c.summary)));
});

test('matchSoldCandidate enforces Eircode, exact house number, street suffix, blurb stripping, and date guard', () => {
  const prop = {
    title: '6 Church Place, East Wall, Dublin 3',
    address: '6 Church Place, East Wall, Dublin 3',
    eircode: 'D03 Y276',
  };
  // Rejects wrong street suffix (Church Road), wrong house number (16 Church Place), and old 2024 sale.
  const noHit = tracker.matchSoldCandidate(prop, [
    { address: '6 Church Road, East Wall, Dublin 3', day: '2026-12-20', sold: 390000 },
    { address: '16 Church Place, East Wall, Dublin 3', day: '2026-12-20', sold: 395000 },
    { address: '6 Church Place, East Wall, Dublin 3', eircode: 'D03Y276', day: '2024-06-01', sold: 310000 },
  ], { minDay: '2026-09-01', source: 'ppr' });
  assert.equal(noHit, null);

  // Rejects apartment number conflict even if building Eircode matches.
  const aptProp = { title: 'Apartment 2, The Kilmore, Santry, Dublin 9', address: 'Apartment 2, The Kilmore, Santry, Dublin 9', eircode: 'D09 E7K7' };
  assert.equal(
    tracker.matchSoldCandidate(aptProp, [
      { address: 'APT 14, THE KILMORE, SANTRY, DUBLIN 9', eircode: 'D09E7K7', day: '2026-12-20', sold: 310000 },
    ], { minDay: '2026-09-01', source: 'ppr' }),
    null,
  );

  // Strips parenthetical marketing blurbs and matches address cleanly without Eircode.
  const blurbProp = { title: '30 Belfry Downs (plus ATTIC CONVERSION), Citywest, Dublin 24', address: '30 Belfry Downs (plus ATTIC CONVERSION), Citywest, Dublin 24' };
  const hit = tracker.matchSoldCandidate(blurbProp, [
    { address: '30 BELFRY DOWNS, CITYWEST, DUBLIN 24', day: '2026-12-21', sold: 405000, url: 'https://ppr.example' },
  ], { minDay: '2026-09-01', source: 'ppr' });
  assert.ok(hit);
  assert.equal(hit.sold, 405000);
});

test('worker-queued daily Daft check uses daft capability at priority <= 30 and collects results cleanly', async () => {
  const saved = house.saveProperty({
    title: '30 Belfry Downs, Citywest, Dublin 24',
    address: '30 Belfry Downs, Citywest, Dublin 24',
    url: URL_B,
    asking_price: '375000',
  });
  db.crm().prepare(`UPDATE house_listing_tracking
    SET assess_status = 'complete', assess_listing_at = ?, assess_commute_at = ?, assess_broadband_at = ?, assess_valuation_at = ?,
        last_checked_at = ?, next_check_at = ?
    WHERE property_id = ?`).run(T, T, T, T, T, T, saved.id);

  const origEnabled = process.env.SUBSCRIPTION_AGENT_WORKER_ENABLED;
  process.env.SUBSCRIPTION_AGENT_WORKER_ENABLED = '1';
  try {
    const queued = await tracker.checkListingNow(saved.id, { background: true, jobs: queue, useWorker: true, t: T + 10 });
    assert.equal(queued.queued, true);

    // Legacy worker without daft capability cannot claim it.
    assert.equal(queue.claim({ workerId: 'mac:legacy', maxPriority: 30, capabilities: [] }).jobs.length, 0);

    // Dev-server fast worker (maxPriority 30, capability daft) claims it!
    const claimed = queue.claim({ workerId: 'dev-server-fast', maxPriority: 30, capabilities: ['daft', 'eircode'] }).jobs;
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].feature, 'crm_house_track');
    assert.equal(claimed[0].payload.task, 'daft_check');
    assert.equal(queue.priorityFor(claimed[0].feature, claimed[0].payload), 28);

    await queue.complete({
      jobId: claimed[0].id,
      claimToken: claimed[0].claim_token,
      output: JSON.stringify({ status: 'removed', reason: 'Daft returned HTTP 404 (listing removed).' }),
    });

    const collected = tracker.collectPendingJobs({ jobs: queue, t: T + 60 });
    assert.equal(collected, 1);
    const tr = tracker.getForProperty(saved.id);
    assert.equal(tr.listing_state, 'removed');
    assert.equal(tr.sold_status, 'watching');
  } finally {
    if (origEnabled === undefined) delete process.env.SUBSCRIPTION_AGENT_WORKER_ENABLED;
    else process.env.SUBSCRIPTION_AGENT_WORKER_ENABLED = origEnabled;
  }
});

test('house UI renders tracking summary, filters by listingStatus, and handles pause/retry routes', async () => {
  const p1 = house.saveProperty({ title: '6 Church Place, East Wall, Dublin 3', address: '6 Church Place, East Wall, Dublin 3', url: URL_A, asking_price: '365000' });
  const p2 = house.saveProperty({ title: '30 Belfry Downs, Citywest, Dublin 24', address: '30 Belfry Downs, Citywest, Dublin 24', url: URL_B, asking_price: '375000' });
  tracker.applyListingCheckResult(p1.id, { status: 'removed', reason: 'Redirected to search' }, { t: T });
  tracker.applyListingCheckResult(p2.id, { status: 'active', listing: { asking_price: 360000, title: p2.title } }, { t: T });

  const owner = serve();
  try {
    const overview = await fetch(`${owner.origin}/house`);
    assert.equal(overview.status, 200);
    const overviewHtml = await overview.text();
    assert.match(overviewHtml, /Automated assessments &amp; Daft tracking/);
    assert.match(overviewHtml, /1 watching weekly/);
    assert.match(overviewHtml, /Asking price dropped/);

    const removedList = await fetch(`${owner.origin}/house/properties?listingStatus=removed`);
    assert.equal(removedList.status, 200);
    const removedHtml = await removedList.text();
    assert.match(removedHtml, /6 Church Place/);
    assert.doesNotMatch(removedHtml, /30 Belfry Downs/);

    const priceChangedList = await fetch(`${owner.origin}/house/properties?listingStatus=price_changed`);
    assert.equal(priceChangedList.status, 200);
    const pcHtml = await priceChangedList.text();
    assert.match(pcHtml, /30 Belfry Downs/);
    assert.doesNotMatch(pcHtml, /6 Church Place/);

    const propPage = await fetch(`${owner.origin}/house/properties/${p1.id}`);
    assert.equal(propPage.status, 200);
    const propHtml = await propPage.text();
    assert.match(propHtml, /Automated assessment &amp; tracking/);
    assert.match(propHtml, /Weekly sold watch/);
    assert.match(propHtml, /Search sold records now/);

    const pauseRes = await fetch(`${owner.origin}/house/properties/${p1.id}/track-pause`, {
      method: 'POST',
      headers: { origin: owner.origin },
      body: new URLSearchParams({ paused: '1' }),
      redirect: 'manual',
    });
    assert.equal(pauseRes.status, 302);
    assert.equal(tracker.getForProperty(p1.id).tracking_paused, 1);

    const retryRes = await fetch(`${owner.origin}/house/properties/${p2.id}/assess-retry`, {
      method: 'POST',
      headers: { origin: owner.origin },
      body: new URLSearchParams({}),
      redirect: 'manual',
    });
    assert.equal(retryRes.status, 302);
    assert.equal(tracker.getForProperty(p2.id).assess_status, 'pending');
  } finally {
    owner.server.close();
  }
});

test('local compressed main photo is stripped, stored, served via /photo, and rendered in hybrid A+B dossier', async () => {
  // Synthetic JPEG with a bloated APP1 EXIF segment (4000 bytes) + minimal SOS payload.
  const exifPayload = Buffer.alloc(4000, 0x41);
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(exifPayload.length + 2);
  const fakeJpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
    Buffer.from([0xff, 0xe1]),
    app1Len,
    exifPayload,
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xab, 0xcd, 0xff, 0xd9]),
  ]);
  const stripped = daft.stripJpegMetadata(fakeJpeg);
  assert.ok(stripped.length < 100, `expected metadata stripped, got ${stripped.length} bytes`);
  assert.equal(stripped[0], 0xff);
  assert.equal(stripped[1], 0xd8);

  const p = house.saveProperty({
    title: '6 Church Place, East Wall, Dublin 3',
    address: '6 Church Place, East Wall, Dublin 3',
    eircode: 'D03 Y276',
    url: URL_A,
    asking_price: '325000',
    beds: '3',
    baths: '2',
    area: '95',
  });
  const listingMod = require('../lib/crm/house/listing');
  assert.equal(listingMod.savePropertyPhoto(p.id, { mime: 'image/jpeg', data: stripped, sourceUrl: 'https://media.daft.ie/thumb.jpg' }, T), true);

  // Seed photo analysis showing "2 bath" is actually 1 full + 1 WC.
  db.crm().prepare(`INSERT INTO house_listing_analysis
    (property_id, url, fetched_at, property_type, ber, baths, photo_status, photo_result_json, updated_at)
    VALUES (?, ?, ?, 'Terraced', 'F', 2, 'done', ?, ?)`)
    .run(p.id, URL_A, T, JSON.stringify({
      heating_verdict: 'gas_likely',
      bathroom_verdict: 'one_full_plus_wc',
      full_bathrooms_visible: 1,
      wc_only_visible: 1,
    }), T);

  const owner = serve();
  try {
    const photoRes = await fetch(`${owner.origin}/house/properties/${p.id}/photo`);
    assert.equal(photoRes.status, 200);
    assert.equal(photoRes.headers.get('content-type'), 'image/jpeg');
    const etag = photoRes.headers.get('etag');
    assert.ok(etag);
    const body = Buffer.from(await photoRes.arrayBuffer());
    assert.deepEqual(body, stripped);

    const notMod = await fetch(`${owner.origin}/house/properties/${p.id}/photo`, { headers: { 'if-none-match': etag } });
    assert.equal(notMod.status, 304);

    const detailHtml = await (await fetch(`${owner.origin}/house/properties/${p.id}`)).text();
    assert.match(detailHtml, new RegExp(`/house/properties/${p.id}/photo\\?v=${T}`));
    assert.match(detailHtml, /house-clasp/);
    assert.match(detailHtml, /BER F/);
    assert.match(detailHtml, /List price/);
    assert.match(detailHtml, /€325,000/);
    assert.match(detailHtml, /Bedrooms/);
    assert.match(detailHtml, /Actual bathrooms/);
    assert.match(detailHtml, /1 full \+ 1 WC/);
    assert.match(detailHtml, /Broadband/);
    assert.match(detailHtml, /Sale estimate/);

    const listHtml = await (await fetch(`${owner.origin}/house/properties`)).text();
    assert.match(listHtml, new RegExp(`/house/properties/${p.id}/photo\\?v=${T}`));
    assert.match(listHtml, /1 full \+ 1 WC/);
  } finally {
    owner.server.close();
  }
});
