'use strict';

// Automated property assessment (Daft listing & photos, Beacon commute,
// Eircode & broadband, sold price estimate), daily Daft listing change &
// removal tracking, and weekly sold-property lookup (PPR + Daft Sold).

const { createHash } = require('node:crypto');
const { crm, now } = require('../db');
const { uuid } = require('../../id');
const daft = require('./daft');
const listing = require('./listing');
const commute = require('./commute');
const broadband = require('./broadband');
const valuation = require('./valuation');
const register = require('./sales-register');

const DAY = 86400;
const DAILY_CHECK_INTERVAL = DAY;
const CHECK_FAILURE_RETRY = 2 * 3600;
const SOLD_CHECK_INTERVAL = 7 * DAY;
const SOLD_WATCH_MAX_AGE = 540 * DAY;
const SOLD_FAILURE_RETRY = 6 * 3600;
const ASSESS_RETRY_DELAY = 6 * 3600;
const ASSESS_MAX_ATTEMPTS = 3;
const WORKER_JOB_TIMEOUT = 30 * 60;
const RECENT_NEW_WINDOW = DAY;
const DAFT_FOR_SALE_RE = /^https:\/\/(?:www\.)?daft\.ie\/for-sale\//i;
const EIRCODE_RE = /\b(?:D6W|[A-Z]\d{2})\s?[A-Z0-9]{4}\b/i;

const EUR_FMT = new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const eur = n => EUR_FMT.format(n);
const isoDay = ts => new Date(ts * 1000).toISOString().slice(0, 10);

function parseJson(value, fallback = null) {
  if (!value) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value) ?? fallback; } catch { return fallback; }
}

function hashDescription(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!clean) return '';
  return createHash('sha256').update(clean).digest('hex').slice(0, 16);
}

function hasDaftUrl(property) {
  return Boolean(property?.url && DAFT_FOR_SALE_RE.test(property.url));
}

function buildSnapshot(property, listingData = null, listingState = 'active') {
  const src = listingData || {};
  return {
    asking_price: src.asking_price ?? property?.asking_price ?? null,
    price_text: String(src.price_text || '').trim(),
    daft_state: String(src.daft_state || (listingState === 'sale_agreed' ? 'SALE_AGREED' : 'PUBLISHED')).trim().toUpperCase(),
    selling_type: String(src.selling_type || '').trim(),
    beds: src.beds ?? property?.beds ?? null,
    baths: src.baths ?? property?.baths ?? null,
    area: src.area ?? property?.area ?? null,
    ber: String(src.ber || '').trim().toUpperCase(),
    seller_agency: String(src.seller_agency || property?.seller_agency || '').trim(),
    gallery_hash: src.images?.length ? createHash('sha256').update(JSON.stringify(src.images.map(img => img.url))).digest('hex') : '',
    photo_count: src.photo_count ?? (Array.isArray(src.images) ? src.images.length : null),
    description_hash: src.description ? hashDescription(src.description) : '',
    last_update_date: String(src.last_update_date || '').trim(),
  };
}

function diffSnapshots(prev, next, { prevState = 'active', nextState = 'active' } = {}) {
  const changes = [];
  if (!prev || !next) return changes;

  if (prevState === 'removed' && (nextState === 'active' || nextState === 'sale_agreed')) {
    changes.push({
      kind: 'relisted',
      field: 'listing_state',
      old_value: prevState,
      new_value: nextState,
      summary: nextState === 'sale_agreed'
        ? 'Listing reappeared on Daft.ie (marked Sale Agreed).'
        : 'Listing reappeared on Daft.ie.',
      addEvent: true,
      eventStatus: 'received',
    });
  } else if (prevState !== nextState && (nextState === 'sale_agreed' || prevState === 'sale_agreed')) {
    changes.push({
      kind: 'status_change',
      field: 'listing_state',
      old_value: prevState,
      new_value: nextState,
      summary: nextState === 'sale_agreed'
        ? 'Listing marked Sale Agreed on Daft.ie.'
        : 'Listing is back on the market (no longer Sale Agreed on Daft.ie).',
      addEvent: true,
      eventStatus: nextState === 'sale_agreed' ? 'pending' : 'received',
    });
  }

  if (prev.asking_price != null && next.asking_price != null && prev.asking_price !== next.asking_price) {
    const delta = next.asking_price - prev.asking_price;
    const pct = Math.round((Math.abs(delta) / prev.asking_price) * 1000) / 10;
    const verb = delta < 0 ? 'dropped' : 'rose';
    changes.push({
      kind: 'price_change',
      field: 'asking_price',
      old_value: String(prev.asking_price),
      new_value: String(next.asking_price),
      summary: `Asking price ${verb} ${eur(Math.abs(delta))} (${pct}%) — ${eur(prev.asking_price)} → ${eur(next.asking_price)}.`,
      addEvent: true,
      eventStatus: 'received',
      eventAmount: next.asking_price,
    });
  } else if (prev.asking_price == null && next.asking_price != null) {
    changes.push({
      kind: 'price_change',
      field: 'asking_price',
      old_value: prev.price_text || 'Unlisted',
      new_value: String(next.asking_price),
      summary: `Asking price published: ${eur(next.asking_price)}.`,
      addEvent: true,
      eventStatus: 'received',
      eventAmount: next.asking_price,
    });
  }

  if (prev.selling_type && next.selling_type && prev.selling_type.toLowerCase() !== next.selling_type.toLowerCase()) {
    changes.push({
      kind: 'details_change',
      field: 'selling_type',
      old_value: prev.selling_type,
      new_value: next.selling_type,
      summary: `Selling method changed: ${prev.selling_type} → ${next.selling_type}.`,
    });
  }

  if (prev.ber && next.ber && prev.ber !== next.ber) {
    changes.push({
      kind: 'details_change',
      field: 'ber',
      old_value: prev.ber,
      new_value: next.ber,
      summary: `BER updated: ${prev.ber} → ${next.ber}.`,
    });
  }

  if (prev.beds != null && next.beds != null && prev.beds !== next.beds) {
    changes.push({
      kind: 'details_change',
      field: 'beds',
      old_value: String(prev.beds),
      new_value: String(next.beds),
      summary: `Bedrooms changed: ${prev.beds} → ${next.beds}.`,
    });
  }

  if (prev.baths != null && next.baths != null && prev.baths !== next.baths) {
    changes.push({
      kind: 'details_change',
      field: 'baths',
      old_value: String(prev.baths),
      new_value: String(next.baths),
      summary: `Bathrooms changed: ${prev.baths} → ${next.baths}.`,
    });
  }

  if (prev.area != null && next.area != null && Math.abs(prev.area - next.area) >= 1) {
    changes.push({
      kind: 'details_change',
      field: 'area',
      old_value: String(prev.area),
      new_value: String(next.area),
      summary: `Floor area updated: ${prev.area} m² → ${next.area} m².`,
    });
  }

  if (prev.seller_agency && next.seller_agency &&
      daft.normalizeAgencyKey(prev.seller_agency) !== daft.normalizeAgencyKey(next.seller_agency)) {
    changes.push({
      kind: 'details_change',
      field: 'seller_agency',
      old_value: prev.seller_agency,
      new_value: next.seller_agency,
      summary: `Selling agent changed: ${prev.seller_agency} → ${next.seller_agency}.`,
      addEvent: true,
      eventStatus: 'received',
    });
  }

  if ((prev.gallery_hash && next.gallery_hash && prev.gallery_hash !== next.gallery_hash)
      || (prev.photo_count != null && next.photo_count != null && prev.photo_count !== next.photo_count)) {
    changes.push({
      kind: 'details_change',
      field: 'photos',
      old_value: String(prev.photo_count),
      new_value: String(next.photo_count),
      summary: prev.photo_count === next.photo_count ? 'Listing gallery changed.' : `Listing photos updated: ${prev.photo_count} → ${next.photo_count} photos.`,
    });
  }

  if (prev.description_hash && next.description_hash && prev.description_hash !== next.description_hash) {
    changes.push({
      kind: 'details_change',
      field: 'description',
      old_value: prev.description_hash,
      new_value: next.description_hash,
      summary: 'Listing description text was updated on Daft.ie.',
    });
  }

  return changes;
}

