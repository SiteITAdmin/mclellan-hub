'use strict';

// Deep visual property analysis, personalised taste references (images-as-criteria),
// custom visual "Ask the photos" queries, queue orchestration, and multi-faceted
// filtering & ranking for /house/filter.

const { createHash } = require('node:crypto');
const sharp = require('sharp');
const { crm, now, setting, setSetting } = require('../db');
const { uuid } = require('../../id');
const { imageMime } = require('../../subscription-agent');

const VERSION = 2;
const FEATURE = 'crm_house_visual';
const JOB_TIMEOUT = 20 * 60;
const FAILED_RETRY_SEC = 6 * 3600;
const MAX_REFS_LIKE = 3;
const MAX_REFS_AVOID = 2;
const MAX_REF_BYTES = 180_000;
const MAX_QUERIES = 12;
const DEFAULT_BUDGET_LIMIT = 100_000_000;

const CATEGORIES = Object.freeze({
  kitchen: 'Kitchen & utility',
  bathroom: 'Bathrooms',
  interior: 'Living & bedrooms',
  garden: 'Garden & exterior',
});

const QUERY_SCENES = Object.freeze({
  kitchen_utility: 'Kitchen & utility photos',
  washroom: 'Bathroom photos',
  outside: 'Garden & exterior photos',
  other_inside: 'Living, bedroom & office photos',
  all_photos: 'All property photos',
});

const PRESETS = Object.freeze([
  {
    id: 'turnkey',
    label: 'Turnkey & bright',
    summary: 'Move-in interior, modern kitchen & bright natural light',
    params: { maxRefurb: 'cosmetic_refresh', kitchenQuality: 'modern_ready', brightInterior: '1', excludeOil: '1', sort: 'visual_fit' },
  },
  {
    id: 'wfh_two_desks',
    label: 'Two-desk WFH',
    summary: 'Usable home office, space for 2 desks & full fibre',
    params: { hasOffice: '1', twoDesks: '1', minBroadband: 'full_fibre', sort: 'visual_fit' },
  },
  {
    id: 'private_garden',
    label: 'Private garden & parking',
    summary: 'Unoverlooked rear garden with off-street parking',
    params: { privateGarden: '1', offStreetParking: '1', sort: 'visual_fit' },
  },
  {
    id: 'two_baths_no_oil',
    label: '2 real baths, no oil',
    summary: 'Two genuine bathing rooms, walk-in shower & no oil heating',
    params: { realTwoBaths: '1', walkInShower: '1', excludeOil: '1', sort: 'visual_fit' },
  },
  {
    id: 'refurb_value',
    label: 'Refurb opportunities',
    summary: 'Properties needing updating or full refurbishment',
    params: { minRefurb: 'moderate_updating', sort: 'price_asc' },
  },
  {
    id: 'taste_shortlist',
    label: 'Top taste matches',
    summary: 'Ranked highest against your reference photos',
    params: { minTaste: '55', sort: 'taste_desc' },
  },
]);

const BER_ORDER = ['G', 'F', 'E2', 'E1', 'D2', 'D1', 'C3', 'C2', 'C1', 'B3', 'B2', 'B1', 'A3', 'A2', 'A1'];
const REFURB_RANK = Object.freeze({ turnkey: 0, cosmetic_refresh: 1, moderate_updating: 2, extensive_refurb: 3 });

const VALUE_LABELS = Object.freeze({
  modern_ready: 'Modern ready',
  usable_dated: 'Usable, dated',
  needs_replacing: 'Needs replacing',
  dishwasher_visible: 'Dishwasher visible',
  space_likely: 'Dishwasher space likely',
  tight_or_none: 'Tight / no dishwasher space',
  private: 'Private garden',
  partially_overlooked: 'Partially overlooked',
  heavily_overlooked: 'Heavily overlooked',
  generous: 'Generous garden',
  modest: 'Modest garden',
  compact_courtyard: 'Compact courtyard',
  driveway_multi: 'Multi-car driveway',
  driveway_single: 'Single driveway',
  garage_or_carport: 'Garage / carport',
  none_visible: 'No off-street parking visible',
  well_kept: 'Well kept',
  average: 'Average upkeep',
  tired_or_overgrown: 'Tired / overgrown',
  turnkey: 'Turnkey',
  cosmetic_refresh: 'Cosmetic refresh',
  moderate_updating: 'Moderate updating',
  extensive_refurb: 'Extensive refurb',
  bright: 'Bright',
  moderate: 'Moderate light',
  dim: 'Dim',
  modern_glazing: 'Modern glazing',
  older_glazing: 'Older glazing',
  dated_single: 'Dated single glazing',
});

function parseJson(value, fallback = null) {
  if (!value) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value) ?? fallback; } catch { return fallback; }
}

function galleryHash(images) {
  const list = Array.isArray(images) ? images : [];
  if (!list.length) return '';
  return createHash('sha256')
    .update(JSON.stringify(list.map(img => String(img?.url || img?.thumb || ''))))
    .digest('hex')
    .slice(0, 24);
}

function refsHash(refs = null) {
  const list = refs ?? listRefs();
  if (!list.length) return '';
  return createHash('sha256')
    .update(JSON.stringify(list.map(r => [r.id, r.category, r.stance, r.sha256 || '']).sort()))
    .digest('hex')
    .slice(0, 24);
}

function appliedRefsHash() {
  return String(setting('house_visual_applied_refs_hash', ''));
}

function estimateTasteScope() {
  const db = crm();
  const refs = listRefs();
  const activeCats = [...new Set(refs.map(r => r.category))];
  if (!activeCats.length) return { properties: 0, photos: 0, estCostUsd: 0 };
  const rows = db.prepare(`SELECT a.photo_result_json, vp.profile_json
    FROM house_properties p
    JOIN house_listing_analysis a ON a.property_id = p.id
    LEFT JOIN house_listing_tracking tr ON tr.property_id = p.id
    LEFT JOIN house_visual_profiles vp ON vp.property_id = p.id
    WHERE COALESCE(tr.listing_state, 'active') IN ('active', 'sale_agreed')
      AND p.status NOT IN ('closed', 'passed')
      AND a.images_json != '[]' AND a.images_json != ''`).all();
  const catCaps = { kitchen: 4, bathroom: 4, garden: 4, interior: 5 };
  const catScene = { kitchen: 'kitchen_utility', bathroom: 'washroom', garden: 'outside', interior: 'other_inside' };
  let calls = 0;
  let totalImages = 0;
  for (const r of rows) {
    const pr = parseJson(r.photo_result_json, null);
    const vp = parseJson(r.profile_json, null);
    const sceneList = vp?.photos?.length ? vp.photos : (pr?.gallery?.findings || []);
    for (const cat of activeCats) {
      const cap = catCaps[cat] || 4;
      const refsInCat = refs.filter(x => x.category === cat).length;
      const matching = sceneList.length
        ? Math.min(cap, sceneList.filter(p => p.scene === catScene[cat]).length)
        : Math.min(cap, 3);
      calls += matching;
      totalImages += matching * (1 + refsInCat);
    }
  }
  const estTokens = calls * 1200 + totalImages * 1800;
  const estCostUsd = Math.round(estTokens * 0.000000042 * 1000) / 1000;
  return { properties: rows.length, photos: calls, estCostUsd };
}

function isPaused() {
  return setting('house_visual_paused', '0') === '1';
}

function setPaused(paused) {
  setSetting('house_visual_paused', paused ? '1' : '0');
  return isPaused();
}

// ── Reference images (images as criteria) ───────────────────────────────────

