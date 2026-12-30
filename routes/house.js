'use strict';

// Standalone House Hunting tool at douglas.mclellan.scot/house, behind the
// site admin's Google sign-in.

const express = require('express');
const multer = require('multer');
const { createRateLimiter, requireSameOrigin } = require('../lib/security');
const { requireDouglasAuth, flash, consumeFlash, fmt } = require('../lib/crm/route-helpers');
const icon = require('../lib/crm/icons');
const views = require('../lib/crm/views');
const house = require('../lib/crm/house');
const valuation = require('../lib/crm/house/valuation');
const listing = require('../lib/crm/house/listing');
const commute = require('../lib/crm/house/commute');
const broadband = require('../lib/crm/house/broadband');
const tracker = require('../lib/crm/house/tracker');
const visual = require('../lib/crm/house/visual');
const { counties } = require('../lib/crm/house/sales-register');

const router = express.Router();
const writeLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 300, keyPrefix: 'house-write' });
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2_400_000, files: 12 } });
const refUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5_000_000, files: 1 } });

const BASE = '/house';
const tabs = [
  ['summary', BASE, 'Overview'],
  ['properties', `${BASE}/properties`, 'Properties'],
  ['visual', `${BASE}/filter`, 'Advanced filter'],
  ['history', `${BASE}/history`, 'Area history'],
  ['viewings', `${BASE}/viewings-offers`, 'Viewings & offers'],
  ['purchase', `${BASE}/purchase`, 'Purchase plan'],
  ['mail', `${BASE}/mail`, 'Mail review'],
];
const tabPath = Object.fromEntries(tabs.map(([key, href]) => [key, href]));
const mailFromTurn = `${tabPath.mail}?from=turn`;
const currency = new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const dublinDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit' });
const dublinTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', hour: '2-digit', minute: '2-digit' });
const dateLabel = new Intl.DateTimeFormat('en-IE', { timeZone: 'Europe/Dublin', day: 'numeric', month: 'short', year: 'numeric', weekday: 'short' });
const parseFilterInt = val => (typeof val === 'string' && /^\d+$/.test(val.trim()) ? Number(val.trim()) : null);
const ended = new Set(['cancelled', 'completed', 'declined', 'withdrawn', 'expired']);
const checklist = [
  { kind: 'mortgage', title: 'Obtain mortgage approval in principle' },
  { kind: 'legal', title: 'Appoint a solicitor' },
  { kind: 'milestone', title: 'Arrange a survey' },
  { kind: 'milestone', title: 'Arrange the lender valuation' },
  { kind: 'milestone', title: 'Review contracts with your solicitor' },
  { kind: 'milestone', title: 'Confirm drawdown and closing date' },
  { kind: 'milestone', title: 'Collect the keys' },
];

const cost = amount => amount == null || amount === '' ? '—' : currency.format(amount);
const label = value => String(value || '').replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
const entryDate = day => day ? dateLabel.format(new Date(`${day}T12:00:00Z`)) : '';
const propertyUrl = id => `${BASE}/properties/${encodeURIComponent(id)}`;
const propertyPhotoUrl = p => p?.has_photo
  ? `${BASE}/properties/${encodeURIComponent(p.id)}/photo${p.photo_updated_at ? `?v=${p.photo_updated_at}` : ''}`
  : '';
const entryUrl = id => `${BASE}/entry/${encodeURIComponent(id)}`;

function actualBathrooms(p, analysis = null) {
  if (Number.isInteger(p?.confirmed_baths)) {
    const count = p.confirmed_baths;
    return { value: `${count} full bath${count === 1 ? '' : 's'}`, sub: 'Confirmed by you', tone: count >= 2 ? 'good' : 'neutral' };
  }
  const pr = analysis?.photo_result || null;
  const full = pr?.full_bathrooms_visible ?? p?.full_bathrooms_visible ?? null;
  const wc = pr?.wc_only_visible ?? p?.wc_only_visible ?? null;
  const verdict = pr?.bathroom_verdict || p?.bathroom_verdict || '';
  const listed = p?.baths ?? analysis?.baths ?? null;
  const signals = analysis?.signals || p?.listing_signals || [];

  if (Number.isInteger(full) && full >= 0) {
    if (Number.isInteger(wc) && wc > 0) {
      return {
        value: `${full} full + ${wc} WC`,
        sub: listed != null ? `Photo checked · listed ${listed}` : 'Photo checked',
        tone: full < 2 ? 'warn' : 'good',
      };
    }
    return {
      value: `${full} full bath${full === 1 ? '' : 's'}`,
      sub: listed != null && listed !== full ? `Photo checked · listed ${listed}` : 'Photo verified',
      tone: full >= 2 ? 'good' : 'neutral',
    };
  }
  if (verdict === 'one_full_plus_wc') {
    return {
      value: '1 full + 1 WC',
      sub: listed != null ? `Photo checked · listed ${listed}` : 'Photo checked',
      tone: 'warn',
    };
  }
  if (verdict === 'two_plus_full') {
    return { value: '2+ full baths', sub: 'Photo verified', tone: 'good' };
  }
  if (verdict === 'one_full_only') {
    return {
      value: '1 full bath',
      sub: listed != null && listed > 1 ? `Photo checked · listed ${listed}` : 'Photo verified',
      tone: 'neutral',
    };
  }
  if (signals.some(s => s.key === 'bathroom_wc_only')) {
    return {
      value: listed != null ? `${listed} listed (WC?)` : 'WC noted',
      sub: 'Check photos to verify',
      tone: 'warn',
    };
  }
  if (listed != null) {
    return {
      value: `${listed} bath${listed === 1 ? '' : 's'}`,
      sub: 'Listed on Daft',
      tone: 'neutral',
    };
  }
  return { value: '—', sub: 'Not recorded', tone: 'neutral' };
}

function linkUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {}
  return '';
}

function listingLabel(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    if (host === 'daft.ie' || host.endsWith('.daft.ie')) return 'View on Daft ↗';
  } catch {}
  return 'Open listing ↗';
}

function streetViewPanoUrl(lat, lng) {
  return `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat},${lng}`;
}

function streetViewUrl(target) {
  if (!target) return '';
  const rawLat = target.listing_lat ?? target.lat;
  const rawLng = target.listing_lng ?? target.lng;
  if (rawLat != null && rawLng != null && rawLat !== '' && rawLng !== '') {
    const lat = Number(rawLat);
    const lng = Number(rawLng);
    if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
      return streetViewPanoUrl(lat, lng);
    }
  }
  const raw = String(target.address || target.title || '').trim();
  if (!raw) return '';
  const qs = new URLSearchParams();
  if (target.id && typeof target.id === 'string' && !target.source_id) qs.set('id', target.id);
  qs.set('q', raw);
  return `${BASE}/streetview?${qs}`;
}

function newEntry(query = {}) {
  return `${BASE}/entry/new?${new URLSearchParams(query)}`;
}

function returnPath({ from, property_id } = {}) {
  if (from === 'property' && property_id) return propertyUrl(property_id);
  return typeof from === 'string' && Object.hasOwn(tabPath, from) ? tabPath[from] : BASE;
}

function byDay(a, b) {
  return `${a.day || '9999'} ${a.time || ''}`.localeCompare(`${b.day || '9999'} ${b.time || ''}`);
}