function recordChange(propertyId, change, { source = 'daft_daily', t = now() } = {}) {
  const db = crm();
  const id = uuid();
  db.prepare(`INSERT INTO house_listing_changes
    (id, property_id, detected_at, kind, field, old_value, new_value, summary, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, propertyId, t, change.kind, change.field || '', String(change.old_value || ''), String(change.new_value || ''), change.summary, source);

  if (change.addEvent) {
    const dayKey = isoDay(t);
    const dedupe = createHash('sha256')
      .update(JSON.stringify(['tracker', propertyId, change.kind, change.field || '', change.new_value || '', dayKey]))
      .digest('hex');
    const title = change.eventTitle || change.summary.replace(/\.$/, '').slice(0, 240);
    db.prepare(`INSERT INTO house_events
      (id, state, property_id, kind, title, status, day, time, amount, person, details, quote, dedupe_key, occurred_at, updated_at)
      VALUES (?, 'confirmed', ?, 'listing', ?, ?, ?, '', ?, '', ?, '', ?, ?, ?)
      ON CONFLICT(dedupe_key) DO NOTHING`)
      .run(
        uuid(),
        propertyId,
        title,
        change.eventStatus || 'received',
        change.eventDay || dayKey,
        change.eventAmount ?? null,
        change.eventDetails || change.summary,
        dedupe,
        t,
        t,
      );
  }
  return id;
}

function loadPropertyFull(propertyId) {
  const db = crm();
  const row = db.prepare(`SELECT p.*, COALESCE(p.baths, a.baths) AS baths,
      COALESCE(NULLIF(p.eircode, ''), NULLIF(a.eircode, ''), '') AS eircode,
      COALESCE(NULLIF(p.seller_agency, ''), NULLIF(a.seller_agency, ''), '') AS seller_agency,
      COALESCE(a.seller_agent, '') AS seller_agent,
      COALESCE(a.seller_licence, '') AS seller_licence,
      COALESCE(NULLIF(a.seller_key, ''), '') AS seller_key,
      COALESCE(a.lat, p.lat) AS listing_lat, COALESCE(a.lng, p.lng) AS listing_lng,
      a.fetched_at AS analysis_fetched_at, a.photo_status, a.photo_error,
      (SELECT 1 FROM house_valuations v WHERE v.property_id = p.id LIMIT 1) AS has_valuation
    FROM house_properties p
    LEFT JOIN house_listing_analysis a ON a.property_id = p.id
    WHERE p.id = ?`).get(propertyId);
  if (!row) return null;
  return {
    ...row,
    commute: parseJson(row.commute_json, null),
    broadband: parseJson(row.broadband_json, null),
  };
}

function computeAssessState(prop, tr) {
  const needsListing = hasDaftUrl(prop) && tr.listing_state !== 'removed' && tr.listing_state !== 'sold';
  const listingDone = !needsListing
    || Boolean(tr.assess_listing_at)
    || Boolean(prop.analysis_fetched_at && prop.photo_status && prop.photo_status !== 'waiting' && prop.photo_status !== 'idle');
  const listingWaiting = needsListing && prop.photo_status === 'waiting';

  const hasAddress = Boolean(String(prop.address || prop.title || '').trim());
  const commuteDone = !hasAddress || Boolean(prop.commute) || Boolean(tr.assess_commute_at);
  const broadbandObj = prop.broadband;
  const broadbandNeedsEircode = broadbandObj?.status === 'needs_eircode';
  const broadbandDone = (!prop.eircode && !hasAddress)
    || broadbandObj?.status === 'ok'
    || broadbandNeedsEircode
    || Boolean(tr.assess_broadband_at);

  const inf = valuation.inferred(prop);
  const canValuate = Boolean(inf.county && inf.locality && inf.locality.length >= 3);
  const valuationDone = Boolean(prop.has_valuation) || Boolean(tr.assess_valuation_at) || !canValuate;

  if (listingDone && commuteDone && broadbandDone && valuationDone) {
    if (broadbandNeedsEircode || (!prop.has_valuation && !canValuate)) return 'needs_attention';
    return 'complete';
  }
  if (tr.assess_attempts >= ASSESS_MAX_ATTEMPTS && !listingWaiting) return 'needs_attention';
  if (listingWaiting || tr.assess_listing_at || tr.assess_commute_at || tr.assess_broadband_at || tr.assess_valuation_at) {
    return 'in_progress';
  }
  return 'pending';
}

function syncAssessmentFlags(propertyId, t = now(), { prop: preProp = null, tr: preTr = null } = {}) {
  const db = crm();
  const prop = preProp || loadPropertyFull(propertyId);
  const tr = preTr || db.prepare('SELECT * FROM house_listing_tracking WHERE property_id = ?').get(propertyId);
  if (!prop || !tr) return null;

  let assessListingAt = tr.assess_listing_at;
  if (!assessListingAt && prop.analysis_fetched_at && prop.photo_status && !['waiting', 'idle'].includes(prop.photo_status)) {
    assessListingAt = prop.analysis_fetched_at;
  }
  if (!assessListingAt && (!hasDaftUrl(prop) || ['removed', 'sold'].includes(tr.listing_state))) {
    assessListingAt = t;
  }
  let assessCommuteAt = tr.assess_commute_at;
  if (!assessCommuteAt && prop.commute) assessCommuteAt = prop.commute.fetched_at || t;
  let assessBroadbandAt = tr.assess_broadband_at;
  if (!assessBroadbandAt && (prop.broadband?.status === 'ok' || prop.broadband?.status === 'needs_eircode')) {
    assessBroadbandAt = prop.broadband.checked_at || t;
  }
  let assessValuationAt = tr.assess_valuation_at;
  if (!assessValuationAt && prop.has_valuation) assessValuationAt = t;

  const updated = {
    ...tr,
    assess_listing_at: assessListingAt,
    assess_commute_at: assessCommuteAt,
    assess_broadband_at: assessBroadbandAt,
    assess_valuation_at: assessValuationAt,
  };
  const nextStatus = computeAssessState(prop, updated);
  const clearError = nextStatus === 'complete' ? '' : tr.assess_error;

  if (nextStatus === tr.assess_status && assessListingAt === tr.assess_listing_at && assessCommuteAt === tr.assess_commute_at
      && assessBroadbandAt === tr.assess_broadband_at && assessValuationAt === tr.assess_valuation_at && clearError === tr.assess_error) {
    return tr;
  }

  db.prepare(`UPDATE house_listing_tracking
    SET assess_status = ?, assess_listing_at = ?, assess_commute_at = ?, assess_broadband_at = ?, assess_valuation_at = ?,
        assess_error = ?, updated_at = ?
    WHERE property_id = ?`)
    .run(nextStatus, assessListingAt, assessCommuteAt, assessBroadbandAt, assessValuationAt, clearError, t, propertyId);

  return { ...updated, assess_status: nextStatus, assess_error: clearError, updated_at: t };
}

function ensurePropertyTracking(propertyId, t = now()) {
  const db = crm();
  const prop = loadPropertyFull(propertyId);
  if (!prop) return null;
  let existing = db.prepare('SELECT * FROM house_listing_tracking WHERE property_id = ?').get(propertyId);
  const isDaft = hasDaftUrl(prop);

  if (!existing) {
    const earliest = db.prepare('SELECT MIN(occurred_at) AS ts FROM house_events WHERE property_id = ?').get(propertyId)?.ts;
    const firstSeen = Math.min(earliest || t, prop.updated_at || t, t);
    const analysis = db.prepare('SELECT * FROM house_listing_analysis WHERE property_id = ?').get(propertyId);
    const seedSnap = buildSnapshot(prop, analysis ? {
      asking_price: prop.asking_price,
      selling_type: analysis.selling_type,
      beds: prop.beds,
      baths: analysis.baths ?? prop.baths,
      area: prop.area,
      ber: analysis.ber,
      seller_agency: analysis.seller_agency || prop.seller_agency,
      photo_count: parseJson(analysis.images_json, []).length || null,
      description: analysis.description,
    } : null);
    const lastChecked = isDaft && analysis?.fetched_at ? analysis.fetched_at : 0;
    const nextCheck = isDaft ? (lastChecked ? lastChecked + DAILY_CHECK_INTERVAL : t + DAILY_CHECK_INTERVAL) : 0;
    db.prepare(`INSERT INTO house_listing_tracking (
        property_id, assess_status, assess_listing_at, assess_commute_at, assess_broadband_at, assess_valuation_at,
        listing_state, first_seen_at, last_checked_at, next_check_at, last_snapshot_json, updated_at
      ) VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        propertyId,
        (!isDaft ? t : (analysis?.fetched_at && !['idle', 'waiting'].includes(analysis.photo_status) ? analysis.fetched_at : null)),
        prop.commute ? (prop.commute.fetched_at || t) : null,
        (prop.broadband?.status === 'ok' || prop.broadband?.status === 'needs_eircode') ? (prop.broadband.checked_at || t) : null,
        prop.has_valuation ? t : null,
        isDaft ? 'active' : 'no_url',
        firstSeen,
        lastChecked,
        nextCheck,
        isDaft ? JSON.stringify(seedSnap) : null,
        t,
      );
    existing = db.prepare('SELECT * FROM house_listing_tracking WHERE property_id = ?').get(propertyId);
    return syncAssessmentFlags(propertyId, t, { prop, tr: existing });
  }

  if (isDaft && existing.listing_state === 'no_url') {
    db.prepare(`UPDATE house_listing_tracking
      SET listing_state = 'active', next_check_at = ?, assess_listing_at = NULL, assess_status = 'pending', updated_at = ?
      WHERE property_id = ?`).run(t, t, propertyId);
    existing = { ...existing, listing_state: 'active', next_check_at: t, assess_listing_at: null, assess_status: 'pending', updated_at: t };
  } else if (!isDaft && existing.listing_state !== 'no_url' && existing.listing_state !== 'sold') {
    db.prepare(`UPDATE house_listing_tracking
      SET listing_state = 'no_url', next_check_at = 0, updated_at = ?
      WHERE property_id = ?`).run(t, propertyId);
    existing = { ...existing, listing_state: 'no_url', next_check_at: 0, updated_at: t };
  }
  return syncAssessmentFlags(propertyId, t, { prop, tr: existing });
}

