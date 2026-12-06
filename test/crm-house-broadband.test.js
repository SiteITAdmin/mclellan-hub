'use strict';

const assert = require('node:assert/strict');
const { after, beforeEach, test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const Database = require('better-sqlite3');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-house-broadband-'));
process.env.CRM_DB_PATH = path.join(dir, 'crm.db');
process.env.HUB_DB_PATH = path.join(dir, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';

const crmDb = require('../lib/crm/db');
const hubDb = require('../lib/db');
const subJobs = require('../lib/subscription-agent-jobs');
const house = require('../lib/crm/house');
const daft = require('../lib/crm/house/daft');
const broadband = require('../lib/crm/house/broadband');

const T = Date.parse('2026-12-04T11:00:00Z') / 1000;

const VIATEL_FORM = `<form>
  <input type="hidden" name="__VIEWSTATE" value="vs-token" />
  <input type="hidden" name="__VIEWSTATEGENERATOR" value="vsg-token" />
  <input type="hidden" name="__EVENTVALIDATION" value="ev-token" />
</form>`;

const VIATEL_FTTH_VM = `<html><body>
  <p>Great news! The following broadband services are available to you at your premises.</p>
  <input type="hidden" id="ContentPlaceHolder1_rptrDigiwebProducts_hdnFieldType_0" value="FTTH" />
  <div class="thumbnail"><a href="https://digiweb.ie/lightning-ftth-saver-broadband/"><img src="https://digiweb.ie/TrueFibre-1000.png"></a></div>
  <input type="hidden" id="ContentPlaceHolder1_rptrDigiwebProducts_hdnFieldType_1" value="2GIGABIT VIRGINMEDIA" />
  <div class="thumbnail"><a href="https://digiweb.ie/xpress-fibre-2000/"><img src="https://digiweb.ie/Xpress-Fibre-2000.png"></a></div>
</body></html>`;

const VIATEL_SIRO_ONLY = `<html><body>
  <p>Great news! The following broadband services are available to you at your premises.</p>
  <input type="hidden" id="ContentPlaceHolder1_rptrDigiwebProducts_hdnFieldType_0" value="2GIGABIT SIRO" />
  <div class="thumbnail"><a href="https://digiweb.ie/siro-2gbps/"><img src="https://digiweb.ie/Siro-2G.png"></a></div>
  <input type="hidden" id="ContentPlaceHolder1_rptrDigiwebProducts_hdnFieldType_1" value="SIRO" />
  <div class="thumbnail"><a href="https://digiweb.ie/siro-broadband/"><img src="https://digiweb.ie/SIRO-1000.png"></a></div>
</body></html>`;

const VIATEL_FTTC_ONLY = `<html><body>
  <p>Great news! The following broadband services are available to you at your premises.</p>
  <input type="hidden" id="ContentPlaceHolder1_rptrDigiwebProducts_hdnFieldType_0" value="FTTC" />
  <div class="thumbnail"><a href="https://digiweb.ie/100mbps-superfast/"><img src="https://digiweb.ie/Superfast.png"></a></div>
</body></html>`;

const VIATEL_NONE = `<html><body>
  <p>We currently have no available broadband services for your location.</p>
</body></html>`;

function switcherRow({ id, brand, supplier, name, speed, tech, contract, firstYear, monthly, promo }) {
  return `<div id="${id}" class="c-result-row c-result-row--${brand}" data-tid="result-row">
    <div class="c-result-row__plan-name__supplier"><img alt="${supplier} logo" class="c-result-row__supplier-logo" src="x">${name}</div>
    <div class="c-result-row__plan-detail__value">${speed}</div><div class="c-result-row__plan-detail__label">Speed (up to)*</div>
    <div class="c-result-row__plan-detail__value">${tech}</div><div class="c-result-row__plan-detail__label">Technology</div>
    <div class="c-result-row__plan-detail__value">${contract}</div><div class="c-result-row__plan-detail__label">Contract</div>
    <div class="c-result-row__plan-detail__value">${firstYear}</div><div class="c-result-row__plan-detail__label">First-year cost</div>
    <div class="c-result-row__plan-detail__price-amount">${monthly}<div class="c-result-row__plan-detail__price-desc">per month</div>
      <div class="c-result-row__plan-detail__price-details"><span class="c-result-row__plan-detail__discounts"><span>${promo}</span></span></div>
    </div>
  </div>`;
}

const SWITCHER_FIBRE_PLUS = [
  switcherRow({ id: 'p1', brand: 'eir', supplier: 'eir', name: 'eir Gigabit Broadband', speed: '1Gb', tech: 'Fibre', contract: '24 month', firstYear: '€379.88', monthly: '€39.99', promo: 'for 24 months, then €85.99p/m' }),
  switcherRow({ id: 'p2', brand: 'virgin-media', supplier: 'Virgin Media', name: 'Virgin Media 2Gb Broadband', speed: '2Gb', tech: 'Fibre', contract: '12 month', firstYear: '€660.00', monthly: '€55.00', promo: 'for 12 months, then €90.00p/m' }),
  switcherRow({ id: 'p3', brand: 'vodafone', supplier: 'Vodafone', name: 'Vodafone 1 Gigabit Full Fibre', speed: '1Gb', tech: 'Fibre', contract: '24 month', firstYear: '€440.00', monthly: '€35.00', promo: 'for 6 months, then €55.00p/m' }),
  switcherRow({ id: 'p4', brand: 'eir', supplier: 'eir', name: 'eir 5 Gigabit Fibre', speed: '5Gb', tech: 'Fibre', contract: '24 month', firstYear: '€499.88', monthly: '€49.99', promo: 'for 24 months, then €89.99p/m' }),
].join('\n');

const SWITCHER_FIBRE = [
  switcherRow({ id: 'f1', brand: 'virgin-media', supplier: 'Virgin Media', name: 'Virgin Media 500Mb Broadband', speed: '500Mb', tech: 'Fibre', contract: '12 month', firstYear: '€295.00', monthly: '€30.00', promo: 'for 12 months, then €70.00p/m' }),
  switcherRow({ id: 'f2', brand: 'vodafone', supplier: 'Vodafone', name: 'Vodafone 500Mb Full Fibre', speed: '500Mb', tech: 'Fibre', contract: '24 month', firstYear: '€320.00', monthly: '€25.00', promo: 'for 6 months, then €45.00p/m' }),
].join('\n');

const SWITCHER_BROADBAND = [
  switcherRow({ id: 'b1', brand: 'vodafone', supplier: 'Vodafone', name: 'Vodafone Classic Broadband', speed: '100Mb', tech: 'Part Fibre', contract: '24 month', firstYear: '€320.00', monthly: '€25.00', promo: 'for 6 months, then €45.00p/m' }),
].join('\n');

const SWITCHER_5G = [
  switcherRow({ id: 'm1', brand: 'three', supplier: 'Three', name: '3 Broadband Unlimited 5G', speed: '5G', tech: '5G', contract: '24 month', firstYear: '€360.00', monthly: '€30.00', promo: 'for 24 months, then €39.00p/m' }),
].join('\n');

function fakeResponse(body, { status = 200, headers = {} } = {}) {
  const hdrs = new Headers(headers);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: hdrs,
    text: async () => typeof body === 'string' ? body : JSON.stringify(body),
    json: async () => typeof body === 'string' ? JSON.parse(body) : body,
  };
}

beforeEach(() => {
  broadband._clearCache();
  crmDb._reset();
  fs.rmSync(process.env.CRM_DB_PATH, { force: true });
  hubDb.hub().prepare('DELETE FROM subscription_agent_jobs').run();
});

after(() => {
  crmDb._reset();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Eircode normalization and extraction handle standard, D6W, Daft listing titles, and ignore false positives', () => {
  assert.equal(broadband.normalizeEircode('d07c3h9'), 'D07 C3H9');
  assert.equal(broadband.normalizeEircode(' D6W xy12 '), 'D6W XY12');
  assert.equal(broadband.normalizeEircode('INVALID'), '');
  assert.equal(broadband.extractEircode('36 Liscannor Road, Cabra, Dublin 7, D07C3H9'), 'D07 C3H9');
  assert.equal(broadband.extractEircode('Nice home · Eircode: a98 d962'), 'A98 D962');
  assert.equal(broadband.extractEircode('Built in 2026 near A20 2026 road'), '');

  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        listing: {
          id: '6730099',
          title: '36 Liscannor Road, Cabra, Dublin 7, D07C3H9',
          price: '€425,000',
          numBedrooms: '3 Bed',
          numBathrooms: '2 Bath',
          description: 'Bright terrace.',
          seoFriendlyPath: '/for-sale/36-liscannor-road-cabra-dublin-7/6730099',
        },
      },
    },
  })}</script>`;
  const parsed = daft.parseListingHtml(html);
  assert.equal(parsed.eircode, 'D07 C3H9');
});

test('Eircode Finder lookup cleans Dublin suburbs, resolves exact match, handles ambiguity, and checks wholesale + Switcher.ie', async () => {
  const prop = house.saveProperty({
    title: '36 Liscannor Road (plus LARGE REAR EXTENSION)',
    address: '36 Liscannor Road (plus LARGE REAR EXTENSION), Cabra, Dublin 7',
    url: 'https://www.daft.ie/for-sale/36-liscannor/6730099',
    asking_price: '425000',
    status: 'shortlisted',
  });
  assert.equal(prop.eircode, '');

  const calls = [];
  const fetcher = async (url, opts = {}) => {
    calls.push(`${opts.method || 'GET'} ${url}`);
    if (url.startsWith('https://api-finder3.eircode.ie/createtoken')) {
      return fakeResponse({ token: 'tok-123', lookups: '50' });
    }
    if (url.startsWith('https://api-finder3.eircode.ie/autocomplete')) {
      const addr = new URL(url).searchParams.get('address');
      if (addr === '36 Liscannor Road, Dublin 7') {
        return fakeResponse({
          options: [{
            value: '36 Liscannor Road, Dublin 7',
            link: { rel: 'lookup', href: 'https://api-finder3.eircode.ie/lookup?aa3Id=abc&token=tok-123' },
          }],
        });
      }
      return fakeResponse({ options: [] });
    }
    if (url.startsWith('https://api-finder3.eircode.ie/lookup')) {
      return fakeResponse({
        address: {
          postcode: { value: 'D07 C3H9' },
          label: ['36 Liscannor Road', 'Dublin 7', 'D07 C3H9'],
        },
        data: { location: { latitude: 53.368262, longitude: -6.298887 } },
      });
    }
    if (url === 'https://productchecker.viatel.com/' && (opts.method || 'GET') === 'GET') {
      return fakeResponse(VIATEL_FORM, { headers: { 'set-cookie': 'ASP.NET_SessionId=abc; path=/' } });
    }
    if (url === 'https://productchecker.viatel.com/' && opts.method === 'POST') {
      assert.match(String(opts.body), /D07C3H9/);
      return fakeResponse(VIATEL_FTTH_VM);
    }
    if (url.includes('connection_type[]=fibre-plus')) return fakeResponse(SWITCHER_FIBRE_PLUS);
    if (url.includes('connection_type[]=fibre')) return fakeResponse(SWITCHER_FIBRE);
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await broadband.checkForProperty(prop, { fetcher, t: T });
  assert.equal(result.status, 'ok');
  assert.equal(result.eircode, 'D07 C3H9');
  assert.equal(result.eircode_source, 'finder.eircode.ie');
  assert.equal(result.tier, 'fibre_2gb');
  assert.equal(result.max_speed_mbps, 2000);
  assert.deepEqual(result.networks, ['Open Eir FTTH', 'Virgin Media Fibre']);
  assert.equal(result.cheapest_monthly_eur, 25);
  assert.equal(result.cheapest_first_year_eur, 295);
  // 5Gb plan must be excluded since premises max is 2Gb.
  assert.ok(result.plans.every(p => p.speed_mbps <= 2000));
  assert.ok(result.plans.some(p => p.speed_mbps === 2000));

  // Eircode and coordinates are persisted onto house_properties.
  const updated = house.dashboard().properties.find(p => p.id === prop.id);
  assert.equal(updated.eircode, 'D07 C3H9');
  assert.equal(updated.lat, 53.368262);
  assert.equal(updated.broadband.tier, 'fibre_2gb');
});

test('SIRO-only, FTTC-only, no-fixed-line (5G), and ambiguous Eircode candidates behave accurately', async () => {
  // 1. SIRO-only excludes Virgin Media and eir plans.
  const pSiro = house.saveProperty({
    title: '12 Beacon Court',
    address: '12 Beacon Court, Sandyford, Dublin 18, D18 AK68',
    status: 'researching',
  });
  assert.equal(pSiro.eircode, 'D18 AK68');

  const siroRes = await broadband.checkForProperty(pSiro, {
    t: T,
    fetcher: async (url, opts = {}) => {
      if (url === 'https://productchecker.viatel.com/' && (opts.method || 'GET') === 'GET') return fakeResponse(VIATEL_FORM);
      if (url === 'https://productchecker.viatel.com/' && opts.method === 'POST') return fakeResponse(VIATEL_SIRO_ONLY);
      if (url.includes('connection_type[]=fibre-plus')) return fakeResponse(SWITCHER_FIBRE_PLUS);
      if (url.includes('connection_type[]=fibre')) return fakeResponse(SWITCHER_FIBRE);
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.deepEqual(siroRes.networks, ['SIRO']);
  assert.ok(siroRes.plans.every(p => !['virgin-media', 'eir'].includes(p.provider_slug)));
  assert.ok(siroRes.plans.some(p => p.provider_slug === 'vodafone'));

  // 2. FTTC-only fetches Switcher "broadband" (Part Fibre) deals.
  const pFttc = house.saveProperty({ title: '7 Rural Lane', eircode: 'W91 T298', status: 'researching' });
  const fttcRes = await broadband.checkForProperty(pFttc, {
    t: T,
    fetcher: async (url, opts = {}) => {
      if (url === 'https://productchecker.viatel.com/' && (opts.method || 'GET') === 'GET') return fakeResponse(VIATEL_FORM);
      if (url === 'https://productchecker.viatel.com/' && opts.method === 'POST') return fakeResponse(VIATEL_FTTC_ONLY);
      if (url.includes('connection_type[]=broadband')) return fakeResponse(SWITCHER_BROADBAND);
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.equal(fttcRes.tier, 'part_fibre');
  assert.equal(fttcRes.full_fibre, false);
  assert.equal(fttcRes.max_speed_mbps, 100);
  assert.equal(fttcRes.plans.length, 1);
  assert.equal(fttcRes.plans[0].technology, 'Part Fibre');

  // 3. No fixed broadband falls back to Switcher 5G deals.
  const pNone = house.saveProperty({ title: 'Remote Cottage', eircode: 'D02 X285', status: 'researching' });
  const noneRes = await broadband.checkForProperty(pNone, {
    t: T,
    fetcher: async (url, opts = {}) => {
      if (url === 'https://productchecker.viatel.com/' && (opts.method || 'GET') === 'GET') return fakeResponse(VIATEL_FORM);
      if (url === 'https://productchecker.viatel.com/' && opts.method === 'POST') return fakeResponse(VIATEL_NONE);
      if (url.includes('connection_type[]=5G')) return fakeResponse(SWITCHER_5G);
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.equal(noneRes.tier, 'none_fixed');
  assert.equal(noneRes.max_speed_mbps, 0);
  assert.equal(noneRes.plans[0].provider_slug, 'three');

  // 4. Ambiguous apartment block returns clickable candidates without overwriting eircode.
  const pApt = house.saveProperty({ title: 'Apt 4, Beacon South Quarter', address: 'Apt 4, Beacon South Quarter, Dublin 18', status: 'researching' });
  const ambigRes = await broadband.checkForProperty(pApt, {
    t: T,
    fetcher: async url => {
      if (url.includes('/createtoken')) return fakeResponse({ token: 't1' });
      if (url.includes('/autocomplete')) {
        return fakeResponse({
          options: [
            { value: 'Apartment 4, The Cubes 3, Beacon South Quarter, Dublin 18', link: { rel: 'lookup', href: 'https://api-finder3.eircode.ie/lookup?id=1' } },
            { value: 'Apartment 4, The Points Cubes 5, Beacon South Quarter, Dublin 18', link: { rel: 'lookup', href: 'https://api-finder3.eircode.ie/lookup?id=2' } },
          ],
        });
      }
      if (url.includes('id=1')) return fakeResponse({ address: { postcode: { value: 'D18 C2V9' }, label: ['Apartment 4', 'The Cubes 3', 'Dublin 18', 'D18 C2V9'] } });
      if (url.includes('id=2')) return fakeResponse({ address: { postcode: { value: 'D18 HR82' }, label: ['Apartment 4', 'The Points Cubes 5', 'Dublin 18', 'D18 HR82'] } });
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.equal(ambigRes.status, 'needs_eircode');
  assert.equal(ambigRes.candidates.length, 2);
  assert.equal(ambigRes.candidates[0].eircode, 'D18 C2V9');
});

test('/house property page, properties list filter, comparison table, and Eircode edit/migration work cleanly', async () => {
  // Simulate an older crm.db missing eircode and broadband_json, verify startup migration & backfill.
  crmDb._reset();
  const legacy = new Database(process.env.CRM_DB_PATH);
  legacy.exec(`
    CREATE TABLE house_properties (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, address TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '', daft_id TEXT UNIQUE, asking_price INTEGER,
      beds INTEGER, baths INTEGER, area REAL, status TEXT NOT NULL DEFAULT 'researching',
      notes TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL
    );
    INSERT INTO house_properties (id, title, address, asking_price, status, updated_at)
    VALUES ('legacy-1', '14 Main St', '14 Main Street, Swords, Co. Dublin, K67 X2C8', 360000, 'shortlisted', ${T});
  `);
  legacy.close();

  const migrated = house.dashboard().properties.find(p => p.id === 'legacy-1');
  assert.equal(migrated.eircode, 'K67 X2C8');

  // Seed broadband data on legacy-1 and add a second non-fibre property.
  crmDb.crm().prepare('UPDATE house_properties SET broadband_json = ? WHERE id = ?').run(JSON.stringify({
    status: 'ok',
    eircode: 'K67 X2C8',
    eircode_source: 'daft',
    tier: 'fibre_2gb',
    tier_label: 'Full Fibre (up to 2 Gb)',
    full_fibre: true,
    max_speed_mbps: 2000,
    networks: ['Open Eir FTTH', 'Virgin Media Fibre'],
    cheapest_monthly_eur: 30,
    cheapest_first_year_eur: 295,
    plans: [{
      provider: 'Virgin Media', provider_slug: 'virgin-media', plan_name: 'Virgin Media 500Mb Broadband',
      speed_label: '500Mb', speed_mbps: 500, technology: 'Fibre', contract: '12 month',
      monthly_eur: 30, monthly_label: '€30.00', promo_details: 'for 12 months, then €70.00p/m',
      first_year_eur: 295, first_year_label: '€295.00',
    }],
    switcher_url: 'https://switcher.ie/broadband/compare/broadband-packages/?eircode=K67X2C8',
    switcher_error: '',
    checked_at: T,
  }), 'legacy-1');

  const p2 = house.saveProperty({ title: '8 Old Cottage', address: '8 Old Cottage, Wicklow', status: 'researching' });

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    req.portfolioUser = 'douglas';
    req.session = { adminUser: 'douglas' };
    next();
  });
  app.use(require('../routes/house'));

  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    // 1. Property detail page renders Broadband section, Eircode, and Switcher deals.
    const detailHtml = await (await fetch(`${base}/house/properties/legacy-1`)).text();
    assert.match(detailHtml, /Broadband availability/);
    assert.match(detailHtml, /K67 X2C8/);
    assert.match(detailHtml, /Full Fibre \(up to 2 Gb\)/);
    assert.match(detailHtml, /Virgin Media 500Mb Broadband/);
    assert.match(detailHtml, /switcher\.ie\/broadband\/compare\/broadband-packages\/\?eircode=K67X2C8/);

    // 2. Properties list shows broadband summary, filter works, and comparison includes Eircode + Broadband.
    const filteredHtml = await (await fetch(`${base}/house/properties?minBroadband=gigabit`)).text();
    assert.match(filteredHtml, /14 Main St/);
    assert.doesNotMatch(filteredHtml, /8 Old Cottage/);
    assert.match(filteredHtml, /1 hidden without broadband check/);

    const compareHtml = await (await fetch(`${base}/house/properties?compare=legacy-1&compare=${p2.id}`)).text();
    assert.match(compareHtml, /<th scope="row">Eircode<\/th>/);
    assert.match(compareHtml, /<th scope="row">Broadband<\/th>/);
    assert.match(compareHtml, /Full Fibre \(up to 2 Gb\)/);

    // 3. Changing Eircode on saveProperty clears stale broadband result.
    house.saveProperty({ title: '14 Main St', address: '14 Main Street', eircode: 'D18 AK68', status: 'shortlisted' }, 'legacy-1');
    const afterChange = house.dashboard().properties.find(p => p.id === 'legacy-1');
    assert.equal(afterChange.eircode, 'D18 AK68');
    assert.equal(afterChange.broadband, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('Eircode Finder lookups route through eircode-capable Irish home worker and stay invisible to legacy workers', async () => {
  assert.equal(subJobs.priorityFor('crm_house_eircode'), 12);
  const prop = house.saveProperty({
    title: '36 Liscannor Road',
    address: '36 Liscannor Road, Cabra, Dublin 7',
    status: 'shortlisted',
  });

  const pending = broadband.checkForProperty(prop, {
    useWorker: true,
    jobs: subJobs,
    t: T,
    fetcher: async (url, opts = {}) => {
      if (url === 'https://productchecker.viatel.com/' && (opts.method || 'GET') === 'GET') return fakeResponse(VIATEL_FORM);
      if (url === 'https://productchecker.viatel.com/' && opts.method === 'POST') return fakeResponse(VIATEL_FTTH_VM);
      if (url.includes('connection_type[]=fibre-plus')) return fakeResponse(SWITCHER_FIBRE_PLUS);
      if (url.includes('connection_type[]=fibre')) return fakeResponse(SWITCHER_FIBRE);
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  // Legacy worker without "eircode" capability must not claim the Finder job.
  const legacyClaim = subJobs.claim({ workerId: 'mac:old', limit: 1, capabilities: ['daft'] });
  assert.equal(legacyClaim.jobs.length, 0);

  // Irish home worker with "eircode" capability claims and completes it.
  const homeClaim = subJobs.claim({ workerId: 'dev-server-fast', limit: 1, maxPriority: 30, capabilities: ['daft', 'eircode'] });
  assert.equal(homeClaim.jobs.length, 1);
  assert.equal(homeClaim.jobs[0].feature, 'crm_house_eircode');
  assert.equal(homeClaim.jobs[0].payload.task, 'eircode_lookup');

  subJobs.complete({
    jobId: homeClaim.jobs[0].id,
    claimToken: homeClaim.jobs[0].claim_token,
    output: JSON.stringify({
      status: 'found',
      eircode: 'D07 C3H9',
      matched_address: '36 Liscannor Road, Dublin 7, D07 C3H9',
      lat: 53.368262,
      lng: -6.298887,
      source: 'finder.eircode.ie',
    }),
    meta: { runner: 'eircode-worker', model: 'http' },
  });

  const res = await pending;
  assert.equal(res.status, 'ok');
  assert.equal(res.eircode, 'D07 C3H9');
  assert.equal(res.eircode_source, 'finder.eircode.ie');
  assert.equal(res.tier, 'fibre_2gb');
});

test('Eircode Finder lookup with no match and no coordinates returns not_found instead of reverse-geocoding null', async () => {
  const calls = [];
  const fetcher = async (url) => {
    calls.push(url);
    if (url.startsWith('https://api-finder3.eircode.ie/createtoken')) return fakeResponse({ token: 'tok-n' });
    if (url.startsWith('https://api-finder3.eircode.ie/autocomplete')) return fakeResponse({ options: [] });
    if (url.startsWith('https://api-finder3.eircode.ie/reversegeocode')) return fakeResponse({ error: 'bad coords' }, { status: 500 });
    throw new Error(`unexpected ${url}`);
  };
  for (const coords of [{}, { lat: null, lng: null }, { lat: '', lng: '' }]) {
    calls.length = 0;
    const res = await broadband.lookupEircode('Canal Gardens, Luttrellstown, Dublin 15', { ...coords, fetcher });
    assert.equal(res.status, 'not_found');
    assert.match(res.reason, /Enter the Eircode manually/);
    assert.equal(calls.some(u => u.includes('reversegeocode')), false);
  }
});