function model(screen, filter = {}) {
  const data = house.dashboard();
  const nowDate = new Date();
  const today = dublinDay.format(nowDate);
  const time = dublinTime.format(nowDate);
  const propertiesById = new Map(data.properties.map(p => [p.id, p]));
  const activeProperties = data.properties.filter(p => !['passed', 'closed'].includes(p.status));
  const events = [...data.events].sort((a, b) => (b.occurred_at || 0) - (a.occurred_at || 0));
  const archived = (data.history || []).filter(e => e.superseded_at);
  const future = e => !ended.has(e.status) && e.day && (e.day > today || (e.day === today && (!e.time || e.time >= time)));
  const viewings = events.filter(e => e.kind === 'viewing');
  const upcoming = viewings.filter(future).sort(byDay);
  const offers = events.filter(e => e.kind === 'offer');
  const deadlines = events.filter(e => ['task', 'milestone', 'legal', 'mortgage'].includes(e.kind));
  const overdue = deadlines.filter(e => e.day && e.day < today && ['pending', 'scheduled', 'confirmed', 'requested', 'in_progress'].includes(e.status)).sort(byDay);
  const nextActions = [...upcoming, ...deadlines.filter(future)].sort(byDay);
  const stage = typeof filter.stage === 'string' && Object.hasOwn(data.stages, filter.stage) ? filter.stage : '';
  const search = typeof filter.q === 'string' ? filter.q.trim().slice(0, 200) : '';
  const searchLower = search.toLowerCase();
  const minPrice = parseFilterInt(filter.minPrice);
  const maxPrice = parseFilterInt(filter.maxPrice);
  const minBeds = parseFilterInt(filter.minBeds);
  const minBaths = parseFilterInt(filter.minBaths);
  const maxCommute = parseFilterInt(filter.maxCommute);
  const minBroadband = ['full_fibre', 'gigabit'].includes(filter.minBroadband) ? filter.minBroadband : '';
  const listingStatus = ['active', 'sale_agreed', 'removed', 'sold', 'price_changed', 'needs_attention'].includes(filter.listingStatus)
    ? filter.listingStatus
    : '';
  const matchesBase = p => {
    if (stage && p.status !== stage) return false;
    if (listingStatus) {
      const tr = p.tracking;
      if (listingStatus === 'active' && tr?.listing_state !== 'active') return false;
      if (listingStatus === 'sale_agreed' && tr?.listing_state !== 'sale_agreed') return false;
      if (listingStatus === 'removed' && tr?.listing_state !== 'removed') return false;
      if (listingStatus === 'sold' && !(tr?.listing_state === 'sold' || tr?.sold_status === 'found')) return false;
      if (listingStatus === 'price_changed' && !tr?.latest_price_change) return false;
      if (listingStatus === 'needs_attention' && tr?.assess_status !== 'needs_attention' && !tr?.check_error && !tr?.sold_check_error) return false;
    }
    if (searchLower && ![p.title, p.address, p.eircode, p.seller_agency].filter(Boolean).join(' ').toLowerCase().includes(searchLower)) return false;
    if (minPrice != null && (p.asking_price == null || p.asking_price < minPrice)) return false;
    if (maxPrice != null && (p.asking_price == null || p.asking_price > maxPrice)) return false;
    if (minBeds != null && (p.beds == null || p.beds < minBeds)) return false;
    return true;
  };
  const visibleProperties = [];
  let hiddenNoBaths = 0, hiddenNoCommute = 0, hiddenNoBroadband = 0;
  let missingCommuteCount = 0, missingBroadbandCount = 0;
  for (const p of data.properties) {
    if (!p.commute && (p.address || p.title)) missingCommuteCount += 1;
    if (p.broadband?.status !== 'ok' && (p.eircode || p.address || p.title)) missingBroadbandCount += 1;
    if (!matchesBase(p)) continue;
    const baths = p.confirmed_baths ?? p.baths;
    const okBaths = minBaths == null || (baths != null && baths >= minBaths);
    const amEst = p.commute?.am_max ?? p.commute?.am_min;
    const okCommute = maxCommute == null || (amEst != null && amEst <= maxCommute);
    const bb = p.broadband?.status === 'ok' ? p.broadband : null;
    const okBroadband = !minBroadband || (!!bb && (
      (minBroadband === 'full_fibre' && bb.full_fibre)
      || (minBroadband === 'gigabit' && bb.full_fibre && (bb.max_speed_mbps || 0) >= 1000)
    ));
    if (okBaths && okCommute && okBroadband) visibleProperties.push(p);
    else {
      if (minBaths != null && baths == null && okCommute && okBroadband) hiddenNoBaths += 1;
      if (maxCommute != null && amEst == null && okBaths && okBroadband) hiddenNoCommute += 1;
      if (minBroadband && !bb && okBaths && okCommute) hiddenNoBroadband += 1;
    }
  }
  const comparisonIds = [...new Set([filter.compare].flat().filter(id => propertiesById.has(id)))];
  const comparison = comparisonIds.map(id => propertiesById.get(id));
  const valuationsById = screen === 'properties'
    ? valuation.getMany(visibleProperties.filter(p => p.has_valuation))
    : new Map();

  return {
    ...data, screen, tabs, base: BASE, today, propertiesById, valuationsById, events, archived, activeProperties, viewings, upcoming, offers,
    nextActions, overdue, checklist, stage, search, minPrice, maxPrice, minBeds, minBaths, maxCommute, minBroadband, listingStatus,
    hiddenNoBaths, hiddenNoCommute, hiddenNoBroadband, missingCommuteCount, missingBroadbandCount,
    visibleProperties, comparison, cost, label, entryDate, gmailUrl: house.getGmailUrl, propertyUrl, propertyPhotoUrl, actualBathrooms,
    entryUrl, linkUrl, listingLabel, streetViewUrl, commuteDirectionsUrl: commute.directionsUrl, formatCommuteRange: commute.formatRange, workplace: commute.WORKPLACE,
    formatBroadbandSpeed: broadband.formatSpeed, formatBroadbandPrice: broadband.formatPrice, switcherBroadbandUrl: broadband.switcherUrl, eircodeFinderUrl: broadband.FINDER_URL,
    newEntry, byDay,
  };
}

// Mounted before the flash middleware so thumbnail requests never consume a flash message.
router.get(`${BASE}/properties/:id/photo`, requireDouglasAuth, (req, res) => {
  const photo = listing.getPropertyPhoto(req.params.id);
  if (!photo || !photo.data) return res.status(404).send('Photo not found');
  const etag = `"house-photo-${photo.property_id}-${photo.updated_at}"`;
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.set('Content-Type', photo.mime || 'image/jpeg');
  res.set('Cache-Control', 'private, max-age=86400');
  res.set('ETag', etag);
  res.send(photo.data);
});

router.get(`${BASE}/filter/refs/:id/image`, requireDouglasAuth, (req, res) => {
  const ref = visual.getRef(req.params.id);
  if (!ref || !ref.data) return res.status(404).send('Reference image not found');
  const etag = `"house-ref-${ref.id}-${ref.sha256 || ref.created_at}"`;
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.set('Content-Type', ref.mime || 'image/jpeg');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', 'private, max-age=86400');
  res.set('ETag', etag);
  res.send(ref.data);
});