async function normalizeRefImage(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('Choose a valid image file.');
  if (buffer.length > 5_000_000) throw new Error('Reference image must be under 5 MB.');
  const detected = imageMime(buffer);
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(detected)) {
    throw new Error('Reference photo must be a JPEG, PNG or WebP image.');
  }
  const rotated = sharp(buffer, { limitInputPixels: 16_000_000, animated: false }).rotate();
  const meta = await rotated.metadata();
  if ((meta.pages || 1) > 1) throw new Error('Animated images are not supported.');
  const w = meta.orientation >= 5 ? (meta.height || 0) : (meta.width || 0);
  const h = meta.orientation >= 5 ? (meta.width || 0) : (meta.height || 0);
  if (!w || !h) throw new Error('Could not read image dimensions.');

  const short = Math.min(w, h);
  const long = Math.max(w, h);
  const maxDim = 640;
  const minDim = 280;
  const padBg = { r: 246, g: 248, b: 242 };

  let pipe = rotated;
  if (short / long < minDim / maxDim) {
    pipe = pipe.resize({
      width: h > w ? minDim : maxDim,
      height: h > w ? maxDim : minDim,
      fit: 'contain',
      background: padBg,
    });
  } else if (short < minDim) {
    const scale = minDim / short;
    pipe = pipe.resize({
      width: Math.min(maxDim, Math.max(minDim, Math.round(w * scale))),
      height: Math.min(maxDim, Math.max(minDim, Math.round(h * scale))),
      fit: 'contain',
      background: padBg,
    });
  } else if (long > maxDim) {
    pipe = pipe.resize({ width: maxDim, height: maxDim, fit: 'inside' });
  }

  let out;
  let info;
  for (const q of [84, 72, 60]) {
    const res = await pipe.clone().jpeg({ quality: q }).toBuffer({ resolveWithObject: true });
    out = res.data;
    info = res.info;
    if (out.length <= MAX_REF_BYTES) break;
  }
  if (info.width < minDim || info.height < minDim) {
    const fixed = await sharp(out)
      .resize({
        width: Math.max(minDim, Math.min(maxDim, info.width)),
        height: Math.max(minDim, Math.min(maxDim, info.height)),
        fit: 'contain',
        background: padBg,
      })
      .jpeg({ quality: 78 })
      .toBuffer({ resolveWithObject: true });
    out = fixed.data;
  }
  if (out.length > MAX_REF_BYTES) throw new Error('Reference image could not be compressed under 180 KB.');
  return {
    data: out,
    mime: 'image/jpeg',
    sha256: createHash('sha256').update(out).digest('hex'),
  };
}

function listRefs() {
  return crm().prepare(`SELECT id, category, stance, label, mime, sha256, source_property_id, source_photo_no, created_at
    FROM house_visual_refs ORDER BY category, stance DESC, created_at DESC`).all();
}

function getRef(id) {
  return crm().prepare('SELECT * FROM house_visual_refs WHERE id = ?').get(String(id || '')) || null;
}

function loadRefsPayload() {
  const rows = crm().prepare('SELECT id, category, stance, label, mime, data FROM house_visual_refs ORDER BY category, stance DESC, created_at DESC').all();
  const grouped = {};
  for (const r of rows) {
    (grouped[r.category] ||= []).push({
      id: r.id,
      stance: r.stance,
      label: r.label,
      mime: r.mime,
      data: r.data.toString('base64'),
    });
  }
  return grouped;
}

async function addRef({ category, stance, label = '', buffer, sourcePropertyId = null, sourcePhotoNo = null, t = now() } = {}) {
  if (!Object.hasOwn(CATEGORIES, category)) throw new Error('Choose a valid room category.');
  if (!['like', 'avoid'].includes(stance)) throw new Error('Choose Like or Avoid.');
  const db = crm();
  const count = db.prepare('SELECT COUNT(*) n FROM house_visual_refs WHERE category = ? AND stance = ?').get(category, stance).n;
  const max = stance === 'like' ? MAX_REFS_LIKE : MAX_REFS_AVOID;
  if (count >= max) {
    throw new Error(`You can save up to ${max} "${stance === 'like' ? 'Like' : 'Avoid'}" photos for ${CATEGORIES[category]}. Remove one first.`);
  }
  const normalized = await normalizeRefImage(buffer);
  const id = uuid();
  db.prepare(`INSERT INTO house_visual_refs (id, category, stance, label, mime, data, sha256, source_property_id, source_photo_no, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      id,
      category,
      stance,
      String(label || '').trim().slice(0, 120),
      normalized.mime,
      normalized.data,
      normalized.sha256,
      sourcePropertyId || null,
      Number.isInteger(sourcePhotoNo) ? sourcePhotoNo : null,
      t,
    );
  return { id, category, stance, label: String(label || '').trim().slice(0, 120), mime: normalized.mime, sha256: normalized.sha256 };
}

async function addRefFromProperty(propertyId, photoNo, { category, stance, label = '', jobs = require('../../subscription-agent-jobs'), t = now() } = {}) {
  const num = Number(photoNo);
  if (!Number.isInteger(num) || num < 1) throw new Error('Enter a valid gallery photo number.');
  const db = crm();
  const analysis = db.prepare('SELECT images_json FROM house_listing_analysis WHERE property_id = ?').get(String(propertyId || ''));
  const images = parseJson(analysis?.images_json, []);
  const img = images[num - 1];
  if (!img || !/^https:\/\/media\.daft\.ie\//i.test(img.url || img.thumb || '')) {
    throw new Error(`Photo ${num} is not available for this property.`);
  }
  if (typeof jobs.enabled === 'function' && !jobs.enabled()) {
    throw new Error('The home worker is not enabled to fetch gallery photos.');
  }
  const fetched = await jobs.enqueueWorkerTask({
    feature: 'crm_house_daft_fetch',
    dedupeKey: `house-visual-ref:${propertyId}:${num}:${t}`,
    timeoutMs: 35000,
    payload: {
      task: 'daft_photo',
      preferFull: true,
      requiresWorkerCapability: 'daft',
      maxAttempts: 1,
      images: [img],
      meta: { houseVisualRef: propertyId },
    },
  });
  const parsed = parseJson(fetched.output, {});
  if (!parsed.ok || !parsed.data) throw new Error('Could not download that Daft gallery photo from your home worker.');
  return addRef({
    category,
    stance,
    label: label || `Photo ${num}`,
    buffer: Buffer.from(parsed.data, 'base64'),
    sourcePropertyId: propertyId,
    sourcePhotoNo: num,
    t,
  });
}

function deleteRef(id) {
  return crm().prepare('DELETE FROM house_visual_refs WHERE id = ?').run(String(id || '')).changes > 0;
}

// ── Custom visual questions ("Ask the photos") ──────────────────────────────

function estimateQueryScope(scene = 'all_photos', scope = 'active') {
  const db = crm();
  const whereState = scope === 'active'
    ? "AND COALESCE(tr.listing_state, 'active') IN ('active', 'sale_agreed') AND p.status NOT IN ('closed', 'passed')"
    : '';
  const rows = db.prepare(`SELECT a.images_json, a.photo_result_json
    FROM house_properties p
    JOIN house_listing_analysis a ON a.property_id = p.id
    LEFT JOIN house_listing_tracking tr ON tr.property_id = p.id
    WHERE a.images_json != '[]' AND a.images_json != '' ${whereState}`).all();
  let photos = 0;
  for (const r of rows) {
    const imgs = parseJson(r.images_json, []);
    const pr = parseJson(r.photo_result_json, null);
    const findings = pr?.gallery?.findings || [];
    if (scene === 'all_photos') {
      photos += Math.min(8, imgs.length);
    } else if (findings.length) {
      const cap = scene === 'other_inside' ? 8 : 10;
      photos += Math.min(cap, findings.filter(f => f.scene === scene).length);
    } else {
      photos += 3;
    }
  }
  const estCostUsd = Math.round(photos * 4400 * 0.000000042 * 1000) / 1000;
  return { properties: rows.length, photos, estCostUsd };
}

function listQueries() {
  const db = crm();
  const queries = db.prepare('SELECT * FROM house_visual_queries ORDER BY created_at DESC').all();
  const counts = db.prepare(`SELECT query_id,
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN status = 'done' AND matched = 1 THEN 1 ELSE 0 END) AS matched,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status = 'waiting' THEN 1 ELSE 0 END) AS waiting,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
    FROM house_visual_query_results GROUP BY query_id`).all();
  const byId = new Map(counts.map(c => [c.query_id, c]));
  return queries.map(q => ({ ...q, counts: byId.get(q.id) || { total: 0, done: 0, matched: 0, pending: 0, waiting: 0, failed: 0 } }));
}

function createQuery({ label, question, scene = 'all_photos', scope = 'active', jobs = require('../../subscription-agent-jobs'), useWorker = null, t = now() } = {}) {
  const cleanLabel = String(label || '').trim().slice(0, 80);
  const cleanQuestion = String(question || '').trim().slice(0, 240);
  if (cleanLabel.length < 2) throw new Error('Enter a short label for this photo filter (2–80 characters).');
  if (cleanQuestion.length < 8) throw new Error('Enter a clear yes/no question about the photos (at least 8 characters).');
  if (!Object.hasOwn(QUERY_SCENES, scene)) throw new Error('Choose which photo type to check.');
  const cleanScope = scope === 'all' ? 'all' : 'active';
  const db = crm();
  if (db.prepare('SELECT COUNT(*) n FROM house_visual_queries').get().n >= MAX_QUERIES) {
    throw new Error(`Maximum of ${MAX_QUERIES} saved photo questions reached. Delete one first.`);
  }
  const id = uuid();
  const whereState = cleanScope === 'active'
    ? "AND COALESCE(tr.listing_state, 'active') IN ('active', 'sale_agreed') AND p.status NOT IN ('closed', 'passed')"
    : '';
  const targets = db.prepare(`SELECT p.id, a.images_json
    FROM house_properties p
    JOIN house_listing_analysis a ON a.property_id = p.id
    LEFT JOIN house_listing_tracking tr ON tr.property_id = p.id
    WHERE a.images_json != '[]' AND a.images_json != '' ${whereState}`).all();

  db.transaction(() => {
    db.prepare(`INSERT INTO house_visual_queries (id, label, question, scene, scope, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, cleanLabel, cleanQuestion, scene, cleanScope, t);
    const ins = db.prepare(`INSERT OR IGNORE INTO house_visual_query_results
      (query_id, property_id, gallery_hash, status, updated_at) VALUES (?, ?, ?, 'pending', ?)`);
    for (const row of targets) {
      const imgs = parseJson(row.images_json, []);
      if (!imgs.length) continue;
      ins.run(id, row.id, galleryHash(imgs), t);
    }
  })();

  if (useWorker !== false && typeof jobs.enabled === 'function' && jobs.enabled()) {
    try { advanceQueue({ jobs, useWorker, t }); } catch {}
  }
  return { id, label: cleanLabel, question: cleanQuestion, scene, scope: cleanScope, seeded: targets.length };
}

