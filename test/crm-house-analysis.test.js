'use strict';

const assert = require('node:assert/strict');
const { after, beforeEach, test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-house-analysis-'));
process.env.CRM_DB_PATH = path.join(dir, 'crm.db');
process.env.HUB_DB_PATH = path.join(dir, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';

const hubDb = require('../lib/db');
const crmDb = require('../lib/crm/db');
const house = require('../lib/crm/house');
const daft = require('../lib/crm/house/daft');
const valuation = require('../lib/crm/house/valuation');
const listing = require('../lib/crm/house/listing');
const subJobs = require('../lib/subscription-agent-jobs');
const subAgent = require('../lib/subscription-agent');
const modelRoutes = require('../lib/model-routes');

const T = Date.parse('2026-11-20T12:00:00Z') / 1000;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

beforeEach(() => {
  crmDb._reset();
  fs.rmSync(process.env.CRM_DB_PATH, { force: true });
  hubDb.hub().prepare('DELETE FROM subscription_agent_jobs').run();
});

after(() => {
  crmDb._reset();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('inferred locality prefers neighbourhood over Dublin postal district, and PPR extreme outliers are excluded', async () => {
  const prop = house.saveProperty({
    title: 'Apartment 2, The Kilmore, Santry',
    address: 'Apartment 2, The Kilmore, Santry, Dublin 9, D09E7K7',
    url: 'https://www.daft.ie/for-sale/apartment-2-the-kilmore-santry-dublin-9/6726265',
    asking_price: '290000',
    beds: '3',
    area: '83',
    status: 'researching',
  });

  const inf = valuation.inferred(prop);
  assert.equal(inf.county, 'Dublin');
  assert.equal(inf.locality, 'Santry');
  assert.equal(inf.district, 'Dublin 9');

  const pprRows = [
    { address: 'APT 7, COLLINS COURT, COLLINS AVE, DUBLIN 9', county: 'Dublin', eircode: '', day: '2026-10-20', sold: 370000, newBuild: false },
    { address: 'APT 18, GRACE PARK COURT, BEAUMONT RD, DUBLIN 9', county: 'Dublin', eircode: '', day: '2026-08-31', sold: 330000, newBuild: false },
    { address: 'APT 260, PARKLANDS, NORTHWOOD, DUBLIN 9', county: 'Dublin', eircode: '', day: '2026-08-20', sold: 355000, newBuild: false },
    { address: 'APT 20, GRACE PARK COURT, BEAUMONT RD, DUBLIN 9', county: 'Dublin', eircode: '', day: '2026-08-12', sold: 300000, newBuild: false },
    // Whole-building outliers that previously polluted the €355k–€440k range:
    { address: 'APT 1, 1 LOWER DRUMCONDRA ROAD, DUBLIN 9', county: 'Dublin', eircode: '', day: '2026-08-13', sold: 1400000, newBuild: false },
    { address: 'FLAT 1, 37 WHITWORTH RD, DRUMCONDRA, DUBLIN 9', county: 'Dublin', eircode: '', day: '2026-07-29', sold: 1180000, newBuild: false },
  ];

  const est = await valuation.refresh(prop, {
    salesFor: async () => ({ rows: pprRows, asOf: T }),
    t: T,
  });
  assert.equal(est.status, 'ready');
  assert.equal(est.outliersRemoved, 2);
  assert.ok(est.high <= 380000, `Expected outlier-free high <= 380000, got ${est.high}`);
  assert.ok(est.comparisons.every(c => c.sold < 500000));
});

test('Daft Sold parsing, similarity matching, 3 estimates (€/m², asking-trend, range) and Area History work end-to-end', async () => {
  const soldHtml = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        listings: [
          { listing: { adId: 'S1', title: 'Apartment 33, The Charter, Santry Cross, Dublin 11', price: '€310,000', soldPrice: '€310,000', soldDate: '11/11/2026', propertySize: '82.0 m²', numBedrooms: '3 Bed', numBathrooms: '2 Bath', propertyType: 'Apartment', ber: { rating: 'B3' }, seoFriendlyPath: '/sold/apt-33-charter/S1' } },
          { listing: { adId: 'S2', title: 'Apartment 107, The Plaza, Santry, Dublin 9', price: '€275,000', soldPrice: '€285,000', soldDate: '01/11/2026', propertySize: '81.0 m²', numBedrooms: '2 Bed', numBathrooms: '2 Bath', propertyType: 'Apartment', ber: { rating: 'C2' }, seoFriendlyPath: '/sold/apt-107-plaza/S2' } },
          { listing: { adId: 'S3', title: 'Apartment 14, The Kilmore, Santry, Dublin 9', price: '€295,000', soldPrice: '€315,000', soldDate: '15/10/2026', propertySize: '84.0 m²', numBedrooms: '3 Bed', numBathrooms: '2 Bath', propertyType: 'Apartment', ber: { rating: 'C1' }, seoFriendlyPath: '/sold/apt-14-kilmore/S3' } },
          { listing: { adId: 'S4', title: '86 Lorcan Grove, Santry, Dublin 9', price: '€595,000', soldPrice: '€650,000', soldDate: '21/10/2026', propertySize: '142.0 m²', numBedrooms: '5 Bed', numBathrooms: '3 Bath', propertyType: 'Semi-D', ber: { rating: 'D1' }, seoFriendlyPath: '/sold/86-lorcan/S4' } },
        ],
      },
    },
  })}</script>`;

  const parsed = daft.parseSoldListings(soldHtml, { county: 'Dublin', locality: 'Santry' });
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0].sold, 310000);
  assert.equal(parsed[0].asking, 310000);
  assert.equal(parsed[0].area, 82);
  assert.equal(parsed[0].beds, 3);
  assert.equal(parsed[0].day, '2026-11-11');

  const prop = house.saveProperty({
    title: 'Apartment 2, The Kilmore, Santry',
    address: 'Apartment 2, The Kilmore, Santry, Dublin 9, D09E7K7',
    asking_price: '290000',
    beds: '3',
    area: '83',
    status: 'researching',
  });

  const est = await valuation.refresh(prop, {
    salesFor: async () => ({ rows: [], asOf: T }),
    fetchSold: async () => ({ rows: parsed, areaSlug: 'santry-dublin', error: '' }),
    t: T,
  });

  // Semi-D 5-bed house (S4) must be excluded; only the 3 similar apartments match!
  assert.equal(est.status, 'ready');
  assert.equal(est.comparisons.length, 3);
  assert.ok(est.comparisons.every(c => c.property_type === 'Apartment'));
  // Same estate ("The Kilmore") ranks top
  assert.match(est.comparisons[0].address, /The Kilmore/);
  assert.equal(est.mid, 310000);
  assert.ok(est.sqmEstimate && est.sqmEstimate.perSqm > 3400 && est.sqmEstimate.estimate >= 290000 && est.sqmEstimate.estimate <= 325000);
  assert.equal(est.pairCount, 3);
  assert.ok(est.askEstimate >= 295000 && est.askEstimate <= 315000);
  assert.match(est.gapExplanation, /floor-area basis|paired Daft sales/i);

  // Area history aggregates all 4 stored Daft sales and filters by type & beds
  const allHist = valuation.areaHistory({ county: 'Dublin', locality: 'Santry' });
  assert.equal(allHist.count, 4);
  assert.equal(allHist.quarters[0].quarter, '2026 Q4');
  const apt3 = valuation.areaHistory({ county: 'Dublin', locality: 'Santry', propertyType: 'apartment', beds: 3 });
  assert.equal(apt3.count, 2);
});

test('keyword detector catches Vacant Home Grant, refurbishment, AMV, management fees, BER, heating, and 2nd-bath WC warning', () => {
  const { signals, heating } = daft.extractSignals({
    title: '12 Old Lane, Bray',
    baths: 2,
    ber: 'F',
    selling_type: 'Online Auction',
    features: ['May qualify for Vacant Property Refurbishment Grant', 'Gas fired central heating', 'Chain-free', 'Downstairs guest WC'],
    facilities: ['Parking'],
    description: 'Advised Minimum Value €260,000. In need of modernisation throughout. Annual management fee is €2,950.',
  });

  const keys = signals.map(s => s.key);
  assert.ok(keys.includes('vacant_grant'));
  assert.ok(keys.includes('needs_work'));
  assert.ok(keys.includes('auction_amv'));
  assert.ok(keys.includes('management_fee'));
  assert.ok(keys.includes('ber_low'));
  assert.ok(keys.includes('chain_free'));
  assert.ok(keys.includes('bathroom_wc_only'), 'flags when 2-bath listing mentions guest WC with no en-suite/shower room');
  assert.equal(heating.kind, 'gas');
  assert.ok(signals.every(s => s.quote && s.note));
});

test('listing inspection + multi-image photo heating analysis runs through model queue & /house routes', async () => {
  // Verify house_photos is registered in /models with image capability and priority 15
  assert.ok(modelRoutes.FUNCTIONS.some(f => f.fn === 'house_photos'));
  assert.equal(subJobs.priorityFor('crm_house_photos', {}), 15);
  assert.ok(subAgent.documentInput('check heating', [
    { type: 'image', mime: 'image/jpeg', data: JPEG.toString('base64') },
    { type: 'image', mime: 'image/png', data: PNG.toString('base64') },
  ], { maxImages: 10 }).includes('image/png'));

  const prop = house.saveProperty({
    title: 'Apartment 2, The Kilmore, Santry',
    address: 'Apartment 2, The Kilmore, Santry, Dublin 9',
    url: 'https://www.daft.ie/for-sale/apartment-2-the-kilmore-santry-dublin-9/6726265',
    asking_price: '290000',
    status: 'researching',
  });

  const inspected = await listing.inspect(prop, {
    analyzePhotos: true,
    fetchListing: async () => ({
      url: prop.url,
      title: prop.title,
      asking_price: 290000,
      property_type: 'Apartment',
      beds: 3,
      baths: 2,
      area: 83,
      ber: 'C3',
      selling_type: 'Private Treaty',
      date_of_construction: '2005',
      description: 'Spacious 3-bed ground-floor apartment. May qualify for Vacant Home Grant if vacant over 2 years. Chain-free sale.',
      features: ['South-facing patio', 'Allocated car parking space'],
      facilities: ['Parking'],
      images: [
        { url: 'https://media.daft.ie/photo1.jpg', thumb: 'https://media.daft.ie/photo1-sm.jpg' },
        { url: 'https://media.daft.ie/photo2.jpg', thumb: 'https://media.daft.ie/photo2-sm.jpg' },
      ],
    }),
    fetchImage: async () => JPEG,
    jobs: subJobs,
    t: T,
  });

  // Auto-filled beds/area from listing + queued vision job
  const updatedProp = house.dashboard().properties.find(x => x.id === prop.id);
  assert.equal(updatedProp.beds, 3);
  assert.equal(updatedProp.area, 83);
  assert.equal(inspected.photo_status, 'waiting');
  assert.equal(inspected.heating.kind, 'unlisted');
  assert.ok(inspected.signals.some(s => s.key === 'vacant_grant'));

  // Fast-lane worker claims priority 15 photo job and completes with boiler + wet radiator findings
  const claimed = subJobs.claim({ workerId: 'dev-server-fast', maxPriority: 30 }).jobs[0];
  assert.ok(claimed);
  assert.equal(claimed.feature, 'crm_house_photos');
  assert.equal(claimed.payload.documents.length, 2);

  await subJobs.complete({
    jobId: claimed.id,
    claimToken: claimed.claim_token,
    output: JSON.stringify({
      heating_verdict: 'gas_likely',
      heating_confidence: 'high',
      heating_summary: 'Wall-mounted gas boiler visible in kitchen and plumbed steel radiators under windows.',
      heating_evidence: [
        { photo: 1, room: 'Kitchen', observation: 'White wall-mounted gas boiler with copper pipework beside upper press' },
        { photo: 2, room: 'Living room', observation: 'Double-panel plumbed wet radiator with TRV beneath window' },
      ],
      bathroom_verdict: 'one_full_plus_wc',
      bathroom_confidence: 'high',
      full_bathrooms_visible: 1,
      wc_only_visible: 1,
      bathroom_summary: 'Advertised as 2 bathrooms, but photos show 1 main bathroom with bath/shower and 1 toilet-only downstairs WC.',
      bathroom_evidence: [
        { photo: 1, room: 'Main bathroom', has_bath_or_shower: true, observation: 'Bath with overhead shower and glass screen' },
        { photo: 2, room: 'Downstairs WC', has_bath_or_shower: false, observation: 'Toilet and small handbasin only, no shower or bath' },
      ],
      condition: 'good',
      condition_summary: 'Clean, bright interiors with modern kitchen units and double glazing.',
      notes: ['No obvious damp or structural issues visible in the photos.'],
    }),
    meta: { runner: 'claude', model: 'sonnet' },
  });

  const collected = listing.get(updatedProp, { jobs: subJobs, t: T + 15 });
  assert.equal(collected.photo_status, 'done');
  assert.equal(collected.photo_result.heating_verdict, 'gas_likely');
  assert.equal(collected.photo_result.bathroom_verdict, 'one_full_plus_wc');
  assert.equal(collected.photo_result.full_bathrooms_visible, 1);
  assert.equal(collected.photo_result.wc_only_visible, 1);
  assert.equal(house.dashboard().properties.find(x => x.id === prop.id).baths, 2);

  // Add a second smaller/dearer property to test price/beds/baths filters on /house/properties
  house.saveProperty({
    title: 'Small Studio Flat',
    address: '10 Small St, Dublin 1',
    asking_price: '210000',
    beds: '1',
    baths: '1',
    status: 'researching',
  });
  house.saveProperty({
    title: 'Big Detached House',
    address: '50 Grand Ave, Bray',
    asking_price: '650000',
    beds: '4',
    baths: '3',
    status: 'shortlisted',
  });

  // Verify HTTP rendering of property detail (keywords + heating + bathroom verdict) & filters on /house/properties
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => { req.portfolioUser = 'douglas'; req.session = { adminUser: 'douglas' }; next(); });
  app.use(require('../routes/house'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const html = await (await fetch(`${base}/house/properties/${prop.id}`)).text();
    assert.match(html, /View on Daft ↗/);
    assert.match(html, /Street View ↗/);
    assert.match(html, new RegExp(`/house/streetview\\?id=${prop.id}&amp;q=.*Santry`));
    assert.match(html, /Vacant Home \/ Derelict Grant/);
    assert.match(html, /Gas central heating likely/);
    assert.match(html, /White wall-mounted gas boiler/);
    assert.match(html, /1 bathroom\/shower \+ WC\/cloakroom only/);
    assert.match(html, /Downstairs WC/);

    // Once coordinates are saved, Street View links directly to the Google Street View panorama
    house.saveCoordinates(prop.id, 53.3951, -6.2452);
    const panoHtml = await (await fetch(`${base}/house/properties/${prop.id}`)).text();
    assert.match(panoHtml, /google\.com\/maps\/@\?api=1&amp;map_action=pano&amp;viewpoint=53\.3951,-6\.2452/);

    // /house/streetview redirects straight to the saved panorama
    const svRes = await fetch(`${base}/house/streetview?id=${prop.id}`, { redirect: 'manual' });
    assert.equal(svRes.status, 302);
    assert.equal(svRes.headers.get('location'), 'https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=53.3951,-6.2452');

    // Geocoder strips leading Apt/No prefixes on retry and returns lat/lng
    const geo = await house.geocodeAddress('Apt 2, Millrace Park, Saggart, Co. Dublin', {
      fetcher: async url => ({
        ok: true,
        json: async () => url.includes('Apt') ? [] : [{ lat: '53.2809463', lon: '-6.4527956' }],
      }),
    });
    assert.deepEqual(geo, { lat: 53.2809463, lng: -6.4527956 });

    // Filter by price range + minBeds + minBaths
    const filteredHtml = await (await fetch(`${base}/house/properties?minPrice=250000&maxPrice=400000&minBeds=3&minBaths=2`)).text();
    assert.match(filteredHtml, /Apartment 2, The Kilmore, Santry/);
    assert.match(filteredHtml, /View on Daft ↗/);
    assert.match(filteredHtml, /Street View ↗/);
    assert.doesNotMatch(filteredHtml, /Small Studio Flat/);
    assert.doesNotMatch(filteredHtml, /Big Detached House/);

    const bath3Html = await (await fetch(`${base}/house/properties?minBaths=3`)).text();
    assert.match(bath3Html, /Big Detached House/);
    assert.doesNotMatch(bath3Html, /Apartment 2, The Kilmore, Santry/);

    const histRes = await fetch(`${base}/house/history`);
    assert.equal(histRes.status, 200);
    assert.match(await histRes.text(), /Area sold history/);

    // Comparable sales render inside a collapsible <details> section
    valuation.saveDaftSoldRows([{
      source_id: 'comp-collapse-1', county: 'Dublin', locality: 'Santry',
      address: '5 The Kilmore, Santry, Dublin 9', day: '2026-08-01', sold: 340000, asking: 320000,
      beds: 3, baths: 2, area: 95, property_type: 'Apartment', ber: 'B3', lat: 53.395, lng: -6.245,
      url: 'https://www.daft.ie/sold/5-the-kilmore/comp-collapse-1',
    }], T);
    const compHtml = await (await fetch(`${base}/house/properties/${prop.id}`)).text();
    assert.match(compHtml, /<details class="house-aging house-valuation-manual house-valuation-comps">\s*<summary>Comparable sales \(1 shown\)<\/summary>/);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('Daft listing & sold fetches route through daft-capable dev-server worker and stay invisible to legacy workers', async () => {
  const prop = house.saveProperty({
    title: '12 Oakwood Park, Santry, Dublin 9',
    address: '12 Oakwood Park, Santry, Dublin 9',
    url: 'https://www.daft.ie/for-sale/terraced-house-12-oakwood-park-santry/9999999',
    status: 'shortlisted',
  });

  // 1. Enqueue full inspection via worker
  const queued = await listing.inspect(prop, { analyzePhotos: true, useWorker: true, jobs: subJobs, t: 1795205000 });
  assert.equal(queued.photo_status, 'waiting');
  assert.ok(queued.photo_job_id);

  // Legacy worker (no 'daft' capability) MUST NOT claim it
  const legacyClaim = subJobs.claim({ workerId: 'mac:legacy', limit: 1, capabilities: [] });
  assert.equal(legacyClaim.jobs.length, 0);

  // dev-server-fast worker WITH 'daft' capability claims it immediately (priority 15 <= 30)
  const devClaim = subJobs.claim({ workerId: 'dev-server-fast', limit: 1, maxPriority: 30, capabilities: ['daft'] });
  assert.equal(devClaim.jobs.length, 1);
  const job = devClaim.jobs[0];
  assert.equal(job.payload.task, 'daft_inspect');
  assert.equal(job.payload.requiresWorkerCapability, 'daft');

  const workerResult = await listing.runDaftInspectTask(job.payload, {
    fetchListing: async () => ({
      url: prop.url,
      title: '12 Oakwood Park, Santry, Dublin 9',
      asking_price: 425000,
      beds: 3,
      baths: 2,
      area: 102,
      property_type: 'Terraced House',
      ber: 'C1',
      selling_type: 'Private Treaty',
      date_of_construction: '1988',
      description: 'Gas fired central heating. Main bathroom upstairs and en-suite shower room off master bedroom.',
      features: ['GFCH', 'Master En-suite'],
      facilities: ['Gas Fired Central Heating'],
      images: [
        { url: 'https://media.daft.ie/1.jpg', thumb: 'https://media.daft.ie/1t.jpg' },
        { url: 'https://media.daft.ie/2.jpg', thumb: 'https://media.daft.ie/2t.jpg' },
      ],
      lat: 53.3951,
      lng: -6.2452,
    }),
    fetchImage: async () => PNG,
    runModel: async ({ documents }) => {
      assert.equal(documents.length, 2);
      return {
        runner: 'claude',
        model: 'sonnet',
        effort: 'medium',
        tier: 'sonnet',
        durationMs: 1200,
        text: JSON.stringify({
          heating_verdict: 'gas_likely',
          heating_confidence: 'high',
          heating_summary: 'Gas boiler and wet radiators clearly visible.',
          heating_evidence: [{ photo: 1, room: 'Kitchen', observation: 'Wall-mounted gas boiler' }],
          bathroom_verdict: 'two_plus_full',
          bathroom_confidence: 'high',
          full_bathrooms_visible: 2,
          wc_only_visible: 0,
          bathroom_summary: 'Main family bathroom with tub plus en-suite shower room.',
          bathroom_evidence: [
            { photo: 1, room: 'Main bathroom', has_bath_or_shower: true, observation: 'Full bathtub' },
            { photo: 2, room: 'En-suite', has_bath_or_shower: true, observation: 'Glass shower enclosure' },
          ],
          condition: 'good',
          condition_summary: 'Well kept throughout.',
          notes: [],
        }),
      };
    },
  });

  await subJobs.complete({
    jobId: job.id,
    claimToken: job.claim_token,
    output: JSON.stringify(workerResult.output),
    meta: workerResult.meta,
  });

  const collected = listing.collect(prop.id, { jobs: subJobs, t: 1795205010 });
  assert.equal(collected.photo_status, 'done');
  assert.equal(collected.ber, 'C1');
  assert.equal(collected.baths, 2);
  assert.equal(collected.photo_result.bathroom_verdict, 'two_plus_full');
  assert.equal(collected.photo_result.full_bathrooms_visible, 2);
  assert.equal(collected.photo_model, 'claude/sonnet');
  // Blank property fields auto-filled from worker listing data
  const updatedProp = house.dashboard().properties.find(p => p.id === prop.id);
  assert.equal(updatedProp.asking_price, 425000);
  assert.equal(updatedProp.beds, 3);
  assert.equal(updatedProp.baths, 2);
  assert.equal(updatedProp.area, 102);
  assert.equal(updatedProp.listing_lat, 53.3951);
  assert.equal(updatedProp.listing_lng, -6.2452);

  // 2. Keywords-only via worker preserves prior photo_result_json without invoking AI
  const kwQueued = await listing.inspect(prop, { analyzePhotos: false, useWorker: true, jobs: subJobs, t: 1795205020 });
  assert.equal(kwQueued.photo_status, 'waiting');
  const kwClaim = subJobs.claim({ workerId: 'dev-server-fast', limit: 1, maxPriority: 30, capabilities: ['daft'] });
  assert.equal(kwClaim.jobs.length, 1);
  const kwOut = await listing.runDaftInspectTask(kwClaim.jobs[0].payload, {
    fetchListing: async () => ({
      url: prop.url,
      title: prop.title,
      asking_price: 425000,
      beds: 3,
      baths: 2,
      area: 102,
      property_type: 'Terraced House',
      ber: 'B3',
      selling_type: 'Private Treaty',
      date_of_construction: '1988',
      description: 'Updated BER B3 listing.',
      features: [],
      facilities: [],
      images: [],
    }),
  });
  await subJobs.complete({
    jobId: kwClaim.jobs[0].id,
    claimToken: kwClaim.jobs[0].claim_token,
    output: JSON.stringify(kwOut.output),
    meta: kwOut.meta,
  });
  const kwDone = listing.collect(prop.id, { jobs: subJobs, t: 1795205025 });
  assert.equal(kwDone.ber, 'B3');
  assert.equal(kwDone.photo_status, 'done');
  assert.equal(kwDone.photo_result.bathroom_verdict, 'two_plus_full');

  // 3. Daft Sold via worker (synchronous wait resolved by worker claim/complete)
  const soldPromise = valuation.refreshAreaHistory({ county: 'Dublin', locality: 'Santry', useWorker: true, jobs: subJobs, t: 1795205030 });
  await new Promise(r => setTimeout(r, 40));
  // Legacy worker must not see it
  assert.equal(subJobs.claim({ workerId: 'mac:legacy', limit: 1, capabilities: [] }).jobs.length, 0);
  const soldClaim = subJobs.claim({ workerId: 'dev-server-fast', limit: 1, maxPriority: 30, capabilities: ['daft'] });
  assert.equal(soldClaim.jobs.length, 1);
  assert.equal(soldClaim.jobs[0].payload.task, 'daft_sold');
  await subJobs.complete({
    jobId: soldClaim.jobs[0].id,
    claimToken: soldClaim.jobs[0].claim_token,
    output: JSON.stringify({
      areaSlug: 'santry-dublin',
      rows: [{
        source_id: 'daft-worker-1',
        county: 'Dublin',
        locality: 'Santry',
        address: '8 Oakwood Park, Santry, Dublin 9',
        day: '2026-09-12',
        sold: 440000,
        asking: 415000,
        beds: 3,
        baths: 2,
        area: 100,
        property_type: 'Terraced House',
        ber: 'C2',
        lat: null,
        lng: null,
        url: 'https://www.daft.ie/sold/8-oakwood-park-santry/daft-worker-1',
      }],
    }),
    meta: { runner: 'daft-worker', model: 'http', rows: 1 },
  });
  const soldRes = await soldPromise;
  assert.equal(soldRes.saved, 1);
  assert.equal(soldRes.areaSlug, 'santry-dublin');
});

test('auctioneer / estate agent tracking builds asking-vs-sold margin patterns and flags same-seller comparables', async () => {
  // 1. Parse seller from both Daft Sold HTML and Daft For-Sale HTML
  const soldPayload = {
    props: {
      pageProps: {
        listings: [
          {
            listing: {
              adId: 'rc1', title: '10 Millrace Road, Saggart, Co. Dublin', seoFriendlyPath: '/sold/10-millrace-road/rc1',
              price: '€300,000', soldPrice: '€390,000', soldDate: '12/09/2026',
              numBedrooms: '3 Bed', numBathrooms: '2 Bath', propertySize: '95 m²', propertyType: 'Terraced House',
              ber: { rating: 'B3' },
              seller: { branch: 'Ray Cooke Auctioneers', name: 'Sales Team 3', licenceNumber: '002307', sellerType: 'BRANDED_AGENT' },
            },
          },
          {
            listing: {
              adId: 'rc2', title: '12 Millrace Drive, Saggart, Co. Dublin', seoFriendlyPath: '/sold/12-millrace-drive/rc2',
              price: '€320,000', soldPrice: '€416,000', soldDate: '20/08/2026',
              numBedrooms: '3 Bed', numBathrooms: '2 Bath', propertySize: '98 m²', propertyType: 'Terraced House',
              ber: { rating: 'B3' },
              seller: { branch: 'Ray Cooke Auctioneers', name: 'Sales Team 10', licenceNumber: '002307', sellerType: 'BRANDED_AGENT' },
            },
          },
          {
            listing: {
              adId: 'rc3', title: '14 Millrace Court, Saggart, Co. Dublin', seoFriendlyPath: '/sold/14-millrace-court/rc3',
              price: '€350,000', soldPrice: '€420,000', soldDate: '01/07/2026',
              numBedrooms: '3 Bed', numBathrooms: '2 Bath', propertySize: '96 m²', propertyType: 'Terraced House',
              ber: { rating: 'C1' },
              seller: { branch: 'Ray Cooke Auctioneers', name: 'Sales Team 1', licenceNumber: '002307', sellerType: 'BRANDED_AGENT' },
            },
          },
          {
            listing: {
              adId: 'qa1', title: '5 Quiet Grove, Saggart, Co. Dublin', seoFriendlyPath: '/sold/5-quiet-grove/qa1',
              price: '€380,000', soldPrice: '€395,000', soldDate: '15/08/2026',
              numBedrooms: '3 Bed', numBathrooms: '2 Bath', propertySize: '97 m²', propertyType: 'Terraced House',
              ber: { rating: 'B3' },
              seller: { branch: 'Steady Estates', name: 'Jane Byrne', licenceNumber: '009999', sellerType: 'BRANDED_AGENT' },
            },
          },
        ],
      },
    },
  };
  const parsedSold = daft.parseSoldListings(`<script id="__NEXT_DATA__">${JSON.stringify(soldPayload)}</script>`, { county: 'Dublin', locality: 'Saggart' });
  assert.equal(parsedSold.length, 4);
  assert.equal(parsedSold[0].seller_agency, 'Ray Cooke Auctioneers');
  assert.equal(parsedSold[0].seller_licence, '002307');
  assert.equal(parsedSold[0].seller_key, 'ray cooke auctioneers');
  valuation.saveDaftSoldRows(parsedSold, T);

  const fsPayload = {
    props: {
      pageProps: {
        listing: {
          id: 6727500, title: '19 Millrace Park, Saggart, Co. Dublin',
          seoFriendlyPath: '/for-sale/19-millrace-park-saggart-co-dublin/6727500',
          price: '€325,000', numBedrooms: '3 Bed', numBathrooms: '2 Bath', propertySize: '96 m²',
          propertyType: 'Terraced House', ber: { rating: 'B3' }, sellingType: 'By Private Treaty',
          description: 'Turnkey 3 bed home.', features: [], facilities: [], media: { images: [] },
          seller: { branch: 'Ray Cooke Auctioneers', name: 'Sales Team 10', licenceNumber: '002307', sellerType: 'BRANDED_AGENT' },
        },
      },
    },
  };
  const parsedListing = daft.parseListingHtml(`<script id="__NEXT_DATA__">${JSON.stringify(fsPayload)}</script>`);
  assert.equal(parsedListing.seller_agency, 'Ray Cooke Auctioneers');
  assert.equal(parsedListing.seller_agent, 'Sales Team 10');

  // 2. Inspecting the property saves the selling agent and feeds valuation + sameSeller flags
  const prop = house.saveProperty({
    title: '19 Millrace Park, Saggart, Co. Dublin',
    address: '19 Millrace Park, Saggart, Co. Dublin',
    url: 'https://www.daft.ie/for-sale/19-millrace-park-saggart-co-dublin/6727500',
    asking_price: '325000',
    beds: '3',
    area: '96',
    status: 'shortlisted',
  });
  const analyzed = await listing.inspect(prop, { analyzePhotos: false, fetchListing: async () => parsedListing, jobs: subJobs, t: T });
  assert.equal(analyzed.seller_agency, 'Ray Cooke Auctioneers');

  const updatedProp = house.dashboard().properties.find(p => p.id === prop.id);
  assert.equal(updatedProp.seller_agency, 'Ray Cooke Auctioneers');

  const val = valuation.get(updatedProp, T, { listing: analyzed });
  assert.equal(val.sellerStats.agency, 'Ray Cooke Auctioneers');
  assert.equal(val.sellerStats.pairedCount, 3);
  // Gaps are +30%, +30%, +20% -> median +30% -> 325k * 1.30 = 422.5k -> rounded to 5k = 425,000
  assert.ok(Math.abs(val.sellerStats.medianGap - 0.30) < 0.001);
  assert.equal(val.sellerStats.expectedMid, 425000);
  assert.equal(val.sellerStats.confidence, 'medium');
  assert.equal(val.comparisons.filter(c => c.sameSeller).length, 3);
  assert.match(val.gapExplanation, /Selling agent Ray Cooke Auctioneers/);

  // 3. Leaderboard ranks agencies by paired sales & exposes margins on /house/history and /house/properties/:id
  const board = valuation.sellerLeaderboard();
  assert.equal(board[0].agency, 'Ray Cooke Auctioneers');
  assert.equal(board[0].pairedCount, 3);
  assert.equal(board[1].agency, 'Steady Estates');
  assert.equal(board[1].pairedCount, 1);

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use((req, res, next) => { req.portfolioUser = 'douglas'; req.session = { adminUser: 'douglas' }; next(); });
  app.use(require('../routes/house'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const propHtml = await (await fetch(`${base}/house/properties/${prop.id}`)).text();
    assert.match(propHtml, /Auctioneer pricing pattern · Ray Cooke Auctioneers/);
    assert.match(propHtml, /€425,000/);
    assert.match(propHtml, /Same agent/);

    const histHtml = await (await fetch(`${base}/house/history`)).text();
    assert.match(histHtml, /Auctioneer pricing patterns/);
    assert.match(histHtml, /Ray Cooke Auctioneers/);
    assert.match(histHtml, /Steady Estates/);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('existing crm.db without seller columns migrates cleanly on startup', () => {
  const Database = require('better-sqlite3');
  const oldPath = path.join(dir, 'legacy-pre-seller.db');
  const seed = new Database(oldPath);
  seed.exec(`
    CREATE TABLE house_properties (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, address TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '', daft_id TEXT UNIQUE, asking_price INTEGER,
      beds INTEGER, area REAL, status TEXT NOT NULL DEFAULT 'researching',
      notes TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL
    );
    CREATE TABLE house_daft_sold (
      source_id TEXT PRIMARY KEY, county TEXT NOT NULL DEFAULT '', locality TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL, day TEXT NOT NULL, sold INTEGER NOT NULL, asking INTEGER,
      beds INTEGER, baths INTEGER, area REAL, property_type TEXT NOT NULL DEFAULT '',
      ber TEXT NOT NULL DEFAULT '', lat REAL, lng REAL, url TEXT NOT NULL, fetched_at INTEGER NOT NULL
    );
    CREATE TABLE house_listing_analysis (
      property_id TEXT PRIMARY KEY, url TEXT NOT NULL DEFAULT '', fetched_at INTEGER NOT NULL DEFAULT 0,
      property_type TEXT NOT NULL DEFAULT '', ber TEXT NOT NULL DEFAULT '', baths INTEGER,
      selling_type TEXT NOT NULL DEFAULT '', date_of_construction TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '', features_json TEXT NOT NULL DEFAULT '[]',
      facilities_json TEXT NOT NULL DEFAULT '[]', signals_json TEXT NOT NULL DEFAULT '[]',
      heating_text TEXT NOT NULL DEFAULT '', images_json TEXT NOT NULL DEFAULT '[]',
      photo_status TEXT NOT NULL DEFAULT 'idle', photo_job_id TEXT, photo_queued_at INTEGER,
      photo_result_json TEXT, photo_error TEXT NOT NULL DEFAULT '', photo_model TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  seed.close();

  const prev = process.env.CRM_DB_PATH;
  try {
    crmDb._reset();
    process.env.CRM_DB_PATH = oldPath;
    const migrated = crmDb.crm();
    const cols = migrated.prepare('PRAGMA table_info(house_daft_sold)').all().map(c => c.name);
    assert.ok(cols.includes('seller_key'));
    assert.ok(cols.includes('seller_agency'));
    const propCols = migrated.prepare('PRAGMA table_info(house_properties)').all().map(c => c.name);
    assert.ok(propCols.includes('baths'));
    assert.ok(propCols.includes('seller_agency'));
  } finally {
    crmDb._reset();
    process.env.CRM_DB_PATH = prev;
  }
});