router.use(BASE, requireDouglasAuth, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  consumeFlash(req, res);
  res.locals.ago = views.ago;
  res.locals.fmt = fmt;
  res.locals.icon = icon;
  res.locals.space = 'personal';
  res.locals.toolSpace = 'house';
  next();
});

function show(res, screen, data = model(screen)) {
  res.render('crm/house', { page: 'house', title: 'House hunting', ...data });
}

router.get(BASE, (req, res) => show(res, 'summary'));
router.get(`${BASE}/streetview`, async (req, res) => {
  const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
  const prop = id ? house.getProperty(id) : null;
  if (prop && prop.listing_lat != null && prop.listing_lng != null) {
    return res.redirect(streetViewPanoUrl(prop.listing_lat, prop.listing_lng));
  }
  const address = String((prop && (prop.address || prop.title)) || (typeof req.query.q === 'string' ? req.query.q : '')).trim().slice(0, 300);
  if (!address) return res.redirect(`${BASE}/properties`);
  const hit = await house.geocodeAddress(address);
  if (hit) {
    if (prop) house.saveCoordinates(prop.id, hit.lat, hit.lng);
    return res.redirect(streetViewPanoUrl(hit.lat, hit.lng));
  }
  const query = /\bireland\b/i.test(address) ? address : `${address}, Ireland`;
  res.redirect(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`);
});
router.get(`${BASE}/properties`, (req, res) => show(res, 'properties', model('properties', req.query)));
router.get(`${BASE}/filter`, (req, res) => {
  visual.collectPending();
  const data = model('visual');
  const queries = visual.listQueries();
  const filtered = visual.filterAndRank(data.properties, req.query, { basePath: `${BASE}/filter`, queries });
  const visualStats = visual.summaryStats();
  const refs = visual.listRefs();
  const valuationsById = valuation.getMany(filtered.results.filter(r => r.property.has_valuation).map(r => r.property));
  const propertyTypes = [...new Set(data.properties.map(p => p.listing_property_type).filter(Boolean))].sort();
  show(res, 'visual', {
    ...data,
    valuationsById,
    visualStats,
    visualFilters: filtered.filters,
    visualResults: filtered.results,
    hiddenUnanalysed: filtered.hiddenUnanalysed,
    activeChips: filtered.activeChips,
    hasVisualFilter: filtered.hasVisualFilter,
    showUnanalysedHref: filtered.showUnanalysedHref,
    visualPresets: visual.PRESETS,
    visualCategories: visual.CATEGORIES,
    visualScenes: visual.QUERY_SCENES,
    visualValueLabels: visual.VALUE_LABELS,
    visualBerOrder: visual.BER_ORDER,
    visualRefs: refs,
    visualQueries: queries,
    visualPropertyTypes: propertyTypes,
    formatPhotoRef: visual.formatPhotoRef,
    buildFilterUrl: visual.buildFilterUrl,
    filterReturnTo: req.originalUrl && req.originalUrl.startsWith(`${BASE}/filter`) && !req.originalUrl.startsWith('//')
      ? req.originalUrl
      : `${BASE}/filter`,
    queryEstimate: visual.estimateQueryScope('all_photos', 'active'),
  });
});
router.get(`${BASE}/properties/new`, (req, res) => show(res, 'property-editor', { ...model('property-editor'), record: {} }));
function showProperty(req, res, locals = {}) {
  tracker.collectPendingJobs();
  visual.collectPending();
  const data = model('property');
  const property = data.propertiesById.get(req.params.id);
  if (!property) return res.status(404).send('Property not found');
  const listingAnalysis = listing.get(property);
  const tracking = tracker.getForProperty(property.id);
  show(res, 'property', {
    ...data,
    property,
    listingAnalysis,
    tracking,
    visualProfile: visual.getForProperty(property.id),
    visualCategories: visual.CATEGORIES,
    visualValueLabels: visual.VALUE_LABELS,
    formatPhotoRef: visual.formatPhotoRef,
    valuation: valuation.get(property, undefined, { listing: listingAnalysis }),
    manualComps: valuation.listComparables(property),
    counties,
    ...locals,
  });
}
router.get(`${BASE}/properties/:id`, (req, res) => showProperty(req, res));
router.get(`${BASE}/properties/:id/edit`, (req, res) => {
  const data = model('property-editor');
  const record = data.propertiesById.get(req.params.id);
  if (!record) return res.status(404).send('Property not found');
  show(res, 'property-editor', { ...data, record });
});
router.get(`${BASE}/history`, (req, res) => {
  const data = model('history');
  const allPrices = req.query.allPrices === '1';
  const explicitPrice = allPrices || Object.hasOwn(req.query, 'minPrice') || Object.hasOwn(req.query, 'maxPrice');
  const defaultMaxPrice = valuation.defaultHistoryMaxPrice(data.properties);
  const minPrice = allPrices ? null : parseFilterInt(req.query.minPrice);
  const maxPrice = explicitPrice ? (allPrices ? null : parseFilterInt(req.query.maxPrice)) : defaultMaxPrice;
  const usingDefaultPriceCap = !explicitPrice && maxPrice != null;
  show(res, 'history', {
    ...data,
    counties,
    defaultMaxPrice,
    usingDefaultPriceCap,
    allPrices,
    historyData: valuation.areaHistory({
      county: req.query.county,
      locality: req.query.locality,
      propertyType: req.query.type,
      beds: req.query.beds,
      minPrice,
      maxPrice,
    }),
  });
});
router.post(`${BASE}/history/refresh`, requireSameOrigin, writeLimiter, async (req, res) => {
  const county = String(req.body.county || '').trim();
  const locality = String(req.body.locality || '').trim();
  try {
    const r = await valuation.refreshAreaHistory({ county, locality });
    flash(req, `Loaded ${r.saved} recent Daft sold records for ${locality ? `${locality}, ` : ''}${county}.`);
  } catch (err) {
    flash(req, err.message, 'bad');
  }
  const qs = new URLSearchParams();
  if (county) qs.set('county', county);
  if (locality) qs.set('locality', locality);
  res.redirect(`${BASE}/history${qs.toString() ? `?${qs}` : ''}`);
});
router.get(`${BASE}/viewings-offers`, (req, res) => show(res, 'viewings'));
router.get(`${BASE}/purchase`, (req, res) => show(res, 'purchase'));
router.get(`${BASE}/mail`, (req, res) => show(res, 'mail', { ...model('mail'), fromTurn: req.query.from === 'turn' }));
router.get(`${BASE}/entry/new`, (req, res) => {
  const data = model('entry-editor');
  const { kind, property_id, title } = req.query;
  const from = typeof req.query.from === 'string' ? req.query.from : '';
  show(res, 'entry-editor', {
    ...data, from,
    record: {
      kind: typeof kind === 'string' && Object.hasOwn(data.kinds, kind) ? kind : 'note',
      property_id: data.propertiesById.has(property_id) ? property_id : null,
      title: typeof title === 'string' ? title.slice(0, 200) : '',
    },
    cancel: returnPath({ from, property_id: data.propertiesById.has(property_id) ? property_id : null }),
  });
});
router.get(`${BASE}/entry/:id`, (req, res) => {
  const data = model('entry-editor');
  const current = data.events.find(e => e.id === req.params.id);
  const record = current || data.archived.find(e => e.id === req.params.id);
  if (!record) return res.status(404).send('Entry not found');
  const from = typeof req.query.from === 'string' ? req.query.from : '';
  show(res, 'entry-editor', { ...data, record, from, cancel: returnPath({ from, property_id: record.property_id }) });
});

function post(path, handler, failed) {
  router.post(`${BASE}${path}`, requireSameOrigin, writeLimiter, async (req, res) => {
    try { await handler(req, res); }
    catch (err) { failed(req, res, err.message); }
  });
}

const propertyFailure = (req, res, message) => {
  res.locals.flash = { text: message, level: 'bad' };
  show(res.status(400), 'property-editor', { ...model('property-editor'), record: { ...req.body, id: req.params.id } });
};
function saveProperty(req, res) {
  const property = house.saveProperty(req.body, req.params.id);
  flash(req, req.params.id ? 'Property updated.' : 'Property added.');
  res.redirect(propertyUrl(property.id));
}
post('/properties', saveProperty, propertyFailure);
post('/properties/commutes', async (req, res) => {
  const missing = house.dashboard().properties.filter(p => !p.commute && (p.address || p.title)).slice(0, 15);
  let done = 0;
  let failed = 0;
  for (const p of missing) {
    try {
      await commute.calculateForProperty(p);
      done += 1;
    } catch {
      failed += 1;
    }
    // Polite spacing for public Nominatim / OSRM endpoints.
    if (missing.length > 1) await new Promise(r => setTimeout(r, 350));
  }
  if (done) {
    flash(req, `Calculated Beacon Hospital commute for ${done} ${done === 1 ? 'property' : 'properties'}${failed ? ` (${failed} could not be located)` : ''}.`);
  } else if (failed) {
    flash(req, 'Could not locate those addresses for commute calculation.', 'bad');
  } else {
    flash(req, 'All properties already have commute estimates.');
  }
  res.redirect(`${BASE}/properties`);
}, (req, res, message) => {
  flash(req, message, 'bad');
  res.redirect(`${BASE}/properties`);
});
function propertyPost(path, { anchor, errorKey, extraError }, action) {
  post(`/properties/:id/${path}`, async (req, res) => {
    const property = house.getProperty(req.params.id);
    if (!property) return res.status(404).send('Property not found');
    const message = await action(property, req);
    if (message) flash(req, message);
    res.redirect(`${propertyUrl(property.id)}#${anchor}`);
  }, (req, res, message) => {
    showProperty(req, res.status(400), { [errorKey]: message, ...(extraError ? extraError(req) : {}) });
  });
}