function deleteQuery(id) {
  return crm().prepare('DELETE FROM house_visual_queries WHERE id = ?').run(String(id || '')).changes > 0;
}

// ── Queue orchestration ─────────────────────────────────────────────────────

function hasInFlight() {
  const db = crm();
  return Boolean(
    db.prepare("SELECT 1 FROM house_visual_profiles WHERE status = 'waiting' LIMIT 1").get()
    || db.prepare("SELECT 1 FROM house_visual_query_results WHERE status = 'waiting' LIMIT 1").get(),
  );
}

function scenesFromAnalysis(analysisRow, existingPhotos = null) {
  const map = {};
  const pr = parseJson(analysisRow?.photo_result_json, null);
  for (const f of (pr?.gallery?.findings || [])) {
    if (f?.number && f?.scene && f.scene !== 'unscanned') map[f.number] = f.scene;
  }
  for (const p of (existingPhotos || [])) {
    if (p?.number && p?.scene) map[p.number] = p.scene;
  }
  return map;
}

function buildSourceAttr(prop, analysisRow) {
  return {
    publisher: 'Daft.ie',
    advertiser: prop?.seller_agency || analysisRow?.seller_agency || '',
    property_type: analysisRow?.property_type || '',
    ber: analysisRow?.ber || '',
    advertised_bathrooms: analysisRow?.baths ?? prop?.baths ?? null,
  };
}

function queueProperty(propertyId, {
  interactive = true,
  force = false,
  jobs = require('../../subscription-agent-jobs'),
  t = now(),
} = {}) {
  const db = crm();
  const prop = db.prepare('SELECT id, seller_agency, baths FROM house_properties WHERE id = ?').get(String(propertyId || ''));
  if (!prop) throw new Error('Property not found.');
  const analysis = db.prepare('SELECT * FROM house_listing_analysis WHERE property_id = ?').get(prop.id);
  const images = parseJson(analysis?.images_json, []);
  if (!Array.isArray(images) || !images.length) {
    db.prepare(`INSERT INTO house_visual_profiles (property_id, version, status, error, updated_at)
      VALUES (?, ?, 'no_photos', 'No saved Daft gallery photos yet.', ?)
      ON CONFLICT(property_id) DO UPDATE SET status='no_photos', job_id=NULL, error=excluded.error, updated_at=excluded.updated_at`)
      .run(prop.id, VERSION, t);
    return { status: 'no_photos' };
  }

  const gHash = galleryHash(images);
  const currentRHash = refsHash();
  const appliedRHash = appliedRefsHash();
  const useRefs = interactive ? Boolean(currentRHash) : Boolean(appliedRHash && appliedRHash === currentRHash);
  const rHash = useRefs ? currentRHash : '';
  const prev = db.prepare('SELECT * FROM house_visual_profiles WHERE property_id = ?').get(prop.id);
  const prevProfile = parseJson(prev?.profile_json, null);
  const tasteOnly = !force && prev?.status === 'done' && prev.version === VERSION && prev.gallery_hash === gHash && prev.refs_hash !== rHash && Boolean(prevProfile) && Boolean(rHash);
  const mode = tasteOnly ? 'taste_only' : 'full';
  const refsPayload = useRefs ? loadRefsPayload() : {};
  const existingPhotos = tasteOnly ? (prevProfile?.photos || []) : [];
  const scenes = scenesFromAnalysis(analysis, existingPhotos);

  const { jobId } = jobs.enqueue({
    feature: FEATURE,
    dedupeKey: `house-visual:v${VERSION}:${prop.id}:${mode}:${gHash}:${rHash || 'noref'}:${force ? t : Math.floor(t / 300)}`,
    mode: 'raw_output',
    payload: {
      task: 'daft_visual',
      subtask: 'property',
      mode,
      requiresWorkerCapability: 'daft_visual',
      maxAttempts: 1,
      propertyId: prop.id,
      galleryHash: gHash,
      refsHash: rHash,
      images,
      scenes,
      existingPhotos,
      priorGallery: parseJson(analysis?.photo_result_json, null)?.gallery || null,
      source: buildSourceAttr(prop, analysis),
      refs: refsPayload,
      meta: { houseVisual: prop.id, ...(interactive ? {} : { background: true }) },
    },
  });

  db.prepare(`INSERT INTO house_visual_profiles (property_id, version, gallery_hash, refs_hash, status, job_id, queued_at, error, updated_at)
    VALUES (?, ?, ?, ?, 'waiting', ?, ?, '', ?)
    ON CONFLICT(property_id) DO UPDATE SET
      version=excluded.version, gallery_hash=excluded.gallery_hash, refs_hash=excluded.refs_hash,
      status='waiting', job_id=excluded.job_id, queued_at=excluded.queued_at, error='', updated_at=excluded.updated_at`)
    .run(prop.id, VERSION, gHash, rHash, jobId, t, t);

  return { status: 'waiting', mode, jobId };
}

function queueCustomQueryJob(queryRow, resultRow, { jobs = require('../../subscription-agent-jobs'), t = now() } = {}) {
  const db = crm();
  const prop = db.prepare('SELECT id, seller_agency, baths FROM house_properties WHERE id = ?').get(resultRow.property_id);
  const analysis = db.prepare('SELECT * FROM house_listing_analysis WHERE property_id = ?').get(resultRow.property_id);
  const images = parseJson(analysis?.images_json, []);
  if (!prop || !images.length) {
    db.prepare("UPDATE house_visual_query_results SET status = 'skipped', updated_at = ? WHERE query_id = ? AND property_id = ?")
      .run(t, queryRow.id, resultRow.property_id);
    return null;
  }
  const vp = db.prepare('SELECT profile_json FROM house_visual_profiles WHERE property_id = ?').get(prop.id);
  const scenes = scenesFromAnalysis(analysis, parseJson(vp?.profile_json, null)?.photos || []);
  const { jobId } = jobs.enqueue({
    feature: FEATURE,
    dedupeKey: `house-visual-q:${queryRow.id}:${prop.id}:${resultRow.gallery_hash}`,
    mode: 'raw_output',
    payload: {
      task: 'daft_visual',
      subtask: 'custom_query',
      requiresWorkerCapability: 'daft_visual',
      maxAttempts: 1,
      queryId: queryRow.id,
      propertyId: prop.id,
      scene: queryRow.scene,
      question: queryRow.question,
      images,
      scenes,
      source: buildSourceAttr(prop, analysis),
      meta: { houseVisualQuery: queryRow.id, background: true },
    },
  });
  db.prepare("UPDATE house_visual_query_results SET status = 'waiting', job_id = ?, queued_at = ?, error = '', updated_at = ? WHERE query_id = ? AND property_id = ?")
    .run(jobId, t, t, queryRow.id, prop.id);
  return { status: 'waiting', jobId, queryId: queryRow.id, propertyId: prop.id };
}

