'use strict';

// Standalone House Hunting tool at douglas.mclellan.scot/house, behind the
// site admin's Google sign-in.

const express = require('express');
const multer = require('multer');
const { createRateLimiter, requireSameOrigin } = require('../lib/security');
const views = require('../lib/crm/views');
const house = require('../lib/crm/house');
const valuation = require('../lib/crm/house/valuation');
const listing = require('../lib/crm/house/listing');
const commute = require('../lib/crm/house/commute');
const broadband = require('../lib/crm/house/broadband');
const tracker = require('../lib/crm/house/tracker');
const { counties } = require('../lib/crm/house/sales-register');

const router = express.Router();
const writeLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 300, keyPrefix: 'house-write' });
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2_400_000, files: 12 } });

const BASE = '/house';
const tabs = [
  ['summary', BASE, 'Overview'],
  ['properties', `${BASE}/properties`, 'Properties'],
  ['history', `${BASE}/history`, 'Area history'],
  ['viewings', `${BASE}/viewings-offers`, 'Viewings & offers'],
  ['purchase', `${BASE}/purchase`, 'Purchase plan'],
  ['mail', `${BASE}/mail`, 'Mail review'],
];
const tabPath = Object.fromEntries(tabs.map(([key, href]) => [key, href]));
const currency = new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const dublinDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit' });
const dateLabel = new Intl.DateTimeFormat('en-IE', { timeZone: 'Europe/Dublin', day: 'numeric', month: 'short', year: 'numeric', weekday: 'short' });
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

function requireAuth(req, res, next) {
  if (req.portfolioUser === 'douglas' && req.session?.adminUser === 'douglas') return next();
  res.redirect('/admin/login');
}

function flash(req, text, level = 'ok') { req.session.crmFlash = { text, level }; }