propertyPost('commute', { anchor: 'commute', errorKey: 'commuteError' }, async property => {
  await commute.calculateForProperty(property);
  tracker.syncAssessmentFlags(property.id);
  return `Commute to ${commute.WORKPLACE.name} updated.`;
});
post('/properties/broadband', async (req, res) => {
  const missing = house.dashboard().properties
    .filter(p => p.broadband?.status !== 'ok' && (p.eircode || p.address || p.title))
    .slice(0, 12);
  let done = 0;
  let needsChoice = 0;
  let failed = 0;
  for (const p of missing) {
    try {
      const r = await broadband.checkForProperty(p);
      if (r.status === 'needs_eircode') needsChoice += 1;
      else done += 1;
    } catch {
      failed += 1;
    }
    if (missing.length > 1) await new Promise(r => setTimeout(r, 400));
  }
  if (done) {
    const extra = [
      needsChoice ? `${needsChoice} need Eircode selection` : '',
      failed ? `${failed} could not be checked` : '',
    ].filter(Boolean).join(', ');
    flash(req, `Checked broadband availability for ${done} ${done === 1 ? 'property' : 'properties'}${extra ? ` (${extra})` : ''}.`);
  } else if (needsChoice) {
    flash(req, `${needsChoice} ${needsChoice === 1 ? 'property matched' : 'properties matched'} multiple Eircodes — open each property to pick the exact address.`);
  } else if (failed) {
    flash(req, 'Could not resolve Eircodes or broadband availability for those properties.', 'bad');
  } else {
    flash(req, 'All properties already have broadband availability checked.');
  }
  res.redirect(`${BASE}/properties`);
}, (req, res, message) => {
  flash(req, message, 'bad');
  res.redirect(`${BASE}/properties`);
});
propertyPost('broadband', { anchor: 'broadband', errorKey: 'broadbandError' }, async (property, req) => {
  const result = await broadband.checkForProperty(property, { eircode: req.body.eircode });
  tracker.syncAssessmentFlags(property.id);
  return result.status === 'needs_eircode'
    ? 'Multiple addresses matched on Eircode Finder — choose the exact one below.'
    : `Broadband checked for ${result.eircode}: ${result.tier_label}.`;
});
post('/properties/:id', saveProperty, propertyFailure);