function queueAllMissing({ includeRemoved = false, force = false, t = now() } = {}) {
  const db = crm();
  const currentRHash = refsHash();
  const appliedRHash = appliedRefsHash();
  const targetRHash = appliedRHash && appliedRHash === currentRHash ? appliedRHash : '';
  const whereState = includeRemoved
    ? ''
    : "AND COALESCE(tr.listing_state, 'active') IN ('active', 'sale_agreed') AND p.status NOT IN ('closed', 'passed')";
  const rows = db.prepare(`SELECT p.id, a.images_json, vp.status AS vp_status, vp.version, vp.gallery_hash, vp.refs_hash
    FROM house_properties p
    JOIN house_listing_analysis a ON a.property_id = p.id
    LEFT JOIN house_listing_tracking tr ON tr.property_id = p.id
    LEFT JOIN house_visual_profiles vp ON vp.property_id = p.id
    WHERE a.images_json != '[]' AND a.images_json != '' ${whereState}`).all();

  let queued = 0;
  const upsert = db.prepare(`INSERT INTO house_visual_profiles (property_id, version, gallery_hash, refs_hash, status, error, updated_at)
    VALUES (?, ?, ?, ?, 'queued', '', ?)
    ON CONFLICT(property_id) DO UPDATE SET status='queued', error='', updated_at=excluded.updated_at`);
  for (const r of rows) {
    if (r.vp_status === 'waiting') continue;
    const gHash = galleryHash(parseJson(r.images_json, []));
    const current = r.vp_status === 'done' && r.version === VERSION && r.gallery_hash === gHash && (!targetRHash || r.refs_hash === targetRHash);
    if (current && !force) continue;
    upsert.run(r.id, VERSION, gHash, targetRHash, t);
    queued++;
  }
  return queued;
}

function applyRefs({ jobs = require('../../subscription-agent-jobs'), useWorker = null, t = now() } = {}) {
  const current = refsHash();
  setSetting('house_visual_applied_refs_hash', current);
  if (!current) {
    crm().prepare(`UPDATE house_visual_profiles
      SET taste_json = ?, refs_hash = '', updated_at = ?`).run(
      JSON.stringify({ overall_score: null, categories: {} }),
      t,
    );
    return { applied: true, cleared: true, queued: 0 };
  }
  const queued = queueAllMissing({ includeRemoved: false, force: false, t });
  if (useWorker !== false && typeof jobs.enabled === 'function' && jobs.enabled()) {
    try { advanceQueue({ jobs, useWorker, t }); } catch {}
  }
  return { applied: true, cleared: false, queued };
}

function scrubJobRefs(jobId) {
  if (!jobId) return;
  try {
    require('../../db').hub().prepare(`UPDATE subscription_agent_jobs
      SET payload = json_remove(payload, '$.refs')
      WHERE id = ? AND feature = ?`).run(String(jobId), FEATURE);
  } catch {}
}

function collectPending({ jobs = require('../../subscription-agent-jobs'), t = now() } = {}) {
  const db = crm();
  let collected = 0;

  const waitingProfiles = db.prepare("SELECT * FROM house_visual_profiles WHERE status = 'waiting'").all();
  for (const row of waitingProfiles) {
    const job = row.job_id ? jobs.getJob(row.job_id) : null;
    if (job?.status === 'completed') {
      try {
        const out = parseJson(job.result?.output, null);
        if (!out || out.kind !== 'daft_visual') throw new Error('Visual analysis returned an unreadable reply.');
        const stats = out.stats || {};
        if (Number.isSafeInteger(stats.budget_tokens) && stats.budget_tokens >= 0) {
          setSetting('house_jev_budget_tokens', String(stats.budget_tokens));
        }
        if (Number.isSafeInteger(stats.budget_limit) && stats.budget_limit > 0) {
          setSetting('house_jev_budget_limit', String(stats.budget_limit));
        }
        if (out.mode === 'taste_only') {
          db.prepare(`UPDATE house_visual_profiles
            SET status='done', job_id=NULL, taste_json=?, stats_json=?, error='', updated_at=?
            WHERE property_id=?`).run(
            JSON.stringify(out.taste || { overall_score: null, categories: {} }),
            JSON.stringify(stats),
            t,
            row.property_id,
          );
        } else {
          if (!out.profile) {
            db.prepare(`UPDATE house_visual_profiles
              SET status='failed', job_id=NULL, stats_json=?, error=?, updated_at=?
              WHERE property_id=?`).run(JSON.stringify(stats), stats.warning || 'Jev could not inspect these photos.', t, row.property_id);
          } else {
            db.prepare(`UPDATE house_visual_profiles
              SET status='done', job_id=NULL, profile_json=?, taste_json=?, stats_json=?, error='', updated_at=?
              WHERE property_id=?`).run(
              JSON.stringify(out.profile),
              JSON.stringify(out.taste || { overall_score: null, categories: {} }),
              JSON.stringify(stats),
              t,
              row.property_id,
            );
          }
        }
      } catch (err) {
        db.prepare("UPDATE house_visual_profiles SET status='failed', job_id=NULL, error=?, updated_at=? WHERE property_id=?")
          .run(String(err.message).slice(0, 300), t, row.property_id);
      }
      scrubJobRefs(row.job_id);
      collected++;
    } else if (!job || job.status === 'failed') {
      db.prepare("UPDATE house_visual_profiles SET status='failed', job_id=NULL, error=?, updated_at=? WHERE property_id=?")
        .run(String(job?.error || 'Visual analysis job failed on home worker.').slice(0, 300), t, row.property_id);
      scrubJobRefs(row.job_id);
      collected++;
    } else if (row.queued_at && t - row.queued_at >= JOB_TIMEOUT) {
      db.prepare("UPDATE house_visual_profiles SET status='failed', job_id=NULL, error='Timed out waiting for home worker.', updated_at=? WHERE property_id=?")
        .run(t, row.property_id);
      scrubJobRefs(row.job_id);
      collected++;
    }
  }

  const waitingQueries = db.prepare("SELECT * FROM house_visual_query_results WHERE status = 'waiting'").all();
  for (const row of waitingQueries) {
    const job = row.job_id ? jobs.getJob(row.job_id) : null;
    if (job?.status === 'completed') {
      try {
        const out = parseJson(job.result?.output, null);
        if (!out || out.kind !== 'daft_visual_query') throw new Error('Custom photo question returned an unreadable reply.');
        const stats = out.stats || {};
        if (Number.isSafeInteger(stats.budget_tokens) && stats.budget_tokens >= 0) {
          setSetting('house_jev_budget_tokens', String(stats.budget_tokens));
        }
        db.prepare(`UPDATE house_visual_query_results
          SET status='done', job_id=NULL, matched=?, max_score=?, matched_photos_json=?, checked_photos=?, error='', updated_at=?
          WHERE query_id=? AND property_id=?`).run(
          out.matched ? 1 : 0,
          Number.isFinite(out.max_score) ? out.max_score : 0,
          JSON.stringify(Array.isArray(out.matched_photos) ? out.matched_photos : []),
          Number(out.checked_photos || 0),
          t,
          row.query_id,
          row.property_id,
        );
      } catch (err) {
        db.prepare("UPDATE house_visual_query_results SET status='failed', job_id=NULL, error=?, updated_at=? WHERE query_id=? AND property_id=?")
          .run(String(err.message).slice(0, 300), t, row.query_id, row.property_id);
      }
      collected++;
    } else if (!job || job.status === 'failed') {
      db.prepare("UPDATE house_visual_query_results SET status='failed', job_id=NULL, error=?, updated_at=? WHERE query_id=? AND property_id=?")
        .run(String(job?.error || 'Custom question job failed.').slice(0, 300), t, row.query_id, row.property_id);
      collected++;
    } else if (row.queued_at && t - row.queued_at >= JOB_TIMEOUT) {
      db.prepare("UPDATE house_visual_query_results SET status='failed', job_id=NULL, error='Timed out waiting for home worker.', updated_at=? WHERE query_id=? AND property_id=?")
        .run(t, row.query_id, row.property_id);
      collected++;
    }
  }

  return collected;
}