function ensureTrackingForAll(t = now()) {
  const db = crm();
  const ids = db.prepare('SELECT id FROM house_properties').all();
  if (!ids.length) return;
  db.transaction(() => {
    for (const { id } of ids) ensurePropertyTracking(id, t);
  })();
}

function recordInspectResult(propertyId, { status = 'active', listing: listingData, t = now() } = {}) {
  const tr = ensurePropertyTracking(propertyId, t);
  if (!tr || !listingData) return null;
  const db = crm();
  const prop = loadPropertyFull(propertyId);
  const prevSnap = parseJson(tr.last_snapshot_json, null);
  const nextState = status === 'sale_agreed' ? 'sale_agreed' : 'active';
  const nextSnap = buildSnapshot(prop, listingData, nextState);

  if (prevSnap && tr.last_checked_at > 0) {
    const changes = diffSnapshots(prevSnap, nextSnap, { prevState: tr.listing_state, nextState });
    for (const ch of changes) recordChange(propertyId, ch, { source: 'daft_daily', t });
  } else if (prop?.asking_price != null && nextSnap.asking_price != null && prop.asking_price !== nextSnap.asking_price) {
    const changes = diffSnapshots(buildSnapshot(prop, null, tr.listing_state), nextSnap, { prevState: tr.listing_state, nextState });
    for (const ch of changes) recordChange(propertyId, ch, { source: 'daft_daily', t });
  }

  if (nextSnap.asking_price != null && prop && prop.asking_price !== nextSnap.asking_price) {
    db.prepare('UPDATE house_properties SET asking_price = ?, updated_at = ? WHERE id = ?')
      .run(nextSnap.asking_price, t, propertyId);
  }

  db.prepare(`UPDATE house_listing_tracking
    SET listing_state = ?, assess_listing_at = ?, last_checked_at = ?, next_check_at = ?,
        check_failures = 0, check_error = '', last_snapshot_json = ?, updated_at = ?
    WHERE property_id = ?`)
    .run(nextState, t, t, t + DAILY_CHECK_INTERVAL, JSON.stringify(nextSnap), t, propertyId);

  return syncAssessmentFlags(propertyId, t);
}

function recordRelisting(propertyId, { oldUrl = '', newUrl = '', oldDaftId = '', newDaftId = '', source = 'daft_mail', t = now() } = {}) {
  const db = crm();
  const tr = ensurePropertyTracking(propertyId, t);
  if (!tr) return null;

  const fromLabel = oldDaftId ? `#${oldDaftId}` : (oldUrl || 'previous listing');
  const toLabel = newDaftId ? `#${newDaftId}` : (newUrl || 'new listing');
  recordChange(propertyId, {
    kind: 'relisted',
    field: 'daft_id',
    old_value: oldUrl || oldDaftId || '',
    new_value: newUrl || newDaftId || '',
    summary: `Relisted under a new Daft listing (${fromLabel} → ${toLabel}).`,
    addEvent: source === 'manual',
    eventTitle: `Relisted under a new Daft listing (${fromLabel} → ${toLabel})`,
    eventStatus: 'received',
  }, { source, t });

  db.prepare(`UPDATE house_listing_tracking
    SET listing_state = 'active',
        next_check_at = ?,
        check_job_id = NULL,
        check_queued_at = NULL,
        check_failures = 0,
        check_error = '',
        removed_at = NULL,
        removed_reason = '',
        sold_status = CASE WHEN sold_status = 'found' THEN 'found' ELSE 'idle' END,
        sold_next_check_at = CASE WHEN sold_status = 'found' THEN sold_next_check_at ELSE 0 END,
        sold_check_error = '',
        updated_at = ?
    WHERE property_id = ?`).run(t, t, propertyId);

  return syncAssessmentFlags(propertyId, t);
}

function recordExternalRemoval(propertyId, { reason = 'Listing removed from Daft.ie.', soldRedirectUrl = '', t = now() } = {}) {
  return applyListingCheckResult(propertyId, {
    status: 'removed',
    reason,
    soldRedirectUrl,
    listing: null,
  }, { source: 'daft_daily', t });
}

function applyListingCheckResult(propertyId, result, { source = 'daft_daily', t = now() } = {}) {
  const db = crm();
  const tr = ensurePropertyTracking(propertyId, t);
  const prop = loadPropertyFull(propertyId);
  if (!tr || !prop) return null;

  if (result.status === 'removed') {
    const alreadyRemoved = tr.listing_state === 'removed' || tr.listing_state === 'sold';
    const reason = String(result.reason || 'Listing removed from Daft.ie.').slice(0, 300);
    if (!alreadyRemoved) {
      const firstSoldCheckAt = result.soldRedirectUrl ? t : t + SOLD_CHECK_INTERVAL;
      db.prepare(`UPDATE house_listing_tracking
        SET listing_state = 'removed', removed_at = ?, removed_reason = ?,
            last_checked_at = ?, next_check_at = 0, check_job_id = NULL, check_queued_at = NULL,
            check_failures = 0, check_error = '',
            assess_listing_at = COALESCE(assess_listing_at, ?),
            sold_status = 'watching', sold_watch_started_at = ?, sold_next_check_at = ?,
            sold_asking_at_removal = COALESCE(sold_asking_at_removal, ?),
            updated_at = ?
        WHERE property_id = ?`)
        .run(t, reason, t, t, t, firstSoldCheckAt, prop.asking_price ?? null, t, propertyId);

      recordChange(propertyId, {
        kind: 'removed',
        field: 'listing_state',
        old_value: tr.listing_state,
        new_value: 'removed',
        summary: `Listing removed from Daft.ie${prop.asking_price ? ` (last asking ${eur(prop.asking_price)})` : ''}. Weekly sold-property search started.`,
        addEvent: true,
        eventTitle: 'Listing removed from Daft.ie',
        eventStatus: 'expired',
        eventAmount: prop.asking_price ?? null,
        eventDetails: reason,
      }, { source, t });
    } else {
      db.prepare(`UPDATE house_listing_tracking
        SET last_checked_at = ?, check_job_id = NULL, check_queued_at = NULL, check_failures = 0, check_error = '', updated_at = ?
        WHERE property_id = ?`).run(t, t, propertyId);
    }
    return syncAssessmentFlags(propertyId, t);
  }

  const nextState = result.status === 'sale_agreed' ? 'sale_agreed' : 'active';
  const ld = result.listing || {};
  const prevSnap = parseJson(tr.last_snapshot_json, null) || buildSnapshot(prop, null, tr.listing_state);
  const nextSnap = buildSnapshot(prop, ld, nextState);
  const changes = diffSnapshots(prevSnap, nextSnap, { prevState: tr.listing_state, nextState });

  // Update core property fields when live Daft listing changes asking price or fills missing specs.
  const updates = [];
  const params = [];
  if (nextSnap.asking_price != null && prop.asking_price !== nextSnap.asking_price) {
    updates.push('asking_price = ?');
    params.push(nextSnap.asking_price);
  }
  if (prop.beds == null && ld.beds != null) { updates.push('beds = ?'); params.push(ld.beds); }
  if (prop.baths == null && ld.baths != null) { updates.push('baths = ?'); params.push(ld.baths); }
  if (prop.area == null && ld.area != null) { updates.push('area = ?'); params.push(ld.area); }
  if (!prop.eircode && ld.eircode) { updates.push('eircode = ?'); params.push(ld.eircode); }
  if (!prop.seller_agency && ld.seller_agency) { updates.push('seller_agency = ?'); params.push(ld.seller_agency); }
  if (prop.lat == null && ld.lat != null) { updates.push('lat = ?'); params.push(ld.lat); }
  if (prop.lng == null && ld.lng != null) { updates.push('lng = ?'); params.push(ld.lng); }
  if (updates.length) {
    params.push(t, propertyId);
    db.prepare(`UPDATE house_properties SET ${updates.join(', ')}, updated_at = ? WHERE id = ?`).run(...params);
  }

  // Keep listing analysis keywords/description in sync when a daily check sees text or details.
  if (ld.description || ld.ber || ld.property_type) {
    const { signals, heating } = daft.extractSignals(ld);
    listing.saveListingData(db, propertyId, prop.url, ld, signals, heating, t);
  }
  if (result.main_photo?.data) {
    listing.savePropertyPhoto(propertyId, result.main_photo, t);
  }

  for (const ch of changes) recordChange(propertyId, ch, { source, t });

  if (ld.images?.length && changes.some(ch => ch.field === 'photos') && !tr.tracking_paused) {
    const reset = db.prepare(`UPDATE house_listing_analysis SET photo_status='idle', photo_result_json=NULL, photo_model='', photo_error=''
      WHERE property_id=? AND photo_status IN ('done','no_photos')
        AND COALESCE(json_extract(photo_result_json, '$.uploaded'),0)=0`).run(propertyId);
    if (reset.changes) {
      db.prepare(`UPDATE house_listing_tracking SET assess_listing_at=NULL, assess_attempts=0, assess_retry_after=0 WHERE property_id=?`).run(propertyId);
    }
  }

  const wasRemoved = tr.listing_state === 'removed';
  db.prepare(`UPDATE house_listing_tracking
    SET listing_state = ?, last_checked_at = ?, next_check_at = ?,
        check_job_id = NULL, check_queued_at = NULL, check_failures = 0, check_error = '',
        removed_at = CASE WHEN ? THEN NULL ELSE removed_at END,
        removed_reason = CASE WHEN ? THEN '' ELSE removed_reason END,
        sold_status = CASE WHEN ? THEN 'idle' ELSE sold_status END,
        sold_next_check_at = CASE WHEN ? THEN 0 ELSE sold_next_check_at END,
        last_snapshot_json = ?, updated_at = ?
    WHERE property_id = ?`)
    .run(
      nextState, t, t + DAILY_CHECK_INTERVAL,
      wasRemoved ? 1 : 0, wasRemoved ? 1 : 0, wasRemoved ? 1 : 0, wasRemoved ? 1 : 0,
      JSON.stringify(nextSnap), t, propertyId,
    );

  return syncAssessmentFlags(propertyId, t);
}