propertyPost('valuation', { anchor: 'sold-price-estimate', errorKey: 'valuationError' }, async (property, req) => {
  const analysis = listing.get(property);
  const result = await valuation.refresh(property, { county: req.body.county, locality: req.body.locality, listing: analysis });
  tracker.syncAssessmentFlags(property.id);
  if (['unavailable', 'needs_location'].includes(result.status)) throw new Error(result.reason);
  return 'Comparable sales refreshed.';
});
propertyPost('comparables', {
  anchor: 'sold-price-estimate',
  errorKey: 'valuationError',
  extraError: req => ({ comparableForm: req.body }),
}, (property, req) => {
  valuation.addComparable(property, req.body);
  return 'Daft sale added.';
});
propertyPost('comparables/:compId/remove', { anchor: 'sold-price-estimate', errorKey: 'valuationError' }, (property, req) => {
  valuation.removeComparable(property, req.params.compId);
  return 'Daft sale removed.';
});

post('/filter/analyze-all', (req, res) => {
  const includeRemoved = req.body.includeRemoved === '1';
  const force = req.body.force === '1';
  const queued = visual.queueAllMissing({ includeRemoved, force });
  visual.advanceQueue();
  flash(req, queued
    ? `Queued ${queued} ${queued === 1 ? 'property' : 'properties'} for deep photo analysis. Results appear automatically as your home worker finishes each gallery.`
    : 'All eligible properties are already analysed and up to date.');
  res.redirect(`${BASE}/filter`);
}, (req, res, message) => {
  flash(req, message, 'bad');
  res.redirect(`${BASE}/filter`);
});

post('/filter/pause', (req, res) => {
  const paused = req.body.paused === '1';
  visual.setPaused(paused);
  if (!paused) visual.advanceQueue();
  flash(req, paused ? 'Background photo analysis paused.' : 'Background photo analysis resumed.');
  res.redirect(`${BASE}/filter`);
}, (req, res, message) => {
  flash(req, message, 'bad');
  res.redirect(`${BASE}/filter`);
});