function advanceQueue({ jobs = require('../../subscription-agent-jobs'), useWorker = null, t = now() } = {}) {
  collectPending({ jobs, t });
  const workerEnabled = useWorker !== null ? Boolean(useWorker) : (typeof jobs.enabled === 'function' && jobs.enabled());
  if (!workerEnabled || isPaused() || hasInFlight()) return null;
  if (typeof jobs.hasHighPriorityPending === 'function' && jobs.hasHighPriorityPending(28)) return null;

  const db = crm();
  // 1. Pending custom visual question results (active / sale agreed first).
  const nextQuery = db.prepare(`SELECT qr.*, q.question, q.scene
    FROM house_visual_query_results qr
    JOIN house_visual_queries q ON q.id = qr.query_id
    LEFT JOIN house_listing_tracking tr ON tr.property_id = qr.property_id
    WHERE qr.status = 'pending'
    ORDER BY COALESCE(tr.listing_state, 'active') IN ('active','sale_agreed') DESC, q.created_at DESC, qr.updated_at ASC
    LIMIT 1`).get();
  if (nextQuery) {
    const qRes = queueCustomQueryJob(
      { id: nextQuery.query_id, question: nextQuery.question, scene: nextQuery.scene },
      nextQuery,
      { jobs, t },
    );
    if (qRes) return { kind: 'custom_query', ...qRes };
  }

  // 2. Explicitly queued property visual profiles.
  const nextQueued = db.prepare(`SELECT vp.property_id
    FROM house_visual_profiles vp
    LEFT JOIN house_listing_tracking tr ON tr.property_id = vp.property_id
    WHERE vp.status = 'queued'
    ORDER BY COALESCE(tr.listing_state, 'active') IN ('active','sale_agreed') DESC, vp.updated_at ASC
    LIMIT 1`).get();
  if (nextQueued) {
    return { kind: 'profile', ...queueProperty(nextQueued.property_id, { interactive: false, jobs, t }), propertyId: nextQueued.property_id };
  }

  // 3. Auto-backfill active & sale-agreed properties with Daft galleries.
  const currentRHash = refsHash();
  const appliedRHash = appliedRefsHash();
  const targetRHash = appliedRHash && appliedRHash === currentRHash ? appliedRHash : '';
  const candidates = db.prepare(`SELECT p.id, a.images_json, vp.status, vp.version, vp.gallery_hash, vp.refs_hash, vp.updated_at
    FROM house_properties p
    JOIN house_listing_analysis a ON a.property_id = p.id
    LEFT JOIN house_listing_tracking tr ON tr.property_id = p.id
    LEFT JOIN house_visual_profiles vp ON vp.property_id = p.id
    WHERE COALESCE(tr.listing_state, 'active') IN ('active', 'sale_agreed')
      AND p.status NOT IN ('closed', 'passed')
      AND a.images_json != '[]' AND a.images_json != ''
    ORDER BY vp.property_id IS NULL DESC, p.updated_at DESC`).all();

  for (const c of candidates) {
    if (c.status === 'waiting' || c.status === 'no_photos') continue;
    if (c.status === 'failed' && c.updated_at && t - c.updated_at < FAILED_RETRY_SEC) continue;
    const gHash = galleryHash(parseJson(c.images_json, []));
    const upToDate = c.status === 'done' && c.version === VERSION && c.gallery_hash === gHash && (!targetRHash || c.refs_hash === targetRHash);
    if (!upToDate) {
      return { kind: 'backfill', ...queueProperty(c.id, { interactive: false, jobs, t }), propertyId: c.id };
    }
  }
  return null;
}

function onJobCompleted(jobId, opts = {}) {
  void jobId;
  return advanceQueue(opts);
}

function tick(opts = {}) {
  return advanceQueue(opts);
}

// ── Hydration, stats & filtering ────────────────────────────────────────────

function hydrateProfile(row) {
  if (!row) return null;
  return {
    property_id: row.property_id,
    version: row.version,
    gallery_hash: row.gallery_hash,
    refs_hash: row.refs_hash,
    status: row.status,
    profile: parseJson(row.profile_json, null),
    taste: parseJson(row.taste_json, null),
    stats: parseJson(row.stats_json, null),
    error: row.error || '',
    updated_at: row.updated_at,
  };
}

function getForProperty(propertyId) {
  const db = crm();
  const row = db.prepare('SELECT * FROM house_visual_profiles WHERE property_id = ?').get(String(propertyId || ''));
  const queryHits = db.prepare(`SELECT q.id, q.label, q.question, q.scene, r.status, r.matched, r.max_score, r.matched_photos_json, r.checked_photos
    FROM house_visual_query_results r
    JOIN house_visual_queries q ON q.id = r.query_id
    WHERE r.property_id = ?
    ORDER BY q.created_at DESC`).all(String(propertyId || '')).map(r => ({
    ...r,
    matched: Boolean(r.matched),
    matched_photos: parseJson(r.matched_photos_json, []),
  }));
  const hydrated = hydrateProfile(row);
  if (!hydrated && !queryHits.length) return null;
  return { ...(hydrated || { property_id: propertyId, status: 'idle', profile: null, taste: null, stats: null, error: '' }), query_hits: queryHits };
}

function getMap() {
  const db = crm();
  const map = new Map();
  for (const row of db.prepare('SELECT * FROM house_visual_profiles').all()) {
    map.set(row.property_id, hydrateProfile(row));
  }
  const qMap = new Map();
  for (const r of db.prepare(`SELECT r.property_id, q.id, q.label, r.status, r.matched, r.max_score, r.matched_photos_json
    FROM house_visual_query_results r JOIN house_visual_queries q ON q.id = r.query_id`).all()) {
    if (!qMap.has(r.property_id)) qMap.set(r.property_id, []);
    qMap.get(r.property_id).push({
      id: r.id,
      label: r.label,
      status: r.status,
      matched: Boolean(r.matched),
      max_score: r.max_score,
      matched_photos: parseJson(r.matched_photos_json, []),
    });
  }
  return { profiles: map, queryHits: qMap };
}

function summaryStats() {
  const db = crm();
  const currentRHash = refsHash();
  const appliedRHash = appliedRefsHash();
  const targetRHash = appliedRHash && appliedRHash === currentRHash ? appliedRHash : '';
  const rows = db.prepare(`SELECT p.id, p.status AS stage, COALESCE(tr.listing_state, 'active') AS listing_state,
      a.images_json, vp.status AS vp_status, vp.version, vp.gallery_hash, vp.refs_hash
    FROM house_properties p
    LEFT JOIN house_listing_analysis a ON a.property_id = p.id
    LEFT JOIN house_listing_tracking tr ON tr.property_id = p.id
    LEFT JOIN house_visual_profiles vp ON vp.property_id = p.id`).all();

  const stats = {
    totalWithGallery: 0, analysed: 0, stale: 0, queued: 0, waiting: 0, failed: 0, unanalysed: 0,
    activeTotal: 0, activeAnalysed: 0,
    paused: isPaused(),
    budgetTokens: Number(setting('house_jev_budget_tokens', 0)) || 0,
    budgetLimit: Number(setting('house_jev_budget_limit', DEFAULT_BUDGET_LIMIT)) || DEFAULT_BUDGET_LIMIT,
    refsCount: db.prepare('SELECT COUNT(*) n FROM house_visual_refs').get().n,
    refsUnapplied: currentRHash !== appliedRHash,
    appliedRefsHash: appliedRHash,
    refsEstimate: estimateTasteScope(),
    queriesCount: db.prepare('SELECT COUNT(*) n FROM house_visual_queries').get().n,
  };
  for (const r of rows) {
    const imgs = parseJson(r.images_json, []);
    if (!imgs.length) continue;
    stats.totalWithGallery++;
    const isActive = ['active', 'sale_agreed'].includes(r.listing_state) && !['closed', 'passed'].includes(r.stage);
    if (isActive) stats.activeTotal++;
    if (r.vp_status === 'done') {
      stats.analysed++;
      if (isActive) stats.activeAnalysed++;
      const gHash = galleryHash(imgs);
      if (r.version !== VERSION || r.gallery_hash !== gHash || (targetRHash && r.refs_hash !== targetRHash)) stats.stale++;
    } else if (r.vp_status === 'waiting') {
      stats.waiting++;
    } else if (r.vp_status === 'queued') {
      stats.queued++;
    } else if (r.vp_status === 'failed') {
      stats.failed++;
    } else {
      stats.unanalysed++;
    }
  }
  return stats;
}