test('commute to Beacon Hospital calculates 7am outbound & 4pm return, caches results, and filters on /house/properties', async () => {
  const commute = require('../lib/crm/house/commute');
  const nearProp = house.saveProperty({
    title: '19 Millrace Park, Saggart, Co. Dublin',
    address: '19 Millrace Park, Saggart, Co. Dublin',
    asking_price: '325000',
    beds: '3',
    baths: '2',
    status: 'shortlisted',
  });
  const farProp = house.saveProperty({
    title: '7 Ashton Drive, Swords, Co. Dublin',
    address: '7 Ashton Drive, Swords, Co. Dublin',
    asking_price: '410000',
    beds: '3',
    baths: '2',
    status: 'researching',
  });

  // Mock OSRM responses (outbound & return) + geocoder
  const nearRes = await commute.calculateForProperty(nearProp, {
    geocode: async () => ({ lat: 53.2809463, lng: -6.4527956 }),
    fetcher: async () => ({
      ok: true,
      json: async () => ({
        routes: [{ distance: 23100, duration: 1260, legs: [{ steps: [{ ref: 'N7' }, { ref: 'M50' }] }] }],
      }),
    }),
    googleApiKey: '',
    t: T,
  });
  assert.equal(nearRes.source, 'osrm_peak');
  assert.equal(nearRes.distance_km, 23.1);
  assert.equal(nearRes.m50_toll, false);
  assert.ok(nearRes.am_min >= 22 && nearRes.am_max <= 36);
  assert.ok(nearRes.pm_min > nearRes.am_min, '4pm return from Sandyford is slower than 7am outbound');

  const farRes = await commute.calculateForProperty(farProp, {
    geocode: async () => ({ lat: 53.4597, lng: -6.2181 }),
    fetcher: async () => ({
      ok: true,
      json: async () => ({
        routes: [{ distance: 38800, duration: 2040, legs: [{ steps: [{ ref: 'M1' }, { ref: 'M50' }] }] }],
      }),
    }),
    googleApiKey: '',
    t: T,
  });
  assert.equal(farRes.m50_toll, true, 'North Dublin M50 route flags West-Link toll');
  assert.ok(farRes.am_max > 45);

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use((req, res, next) => { req.portfolioUser = 'douglas'; req.session = { adminUser: 'douglas' }; next(); });
  app.use(require('../routes/house'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const propHtml = await (await fetch(`${base}/house/properties/${nearProp.id}`)).text();
    assert.match(propHtml, /Commute to Beacon Hospital/);
    assert.match(propHtml, /7:00 AM → Beacon Hospital/);
    assert.match(propHtml, /4:00 PM ← Beacon Hospital/);
    assert.match(propHtml, /23\.1 km/);
    assert.match(propHtml, /Via N7, M50/);

    const filteredHtml = await (await fetch(`${base}/house/properties?maxCommute=45`)).text();
    assert.match(filteredHtml, /19 Millrace Park, Saggart/);
    assert.doesNotMatch(filteredHtml, /7 Ashton Drive, Swords/);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('Daft Sold never falls back to whole-county Dublin, cleans polluted rows, and caps Area History to realistic budget by default', async () => {
  // 1. fetchSoldArea does not fall back to bare county "dublin" when a locality was specified.
  assert.deepEqual(daft.slugsFor('Dublin', 'Jobstown', 'Dublin 24'), ['jobstown-dublin', 'dublin-24-dublin', 'dublin-24']);
  assert.deepEqual(daft.slugsFor('Dublin', 'Swords', ''), ['swords-dublin']);
  assert.deepEqual(daft.slugsFor('Dublin', '', ''), ['dublin']);

  const seenUrls = [];
  const makeHtml = items => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { listings: items } } })}</script>`;
  const fetched = await daft.fetchSoldArea('Dublin', 'Jobstown', {
    extraLocality: 'Dublin 24',
    pages: 1,
    fetcher: async url => {
      seenUrls.push(url);
      if (url.includes('jobstown-dublin')) return { ok: true, text: async () => makeHtml([]) };
      return {
        ok: true,
        text: async () => makeHtml([1, 2, 3, 4, 5].map(i => ({
          listing: { adId: `D24-${i}`, title: `${i} Sundale Close, Dublin 24`, price: '€340,000', soldPrice: '€365,000', soldDate: '10/11/2026', propertySize: '86 m²', numBedrooms: '3 Bed', propertyType: 'Terrace', seoFriendlyPath: `/sold/d24-${i}/D24-${i}` },
        }))),
      };
    },
  });
  assert.ok(seenUrls.every(u => !/\/sold-properties\/dublin\?/.test(u)), 'Must never fall back to whole county dublin');
  assert.equal(fetched.rows.length, 5);
  assert.ok(fetched.rows.every(r => r.locality === 'Dublin 24'), 'Fallback rows keep the real Dublin 24 label');

  // 2. Startup migration removes previously polluted county-fallback and anomalous rows without touching realistic local rows.
  const insertRaw = crmDb.crm().prepare(`INSERT INTO house_daft_sold
    (source_id, county, locality, address, day, sold, asking, beds, baths, area, property_type, ber, seller_agency, seller_key, url, fetched_at)
    VALUES (@source_id, @county, @locality, @address, @day, @sold, @asking, @beds, @baths, @area, @property_type, @ber, @seller_agency, @seller_key, @url, @fetched_at)`);
  const seeded = [];
  for (let i = 1; i <= 8; i++) {
    seeded.push({ source_id: `sw-${i}`, county: 'Dublin', locality: 'Swords', address: `${i} Holywell Way, Swords, Co. Dublin`, day: '2026-11-10', sold: 375000, asking: 350000, beds: 3, baths: 2, area: 92, property_type: 'Terrace', ber: 'B3', seller_agency: 'Local Agent', seller_key: 'local agent', url: `https://www.daft.ie/sold/sw-${i}/sw-${i}`, fetched_at: T });
  }
  seeded.push(
    { source_id: 'sw-high', county: 'Dublin', locality: 'Swords', address: '12 Broadmeadows, Swords, Co. Dublin', day: '2026-11-11', sold: 620000, asking: 575000, beds: 4, baths: 3, area: 145, property_type: 'Detached', ber: 'B2', seller_agency: 'Upper Tier Agency', seller_key: 'upper tier agency', url: 'https://www.daft.ie/sold/sw-high/sw-high', fetched_at: T },
    { source_id: 'sw-mansion', county: 'Dublin', locality: 'Swords', address: '18 Highfield Green, Swords, Co. Dublin', day: '2026-11-11', sold: 1120000, asking: 995000, beds: 5, baths: 4, area: 240, property_type: 'Detached', ber: 'B2', seller_agency: 'Local Agent', seller_key: 'local agent', url: 'https://www.daft.ie/sold/sw-mansion/sw-mansion', fetched_at: T },
    { source_id: 'sw-care', county: 'Dublin', locality: 'Swords', address: 'Praxis Care, Kettles Lane, Swords, Co. Dublin', day: '2026-11-11', sold: 825000, asking: 795000, beds: 5, baths: 4, area: 210, property_type: 'Detached', ber: 'C1', seller_agency: 'Local Agent', seller_key: 'local agent', url: 'https://www.daft.ie/sold/sw-care/sw-care', fetched_at: T },
    { source_id: 'sw-badgap', county: 'Dublin', locality: 'Swords', address: '9 Odd Sale, Swords, Co. Dublin', day: '2026-11-11', sold: 220000, asking: 315000, beds: 3, baths: 1, area: 85, property_type: 'Semi-D', ber: 'D1', seller_agency: 'Local Agent', seller_key: 'local agent', url: 'https://www.daft.ie/sold/sw-badgap/sw-badgap', fetched_at: T },
    { source_id: 'bad-1', county: 'Dublin', locality: 'Swords', address: '4 The Rise, Dalkey, Co. Dublin', day: '2026-11-12', sold: 780000, asking: 750000, beds: 4, baths: 3, area: 160, property_type: 'Detached', ber: 'C1', seller_agency: 'Luxury Realty', seller_key: 'luxury realty', url: 'https://www.daft.ie/sold/bad-1/bad-1', fetched_at: T },
    { source_id: 'bad-2', county: 'Dublin', locality: 'Swords', address: '44 Leeson Park, Dublin 6', day: '2026-11-13', sold: 4600000, asking: 3950000, beds: 4, baths: 4, area: 333, property_type: 'Terrace', ber: 'A1', seller_agency: 'Luxury Realty', seller_key: 'luxury realty', url: 'https://www.daft.ie/sold/bad-2/bad-2', fetched_at: T },
    { source_id: 'bad-3', county: 'Dublin', locality: 'Swords', address: '41 Victoria Street, Dublin 8', day: '2026-11-14', sold: 680000, asking: 650000, beds: 3, baths: 2, area: 120, property_type: 'Terrace', ber: 'C2', seller_agency: 'Luxury Realty', seller_key: 'luxury realty', url: 'https://www.daft.ie/sold/bad-3/bad-3', fetched_at: T },
    { source_id: 'bad-4', county: 'Dublin', locality: 'Swords', address: '4 Knockcree, Dublin 18', day: '2026-11-15', sold: 740000, asking: 700000, beds: 4, baths: 3, area: 145, property_type: 'Detached', ber: 'B3', seller_agency: 'Luxury Realty', seller_key: 'luxury realty', url: 'https://www.daft.ie/sold/bad-4/bad-4', fetched_at: T },
    { source_id: 'bad-5', county: 'Dublin', locality: 'Swords', address: '20 Herbert Place, Dublin 2', day: '2026-11-15', sold: 575000, asking: 595000, beds: 2, baths: 2, area: 75, property_type: 'Apartment', ber: 'C1', seller_agency: 'Luxury Realty', seller_key: 'luxury realty', url: 'https://www.daft.ie/sold/bad-5/bad-5', fetched_at: T },
  );
  for (const r of seeded) insertRaw.run(r);
  crmDb.crm().prepare("DELETE FROM settings WHERE key = 'house_daft_sold_cleaned_v2'").run();
  crmDb._reset();

  const remaining = crmDb.crm().prepare('SELECT source_id FROM house_daft_sold').all().map(r => r.source_id);
  assert.ok(remaining.includes('sw-1') && remaining.includes('sw-high'), 'Genuine Swords residential rows remain');
  assert.ok(!remaining.includes('sw-mansion'), '€1M+ mansion stripped from history & auctioneers');
  assert.ok(!remaining.includes('sw-care'), 'Non-residential care facility stripped');
  assert.ok(!remaining.includes('sw-badgap'), 'Broken -30% pairing stripped so auctioneer range stays realistic');
  assert.ok(!remaining.includes('bad-1') && !remaining.includes('bad-2') && !remaining.includes('bad-3') && !remaining.includes('bad-4') && !remaining.includes('bad-5'), 'County-fallback junk rows removed');

  // New ingests through saveDaftSoldRows also skip anomalous rows.
  assert.equal(valuation.saveDaftSoldRows([
    { source_id: 'new-weird', county: 'Dublin', locality: 'Swords', address: 'Praxis Care, Swords', day: '2026-11-16', sold: 825000, asking: 795000, beds: 4, baths: 3, area: 200, property_type: 'Detached', ber: 'C1', lat: null, lng: null, seller_agency: 'Local Agent', url: 'https://www.daft.ie/sold/new-weird/new-weird' },
  ], T), 0);

  // Estate-agent profile for a €375k property ignores the stripped anomalies and keeps realistic peers.
  const prof = valuation.sellerProfile({ agency: 'Local Agent', askingPrice: 375000 });
  assert.equal(prof.pairedCount, 8);
  assert.ok(Math.abs(prof.minGap - (375000 - 350000) / 350000) < 0.001);

  // 3. Area History defaults to realistic €450,000 cap around tracked €375k properties and supports override.
  house.saveProperty({ title: '10 Holywell Way, Swords', address: '10 Holywell Way, Swords, Co. Dublin', asking_price: '375000', beds: '3', baths: '2', status: 'researching' });
  assert.equal(valuation.defaultHistoryMaxPrice(house.dashboard().properties), 450000);

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use((req, res, next) => { req.portfolioUser = 'douglas'; req.session = { adminUser: 'douglas' }; next(); });
  app.use(require('../routes/house'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const defaultHtml = await (await fetch(`${base}/house/history`)).text();
    assert.match(defaultHtml, /Holywell Way, Swords/);
    assert.doesNotMatch(defaultHtml, /12 Broadmeadows, Swords/, '€620k sale hidden by default €450k cap');
    assert.doesNotMatch(defaultHtml, /Upper Tier Agency/, 'Auctioneer table also respects €450k price band');
    assert.match(defaultHtml, /1 outside this range hidden/);
    assert.match(defaultHtml, /Show all prices/);

    const allHtml = await (await fetch(`${base}/house/history?allPrices=1`)).text();
    assert.match(allHtml, /12 Broadmeadows, Swords/, 'Show all prices reveals €620k sale');
    assert.doesNotMatch(allHtml, /18 Highfield Green/, 'Stripped €1.12M mansion stays out even on Show all prices');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('photo analysis prompts for garden oil tanks and flags unlisted oil-fired heating in UI', async () => {
  assert.match(listing.PHOTO_PROMPT, /oil tank/i);
  assert.match(listing.PHOTO_PROMPT, /oil_tank_visible/);

  // Wet radiators + visible garden oil tank promotes verdict to oil_tank_visible.
  const promoted = listing.normalisePhotoResult({
    heating_verdict: 'wet_radiators_visible',
    heating_confidence: 'high',
    oil_tank_visible: true,
    heating_summary: 'Green bunded heating oil tank visible beside the rear garden wall.',
  });
  assert.equal(promoted.heating_verdict, 'oil_tank_visible');
  assert.equal(promoted.oil_tank_visible, true);

  const prop = house.saveProperty({
    title: '14 Meadowbrook, Lucan, Co. Dublin',
    address: '14 Meadowbrook, Lucan, Co. Dublin',
    url: 'https://www.daft.ie/for-sale/14-meadowbrook-lucan/7001001',
    asking_price: '365000',
    beds: '3',
  });
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  await listing.inspect(prop, {
    analyzePhotos: true,
    fetchListing: async () => ({
      id: '7001001',
      url: prop.url,
      title: prop.title,
      asking_price: 365000,
      property_type: 'Semi-Detached',
      beds: 3,
      baths: 2,
      area: 102,
      ber: 'D1',
      description: 'Bright three-bed semi-detached home with private sunny back garden.',
      features: ['Double glazed windows'],
      facilities: [],
      images: [{ url: 'https://media.daft.ie/garden.jpg', thumb: 'https://media.daft.ie/garden-sm.jpg' }],
    }),
    fetchImage: async () => JPEG,
    jobs: subJobs,
    t: T,
  });

  const claimed = subJobs.claim({ workerId: 'dev-server-fast', maxPriority: 30 }).jobs[0];
  assert.match(claimed.payload.userPrompt, /oil tank/i);
  await subJobs.complete({
    jobId: claimed.id,
    claimToken: claimed.claim_token,
    output: JSON.stringify({
      heating_verdict: 'oil_tank_visible',
      heating_confidence: 'high',
      oil_tank_visible: true,
      heating_summary: 'Green bunded plastic oil tank on blocks visible in the rear garden photo.',
      heating_evidence: [
        { photo: 1, room: 'Rear garden', observation: 'Large green plastic kerosene oil tank beside concrete boundary wall' },
      ],
      bathroom_verdict: 'unclear',
      bathroom_confidence: 'low',
      condition: 'dated',
      condition_summary: 'Original kitchen and exterior.',
    }),
    meta: { runner: 'claude', model: 'sonnet' },
  });

  const collected = listing.get(prop, { jobs: subJobs, t: T + 15 });
  assert.equal(collected.photo_result.heating_verdict, 'oil_tank_visible');
  assert.equal(collected.photo_result.oil_tank_visible, true);

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use((req, res, next) => { req.portfolioUser = 'douglas'; req.session = { adminUser: 'douglas' }; next(); });
  app.use(require('../routes/house'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const detailHtml = await (await fetch(`${base}/house/properties/${prop.id}`)).text();
    assert.match(detailHtml, /Oil tank \/ oil heating visible/);
    assert.match(detailHtml, /Oil tank spotted in photos — the advert did not mention oil-fired central heating/);
    assert.match(detailHtml, /Large green plastic kerosene oil tank/);

    const listHtml = await (await fetch(`${base}/house/properties`)).text();
    assert.match(listHtml, /Oil tank seen/);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