router.post(`${BASE}/filter/refs`, requireSameOrigin, writeLimiter, (req, res, next) => {
  refUpload.single('photo')(req, res, err => {
    if (!err) return next();
    flash(req, err.code === 'LIMIT_FILE_SIZE' ? 'Reference photo must be under 5 MB.' : 'Choose a valid JPEG, PNG or WebP image.', 'bad');
    res.redirect(`${BASE}/filter#taste-studio`);
  });
}, async (req, res) => {
  try {
    if (!req.file?.buffer) throw new Error('Choose a reference photo to upload.');
    await visual.addRef({
      category: String(req.body.category || ''),
      stance: String(req.body.stance || ''),
      label: String(req.body.label || ''),
      buffer: req.file.buffer,
    });
    flash(req, 'Reference photo saved. Add or remove any more examples, then click “Score properties with these references” when ready.');
  } catch (err) {
    flash(req, err.message, 'bad');
  }
  res.redirect(`${BASE}/filter#taste-studio`);
});

post('/filter/refs/from-property', async (req, res) => {
  const propId = String(req.body.property_id || '');
  const prop = house.getProperty(propId);
  if (!prop) throw new Error('Property not found.');
  await visual.addRefFromProperty(prop.id, req.body.photo_no, {
    category: String(req.body.category || ''),
    stance: String(req.body.stance || ''),
    label: String(req.body.label || ''),
  });
  flash(req, `Pinned photo ${req.body.photo_no} as a taste reference. Add or remove any more examples, then click “Score properties with these references” when ready.`);
  res.redirect(`${propertyUrl(prop.id)}#visual-analysis`);
}, (req, res, message) => {
  const propId = typeof req.body?.property_id === 'string' && house.getProperty(req.body.property_id) ? req.body.property_id : '';
  flash(req, message, 'bad');
  res.redirect(propId ? `${propertyUrl(propId)}#visual-analysis` : `${BASE}/filter#taste-studio`);
});

post('/filter/refs/:refId/delete', (req, res) => {
  if (!visual.deleteRef(req.params.refId)) throw new Error('Reference photo not found.');
  flash(req, 'Reference photo removed. Click “Score properties with these references” (or “Clear taste scores”) when ready.');
  res.redirect(`${BASE}/filter#taste-studio`);
}, (req, res, message) => {
  flash(req, message, 'bad');
  res.redirect(`${BASE}/filter#taste-studio`);
});

post('/filter/refs/apply', (_req, res) => {
  const r = visual.applyRefs();
  flash(_req, r.cleared
    ? 'Cleared taste scores across saved properties.'
    : r.queued
      ? `Queued ${r.queued} ${r.queued === 1 ? 'property' : 'properties'} for taste scoring against your saved references.`
      : 'All properties are already scored against your current references.');
  res.redirect(`${BASE}/filter#taste-studio`);
}, (req, res, message) => {
  flash(req, message, 'bad');
  res.redirect(`${BASE}/filter#taste-studio`);
});

post('/filter/queries', (req, res) => {
  const q = visual.createQuery({
    label: req.body.label,
    question: req.body.question,
    scene: req.body.scene,
    scope: req.body.scope,
  });
  flash(req, `Added “${q.label}” — queued ${q.seeded} ${q.seeded === 1 ? 'property' : 'properties'} for screening.`);
  res.redirect(`${BASE}/filter#custom-queries`);
}, (req, res, message) => {
  flash(req, message, 'bad');
  res.redirect(`${BASE}/filter#custom-queries`);
});

post('/filter/queries/:queryId/delete', (req, res) => {
  if (!visual.deleteQuery(req.params.queryId)) throw new Error('Saved photo question not found.');
  flash(req, 'Saved photo question deleted.');
  res.redirect(`${BASE}/filter#custom-queries`);
}, (req, res, message) => {
  flash(req, message, 'bad');
  res.redirect(`${BASE}/filter#custom-queries`);
});

post('/properties/:id/visual', (req, res) => {
  const property = house.getProperty(req.params.id);
  if (!property) return res.status(404).send('Property not found');
  const force = req.body.force !== '0';
  const r = visual.queueProperty(property.id, { interactive: true, force });
  flash(req, r.status === 'no_photos'
    ? 'No saved Daft gallery photos are available for this property yet.'
    : 'Queued deep photo analysis on your home worker — results appear automatically.');
  const ret = typeof req.body.return_to === 'string' && req.body.return_to.startsWith(`${BASE}/filter`) && !req.body.return_to.startsWith('//')
    ? req.body.return_to
    : `${propertyUrl(property.id)}#visual-analysis`;
  res.redirect(ret);
}, (req, res, message) => {
  const ret = typeof req.body?.return_to === 'string' && req.body.return_to.startsWith(`${BASE}/filter`) && !req.body.return_to.startsWith('//')
    ? req.body.return_to
    : (house.getProperty(req.params.id) ? `${propertyUrl(req.params.id)}#visual-analysis` : `${BASE}/filter`);
  flash(req, message, 'bad');
  res.redirect(ret);
});