const parseIntParam = v => (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : null);
const flag = v => v === '1' || v === 'true' || v === 'on';

function berIndex(ber) {
  const clean = String(ber || '').trim().toUpperCase();
  if (!clean) return -1;
  const idx = BER_ORDER.indexOf(clean);
  if (idx >= 0) return idx;
  return BER_ORDER.indexOf(`${clean}1`);
}

function heatingKindFromRow(p) {
  const parsed = parseJson(p.listing_heating, null);
  return parsed?.kind || 'unlisted';
}

function formatPhotoRef(photos) {
  if (!Array.isArray(photos) || !photos.length) return '';
  const uniq = [...new Set(photos.filter(n => Number.isInteger(n) && n > 0))].slice(0, 3);
  if (!uniq.length) return '';
  return uniq.length === 1 ? `Photo ${uniq[0]}` : `Photos ${uniq.join(', ')}`;
}

function propertyVisualEvidence(vp, matchedQueries) {
  const chips = [];
  const prof = vp?.profile;
  if (!prof) return chips;
  if (prof.outside?.garden_privacy?.value === 'private') {
    chips.push({ label: 'Private garden', photo: formatPhotoRef(prof.outside.garden_privacy.photos), tone: 'good' });
  } else if (prof.outside?.garden_privacy?.value === 'heavily_overlooked') {
    chips.push({ label: 'Overlooked garden', photo: formatPhotoRef(prof.outside.garden_privacy.photos), tone: 'warn' });
  }
  if (prof.washroom?.walk_in_shower?.present) {
    chips.push({ label: 'Walk-in shower', photo: formatPhotoRef(prof.washroom.walk_in_shower.photos), tone: 'good' });
  }
  if (prof.interior?.two_desk_space?.present) {
    chips.push({ label: 'Space for 2 desks', photo: formatPhotoRef(prof.interior.two_desk_space.photos), tone: 'good' });
  } else if (prof.interior?.usable_home_office?.present) {
    chips.push({ label: 'Usable home office', photo: formatPhotoRef(prof.interior.usable_home_office.photos), tone: 'good' });
  }
  if (prof.kitchen?.dishwasher?.value === 'dishwasher_visible') {
    chips.push({ label: 'Dishwasher visible', photo: formatPhotoRef(prof.kitchen.dishwasher.photos), tone: 'good' });
  } else if (prof.kitchen?.dishwasher?.value === 'space_likely') {
    chips.push({ label: 'Dishwasher space likely', photo: formatPhotoRef(prof.kitchen.dishwasher.photos), tone: 'neutral' });
  }
  if (prof.kitchen?.utility_room?.present) {
    chips.push({ label: 'Utility room', photo: formatPhotoRef(prof.kitchen.utility_room.photos), tone: 'good' });
  }
  if (prof.kitchen?.island_or_dining?.present) {
    chips.push({ label: 'Island / dining kitchen', photo: formatPhotoRef(prof.kitchen.island_or_dining.photos), tone: 'good' });
  }
  if (prof.outside?.side_entrance?.present) {
    chips.push({ label: 'Side entrance', photo: formatPhotoRef(prof.outside.side_entrance.photos), tone: 'good' });
  }
  if (prof.outside?.shed?.present) {
    chips.push({ label: 'Shed / outbuilding', photo: formatPhotoRef(prof.outside.shed.photos), tone: 'neutral' });
  }
  if (prof.interior?.open_plan_living?.present) {
    chips.push({ label: 'Open-plan living', photo: formatPhotoRef(prof.interior.open_plan_living.photos), tone: 'good' });
  }
  if (prof.interior?.refurbishment_level?.value === 'extensive_refurb') {
    chips.push({ label: 'Extensive refurb', photo: formatPhotoRef(prof.interior.refurbishment_level.photos), tone: 'warn' });
  } else if (prof.interior?.refurbishment_level?.value === 'turnkey') {
    chips.push({ label: 'Turnkey interior', photo: formatPhotoRef(prof.interior.refurbishment_level.photos), tone: 'good' });
  }
  for (const mq of (matchedQueries || [])) {
    if (mq.matched) {
      chips.push({ label: mq.label, photo: formatPhotoRef(mq.matched_photos.map(h => h.number)), tone: 'good' });
    }
  }
  return chips;
}

function buildFilterUrl(basePath, paramsObj) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(paramsObj)) {
    if (Array.isArray(v)) {
      for (const item of v) if (item) qs.append(k, item);
    } else if (v != null && v !== '' && v !== false) {
      qs.set(k, String(v));
    }
  }
  const s = qs.toString();
  return s ? `${basePath}?${s}` : basePath;
}