// ── Strict sold-property matching (PPR + Daft Sold) ──────────────────────────

function stripBlurbs(value) {
  return String(value || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(EIRCODE_RE, ' ')
    .replace(/\bireland\b/gi, ' ')
    .replace(/\bco(?:unty)?\.?\s+[a-z]+\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normTokens(value) {
  return stripBlurbs(value)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\b(?:apt|flat)\b/g, 'apartment')
    .replace(/\brd\b/g, 'road')
    .replace(/\bst\b/g, 'street')
    .replace(/\bave\b/g, 'avenue')
    .replace(/\bdr\b/g, 'drive')
    .replace(/\bpk\b/g, 'park')
    .replace(/\bct\b/g, 'court')
    .replace(/\bln\b/g, 'lane')
    .replace(/\bgdns\b/g, 'gardens')
    .replace(/\bsq\b/g, 'square')
    .replace(/\bcres\b/g, 'crescent')
    .replace(/\bpl\b/g, 'place')
    .replace(/\bter\b/g, 'terrace')
    .replace(/\bcl\b/g, 'close')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function extractUnitNumber(raw) {
  const s = stripBlurbs(raw);
  const apt = s.match(/\b(?:apartment|apt\.?|flat|unit)\s*#?\s*(\d+[a-z]?)\b/i);
  if (apt) return apt[1].toLowerCase();
  const lead = s.match(/^(?:no\.?\s*)?(\d+[a-z]?)\b/i);
  return lead ? lead[1].toLowerCase() : '';
}

const ADDRESS_STOP = new Set([
  'the', 'and', 'of', 'at', 'in', 'on', 'no', 'number', 'apartment', 'unit', 'house',
  'dublin', 'co', 'county', 'ireland',
]);

function primaryStreetTokens(raw) {
  const cleaned = stripBlurbs(raw);
  const segs = cleaned.split(',').map(s => s.trim()).filter(Boolean);
  const num = extractUnitNumber(cleaned);
  const extract = seg => normTokens(seg).filter(tok => tok !== num && tok.length >= 2 && !ADDRESS_STOP.has(tok) && !/^\d{1,2}w?$/.test(tok));
  const first = extract(segs[0] || '');
  if (first.length >= 2) return first;
  // When segment 0 is only "Apartment 2" or a single word, include segment 1 (building/estate/street).
  const combined = [...first, ...extract(segs[1] || '')];
  return [...new Set(combined)];
}

function compactEc(value) {
  return broadband.compactEircode(value || '');
}

function matchSoldCandidate(property, candidates, { minDay = '', source = 'ppr' } = {}) {
  if (!property || !Array.isArray(candidates) || !candidates.length) return null;
  const targetAddr = property.address || property.title || '';
  const targetEc = compactEc(property.eircode) || compactEc(broadband.extractEircode(targetAddr));
  const targetNum = extractUnitNumber(targetAddr);
  const targetStreet = primaryStreetTokens(targetAddr);
  const inf = valuation.inferred(property);
  const targetLocTokens = normTokens(inf.locality || '').filter(t => !ADDRESS_STOP.has(t) && t.length >= 2);
  const targetDistrict = normTokens(inf.district || '').join(' ');
  const targetRouting = targetEc ? targetEc.slice(0, 3) : '';

  const hits = [];
  for (const row of candidates) {
    if (!row || !(Number(row.sold) > 0) || !row.day) continue;
    if (minDay && row.day < minDay) continue;
    const candAddr = String(row.address || '').trim();
    if (!candAddr) continue;
    const candEc = compactEc(row.eircode) || compactEc(broadband.extractEircode(candAddr));
    const candNum = extractUnitNumber(candAddr);

    // Tier 1: Exact 7-character Eircode match (with apartment/unit conflict guard).
    if (targetEc && candEc && targetEc === candEc) {
      if (targetNum && candNum && targetNum !== candNum) continue;
      hits.push({
        tier: 1,
        sold: Math.round(Number(row.sold)),
        day: row.day,
        asking: row.asking ? Math.round(Number(row.asking)) : null,
        address: candAddr,
        url: row.url || '',
        source_id: row.source_id || '',
        source,
        note: `Matched by exact Eircode ${broadband.normalizeEircode(targetEc)} on ${source === 'daft_sold' ? 'Daft Sold' : 'Property Price Register'}.`,
      });
      continue;
    }

    // Tier 2: Strict address match (exact house/unit number + strong street overlap + area agreement).
    if (targetNum) {
      if (!candNum || candNum !== targetNum) continue;
    } else if (candNum) {
      continue;
    }
    if (!targetStreet.length) continue;

    const candTokens = new Set(normTokens(candAddr));
    const matchedStreet = targetStreet.filter(tok => candTokens.has(tok));
    const ratio = matchedStreet.length / targetStreet.length;

    if (targetNum) {
      // With an exact unit number, require all meaningful street tokens when 1-2 tokens, or >= 80% when 3+.
      const needed = targetStreet.length <= 2 ? targetStreet.length : Math.ceil(targetStreet.length * 0.8);
      if (matchedStreet.length < needed) continue;
    } else {
      // Named house without number: require >= 2 matching tokens (or 1 long distinctive name >= 6 chars) AND full ratio >= 0.8.
      const hasDistinctive = matchedStreet.length >= 2 || (matchedStreet.length === 1 && matchedStreet[0].length >= 6);
      if (!hasDistinctive || ratio < 0.8) continue;
    }

    // Require locality / district / routing corroboration when available on candidate.
    const candRouting = candEc ? candEc.slice(0, 3) : '';
    const routingConflict = targetRouting && candRouting && targetRouting !== candRouting;
    if (routingConflict) continue;

    const candNormFull = normTokens(candAddr).join(' ');
    const locAgreed = !targetLocTokens.length
      || targetLocTokens.some(t => candTokens.has(t))
      || (targetDistrict && candNormFull.includes(targetDistrict))
      || (targetRouting && candRouting && targetRouting === candRouting)
      || matchedStreet.length >= 2;
    if (!locAgreed) continue;

    hits.push({
      tier: 2,
      sold: Math.round(Number(row.sold)),
      day: row.day,
      asking: row.asking ? Math.round(Number(row.asking)) : null,
      address: candAddr,
      url: row.url || '',
      source_id: row.source_id || '',
      source,
      note: `Matched address (${candAddr}) on ${source === 'daft_sold' ? 'Daft Sold' : 'Property Price Register'}.`,
    });
  }

  if (!hits.length) return null;
  hits.sort((a, b) => a.tier - b.tier || b.day.localeCompare(a.day));
  return hits[0];
}

function recordSoldMatch(propertyId, match, { t = now() } = {}) {
  const db = crm();
  const tr = ensurePropertyTracking(propertyId, t);
  const prop = loadPropertyFull(propertyId);
  if (!tr || !prop || !match) return null;

  const asking = tr.sold_asking_at_removal ?? match.asking ?? prop.asking_price ?? null;
  let deltaText = '';
  if (asking > 0) {
    const diff = match.sold - asking;
    const pct = Math.round((Math.abs(diff) / asking) * 1000) / 10;
    deltaText = diff === 0
      ? ` (at asking ${eur(asking)})`
      : ` (${diff > 0 ? '+' : '−'}${eur(Math.abs(diff))} / ${pct}% ${diff > 0 ? 'over' : 'under'} asking ${eur(asking)})`;
  }

  db.prepare(`UPDATE house_listing_tracking
    SET listing_state = 'sold',
        sold_status = 'found',
        sold_last_checked_at = ?,
        sold_next_check_at = 0,
        sold_check_count = sold_check_count + 1,
        sold_check_job_id = NULL,
        sold_check_queued_at = NULL,
        sold_check_error = '',
        sold_asking_at_removal = COALESCE(sold_asking_at_removal, ?),
        sold_price = ?,
        sold_date = ?,
        sold_source = ?,
        sold_url = ?,
        sold_match_note = ?,
        sold_found_at = ?,
        updated_at = ?
    WHERE property_id = ?`)
    .run(t, asking, match.sold, match.day, match.source, match.url || '', match.note || '', t, t, propertyId);

  const summary = `Found sold for ${eur(match.sold)} on ${match.day}${deltaText}.`;
  recordChange(propertyId, {
    kind: 'sold_found',
    field: 'sold_price',
    old_value: asking != null ? String(asking) : '',
    new_value: String(match.sold),
    summary,
    addEvent: true,
    eventTitle: `Sold for ${eur(match.sold)}${deltaText}`,
    eventStatus: 'completed',
    eventAmount: match.sold,
    eventDay: match.day,
    eventDetails: [match.note, match.url].filter(Boolean).join('\n'),
  }, { source: match.source === 'daft_sold' ? 'daft_sold' : 'ppr', t });

  return db.prepare('SELECT * FROM house_listing_tracking WHERE property_id = ?').get(propertyId);
}

async function runSoldSearchForProperty(propertyId, {
  salesFor = register.salesFor,
  fetchSold = null,
  jobs = require('../../subscription-agent-jobs'),
  useWorker = null,
  background = true,
  t = now(),
} = {}) {
  const db = crm();
  const tr = ensurePropertyTracking(propertyId, t);
  const prop = loadPropertyFull(propertyId);
  if (!tr || !prop) throw new Error('Property not found.');

  const anchor = Math.min(tr.first_seen_at || t, tr.removed_at || t);
  const minDay = isoDay(anchor - 90 * DAY);
  const inf = valuation.inferred(prop);
  const savedVal = db.prepare('SELECT county, locality FROM house_valuations WHERE property_id = ?').get(propertyId);
  const county = savedVal?.county || inf.county || '';
  const locality = savedVal?.locality || inf.locality || '';
  const errors = [];

  // 1. Check already-cached Daft Sold rows first (instant).
  let daftMatch = null;
  if (county) {
    const cached = db.prepare('SELECT * FROM house_daft_sold WHERE lower(county) = lower(?) AND day >= ? ORDER BY day DESC LIMIT 500')
      .all(county, minDay);
    daftMatch = matchSoldCandidate(prop, cached, { minDay, source: 'daft_sold' });
  }

  // 2. Check live Daft Sold for the property's area (via Irish home worker when enabled).
  if (!daftMatch && county && (locality || inf.district)) {
    const viaWorker = useWorker !== null ? Boolean(useWorker) : (!fetchSold && typeof jobs.enabled === 'function' && jobs.enabled());
    try {
      let res;
      if (fetchSold) {
        res = await fetchSold(county, locality || inf.district, { extraLocality: inf.district, pages: 3 });
      } else if (viaWorker) {
        const w = await jobs.enqueueWorkerTask({
          feature: 'crm_house_sold_check',
          dedupeKey: `house-sold-search:${propertyId}:${Math.floor(t / 300)}`,
          timeoutMs: 35000,
          payload: {
            task: 'daft_sold',
            requiresWorkerCapability: 'daft',
            maxAttempts: 1,
            county,
            locality: locality || inf.district,
            extraLocality: inf.district,
            pages: 3,
            ...(background ? { meta: { background: true, soldCheck: propertyId } } : { meta: { soldCheck: propertyId } }),
          },
        });
        res = parseJson(w.output, { rows: [] });
      } else {
        res = await daft.fetchSoldArea(county, locality || inf.district, { extraLocality: inf.district, pages: 3 });
      }
      if (res?.rows?.length) {
        daftMatch = matchSoldCandidate(prop, res.rows, { minDay, source: 'daft_sold' });
        try { valuation.saveDaftSoldRows(res.rows, t); } catch {}
      } else if (res?.error) {
        errors.push(`Daft Sold: ${res.error}`);
      }
    } catch (err) {
      errors.push(`Daft Sold: ${err.message}`);
    }
  }

  // 3. Check official Property Price Register (PPR) for the county.
  let pprMatch = null;
  if (county) {
    try {
      const reg = await salesFor(county, { t });
      pprMatch = matchSoldCandidate(prop, reg?.rows || [], { minDay, source: 'ppr' });
    } catch (err) {
      errors.push(`Property Price Register: ${err.message}`);
    }
  } else {
    errors.push('Add a county to this property address to search sold records.');
  }

  const best = daftMatch && pprMatch
    ? {
      ...daftMatch,
      source: 'both',
      note: `${daftMatch.note} Confirmed on the Property Price Register (${pprMatch.day}).`,
    }
    : (daftMatch || pprMatch);

  if (best) {
    return { found: true, match: best, tracking: recordSoldMatch(propertyId, best, { t }) };
  }

  // If every attempted source failed (no successful lookup), record visible error & retry sooner.
  const attempted = (county ? 1 : 0) + (county && (locality || inf.district) ? 1 : 0);
  if (attempted === 0 || errors.length >= attempted) {
    const errText = errors.join(' · ').slice(0, 300) || 'Could not search sold records.';
    db.prepare(`UPDATE house_listing_tracking
      SET sold_last_checked_at = ?, sold_next_check_at = ?, sold_check_error = ?, updated_at = ?
      WHERE property_id = ?`)
      .run(t, t + SOLD_FAILURE_RETRY, errText, t, propertyId);
    return { found: false, error: errText, tracking: db.prepare('SELECT * FROM house_listing_tracking WHERE property_id = ?').get(propertyId) };
  }

  const watchStart = tr.sold_watch_started_at || tr.removed_at || t;
  const expired = t - watchStart >= SOLD_WATCH_MAX_AGE;
  db.prepare(`UPDATE house_listing_tracking
    SET sold_status = ?, sold_watch_started_at = ?, sold_last_checked_at = ?,
        sold_next_check_at = ?, sold_check_count = sold_check_count + 1,
        sold_check_error = ?, updated_at = ?
    WHERE property_id = ?`)
    .run(
      expired ? 'expired' : 'watching',
      watchStart,
      t,
      expired ? 0 : t + SOLD_CHECK_INTERVAL,
      errors.length ? errors.join(' · ').slice(0, 300) : '',
      t,
      propertyId,
    );
  return { found: false, expired, tracking: db.prepare('SELECT * FROM house_listing_tracking WHERE property_id = ?').get(propertyId) };
}

// ── Worker-backed & direct daily listing checks ──────────────────────────────

async function checkListingNow(propertyId, {
  checkListingStatus = null,
  jobs = require('../../subscription-agent-jobs'),
  useWorker = null,
  background = false,
  t = now(),
} = {}) {
  const db = crm();
  const tr = ensurePropertyTracking(propertyId, t);
  const prop = loadPropertyFull(propertyId);
  if (!tr || !prop) throw new Error('Property not found.');
  if (!hasDaftUrl(prop)) throw new Error('Add a Daft.ie for-sale link on this property first.');

  const viaWorker = useWorker !== null ? Boolean(useWorker) : (!checkListingStatus && typeof jobs.enabled === 'function' && jobs.enabled());
  if (viaWorker) {
    const { jobId } = jobs.enqueue({
      feature: 'crm_house_track',
      dedupeKey: `house-daft-check:${propertyId}:${Math.floor(t / 300)}`,
      mode: 'raw_output',
      payload: {
        task: 'daft_check',
        requiresWorkerCapability: 'daft',
        maxAttempts: 1,
        url: prop.url,
        property_id: propertyId,
        needPhoto: !listing.hasPropertyPhoto(propertyId),
        meta: { houseTrack: propertyId, ...(background ? { background: true } : {}) },
      },
    });
    db.prepare(`UPDATE house_listing_tracking
      SET check_job_id = ?, check_queued_at = ?, check_error = '', updated_at = ?
      WHERE property_id = ?`).run(jobId, t, t, propertyId);
    return { queued: true, jobId, tracking: db.prepare('SELECT * FROM house_listing_tracking WHERE property_id = ?').get(propertyId) };
  }

  try {
    const res = await (checkListingStatus || daft.checkListingStatus)(prop.url);
    return { queued: false, result: res, tracking: applyListingCheckResult(propertyId, res, { source: 'daft_daily', t }) };
  } catch (err) {
    recordCheckFailure(propertyId, err.message, t);
    throw err;
  }
}

function recordCheckFailure(propertyId, message, t = now()) {
  const db = crm();
  const tr = db.prepare('SELECT check_failures FROM house_listing_tracking WHERE property_id = ?').get(propertyId);
  const failures = (tr?.check_failures || 0) + 1;
  const retryDelay = failures >= 3 ? DAILY_CHECK_INTERVAL : CHECK_FAILURE_RETRY;
  db.prepare(`UPDATE house_listing_tracking
    SET check_job_id = NULL, check_queued_at = NULL, check_failures = ?,
        check_error = ?, next_check_at = ?, updated_at = ?
    WHERE property_id = ?`)
    .run(failures, String(message || 'Could not check Daft listing.').slice(0, 300), t + retryDelay, t, propertyId);
}

function collectPendingJobs({ jobs = require('../../subscription-agent-jobs'), t = now() } = {}) {
  const db = crm();
  let collected = 0;

  // 1. Collect any waiting listing inspection / photo jobs (previously only collected on page view).
  const waitingInspects = db.prepare("SELECT property_id FROM house_listing_analysis WHERE photo_status = 'waiting'").all();
  for (const { property_id } of waitingInspects) {
    const before = db.prepare('SELECT photo_status, fetched_at FROM house_listing_analysis WHERE property_id = ?').get(property_id);
    const after = listing.collect(property_id, { jobs, t });
    if (after && after.photo_status !== 'waiting') {
      collected += 1;
      if (after.photo_status === 'failed' && !after.fetched_at) {
        const tr = db.prepare('SELECT assess_attempts FROM house_listing_tracking WHERE property_id = ?').get(property_id);
        const attempts = (tr?.assess_attempts || 0) + 1;
        db.prepare(`UPDATE house_listing_tracking
          SET assess_attempts = ?, assess_retry_after = ?, assess_error = ?, updated_at = ?
          WHERE property_id = ?`)
          .run(attempts, t + ASSESS_RETRY_DELAY, String(after.photo_error || 'Listing inspection failed.').slice(0, 300), t, property_id);
      } else if (before?.photo_status === 'waiting') {
        db.prepare('UPDATE house_listing_tracking SET assess_listing_at = COALESCE(assess_listing_at, ?), updated_at = ? WHERE property_id = ?')
          .run(t, t, property_id);
      }
      syncAssessmentFlags(property_id, t);
    }
  }

  // 2. Collect any in-flight daily Daft check jobs.
  const waitingChecks = db.prepare('SELECT * FROM house_listing_tracking WHERE check_job_id IS NOT NULL').all();
  for (const row of waitingChecks) {
    const job = jobs.getJob(row.check_job_id);
    if (job?.status === 'completed') {
      try {
        const parsed = parseJson(job.result?.output, null);
        if (!parsed || !['active', 'sale_agreed', 'removed'].includes(parsed.status)) {
          throw new Error('Daily Daft check returned an unreadable reply.');
        }
        applyListingCheckResult(row.property_id, parsed, { source: 'daft_daily', t });
      } catch (err) {
        recordCheckFailure(row.property_id, err.message, t);
      }
      collected += 1;
    } else if (!job || job.status === 'failed') {
      recordCheckFailure(row.property_id, job?.error || 'Daily Daft check failed on home worker.', t);
      collected += 1;
    } else if (row.check_queued_at && t - row.check_queued_at >= WORKER_JOB_TIMEOUT) {
      recordCheckFailure(row.property_id, 'Daily Daft check timed out waiting for the home worker.', t);
      collected += 1;
    }
  }

  try {
    collected += require('./visual').collectPending({ jobs, t });
  } catch {}

  return collected;
}

function hasWorkerJobInFlight() {
  const db = crm();
  const inspectInFlight = db.prepare("SELECT 1 FROM house_listing_analysis WHERE photo_status = 'waiting' LIMIT 1").get();
  if (inspectInFlight) return true;
  const checkInFlight = db.prepare('SELECT 1 FROM house_listing_tracking WHERE check_job_id IS NOT NULL OR sold_check_job_id IS NOT NULL LIMIT 1').get();
  return Boolean(checkInFlight);
}

// ── Automatic full assessment runner (1 bounded step per tick) ───────────────

async function runAssessmentStepForProperty(propertyId, {
  allowWorker = true,
  fetchListing = null,
  fetchImage = daft.fetchImageBuffer,
  fetcher = fetch,
  geocode = null,
  salesFor = register.salesFor,
  fetchSold = null,
  jobs = require('../../subscription-agent-jobs'),
  useWorker = null,
  t = now(),
} = {}) {
  const db = crm();
  const tr = ensurePropertyTracking(propertyId, t);
  const prop = loadPropertyFull(propertyId);
  if (!tr || !prop) return { skipped: true };

  // Step 1: Daft listing inspection & photo analysis (runs first because it yields Eircode, coords, baths, area, BER, seller).
  const needsListing = hasDaftUrl(prop)
    && !['removed', 'sold'].includes(tr.listing_state)
    && !tr.assess_listing_at
    && prop.photo_status !== 'waiting'
    && !(prop.analysis_fetched_at && ['done', 'no_photos'].includes(prop.photo_status));
  if (needsListing) {
    if (!allowWorker && (useWorker !== false && !fetchListing && typeof jobs.enabled === 'function' && jobs.enabled())) {
      return { deferred: 'worker_busy' };
    }
    try {
      const res = await listing.inspect(prop, {
        analyzePhotos: true,
        background: true,
        fetchListing,
        fetchImage,
        jobs,
        useWorker,
        t,
      });
      if (res.photo_status !== 'waiting') {
        db.prepare('UPDATE house_listing_tracking SET assess_listing_at = ?, updated_at = ? WHERE property_id = ?')
          .run(t, t, propertyId);
      }
      syncAssessmentFlags(propertyId, t);
      return { step: 'listing', propertyId, status: res.photo_status };
    } catch (err) {
      recordAssessError(propertyId, `Listing check: ${err.message}`, t);
      return { step: 'listing', propertyId, error: err.message };
    }
  }

  // Wait for in-flight listing inspection to finish before running broadband/commute so we get its Eircode/coords.
  if (prop.photo_status === 'waiting') {
    return { waiting: 'listing', propertyId };
  }

  // Step 2: Beacon Hospital commute (OSRM / Google Routes).
  if (!prop.commute && !tr.assess_commute_at && (prop.address || prop.title)) {
    try {
      await commute.calculateForProperty(prop, { fetcher, geocode, t });
      db.prepare('UPDATE house_listing_tracking SET assess_commute_at = ?, updated_at = ? WHERE property_id = ?')
        .run(t, t, propertyId);
      syncAssessmentFlags(propertyId, t);
      return { step: 'commute', propertyId };
    } catch (err) {
      recordAssessError(propertyId, `Commute: ${err.message}`, t);
      return { step: 'commute', propertyId, error: err.message };
    }
  }

  // Step 3: Eircode + Broadband availability & Switcher plans.
  const needsBroadband = !tr.assess_broadband_at
    && prop.broadband?.status !== 'ok'
    && prop.broadband?.status !== 'needs_eircode'
    && (prop.eircode || prop.address || prop.title);
  if (needsBroadband) {
    const needsEircodeWorker = !broadband.resolveKnownEircode(prop).eircode
      && (useWorker !== false && fetcher === fetch && typeof jobs.enabled === 'function' && jobs.enabled());
    if (!allowWorker && needsEircodeWorker) return { deferred: 'worker_busy' };
    try {
      const res = await broadband.checkForProperty(prop, { background: true, fetcher, jobs, useWorker, t });
      db.prepare('UPDATE house_listing_tracking SET assess_broadband_at = ?, updated_at = ? WHERE property_id = ?')
        .run(t, t, propertyId);
      syncAssessmentFlags(propertyId, t);
      return { step: 'broadband', propertyId, status: res.status };
    } catch (err) {
      recordAssessError(propertyId, `Broadband: ${err.message}`, t);
      return { step: 'broadband', propertyId, error: err.message };
    }
  }

  // Step 4: Sold price estimate (Daft Sold + Property Price Register).
  const needsValuation = !tr.assess_valuation_at && !prop.has_valuation;
  if (needsValuation) {
    const inf = valuation.inferred(prop);
    if (!inf.county || !inf.locality || inf.locality.length < 3) {
      db.prepare('UPDATE house_listing_tracking SET assess_valuation_at = ?, updated_at = ? WHERE property_id = ?')
        .run(t, t, propertyId);
      syncAssessmentFlags(propertyId, t);
      return { step: 'valuation', propertyId, status: 'needs_location' };
    }
    const needsDaftWorker = useWorker !== false && !fetchSold && salesFor === register.salesFor && typeof jobs.enabled === 'function' && jobs.enabled();
    if (!allowWorker && needsDaftWorker) return { deferred: 'worker_busy' };
    try {
      const analysis = listing.get(prop, { jobs, t });
      const res = await valuation.refresh(prop, { background: true, salesFor, fetchSold, jobs, useWorker, t, listing: analysis });
      if (res.status === 'unavailable') {
        recordAssessError(propertyId, `Sale price estimate: ${res.reason}`, t);
        return { step: 'valuation', propertyId, error: res.reason };
      }
      db.prepare('UPDATE house_listing_tracking SET assess_valuation_at = ?, updated_at = ? WHERE property_id = ?')
        .run(t, t, propertyId);
      syncAssessmentFlags(propertyId, t);
      return { step: 'valuation', propertyId, status: res.status };
    } catch (err) {
      recordAssessError(propertyId, `Sale price estimate: ${err.message}`, t);
      return { step: 'valuation', propertyId, error: err.message };
    }
  }

  syncAssessmentFlags(propertyId, t);
  return { done: true, propertyId };
}

function recordAssessError(propertyId, message, t = now()) {
  const db = crm();
  const tr = db.prepare('SELECT assess_attempts FROM house_listing_tracking WHERE property_id = ?').get(propertyId);
  const attempts = (tr?.assess_attempts || 0) + 1;
  db.prepare(`UPDATE house_listing_tracking
    SET assess_attempts = ?, assess_retry_after = ?, assess_error = ?, updated_at = ?
    WHERE property_id = ?`)
    .run(attempts, t + ASSESS_RETRY_DELAY, String(message || 'Assessment failed.').slice(0, 300), t, propertyId);
  syncAssessmentFlags(propertyId, t);
}

function nextPropertyForAssessment({ recentOnly = false, t = now() } = {}) {
  const db = crm();
  const cutoff = recentOnly ? t - RECENT_NEW_WINDOW : 0;
  return db.prepare(`SELECT tr.property_id
    FROM house_listing_tracking tr
    JOIN house_properties p ON p.id = tr.property_id
    LEFT JOIN house_listing_analysis a ON a.property_id = tr.property_id
    WHERE p.status NOT IN ('closed', 'passed')
      AND tr.assess_status IN ('pending', 'in_progress')
      AND tr.assess_attempts < ?
      AND tr.assess_retry_after <= ?
      AND COALESCE(a.photo_status, 'idle') != 'waiting'
      AND tr.first_seen_at >= ?
    ORDER BY tr.assess_status = 'in_progress' DESC, tr.first_seen_at DESC, p.updated_at DESC
    LIMIT 1`).get(ASSESS_MAX_ATTEMPTS, t, cutoff)?.property_id || null;
}

function nextPropertyForDailyCheck(t = now()) {
  const db = crm();
  return db.prepare(`SELECT tr.property_id
    FROM house_listing_tracking tr
    JOIN house_properties p ON p.id = tr.property_id
    WHERE p.status != 'closed'
      AND tr.tracking_paused = 0
      AND tr.listing_state IN ('active', 'sale_agreed')
      AND tr.check_job_id IS NULL
      AND tr.next_check_at > 0
      AND tr.next_check_at <= ?
    ORDER BY tr.next_check_at ASC
    LIMIT 1`).get(t)?.property_id || null;
}

function nextPropertyForWeeklySoldCheck(t = now()) {
  const db = crm();
  return db.prepare(`SELECT tr.property_id
    FROM house_listing_tracking tr
    JOIN house_properties p ON p.id = tr.property_id
    WHERE tr.tracking_paused = 0
      AND tr.listing_state = 'removed'
      AND tr.sold_status = 'watching'
      AND tr.sold_check_job_id IS NULL
      AND tr.sold_next_check_at > 0
      AND tr.sold_next_check_at <= ?
    ORDER BY tr.sold_next_check_at ASC
    LIMIT 1`).get(t)?.property_id || null;
}

async function tick(opts = {}) {
  const t = opts.t ?? now();
  const jobs = opts.jobs || require('../../subscription-agent-jobs');
  ensureTrackingForAll(t);
  const collected = collectPendingJobs({ jobs, t });

  const workerBusy = hasWorkerJobInFlight();

  // 1. Newly arrived houses (last 24h) get assessed right away.
  const freshAssessId = nextPropertyForAssessment({ recentOnly: true, t });
  if (freshAssessId) {
    const res = await runAssessmentStepForProperty(freshAssessId, { ...opts, allowWorker: !workerBusy, jobs, t });
    if (!res.deferred && !res.waiting) return { collected, action: 'assess_new', ...res };
  }

  // 2. Due daily Daft listing checks (never starved by older backfill).
  if (!workerBusy) {
    const dueDailyId = nextPropertyForDailyCheck(t);
    if (dueDailyId) {
      try {
        const res = await checkListingNow(dueDailyId, { ...opts, jobs, background: true, t });
        return { collected, action: 'daily_check', propertyId: dueDailyId, queued: res.queued };
      } catch (err) {
        return { collected, action: 'daily_check', propertyId: dueDailyId, error: err.message };
      }
    }

    // 3. Due weekly sold-property searches for removed listings.
    const dueSoldId = nextPropertyForWeeklySoldCheck(t);
    if (dueSoldId) {
      try {
        const res = await runSoldSearchForProperty(dueSoldId, { ...opts, jobs, background: true, t });
        return { collected, action: 'weekly_sold', propertyId: dueSoldId, found: res.found, error: res.error || '' };
      } catch (err) {
        return { collected, action: 'weekly_sold', propertyId: dueSoldId, error: err.message };
      }
    }
  }

  // 4. Backfill assessments for any older unassessed properties.
  const backfillId = nextPropertyForAssessment({ recentOnly: false, t });
  if (backfillId) {
    const res = await runAssessmentStepForProperty(backfillId, { ...opts, allowWorker: !workerBusy, jobs, t });
    return { collected, action: 'assess_backfill', ...res };
  }

  // 5. Backfill local main thumbnail for any already-inspected property that has Daft image URLs saved.
  if (!workerBusy) {
    const photoBackfill = await backfillNextMissingPhoto({ ...opts, jobs, t });
    if (photoBackfill) return { collected, action: 'photo_backfill', ...photoBackfill };

    // 6. Deep visual property analysis, taste scoring, and custom visual questions (Jev 1.16).
    try {
      const vis = require('./visual').tick({ jobs, useWorker: opts.useWorker, t });
      if (vis) return { collected, action: 'visual_analysis', ...vis };
    } catch (err) {
      console.error('[house-visual] tick failed:', err.message);
    }
  }

  return { collected, idle: true };
}

async function backfillNextMissingPhoto({
  fetchImage = null,
  jobs = require('../../subscription-agent-jobs'),
  useWorker = null,
  t = now(),
} = {}) {
  const db = crm();
  const row = db.prepare(`SELECT a.property_id, a.images_json
    FROM house_listing_analysis a
    JOIN house_properties p ON p.id = a.property_id
    LEFT JOIN house_property_photos ph ON ph.property_id = a.property_id
    WHERE ph.property_id IS NULL
      AND a.images_json != '[]'
      AND a.images_json != ''
      AND p.status != 'closed'
    ORDER BY p.updated_at DESC
    LIMIT 1`).get();
  if (!row) return null;
  const images = parseJson(row.images_json, []);
  if (!Array.isArray(images) || !images.length) return null;

  const viaWorker = useWorker !== null ? Boolean(useWorker) : (!fetchImage && typeof jobs.enabled === 'function' && jobs.enabled());
  try {
    if (viaWorker) {
      const w = await jobs.enqueueWorkerTask({
        feature: 'crm_house_daft_fetch',
        dedupeKey: `house-daft-photo:${row.property_id}:${Math.floor(t / 3600)}`,
        timeoutMs: 20000,
        payload: {
          task: 'daft_photo',
          requiresWorkerCapability: 'daft',
          maxAttempts: 1,
          images: images.slice(0, 2),
          meta: { background: true, housePhotoThumb: row.property_id },
        },
      });
      const parsed = parseJson(w.output, {});
      if (parsed.ok && parsed.data) {
        listing.savePropertyPhoto(row.property_id, parsed, t);
        return { propertyId: row.property_id, saved: true };
      }
      return { propertyId: row.property_id, saved: false };
    }
    if (fetchImage) {
      const thumb = await daft.fetchMainThumbnail(images, { fetchImage });
      if (thumb) {
        listing.savePropertyPhoto(row.property_id, { data: thumb.buf, sourceUrl: thumb.sourceUrl }, t);
        return { propertyId: row.property_id, saved: true };
      }
    }
  } catch {
    return { propertyId: row.property_id, saved: false };
  }
  return null;
}

function retryAssessment(propertyId, t = now()) {
  const db = crm();
  const tr = ensurePropertyTracking(propertyId, t);
  if (!tr) throw new Error('Property not found.');
  const prop = loadPropertyFull(propertyId);
  db.prepare(`UPDATE house_listing_tracking
    SET assess_status = 'pending', assess_attempts = 0, assess_retry_after = 0, assess_error = '',
        assess_listing_at = CASE WHEN ? THEN NULL ELSE assess_listing_at END,
        assess_commute_at = CASE WHEN ? THEN NULL ELSE assess_commute_at END,
        assess_broadband_at = CASE WHEN ? THEN NULL ELSE assess_broadband_at END,
        assess_valuation_at = CASE WHEN ? THEN NULL ELSE assess_valuation_at END,
        updated_at = ?
    WHERE property_id = ?`)
    .run(
      hasDaftUrl(prop) && !['removed', 'sold'].includes(tr.listing_state) && (!prop.analysis_fetched_at || prop.photo_status === 'failed') ? 1 : 0,
      !prop.commute ? 1 : 0,
      prop.broadband?.status !== 'ok' ? 1 : 0,
      !prop.has_valuation ? 1 : 0,
      t,
      propertyId,
    );
  if (prop.photo_status === 'failed') {
    db.prepare("UPDATE house_listing_analysis SET photo_status = 'idle', photo_error = '', updated_at = ? WHERE property_id = ?")
      .run(t, propertyId);
  }
  return db.prepare('SELECT * FROM house_listing_tracking WHERE property_id = ?').get(propertyId);
}

function setTrackingPaused(propertyId, paused, t = now()) {
  const db = crm();
  const tr = ensurePropertyTracking(propertyId, t);
  if (!tr) throw new Error('Property not found.');
  const flag = paused ? 1 : 0;
  db.prepare(`UPDATE house_listing_tracking
    SET tracking_paused = ?,
        next_check_at = CASE WHEN ? = 0 AND listing_state IN ('active','sale_agreed') AND next_check_at = 0 THEN ? ELSE next_check_at END,
        sold_next_check_at = CASE WHEN ? = 0 AND listing_state = 'removed' AND sold_status = 'watching' AND sold_next_check_at = 0 THEN ? ELSE sold_next_check_at END,
        updated_at = ?
    WHERE property_id = ?`).run(flag, flag, t, flag, t, t, propertyId);
  return db.prepare('SELECT * FROM house_listing_tracking WHERE property_id = ?').get(propertyId);
}

function getForProperty(propertyId) {
  const db = crm();
  const row = ensurePropertyTracking(propertyId);
  if (!row) return null;
  const changes = db.prepare('SELECT * FROM house_listing_changes WHERE property_id = ? ORDER BY detected_at DESC, rowid DESC LIMIT 40')
    .all(propertyId);
  return { ...row, snapshot: parseJson(row.last_snapshot_json, null), changes };
}

function recentChanges(limit = 20) {
  return crm().prepare(`SELECT c.*, p.title AS property_title, p.address AS property_address, p.url AS property_url
    FROM house_listing_changes c
    JOIN house_properties p ON p.id = c.property_id
    ORDER BY c.detected_at DESC, c.rowid DESC
    LIMIT ?`).all(limit);
}

function trackingMap() {
  const db = crm();
  const rows = db.prepare('SELECT * FROM house_listing_tracking').all();
  const latestChangeRows = db.prepare(`SELECT c.* FROM house_listing_changes c
    WHERE c.rowid IN (SELECT MAX(rowid) FROM house_listing_changes GROUP BY property_id)`).all();
  const latestPriceDropRows = db.prepare(`SELECT c.* FROM house_listing_changes c
    WHERE c.kind = 'price_change' AND c.rowid IN (
      SELECT MAX(rowid) FROM house_listing_changes WHERE kind = 'price_change' GROUP BY property_id
    )`).all();
  const latestChangeByProp = new Map(latestChangeRows.map(c => [c.property_id, c]));
  const latestPriceByProp = new Map(latestPriceDropRows.map(c => [c.property_id, c]));
  const map = new Map();
  for (const r of rows) {
    map.set(r.property_id, {
      ...r,
      latest_change: latestChangeByProp.get(r.property_id) || null,
      latest_price_change: latestPriceByProp.get(r.property_id) || null,
    });
  }
  return map;
}

function summaryStats(preloadedProperties = null) {
  const rows = preloadedProperties
    ? preloadedProperties.filter(p => p.tracking).map(p => ({ ...p.tracking, stage: p.status }))
    : crm().prepare(`SELECT tr.*, p.status AS stage
        FROM house_listing_tracking tr
        JOIN house_properties p ON p.id = tr.property_id`).all();
  const stats = {
    total: rows.length,
    assessPending: 0,
    assessComplete: 0,
    assessAttention: 0,
    activeTracked: 0,
    saleAgreed: 0,
    removedWatching: 0,
    soldFound: 0,
    checkErrors: 0,
  };
  for (const r of rows) {
    if (r.stage !== 'closed' && r.stage !== 'passed') {
      if (r.assess_status === 'complete') stats.assessComplete += 1;
      else if (r.assess_status === 'needs_attention') stats.assessAttention += 1;
      else stats.assessPending += 1;
    }
    if (!r.tracking_paused && r.listing_state === 'active') stats.activeTracked += 1;
    if (r.listing_state === 'sale_agreed') stats.saleAgreed += 1;
    if (r.listing_state === 'removed' && r.sold_status === 'watching') stats.removedWatching += 1;
    if (r.listing_state === 'sold' || r.sold_status === 'found') stats.soldFound += 1;
    if (r.check_error || r.sold_check_error || (r.assess_error && r.assess_status === 'needs_attention')) stats.checkErrors += 1;
  }
  return stats;
}

module.exports = {
  DAILY_CHECK_INTERVAL,
  SOLD_CHECK_INTERVAL,
  SOLD_WATCH_MAX_AGE,
  ASSESS_MAX_ATTEMPTS,
  buildSnapshot,
  diffSnapshots,
  matchSoldCandidate,
  ensurePropertyTracking,
  ensureTrackingForAll,
  syncAssessmentFlags,
  recordInspectResult,
  recordRelisting,
  recordExternalRemoval,
  applyListingCheckResult,
  checkListingNow,
  runSoldSearchForProperty,
  runAssessmentStepForProperty,
  collectPendingJobs,
  retryAssessment,
  setTrackingPaused,
  getForProperty,
  recentChanges,
  trackingMap,
  summaryStats,
  tick,
};