propertyPost('inspect', { anchor: 'listing-analysis', errorKey: 'listingError' }, async (property, req) => {
  const wantPhotos = req.body.photos !== '0';
  const result = await listing.inspect(property, { analyzePhotos: wantPhotos });
  if (result.photo_status === 'waiting') {
    return wantPhotos
      ? 'Queued Daft listing & photo inspection on your home worker — this page updates automatically.'
      : 'Queued Daft listing keyword check on your home worker — this page updates automatically.';
  }
  return 'Listing details and keywords updated.';
});

propertyPost('track-check', { anchor: 'tracking', errorKey: 'trackingError' }, async property => {
  const r = await tracker.checkListingNow(property.id, { background: false });
  if (r.queued) return 'Queued live Daft check on your home worker — this section updates automatically.';
  if (r.tracking?.listing_state === 'removed') return 'Listing has been removed from Daft.ie — weekly sold-property search is now active.';
  if (r.tracking?.listing_state === 'sale_agreed') return 'Daft listing checked: currently marked Sale Agreed.';
  return 'Daft listing checked and up to date.';
});

propertyPost('sold-search', { anchor: 'tracking', errorKey: 'trackingError' }, async property => {
  const r = await tracker.runSoldSearchForProperty(property.id, { background: false });
  if (r.found) return `Sold record found: ${cost(r.match.sold)} on ${entryDate(r.match.day)}.`;
  if (r.error) throw new Error(r.error);
  return 'Not on Daft Sold or the Property Price Register yet — will check again next week.';
});

propertyPost('assess-retry', { anchor: 'tracking', errorKey: 'trackingError' }, property => {
  tracker.retryAssessment(property.id);
  return 'Queued missing assessments — the Hub will process them automatically.';
});

propertyPost('track-pause', { anchor: 'tracking', errorKey: 'trackingError' }, (property, req) => {
  const paused = req.body.paused === '1';
  tracker.setTrackingPaused(property.id, paused);
  return paused ? 'Automated tracking paused for this property.' : 'Automated tracking resumed for this property.';
});

router.post(`${BASE}/properties/:id/photos`, requireSameOrigin, writeLimiter, (req, res, next) => {
  photoUpload.array('photos', 12)(req, res, err => {
    if (!err) return next();
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Each photo must be under 2.4 MB.' : 'Choose up to 12 JPEG, PNG or WebP photos.';
    showProperty(req, res.status(400), { listingError: msg });
  });
}, (req, res) => {
  const property = house.getProperty(req.params.id);
  if (!property) return res.status(404).send('Property not found');
  try {
    listing.analyzeUploadedPhotos(property, req.files);
    flash(req, 'Photo heating & condition analysis queued — this page updates automatically.');
    res.redirect(`${propertyUrl(property.id)}#listing-analysis`);
  } catch (err) {
    showProperty(req, res.status(400), { listingError: err.message });
  }
});

const entryFailure = (req, res, message) => {
  const data = model('entry-editor');
  const prior = data.events.find(e => e.id === req.params.id);
  res.locals.flash = { text: message, level: 'bad' };
  show(res.status(400), 'entry-editor', {
    ...data, record: { ...prior, ...req.body, id: req.params.id }, from: req.body.from, cancel: returnPath(req.body),
  });
};
function saveEntry(req, res) {
  const entry = house.saveEvent(req.body, req.params.id);
  flash(req, req.params.id ? 'Entry updated.' : 'Entry added.');
  const from = req.body.from || (entry.property_id ? 'property' : null);
  res.redirect(returnPath({ from, property_id: entry.property_id }));
}
post('/entry', saveEntry, entryFailure);
post('/entry/:id', saveEntry, entryFailure);

function mailPost(path, action, notice, { review = false } = {}) {
  post(`/mail${path}`, (req, res) => {
    action(req);
    flash(req, notice);
    if (review && req.query.from === 'turn') {
      return res.redirect(house.pendingReviewCount() ? `${mailFromTurn}#house-review` : '/crm/turn');
    }
    res.redirect(tabPath.mail);
  }, (req, res, message) => {
    flash(req, message, 'bad');
    res.redirect(review && req.query.from === 'turn' ? mailFromTurn : tabPath.mail);
  });
}
mailPost('/:id/accept', req => house.accept(req.params.id, {
  property_id: req.body.property_id, replace_id: req.body.replace_id,
}), 'Update added to your tracker.', { review: true });
mailPost('/:id/dismiss', req => {
  if (!house.dismiss(req.params.id)) throw new Error('This email update is no longer waiting for review.');
}, 'Update dismissed.', { review: true });
mailPost('/retry', () => house.retryMail(), 'Failed emails queued for another reading.');
mailPost('/scan', () => house.requestScan(), 'Gmail scan requested.');

module.exports = router;