function filterAndRank(properties, rawQuery = {}, { basePath = '/house/filter', maps = null, queries = null } = {}) {
  const dataMaps = maps || getMap();
  const savedQueries = queries || listQueries();
  const queryById = new Map(savedQueries.map(q => [q.id, q]));

  const presetId = typeof rawQuery.preset === 'string' && PRESETS.some(p => p.id === rawQuery.preset) ? rawQuery.preset : '';
  const presetObj = PRESETS.find(p => p.id === presetId);
  const merged = presetObj ? { ...presetObj.params, ...rawQuery } : { ...rawQuery };

  const f = {
    preset: presetId,
    q: typeof merged.q === 'string' ? merged.q.trim().slice(0, 200) : '',
    sort: ['visual_fit', 'taste_desc', 'price_asc', 'price_desc', 'commute_asc', 'recent'].includes(merged.sort) ? merged.sort : 'visual_fit',
    stage: typeof merged.stage === 'string' ? merged.stage.trim() : '',
    listingStatus: ['active', 'sale_agreed', 'removed', 'sold', 'price_changed', 'needs_attention'].includes(merged.listingStatus) ? merged.listingStatus : '',
    minPrice: parseIntParam(merged.minPrice),
    maxPrice: parseIntParam(merged.maxPrice),
    minBeds: parseIntParam(merged.minBeds),
    minBaths: parseIntParam(merged.minBaths),
    realTwoBaths: flag(merged.realTwoBaths),
    maxCommute: parseIntParam(merged.maxCommute),
    minBroadband: ['full_fibre', 'gigabit'].includes(merged.minBroadband) ? merged.minBroadband : '',
    minBer: BER_ORDER.includes(String(merged.minBer || '').toUpperCase()) ? String(merged.minBer).toUpperCase() : '',
    propertyType: typeof merged.propertyType === 'string' ? merged.propertyType.trim().slice(0, 60) : '',
    heating: ['gas', 'heat_pump', 'oil', 'electric', 'district', 'unlisted'].includes(merged.heating) ? merged.heating : '',
    excludeOil: flag(merged.excludeOil),
    includeUnanalysed: flag(merged.includeUnanalysed),
    // Must-have visual toggles
    privateGarden: flag(merged.privateGarden),
    walkInShower: flag(merged.walkInShower),
    hasOffice: flag(merged.hasOffice),
    twoDesks: flag(merged.twoDesks),
    dishwasherOk: flag(merged.dishwasherOk),
    utilityRoom: flag(merged.utilityRoom),
    kitchenIsland: flag(merged.kitchenIsland),
    sideEntrance: flag(merged.sideEntrance),
    offStreetParking: flag(merged.offStreetParking),
    gardenShed: flag(merged.gardenShed),
    openPlan: flag(merged.openPlan),
    brightInterior: flag(merged.brightInterior),
    washroomWindow: flag(merged.washroomWindow),
    bathPresent: flag(merged.bathPresent),
    // Quality & condition selects
    gardenPrivacy: ['private', 'not_heavy', 'heavily_overlooked'].includes(merged.gardenPrivacy) ? merged.gardenPrivacy : '',
    gardenSize: ['generous', 'modest_plus', 'compact_courtyard'].includes(merged.gardenSize) ? merged.gardenSize : '',
    kitchenQuality: ['modern_ready', 'usable_plus', 'needs_replacing'].includes(merged.kitchenQuality) ? merged.kitchenQuality : '',
    bathroomQuality: ['modern_ready', 'usable_plus', 'needs_replacing'].includes(merged.bathroomQuality) ? merged.bathroomQuality : '',
    maxRefurb: Object.hasOwn(REFURB_RANK, merged.maxRefurb) ? merged.maxRefurb : '',
    minRefurb: Object.hasOwn(REFURB_RANK, merged.minRefurb) ? merged.minRefurb : '',
    glazing: ['modern_glazing', 'not_single', 'dated_single'].includes(merged.glazing) ? merged.glazing : '',
    exteriorCondition: ['well_kept', 'average_plus', 'tired_or_overgrown'].includes(merged.exteriorCondition) ? merged.exteriorCondition : '',
    // Taste & custom questions
    minTaste: parseIntParam(merged.minTaste),
    tasteCategory: ['overall', 'kitchen', 'bathroom', 'interior', 'garden'].includes(merged.tasteCategory) ? merged.tasteCategory : 'overall',
    customQuery: [...new Set([merged.customQuery].flat().filter(id => typeof id === 'string' && queryById.has(id)))],
  };

  const hasVisualFilter = Boolean(
    f.privateGarden || f.walkInShower || f.hasOffice || f.twoDesks || f.dishwasherOk || f.utilityRoom ||
    f.kitchenIsland || f.sideEntrance || f.offStreetParking || f.gardenShed || f.openPlan ||
    f.brightInterior || f.washroomWindow || f.bathPresent || f.gardenPrivacy || f.gardenSize ||
    f.kitchenQuality || f.bathroomQuality || f.maxRefurb || f.minRefurb || f.glazing || f.exteriorCondition ||
    f.minTaste != null || f.customQuery.length,
  );
  const searchLower = f.q.toLowerCase();
  const minBerIdx = f.minBer ? BER_ORDER.indexOf(f.minBer) : -1;

  const visible = [];
  let hiddenUnanalysed = 0;

  for (const p of properties) {
    const vp = dataMaps.profiles.get(p.id) || null;
    const prof = vp?.status === 'done' ? vp.profile : null;
    const taste = vp?.status === 'done' ? vp.taste : null;
    const qHits = dataMaps.queryHits.get(p.id) || [];

    // Fundamentals check first.
    if (f.stage && p.status !== f.stage) continue;
    if (f.listingStatus) {
      const tr = p.tracking;
      if (f.listingStatus === 'active' && tr?.listing_state !== 'active') continue;
      if (f.listingStatus === 'sale_agreed' && tr?.listing_state !== 'sale_agreed') continue;
      if (f.listingStatus === 'removed' && tr?.listing_state !== 'removed') continue;
      if (f.listingStatus === 'sold' && !(tr?.listing_state === 'sold' || tr?.sold_status === 'found')) continue;
      if (f.listingStatus === 'price_changed' && !tr?.latest_price_change) continue;
      if (f.listingStatus === 'needs_attention' && tr?.assess_status !== 'needs_attention' && !tr?.check_error && !tr?.sold_check_error) continue;
    }
    if (searchLower && ![p.title, p.address, p.eircode, p.seller_agency, p.listing_property_type].filter(Boolean).join(' ').toLowerCase().includes(searchLower)) continue;
    if (f.minPrice != null && (p.asking_price == null || p.asking_price < f.minPrice)) continue;
    if (f.maxPrice != null && (p.asking_price == null || p.asking_price > f.maxPrice)) continue;
    if (f.minBeds != null && (p.beds == null || p.beds < f.minBeds)) continue;

    const effectiveBaths = p.confirmed_baths ?? p.baths;
    if (f.minBaths != null && (effectiveBaths == null || effectiveBaths < f.minBaths)) continue;
    if (f.realTwoBaths) {
      const isConfirmedTwo = Number.isInteger(p.confirmed_baths) && p.confirmed_baths >= 2;
      const isPhotoTwo = !Number.isInteger(p.confirmed_baths) && (p.bathroom_verdict === 'two_plus_full' || (Number.isInteger(p.full_bathrooms_visible) && p.full_bathrooms_visible >= 2));
      if (!isConfirmedTwo && !isPhotoTwo) continue;
    }

    const amEst = p.commute?.am_max ?? p.commute?.am_min;
    if (f.maxCommute != null && (amEst == null || amEst > f.maxCommute)) continue;
    if (f.minBroadband) {
      const bb = p.broadband?.status === 'ok' ? p.broadband : null;
      const okBb = bb && (
        (f.minBroadband === 'full_fibre' && bb.full_fibre)
        || (f.minBroadband === 'gigabit' && bb.full_fibre && (bb.max_speed_mbps || 0) >= 1000)
      );
      if (!okBb) continue;
    }
    if (minBerIdx >= 0 && berIndex(p.listing_ber) < minBerIdx) continue;
    if (f.propertyType && !String(p.listing_property_type || '').toLowerCase().includes(f.propertyType.toLowerCase())) continue;

    const heatKind = heatingKindFromRow(p);
    const hasOil = p.oil_tank_visible === true || p.heating_verdict === 'oil_tank_visible' || heatKind === 'oil';
    if (f.excludeOil && hasOil) continue;
    if (f.heating && (f.heating === 'oil' ? !hasOil : heatKind !== f.heating)) continue;

    // Visual filters.
    if (hasVisualFilter && !prof) {
      hiddenUnanalysed++;
      if (!f.includeUnanalysed) continue;
    } else if (prof) {
      if (f.privateGarden && prof.outside?.garden_privacy?.value !== 'private') continue;
      if (f.walkInShower && !prof.washroom?.walk_in_shower?.present) continue;
      if (f.hasOffice && !prof.interior?.usable_home_office?.present) continue;
      if (f.twoDesks && !prof.interior?.two_desk_space?.present) continue;
      if (f.dishwasherOk && !['dishwasher_visible', 'space_likely'].includes(prof.kitchen?.dishwasher?.value)) continue;
      if (f.utilityRoom && !prof.kitchen?.utility_room?.present) continue;
      if (f.kitchenIsland && !prof.kitchen?.island_or_dining?.present) continue;
      if (f.sideEntrance && !prof.outside?.side_entrance?.present) continue;
      if (f.offStreetParking && !['driveway_multi', 'driveway_single', 'garage_or_carport'].includes(prof.outside?.parking?.value)) continue;
      if (f.gardenShed && !prof.outside?.shed?.present) continue;
      if (f.openPlan && !prof.interior?.open_plan_living?.present) continue;
      if (f.brightInterior && prof.interior?.natural_light?.value !== 'bright') continue;
      if (f.washroomWindow && !prof.washroom?.window?.present) continue;
      if (f.bathPresent && !prof.washroom?.bath_present?.present) continue;

      if (f.gardenPrivacy === 'private' && prof.outside?.garden_privacy?.value !== 'private') continue;
      if (f.gardenPrivacy === 'not_heavy' && (!prof.outside?.garden_privacy || prof.outside.garden_privacy.value === 'heavily_overlooked')) continue;
      if (f.gardenPrivacy === 'heavily_overlooked' && prof.outside?.garden_privacy?.value !== 'heavily_overlooked') continue;

      if (f.gardenSize === 'generous' && prof.outside?.garden_size?.value !== 'generous') continue;
      if (f.gardenSize === 'modest_plus' && !['generous', 'modest'].includes(prof.outside?.garden_size?.value)) continue;
      if (f.gardenSize === 'compact_courtyard' && prof.outside?.garden_size?.value !== 'compact_courtyard') continue;

      if (f.kitchenQuality === 'modern_ready' && prof.kitchen?.quality?.value !== 'modern_ready') continue;
      if (f.kitchenQuality === 'usable_plus' && !['modern_ready', 'usable_dated'].includes(prof.kitchen?.quality?.value)) continue;
      if (f.kitchenQuality === 'needs_replacing' && prof.kitchen?.quality?.value !== 'needs_replacing') continue;

      if (f.bathroomQuality === 'modern_ready' && prof.washroom?.quality?.value !== 'modern_ready') continue;
      if (f.bathroomQuality === 'usable_plus' && !['modern_ready', 'usable_dated'].includes(prof.washroom?.quality?.value)) continue;
      if (f.bathroomQuality === 'needs_replacing' && prof.washroom?.quality?.value !== 'needs_replacing') continue;

      const rRank = prof.summary_scores?.refurb_rank;
      if (f.maxRefurb && (rRank == null || rRank > REFURB_RANK[f.maxRefurb])) continue;
      if (f.minRefurb && (rRank == null || rRank < REFURB_RANK[f.minRefurb])) continue;

      if (f.glazing === 'modern_glazing' && prof.interior?.glazing?.value !== 'modern_glazing') continue;
      if (f.glazing === 'not_single' && (!prof.interior?.glazing || prof.interior.glazing.value === 'dated_single')) continue;
      if (f.glazing === 'dated_single' && prof.interior?.glazing?.value !== 'dated_single') continue;

      if (f.exteriorCondition === 'well_kept' && prof.outside?.exterior_condition?.value !== 'well_kept') continue;
      if (f.exteriorCondition === 'average_plus' && !['well_kept', 'average'].includes(prof.outside?.exterior_condition?.value)) continue;
      if (f.exteriorCondition === 'tired_or_overgrown' && prof.outside?.exterior_condition?.value !== 'tired_or_overgrown') continue;
    }

    const tasteScore = f.tasteCategory === 'overall'
      ? (taste?.overall_score ?? null)
      : (taste?.categories?.[f.tasteCategory]?.score ?? null);
    if (f.minTaste != null && (tasteScore == null || tasteScore < f.minTaste)) continue;

    if (f.customQuery.length) {
      const okAll = f.customQuery.every(qId => qHits.some(h => h.id === qId && h.status === 'done' && h.matched));
      if (!okAll) continue;
    }

    const baseScore = prof?.summary_scores?.base_visual_score ?? null;
    const fitScore = baseScore != null
      ? (tasteScore != null ? Math.round(baseScore * 0.6 + tasteScore * 0.4) : baseScore)
      : null;

    visible.push({
      property: p,
      visual: vp,
      tasteScore,
      fitScore,
      queryHits: qHits,
      evidence: propertyVisualEvidence(vp, qHits),
    });
  }

  visible.sort((a, b) => {
    if (f.sort === 'taste_desc') return (b.tasteScore ?? -1) - (a.tasteScore ?? -1) || (b.fitScore ?? -1) - (a.fitScore ?? -1);
    if (f.sort === 'price_asc') return (a.property.asking_price ?? Infinity) - (b.property.asking_price ?? Infinity);
    if (f.sort === 'price_desc') return (b.property.asking_price ?? -1) - (a.property.asking_price ?? -1);
    if (f.sort === 'commute_asc') {
      const ac = a.property.commute?.am_max ?? a.property.commute?.am_min ?? Infinity;
      const bc = b.property.commute?.am_max ?? b.property.commute?.am_min ?? Infinity;
      return ac - bc;
    }
    if (f.sort === 'recent') return (b.property.updated_at || 0) - (a.property.updated_at || 0);
    return (b.fitScore ?? -1) - (a.fitScore ?? -1) || (b.property.updated_at || 0) - (a.property.updated_at || 0);
  });

  // Build removable active filter chips.
  const chipLabels = {
    privateGarden: 'Private garden', walkInShower: 'Walk-in shower', hasOffice: 'Usable home office',
    twoDesks: 'Space for 2 desks', dishwasherOk: 'Dishwasher / space', utilityRoom: 'Utility room',
    kitchenIsland: 'Island / dining kitchen', sideEntrance: 'Side entrance', offStreetParking: 'Off-street parking',
    gardenShed: 'Shed / outbuilding', openPlan: 'Open-plan living', brightInterior: 'Bright interior',
    washroomWindow: 'Washroom window', bathPresent: 'Bathtub', realTwoBaths: '2+ real baths', excludeOil: 'No oil heating',
    includeUnanalysed: 'Include unanalysed',
  };
  const currentParams = { ...merged };
  delete currentParams.preset;
  const activeChips = [];
  for (const [k, label] of Object.entries(chipLabels)) {
    if (f[k]) {
      const next = { ...currentParams };
      delete next[k];
      activeChips.push({ label, removeHref: buildFilterUrl(basePath, next) });
    }
  }
  const selectChips = [
    ['gardenPrivacy', v => `Garden: ${v === 'not_heavy' ? 'not heavily overlooked' : VALUE_LABELS[v] || v}`],
    ['gardenSize', v => `Garden size: ${v === 'modest_plus' ? 'modest or larger' : VALUE_LABELS[v] || v}`],
    ['kitchenQuality', v => `Kitchen: ${v === 'usable_plus' ? 'usable or modern' : VALUE_LABELS[v] || v}`],
    ['bathroomQuality', v => `Bathrooms: ${v === 'usable_plus' ? 'usable or modern' : VALUE_LABELS[v] || v}`],
    ['maxRefurb', v => `At most: ${VALUE_LABELS[v] || v}`],
    ['minRefurb', v => `At least: ${VALUE_LABELS[v] || v}`],
    ['glazing', v => `Glazing: ${v === 'not_single' ? 'not dated single' : VALUE_LABELS[v] || v}`],
    ['exteriorCondition', v => `Exterior: ${v === 'average_plus' ? 'average or better' : VALUE_LABELS[v] || v}`],
    ['minTaste', v => `Taste ≥ ${v}%`],
    ['minBer', v => `BER ≥ ${v}`],
    ['heating', v => `Heating: ${v}`],
    ['maxCommute', v => `7am commute ≤ ${v} min`],
    ['minBroadband', v => v === 'gigabit' ? 'Gigabit broadband' : 'Full Fibre broadband'],
    ['minBeds', v => `${v}+ bed`],
    ['minBaths', v => `${v}+ bath`],
    ['listingStatus', v => `Listing: ${v.replaceAll('_', ' ')}`],
    ['propertyType', v => `Type: ${v}`],
    ['q', v => `Search: ${v}`],
  ];
  for (const [k, fmt] of selectChips) {
    if (f[k] != null && f[k] !== '') {
      const next = { ...currentParams };
      delete next[k];
      activeChips.push({ label: fmt(f[k]), removeHref: buildFilterUrl(basePath, next) });
    }
  }
  for (const qId of f.customQuery) {
    const q = queryById.get(qId);
    const next = { ...currentParams, customQuery: f.customQuery.filter(x => x !== qId) };
    activeChips.push({ label: `Q: ${q?.label || qId}`, removeHref: buildFilterUrl(basePath, next) });
  }

  return {
    filters: f,
    results: visible,
    hiddenUnanalysed,
    activeChips,
    hasVisualFilter,
    showUnanalysedHref: buildFilterUrl(basePath, { ...currentParams, includeUnanalysed: '1' }),
  };
}

module.exports = {
  VERSION,
  FEATURE,
  CATEGORIES,
  QUERY_SCENES,
  PRESETS,
  VALUE_LABELS,
  BER_ORDER,
  galleryHash,
  refsHash,
  appliedRefsHash,
  estimateTasteScope,
  applyRefs,
  isPaused,
  setPaused,
  normalizeRefImage,
  listRefs,
  getRef,
  addRef,
  addRefFromProperty,
  deleteRef,
  estimateQueryScope,
  listQueries,
  createQuery,
  deleteQuery,
  hasInFlight,
  queueProperty,
  queueAllMissing,
  collectPending,
  advanceQueue,
  onJobCompleted,
  tick,
  getForProperty,
  getMap,
  summaryStats,
  filterAndRank,
  formatPhotoRef,
  buildFilterUrl,
};