function fmt(ts, style = 'short') {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const tz = { timeZone: 'Europe/Dublin' };
  const todayKey = new Date().toLocaleDateString('en-GB', tz);
  const key = d.toLocaleDateString('en-GB', tz);
  const time = d.toLocaleTimeString('en-GB', { ...tz, hour: '2-digit', minute: '2-digit' });
  if (style === 'time') return time;
  if (key === todayKey) return style === 'date' ? 'Today' : `Today ${time}`;
  const yesterday = new Date(Date.now() - 86400000).toLocaleDateString('en-GB', tz);
  if (key === yesterday) return style === 'date' ? 'Yesterday' : `Yesterday ${time}`;
  if (style === 'date') return d.toLocaleDateString('en-IE', { ...tz, weekday: 'short', day: 'numeric', month: 'short' });
  return `${d.toLocaleDateString('en-IE', { ...tz, weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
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
  const today = dublinDay.format(new Date());
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', hour: '2-digit', minute: '2-digit' }).format(new Date());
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
  const parseFilterInt = val => (typeof val === 'string' && /^\d+$/.test(val.trim()) ? Number(val.trim()) : null);
  const minPrice = parseFilterInt(filter.minPrice);
  const maxPrice = parseFilterInt(filter.maxPrice);
  const minBeds = parseFilterInt(filter.minBeds);
  const minBaths = parseFilterInt(filter.minBaths);
  const maxCommute = parseFilterInt(filter.maxCommute);
  const minBroadband = ['full_fibre', 'gigabit'].includes(filter.minBroadband) ? filter.minBroadband : '';
  const listingStatus = ['active', 'sale_agreed', 'removed', 'sold', 'price_changed', 'needs_attention'].includes(filter.listingStatus)
    ? filter.listingStatus
    : '';
  const matchesFilter = (p, skip = '') => {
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
    if (search && ![p.title, p.address, p.eircode, p.seller_agency].filter(Boolean).join(' ').toLowerCase().includes(search.toLowerCase())) return false;
    if (minPrice != null && (p.asking_price == null || p.asking_price < minPrice)) return false;
    if (maxPrice != null && (p.asking_price == null || p.asking_price > maxPrice)) return false;
    if (minBeds != null && (p.beds == null || p.beds < minBeds)) return false;
    if (skip !== 'baths' && minBaths != null && (p.baths == null || p.baths < minBaths)) return false;
    if (skip !== 'commute' && maxCommute != null) {
      const amEst = p.commute?.am_max ?? p.commute?.am_min;
      if (amEst == null || amEst > maxCommute) return false;
    }
    if (skip !== 'broadband' && minBroadband) {
      const bb = p.broadband?.status === 'ok' ? p.broadband : null;
      if (!bb) return false;
      if (minBroadband === 'full_fibre' && !bb.full_fibre) return false;
      if (minBroadband === 'gigabit' && !(bb.full_fibre && (bb.max_speed_mbps || 0) >= 1000)) return false;
    }
    return true;
  };
  const visibleProperties = data.properties.filter(p => matchesFilter(p));
  const hiddenNoBaths = minBaths != null ? data.properties.filter(p => p.baths == null && matchesFilter(p, 'baths')).length : 0;
  const hiddenNoCommute = maxCommute != null ? data.properties.filter(p => (p.commute?.am_max ?? p.commute?.am_min) == null && matchesFilter(p, 'commute')).length : 0;
  const hiddenNoBroadband = minBroadband ? data.properties.filter(p => p.broadband?.status !== 'ok' && matchesFilter(p, 'broadband')).length : 0;
  const missingCommuteCount = data.properties.filter(p => !p.commute && (p.address || p.title)).length;
  const missingBroadbandCount = data.properties.filter(p => p.broadband?.status !== 'ok' && (p.eircode || p.address || p.title)).length;
  const comparisonIds = [...new Set([filter.compare].flat().filter(id => propertiesById.has(id)))];
  const comparison = comparisonIds.map(id => propertiesById.get(id));
  const valuationsById = new Map();
  if (screen === 'properties') {
    for (const p of visibleProperties) {
      if (p.has_valuation) {
        try { valuationsById.set(p.id, valuation.get(p)); } catch {}
      }
    }
  }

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

router.use(BASE, requireAuth, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.locals.flash = req.session.crmFlash || null;
  delete req.session.crmFlash;
  res.locals.ago = views.ago;
  res.locals.fmt = fmt;
  res.locals.icon = require('../lib/crm/icons');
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
  const prop = id ? house.dashboard().properties.find(p => p.id === id) : null;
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
router.get(`${BASE}/properties/new`, (req, res) => show(res, 'property-editor', { ...model('property-editor'), record: {} }));
function showProperty(req, res, locals = {}) {
  tracker.collectPendingJobs();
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
    valuation: valuation.get(property, undefined, { listing: listingAnalysis }),
    manualComps: valuation.listComparables(property),
    counties,
    ...locals,
  });
}
router.get(`${BASE}/properties/:id/photo`, (req, res) => {
  const photo = listing.getPropertyPhoto(req.params.id);
  if (!photo || !photo.data) return res.status(404).send('Photo not found');
  const etag = `"house-photo-${photo.property_id}-${photo.updated_at}"`;
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.set('Content-Type', photo.mime || 'image/jpeg');
  res.set('Cache-Control', 'private, max-age=86400');
  res.set('ETag', etag);
  res.send(photo.data);
});
router.get(`${BASE}/properties/:id`, (req, res) => showProperty(req, res));
router.get(`${BASE}/properties/:id/edit`, (req, res) => {
  const data = model('property-editor');
  const record = data.propertiesById.get(req.params.id);
  if (!record) return res.status(404).send('Property not found');
  show(res, 'property-editor', { ...data, record });
});
router.get(`${BASE}/history`, (req, res) => {
  const data = model('history');
  const parsePrice = val => (typeof val === 'string' && /^\d+$/.test(val.trim()) ? Number(val.trim()) : null);
  const allPrices = req.query.allPrices === '1';
  const explicitPrice = allPrices || Object.hasOwn(req.query, 'minPrice') || Object.hasOwn(req.query, 'maxPrice');
  const defaultMaxPrice = valuation.defaultHistoryMaxPrice(data.properties);
  const minPrice = allPrices ? null : parsePrice(req.query.minPrice);
  const maxPrice = explicitPrice ? (allPrices ? null : parsePrice(req.query.maxPrice)) : defaultMaxPrice;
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
router.get(`${BASE}/mail`, (req, res) => show(res, 'mail'));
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
post('/properties/:id/commute', async (req, res) => {
  const property = house.dashboard().properties.find(p => p.id === req.params.id);
  if (!property) return res.status(404).send('Property not found');
  await commute.calculateForProperty(property);
  tracker.syncAssessmentFlags(property.id);
  flash(req, `Commute to ${commute.WORKPLACE.name} updated.`);
  res.redirect(`${propertyUrl(property.id)}#commute`);
}, (req, res, message) => {
  showProperty(req, res.status(400), { commuteError: message });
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
post('/properties/:id/broadband', async (req, res) => {
  const property = house.dashboard().properties.find(p => p.id === req.params.id);
  if (!property) return res.status(404).send('Property not found');
  const result = await broadband.checkForProperty(property, { eircode: req.body.eircode });
  tracker.syncAssessmentFlags(property.id);
  if (result.status === 'needs_eircode') {
    flash(req, 'Multiple addresses matched on Eircode Finder — choose the exact one below.');
  } else {
    flash(req, `Broadband checked for ${result.eircode}: ${result.tier_label}.`);
  }
  res.redirect(`${propertyUrl(property.id)}#broadband`);
}, (req, res, message) => {
  showProperty(req, res.status(400), { broadbandError: message });
});
post('/properties/:id', saveProperty, propertyFailure);

function comparablePost(path, action) {
  post(`/properties/:id/${path}`, async (req, res) => {
    const property = house.dashboard().properties.find(p => p.id === req.params.id);
    if (!property) return res.status(404).send('Property not found');
    const message = await action(property, req);
    if (message) flash(req, message);
    res.redirect(`${propertyUrl(property.id)}#sold-price-estimate`);
  }, (req, res, message) => {
    showProperty(req, res.status(400), {
      valuationError: message,
      ...(path === 'comparables' ? { comparableForm: req.body } : {}),
    });
  });
}

comparablePost('valuation', async (property, req) => {
  const analysis = listing.get(property);
  const result = await valuation.refresh(property, { county: req.body.county, locality: req.body.locality, listing: analysis });
  tracker.syncAssessmentFlags(property.id);
  if (['unavailable', 'needs_location'].includes(result.status)) throw new Error(result.reason);
  return 'Comparable sales refreshed.';
});
comparablePost('comparables', (property, req) => {
  valuation.addComparable(property, req.body);
  return 'Daft sale added.';
});
comparablePost('comparables/:compId/remove', (property, req) => {
  valuation.removeComparable(property, req.params.compId);
  return 'Daft sale removed.';
});

post('/properties/:id/inspect', async (req, res) => {
  const property = house.dashboard().properties.find(p => p.id === req.params.id);
  if (!property) return res.status(404).send('Property not found');
  const wantPhotos = req.body.photos !== '0';
  const result = await listing.inspect(property, { analyzePhotos: wantPhotos });
  if (result.photo_status === 'waiting') {
    flash(req, wantPhotos
      ? 'Queued Daft listing & photo inspection on your home worker — this page updates automatically.'
      : 'Queued Daft listing keyword check on your home worker — this page updates automatically.');
  } else {
    flash(req, 'Listing details and keywords updated.');
  }
  res.redirect(`${propertyUrl(property.id)}#listing-analysis`);
}, (req, res, message) => {
  showProperty(req, res.status(400), { listingError: message });
});

post('/properties/:id/track-check', async (req, res) => {
  const property = house.dashboard().properties.find(p => p.id === req.params.id);
  if (!property) return res.status(404).send('Property not found');
  const r = await tracker.checkListingNow(property.id, { background: false });
  if (r.queued) {
    flash(req, 'Queued live Daft check on your home worker — this section updates automatically.');
  } else if (r.tracking?.listing_state === 'removed') {
    flash(req, 'Listing has been removed from Daft.ie — weekly sold-property search is now active.');
  } else if (r.tracking?.listing_state === 'sale_agreed') {
    flash(req, 'Daft listing checked: currently marked Sale Agreed.');
  } else {
    flash(req, 'Daft listing checked and up to date.');
  }
  res.redirect(`${propertyUrl(property.id)}#tracking`);
}, (req, res, message) => {
  showProperty(req, res.status(400), { trackingError: message });
});

post('/properties/:id/sold-search', async (req, res) => {
  const property = house.dashboard().properties.find(p => p.id === req.params.id);
  if (!property) return res.status(404).send('Property not found');
  const r = await tracker.runSoldSearchForProperty(property.id, { background: false });
  if (r.found) {
    flash(req, `Sold record found: ${cost(r.match.sold)} on ${entryDate(r.match.day)}.`);
  } else if (r.error) {
    throw new Error(r.error);
  } else {
    flash(req, 'Not on Daft Sold or the Property Price Register yet — will check again next week.');
  }
  res.redirect(`${propertyUrl(property.id)}#tracking`);
}, (req, res, message) => {
  showProperty(req, res.status(400), { trackingError: message });
});

post('/properties/:id/assess-retry', (req, res) => {
  const property = house.dashboard().properties.find(p => p.id === req.params.id);
  if (!property) return res.status(404).send('Property not found');
  tracker.retryAssessment(property.id);
  flash(req, 'Queued missing assessments — the Hub will process them automatically.');
  res.redirect(`${propertyUrl(property.id)}#tracking`);
}, (req, res, message) => {
  showProperty(req, res.status(400), { trackingError: message });
});

post('/properties/:id/track-pause', (req, res) => {
  const property = house.dashboard().properties.find(p => p.id === req.params.id);
  if (!property) return res.status(404).send('Property not found');
  const paused = req.body.paused === '1';
  tracker.setTrackingPaused(property.id, paused);
  flash(req, paused ? 'Automated tracking paused for this property.' : 'Automated tracking resumed for this property.');
  res.redirect(`${propertyUrl(property.id)}#tracking`);
}, (req, res, message) => {
  showProperty(req, res.status(400), { trackingError: message });
});

router.post(`${BASE}/properties/:id/photos`, requireSameOrigin, writeLimiter, (req, res, next) => {
  photoUpload.array('photos', 12)(req, res, err => {
    if (!err) return next();
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Each photo must be under 2.4 MB.' : 'Choose up to 12 JPEG, PNG or WebP photos.';
    showProperty(req, res.status(400), { listingError: msg });
  });
}, (req, res) => {
  const property = house.dashboard().properties.find(p => p.id === req.params.id);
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

function mailPost(path, action, notice) {
  post(`/mail${path}`, (req, res) => {
    action(req);
    flash(req, notice);
    res.redirect(tabPath.mail);
  }, (req, res, message) => {
    flash(req, message, 'bad');
    res.redirect(tabPath.mail);
  });
}
mailPost('/:id/accept', req => house.accept(req.params.id, {
  property_id: req.body.property_id, replace_id: req.body.replace_id,
}), 'Update added to your tracker.');
mailPost('/:id/dismiss', req => house.dismiss(req.params.id), 'Update dismissed.');
mailPost('/retry', () => house.retryMail(), 'Failed emails queued for another reading.');
mailPost('/scan', () => house.requestScan(), 'Gmail scan requested.');

module.exports = router;
