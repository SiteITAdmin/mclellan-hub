'use strict';

// Worker-side deep visual property analysis via TypeSafe Jev 1.16.
// Runs on the Irish home worker so Daft gallery images are fetched from the
// home network and raw bytes never hit the VPS database.

const sharp = require('sharp');
const { openClient } = require('../../jev/client');

const DAFT_MEDIA_RE = /^https:\/\/media\.daft\.ie\//i;
const MIN_SIDE = 280;
const MAX_SIDE = 1568;
const PAD_BG = { r: 246, g: 248, b: 242 };

const TASTE_CAPS = Object.freeze({
  kitchen: 4,
  bathroom: 4,
  garden: 4,
  interior: 5,
});

const CATEGORY_LABELS = Object.freeze({
  kitchen: 'kitchen',
  bathroom: 'bathroom or shower room',
  interior: 'living room or bedroom interior',
  garden: 'garden or outdoor space',
});

const SCENE_TO_BUNDLE = Object.freeze({
  kitchen_utility: 'visual_kitchen',
  washroom: 'visual_washroom',
  outside: 'visual_outside',
  other_inside: 'visual_interior',
});

function pickEvenly(items, max) {
  if (!Array.isArray(items) || !items.length || max <= 0) return [];
  if (items.length <= max) return items.slice();
  if (max === 1) return [items[0]];
  const out = [];
  const step = (items.length - 1) / (max - 1);
  const used = new Set();
  for (let i = 0; i < max; i++) {
    const idx = Math.round(i * step);
    if (!used.has(idx)) {
      used.add(idx);
      out.push(items[idx]);
    }
  }
  return out;
}

async function ensureJevDimensions(buf, maxDim = 800, quality = 84) {
  const safeMax = Math.max(MIN_SIDE, Math.min(MAX_SIDE, Math.floor(maxDim)));
  const rotated = sharp(buf, { limitInputPixels: 16_000_000 }).rotate();
  const meta = await rotated.metadata();
  const oriented = meta.orientation >= 5
    ? { width: meta.height || 0, height: meta.width || 0 }
    : { width: meta.width || 0, height: meta.height || 0 };
  if (!oriented.width || !oriented.height) throw new Error('Invalid image dimensions');

  const short = Math.min(oriented.width, oriented.height);
  const long = Math.max(oriented.width, oriented.height);
  const portrait = oriented.height > oriented.width;
  const extremeRatio = short / long < MIN_SIDE / safeMax;

  let pipeline = rotated;
  if (extremeRatio) {
    pipeline = pipeline.resize({
      width: portrait ? MIN_SIDE : safeMax,
      height: portrait ? safeMax : MIN_SIDE,
      fit: 'contain',
      background: PAD_BG,
    });
  } else if (short < MIN_SIDE) {
    const scale = MIN_SIDE / short;
    const targetW = Math.min(safeMax, Math.max(MIN_SIDE, Math.round(oriented.width * scale)));
    const targetH = Math.min(safeMax, Math.max(MIN_SIDE, Math.round(oriented.height * scale)));
    pipeline = pipeline.resize({
      width: targetW,
      height: targetH,
      fit: 'contain',
      background: PAD_BG,
    });
  } else if (long > safeMax) {
    pipeline = pipeline.resize({
      width: safeMax,
      height: safeMax,
      fit: 'inside',
    });
  }

  let { data, info } = await pipeline.jpeg({ quality }).toBuffer({ resolveWithObject: true });
  if (info.width < MIN_SIDE || info.height < MIN_SIDE) {
    const fix = await sharp(data)
      .resize({
        width: Math.max(MIN_SIDE, Math.min(MAX_SIDE, info.width)),
        height: Math.max(MIN_SIDE, Math.min(MAX_SIDE, info.height)),
        fit: 'contain',
        background: PAD_BG,
      })
      .jpeg({ quality })
      .toBuffer({ resolveWithObject: true });
    data = fix.data;
    info = fix.info;
  }
  return { buf: data, width: info.width, height: info.height, mime: 'image/jpeg' };
}

async function loadVisualPhoto(image, number, fetchImage, maxDim = 800) {
  for (const url of new Set([image?.url, image?.thumb])) {
    if (!DAFT_MEDIA_RE.test(url || '')) continue;
    try {
      const original = await fetchImage(url, { maxBytes: 4_000_000 });
      const resized = await ensureJevDimensions(original, maxDim, 84);
      return { number, buf: resized.buf, mime: resized.mime };
    } catch {
      // Fall back to alternate gallery size variant if available.
    }
  }
  return null;
}

function buildTasteQuestion(category, refs) {
  const label = CATEGORY_LABELS[category] || 'room';
  const valid = (Array.isArray(refs) ? refs : []).filter(r => r && Buffer.isBuffer(r.buf) && r.buf.length > 0);
  const likes = valid.filter(r => r.stance === 'like').slice(0, 3);
  const avoids = valid.filter(r => r.stance === 'avoid').slice(0, 2);

  const assets = {};
  const avoidTokens = [];
  const avoidNotes = [];
  avoids.forEach((ref, idx) => {
    const token = `__REF_AVOID_${idx}__`;
    assets[token] = { buf: ref.buf, mime: ref.mime === 'image/png' ? 'image/png' : 'image/jpeg' };
    avoidTokens.push(token);
    if (ref.label) avoidNotes.push(String(ref.label).trim().slice(0, 120));
  });

  const likeTokens = [];
  const likeNotes = [];
  likes.forEach((ref, idx) => {
    const token = `__REF_LIKE_${idx}__`;
    assets[token] = { buf: ref.buf, mime: ref.mime === 'image/png' ? 'image/png' : 'image/jpeg' };
    likeTokens.push(token);
    if (ref.label) likeNotes.push(String(ref.label).trim().slice(0, 120));
  });

  const level0 = avoidTokens.length
    ? {
        description: `Poor match: resembles the ${label} style or features Douglas wants to avoid.`,
        examples: avoidTokens,
        ...(avoidNotes.length ? { avoid_notes: avoidNotes } : {}),
      }
    : `Poor match: strongly dissimilar to Douglas's preferred ${label} style, dated, dark, or unappealing.`;

  const level3 = likeTokens.length
    ? {
        description: `Strong match: closely matches the look, finish, light, and feel of Douglas's preferred ${label} examples.`,
        examples: likeTokens,
        ...(likeNotes.length ? { liked_notes: likeNotes } : {}),
      }
    : `Strong match: bright, modern, clean, and appealing ${label} that avoids the disliked examples.`;

  return {
    question: {
      taste_match: {
        type: 'score',
        instructions: `Rate how closely the ${label} in \`photo\` matches Douglas's personal visual preference shown in the criteria levels. Judge style, finish, daylight, materials, and overall feel strictly from what is visible in \`photo\`.`,
        criteria: [
          level0,
          `Weak match: functional but far from the preferred ${label} style or feel.`,
          `Good match: pleasant, clean, and reasonably close to the preferred ${label} style.`,
          level3,
        ],
      },
    },
    assets,
  };
}

function bestChoice(items, { field, exclude = [], minConf = 0.55, priority = null } = {}) {
  const skip = new Set(exclude);
  const candidates = items
    .filter(row => row.traits?.[field] && !skip.has(row.traits[field].value) && row.traits[field].confidence >= minConf)
    .map(row => ({
      number: row.number,
      value: row.traits[field].value,
      confidence: row.traits[field].confidence,
    }));
  if (!candidates.length) return null;

  if (Array.isArray(priority)) {
    for (const target of priority) {
      const hits = candidates.filter(c => c.value === target);
      if (hits.length) {
        const best = hits.sort((a, b) => b.confidence - a.confidence)[0];
        return {
          value: target,
          confidence: Number(best.confidence.toFixed(3)),
          photos: hits.map(h => h.number).sort((a, b) => a - b),
        };
      }
    }
  }

  // Group by value, favouring frequent high-confidence hits.
  const groups = new Map();
  for (const c of candidates) {
    const g = groups.get(c.value) || { value: c.value, weight: 0, maxConf: 0, photos: [] };
    g.weight += c.confidence;
    g.maxConf = Math.max(g.maxConf, c.confidence);
    g.photos.push(c.number);
    groups.set(c.value, g);
  }
  const top = [...groups.values()].sort((a, b) => b.weight - a.weight || b.maxConf - a.maxConf)[0];
  return {
    value: top.value,
    confidence: Number(top.maxConf.toFixed(3)),
    photos: top.photos.sort((a, b) => a - b),
  };
}

function maxNoul(items, field, threshold = 0.7) {
  let maxScore = null;
  let bestPhoto = null;
  const hitPhotos = [];
  for (const row of items) {
    const val = row.traits?.[field];
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    if (maxScore === null || val > maxScore) {
      maxScore = val;
      bestPhoto = row.number;
    }
    if (val >= threshold) hitPhotos.push(row.number);
  }
  if (maxScore === null) return null;
  return {
    score: Number(maxScore.toFixed(3)),
    present: maxScore >= threshold,
    photos: hitPhotos.length ? hitPhotos.sort((a, b) => a - b) : (bestPhoto != null ? [bestPhoto] : []),
    best_photo: bestPhoto,
  };
}

const REFURB_RANK = Object.freeze({
  turnkey: 0,
  cosmetic_refresh: 1,
  moderate_updating: 2,
  extensive_refurb: 3,
});

const OFFICE_ROOMS = new Set(['home_office', 'bedroom', 'attic_or_extra']);

function photoTags(scene, traits) {
  if (!traits) return [];
  const tags = [];
  if (scene === 'kitchen_utility') {
    if (traits.kitchen_quality && !['not_kitchen', 'unclear'].includes(traits.kitchen_quality.value) && traits.kitchen_quality.confidence >= 0.55) {
      tags.push(traits.kitchen_quality.value);
    }
    if (traits.dishwasher_space?.value === 'dishwasher_visible' && traits.dishwasher_space.confidence >= 0.6) tags.push('dishwasher');
    if (traits.utility_room >= 0.7) tags.push('utility');
    if (traits.kitchen_island_or_dining >= 0.7) tags.push('island_dining');
  } else if (scene === 'washroom') {
    if (traits.walk_in_shower >= 0.7) tags.push('walk_in_shower');
    if (traits.bath_present >= 0.7) tags.push('bath');
    if (traits.bathroom_quality && traits.bathroom_quality.value !== 'unclear' && traits.bathroom_quality.confidence >= 0.55) {
      tags.push(traits.bathroom_quality.value);
    }
  } else if (scene === 'outside') {
    if (traits.outside_view && traits.outside_view.value !== 'unclear') tags.push(traits.outside_view.value);
    if (traits.garden_privacy && traits.garden_privacy.value !== 'not_applicable' && traits.garden_privacy.confidence >= 0.55) {
      tags.push(traits.garden_privacy.value);
    }
    if (traits.side_entrance >= 0.7) tags.push('side_entrance');
    if (traits.garden_shed_or_outbuilding >= 0.7) tags.push('shed');
  } else if (scene === 'other_inside') {
    if (traits.room_kind && traits.room_kind.value !== 'unclear') tags.push(traits.room_kind.value);
    if (OFFICE_ROOMS.has(traits.room_kind?.value) && traits.usable_home_office >= 0.7) tags.push('office');
    if (OFFICE_ROOMS.has(traits.room_kind?.value) && traits.two_desk_space >= 0.7) tags.push('two_desks');
    if (traits.refurbishment_level && traits.refurbishment_level.value !== 'unclear' && traits.refurbishment_level.confidence >= 0.55) {
      tags.push(traits.refurbishment_level.value);
    }
  }
  return tags.slice(0, 5);
}

function aggregateVisualProfile(photoRows, priorGallery = null) {
  const rows = Array.isArray(photoRows) ? photoRows : [];
  const kitchens = rows.filter(r => r.scene === 'kitchen_utility' && r.traits);
  const washrooms = rows.filter(r => r.scene === 'washroom' && r.traits);
  const outsides = rows.filter(r => r.scene === 'outside' && r.traits);
  const interiors = rows.filter(r => r.scene === 'other_inside' && r.traits);

  // Kitchen quality: prefer clear needs_replacing/modern_ready/usable_dated.
  let kitchenQuality = bestChoice(kitchens, { field: 'kitchen_quality', exclude: ['not_kitchen', 'unclear'], minConf: 0.55 });
  const kitchenNeedsReplace = kitchens.filter(r => r.traits.kitchen_quality?.value === 'needs_replacing' && r.traits.kitchen_quality.confidence >= 0.7);
  const kitchenModern = kitchens.filter(r => r.traits.kitchen_quality?.value === 'modern_ready' && r.traits.kitchen_quality.confidence >= 0.7);
  if (kitchenNeedsReplace.length && !kitchenModern.length) {
    kitchenQuality = {
      value: 'needs_replacing',
      confidence: Number(Math.max(...kitchenNeedsReplace.map(r => r.traits.kitchen_quality.confidence)).toFixed(3)),
      photos: kitchenNeedsReplace.map(r => r.number).sort((a, b) => a - b),
    };
  }

  const kitchen = {
    quality: kitchenQuality,
    dishwasher: bestChoice(kitchens, {
      field: 'dishwasher_space',
      exclude: ['unclear'],
      minConf: 0.55,
      priority: ['dishwasher_visible', 'space_likely', 'tight_or_none'],
    }),
    utility_room: maxNoul(kitchens, 'utility_room', 0.7),
    island_or_dining: maxNoul(kitchens, 'kitchen_island_or_dining', 0.7),
    light: bestChoice(kitchens, {
      field: 'kitchen_light',
      exclude: ['unclear'],
      minConf: 0.55,
    }),
    photo_count: kitchens.length,
  };

  let bathQuality = bestChoice(washrooms, { field: 'bathroom_quality', exclude: ['unclear'], minConf: 0.55 });
  const bathNeedsReplace = washrooms.filter(r => r.traits.bathroom_quality?.value === 'needs_replacing' && r.traits.bathroom_quality.confidence >= 0.75);
  if (bathNeedsReplace.length && (!bathQuality || bathQuality.value !== 'modern_ready')) {
    bathQuality = {
      value: 'needs_replacing',
      confidence: Number(Math.max(...bathNeedsReplace.map(r => r.traits.bathroom_quality.confidence)).toFixed(3)),
      photos: bathNeedsReplace.map(r => r.number).sort((a, b) => a - b),
    };
  }

  const washroom = {
    walk_in_shower: maxNoul(washrooms, 'walk_in_shower', 0.7),
    quality: bathQuality,
    bath_present: maxNoul(washrooms, 'bath_present', 0.7),
    window: maxNoul(washrooms, 'washroom_window', 0.7),
    photo_count: washrooms.length,
  };

  // Rear garden & balcony only — never let front street/driveway photos define privacy or size.
  const rearGardens = outsides.filter(r => {
    const view = r.traits.outside_view;
    return view && ['rear_garden', 'balcony_terrace'].includes(view.value) && view.confidence >= 0.5;
  });
  const heavyOverlooked = rearGardens.filter(r => r.traits.garden_privacy?.value === 'heavily_overlooked' && r.traits.garden_privacy.confidence >= 0.7);
  const gardenPrivacy = heavyOverlooked.length
    ? {
        value: 'heavily_overlooked',
        confidence: Number(Math.max(...heavyOverlooked.map(r => r.traits.garden_privacy.confidence)).toFixed(3)),
        photos: heavyOverlooked.map(r => r.number).sort((a, b) => a - b),
      }
    : bestChoice(rearGardens, {
        field: 'garden_privacy',
        exclude: ['not_applicable'],
        minConf: 0.55,
        priority: ['partially_overlooked', 'private'],
      });

  const outside = {
    garden_privacy: gardenPrivacy,
    garden_size: bestChoice(rearGardens, {
      field: 'garden_size',
      exclude: ['not_applicable'],
      minConf: 0.55,
    }),
    side_entrance: maxNoul(outsides, 'side_entrance', 0.7),
    parking: bestChoice(outsides, {
      field: 'off_street_parking',
      exclude: ['not_applicable'],
      minConf: 0.55,
      priority: ['driveway_multi', 'garage_or_carport', 'driveway_single', 'none_visible'],
    }),
    shed: maxNoul(outsides, 'garden_shed_or_outbuilding', 0.7),
    exterior_condition: bestChoice(outsides, {
      field: 'exterior_condition',
      exclude: ['unclear'],
      minConf: 0.55,
      priority: ['tired_or_overgrown', 'well_kept', 'average'],
    }),
    garden_photos: rearGardens.map(r => r.number).sort((a, b) => a - b),
    photo_count: outsides.length,
  };

  // Refurbishment level: avoid masking real renovation work with one tidy hallway photo.
  const refurbEligible = interiors.filter(r => r.traits.room_kind?.value !== 'hall_stairs');
  const refurbPool = refurbEligible.length ? refurbEligible : interiors;
  const extRefurb = refurbPool.filter(r => r.traits.refurbishment_level?.value === 'extensive_refurb' && r.traits.refurbishment_level.confidence >= 0.7);
  const modRefurb = refurbPool.filter(r => r.traits.refurbishment_level?.value === 'moderate_updating' && r.traits.refurbishment_level.confidence >= 0.65);
  const strongModRefurb = refurbPool.filter(r => r.traits.refurbishment_level?.value === 'moderate_updating' && r.traits.refurbishment_level.confidence >= 0.75);
  let refurbLevel;
  if (extRefurb.length) {
    refurbLevel = {
      value: 'extensive_refurb',
      confidence: Number(Math.max(...extRefurb.map(r => r.traits.refurbishment_level.confidence)).toFixed(3)),
      photos: extRefurb.map(r => r.number).sort((a, b) => a - b),
    };
  } else if (modRefurb.length >= 2 || strongModRefurb.length >= 1) {
    const hits = modRefurb.length >= 2 ? modRefurb : strongModRefurb;
    refurbLevel = {
      value: 'moderate_updating',
      confidence: Number(Math.max(...hits.map(r => r.traits.refurbishment_level.confidence)).toFixed(3)),
      photos: hits.map(r => r.number).sort((a, b) => a - b),
    };
  } else {
    refurbLevel = bestChoice(refurbPool, { field: 'refurbishment_level', exclude: ['unclear'], minConf: 0.55 });
  }
  if (refurbLevel?.value === 'turnkey' && (kitchen.quality?.value === 'needs_replacing' || washroom.quality?.value === 'needs_replacing')) {
    const badPhotos = [...new Set([
      ...(kitchen.quality?.value === 'needs_replacing' ? kitchen.quality.photos || [] : []),
      ...(washroom.quality?.value === 'needs_replacing' ? washroom.quality.photos || [] : []),
    ])].sort((a, b) => a - b);
    const badConf = Math.max(
      kitchen.quality?.value === 'needs_replacing' ? (kitchen.quality.confidence || 0) : 0,
      washroom.quality?.value === 'needs_replacing' ? (washroom.quality.confidence || 0) : 0,
    );
    refurbLevel = {
      value: 'moderate_updating',
      confidence: Number(badConf.toFixed(3)),
      photos: badPhotos,
    };
  }

  const roomsSeen = {};
  for (const r of interiors) {
    const kind = r.traits.room_kind?.value;
    if (kind && kind !== 'unclear') roomsSeen[kind] = (roomsSeen[kind] || 0) + 1;
  }

  const officePool = refurbPool.filter(r => OFFICE_ROOMS.has(r.traits.room_kind?.value));
  const twoDeskPool = officePool.filter(r =>
    r.traits.room_kind?.value === 'home_office'
    || (typeof r.traits.usable_home_office === 'number' && r.traits.usable_home_office >= 0.7),
  );

  const interior = {
    usable_home_office: maxNoul(officePool, 'usable_home_office', 0.7),
    two_desk_space: maxNoul(twoDeskPool, 'two_desk_space', 0.7),
    refurbishment_level: refurbLevel,
    natural_light: bestChoice(refurbPool, {
      field: 'natural_light',
      exclude: ['unclear'],
      minConf: 0.55,
    }),
    glazing: bestChoice(refurbPool, {
      field: 'window_glazing',
      exclude: ['no_window'],
      minConf: 0.6,
      priority: ['dated_single', 'older_glazing', 'modern_glazing'],
    }),
    open_plan_living: maxNoul(refurbPool, 'open_plan_living', 0.7),
    rooms_seen: roomsSeen,
    photo_count: interiors.length,
  };

  const photos = rows
    .filter(r => r.scene !== 'non_photo')
    .sort((a, b) => a.number - b.number)
    .map(r => ({
      number: r.number,
      scene: r.scene,
      view: r.traits?.outside_view?.value || r.traits?.room_kind?.value || r.scene,
      summary_tags: photoTags(r.scene, r.traits),
    }));

  // Base visual score (0..100) calibrated to spread across ~20–86 instead of piling at 100.
  let score = 35;
  if (kitchen.quality?.value === 'modern_ready') score += 7;
  else if (kitchen.quality?.value === 'needs_replacing') score -= 8;
  if (kitchen.dishwasher?.value === 'dishwasher_visible') score += 2;
  else if (kitchen.dishwasher?.value === 'space_likely') score += 1;
  else if (kitchen.dishwasher?.value === 'tight_or_none') score -= 2;
  if (kitchen.utility_room?.present) score += 2;
  if (kitchen.island_or_dining?.present) score += 2;
  if (kitchen.light?.value === 'bright') score += 2;
  else if (kitchen.light?.value === 'dim') score -= 2;

  if (washroom.walk_in_shower?.present) score += 4;
  if (washroom.quality?.value === 'modern_ready') score += 5;
  else if (washroom.quality?.value === 'needs_replacing') score -= 6;
  if (washroom.window?.present) score += 1;

  if (outside.garden_privacy?.value === 'private') score += 6;
  else if (outside.garden_privacy?.value === 'partially_overlooked') score -= 2;
  else if (outside.garden_privacy?.value === 'heavily_overlooked') score -= 8;
  if (outside.garden_size?.value === 'generous') score += 3;
  else if (outside.garden_size?.value === 'compact_courtyard') score -= 1;
  if (outside.side_entrance?.present) score += 2;
  if (['driveway_multi', 'garage_or_carport'].includes(outside.parking?.value)) score += 3;
  else if (outside.parking?.value === 'driveway_single') score += 2;
  else if (outside.parking?.value === 'none_visible') score -= 2;
  if (outside.shed?.present) score += 1;
  if (outside.exterior_condition?.value === 'well_kept') score += 2;
  else if (outside.exterior_condition?.value === 'tired_or_overgrown') score -= 4;

  if (interior.usable_home_office?.present) score += 4;
  if (interior.two_desk_space?.present) score += 4;
  if (interior.refurbishment_level?.value === 'turnkey') score += 6;
  else if (interior.refurbishment_level?.value === 'cosmetic_refresh') score += 2;
  else if (interior.refurbishment_level?.value === 'moderate_updating') score -= 4;
  else if (interior.refurbishment_level?.value === 'extensive_refurb') score -= 10;
  if (interior.natural_light?.value === 'bright') score += 3;
  else if (interior.natural_light?.value === 'dim') score -= 4;
  if (interior.glazing?.value === 'modern_glazing') score += 2;
  else if (interior.glazing?.value === 'dated_single') score -= 4;
  if (interior.open_plan_living?.present) score += 2;

  if (priorGallery?.findings?.some(f => f.scene === 'outside' && f.tank >= 0.85)) {
    score -= 3; // Slight caution only; heating filter handles oil explicitly.
  }

  return {
    kitchen,
    washroom,
    outside,
    interior,
    photos,
    summary_scores: {
      refurb_rank: interior.refurbishment_level ? (REFURB_RANK[interior.refurbishment_level.value] ?? null) : null,
      base_visual_score: Math.max(0, Math.min(100, Math.round(score))),
    },
  };
}

function parseRefsPayload(rawRefs) {
  const out = {};
  if (!rawRefs || typeof rawRefs !== 'object') return out;
  for (const [cat, list] of Object.entries(rawRefs)) {
    if (!Object.hasOwn(CATEGORY_LABELS, cat) || !Array.isArray(list)) continue;
    const items = [];
    for (const r of list.slice(0, 5)) {
      if (!r || !['like', 'avoid'].includes(r.stance) || typeof r.data !== 'string' || !r.data) continue;
      const buf = Buffer.from(r.data, 'base64');
      if (!buf.length) continue;
      items.push({
        id: String(r.id || ''),
        stance: r.stance,
        label: String(r.label || '').slice(0, 120),
        mime: r.mime === 'image/png' ? 'image/png' : 'image/jpeg',
        buf,
      });
    }
    if (items.length) out[cat] = items;
  }
  return out;
}

function candidatePhotosForTaste(category, rows) {
  if (category === 'kitchen') return pickEvenly(rows.filter(r => r.scene === 'kitchen_utility'), TASTE_CAPS.kitchen);
  if (category === 'bathroom') return pickEvenly(rows.filter(r => r.scene === 'washroom'), TASTE_CAPS.bathroom);
  if (category === 'garden') {
    const rear = rows.filter(r => r.scene === 'outside' && ['rear_garden', 'balcony_terrace'].includes(r.view || r.traits?.outside_view?.value));
    const pool = rear.length ? rear : rows.filter(r => r.scene === 'outside');
    return pickEvenly(pool, TASTE_CAPS.garden);
  }
  if (category === 'interior') {
    const living = rows.filter(r => r.scene === 'other_inside' && (r.view || r.traits?.room_kind?.value) !== 'hall_stairs');
    const pool = living.length ? living : rows.filter(r => r.scene === 'other_inside');
    return pickEvenly(pool, TASTE_CAPS.interior);
  }
  return [];
}

function finalizeTaste(tasteHits) {
  const categories = {};
  const avgs = [];
  for (const [cat, hits] of Object.entries(tasteHits)) {
    if (!hits.length) continue;
    const avgNorm = hits.reduce((s, h) => s + h.normalized, 0) / hits.length;
    const best = hits.reduce((a, b) => (b.normalized > a.normalized ? b : a));
    const avgConf = hits.reduce((s, h) => s + h.confidence, 0) / hits.length;
    const pct = Math.round(avgNorm * 100);
    categories[cat] = {
      score: pct,
      avg_score: Number((avgNorm * 3).toFixed(2)),
      confidence: Number(avgConf.toFixed(3)),
      best_photo: best.photo,
      photos_checked: hits.length,
    };
    avgs.push(pct);
  }
  return {
    overall_score: avgs.length ? Math.round(avgs.reduce((a, b) => a + b, 0) / avgs.length) : null,
    categories,
  };
}

function buildPublicSource(payload) {
  const s = payload?.source && typeof payload.source === 'object' ? payload.source : {};
  return {
    publisher: 'Daft.ie',
    advertiser: String(s.advertiser || '').slice(0, 140),
    property_type: String(s.property_type || '').slice(0, 80),
    ber: String(s.ber || '').slice(0, 16),
    advertised_bathrooms: s.advertised_bathrooms ?? null,
  };
}

async function runPropertyVisual(payload, { fetchImage = null, createClient = openClient } = {}) {
  if (typeof fetchImage !== 'function') {
    fetchImage = require('../daft').fetchImageBuffer;
  }
  const images = Array.isArray(payload?.images) ? payload.images : [];
  const mode = payload?.mode === 'taste_only' ? 'taste_only' : 'full';
  const source = buildPublicSource(payload);
  const scenesMap = payload?.scenes && typeof payload.scenes === 'object' ? payload.scenes : {};
  const existingPhotos = Array.isArray(payload?.existingPhotos) ? payload.existingPhotos : [];
  const refsByCategory = parseRefsPayload(payload?.refs);
  const hasTasteRefs = Object.keys(refsByCategory).length > 0;

  let client;
  try { client = createClient(); } catch {
    return {
      kind: 'daft_visual',
      mode,
      profile: null,
      taste: { overall_score: null, categories: {} },
      stats: { calls: 0, cached: 0, tokens: 0, total: images.length, scanned: 0, skipped_plans: 0, warning: 'Jev unavailable on this worker' },
    };
  }

  const deadline = Date.now() + 150_000;
  let skippedPlans = 0;
  const loadedByNumber = new Map();
  const rows = [];

  try {
    if (mode === 'taste_only') {
      const candidates = [];
      for (const p of existingPhotos) {
        if (!p || !Number.isInteger(p.number) || p.number < 1 || p.number > images.length) continue;
        if (p.scene === 'non_photo') { skippedPlans++; continue; }
        candidates.push({ number: p.number, scene: p.scene, view: p.view });
      }
      const wantedNums = new Set();
      for (const cat of Object.keys(refsByCategory)) {
        for (const p of candidatePhotosForTaste(cat, candidates)) wantedNums.add(p.number);
      }
      const numList = [...wantedNums].sort((a, b) => a - b);
      for (let i = 0; i < numList.length; i += 4) {
        if (Date.now() > deadline) { client.stats.warning ||= 'Visual analysis time limit reached'; break; }
        await Promise.all(numList.slice(i, i + 4).map(async num => {
          const loaded = await loadVisualPhoto(images[num - 1], num, fetchImage, 800);
          if (loaded) loadedByNumber.set(num, loaded);
        }));
      }
      for (const p of candidates) {
        if (loadedByNumber.has(p.number)) rows.push(p);
      }
    } else {
      for (let i = 0; i < images.length; i += 4) {
        if (Date.now() > deadline) { client.stats.warning ||= 'Visual analysis time limit reached'; break; }
        const batch = await Promise.all(images.slice(i, i + 4).map(async (image, j) => {
          const num = i + j + 1;
          const knownScene = scenesMap[num] || scenesMap[String(num)] || '';
          if (knownScene === 'non_photo') { skippedPlans++; return null; }
          const loaded = await loadVisualPhoto(image, num, fetchImage, 800);
          if (!loaded) return null;
          let scene = knownScene;
          if (!scene || !Object.hasOwn(SCENE_TO_BUNDLE, scene)) {
            const cls = await client.ask('photo', [loaded], source);
            scene = cls?.scene?.value || 'other_inside';
            if (scene === 'non_photo') { skippedPlans++; return null; }
          }
          const bundleName = SCENE_TO_BUNDLE[scene] || 'visual_interior';
          const effectiveScene = Object.hasOwn(SCENE_TO_BUNDLE, scene) ? scene : 'other_inside';
          const bundle = require('./' + bundleName.replace('_', '-') + '.json');
          const traits = await client.askCustom({
            questions: bundle,
            state: { source, photo: '__IMG_PHOTO__' },
            assets: { __IMG_PHOTO__: { buf: loaded.buf, mime: loaded.mime } },
          });
          if (!traits) return null;
          loadedByNumber.set(num, loaded);
          return {
            number: num,
            scene: effectiveScene,
            view: traits.outside_view?.value || traits.room_kind?.value || effectiveScene,
            traits,
          };
        }));
        rows.push(...batch.filter(Boolean));
      }
    }

    const tasteHits = {};
    if (hasTasteRefs) {
      for (const [category, refs] of Object.entries(refsByCategory)) {
        const targets = candidatePhotosForTaste(category, rows).filter(r => loadedByNumber.has(r.number));
        if (!targets.length) continue;
        const { question, assets: refAssets } = buildTasteQuestion(category, refs);
        tasteHits[category] = [];
        for (let i = 0; i < targets.length; i += 3) {
          if (Date.now() > deadline) { client.stats.warning ||= 'Taste matching time limit reached'; break; }
          const batchRes = await Promise.all(targets.slice(i, i + 3).map(async target => {
            const loaded = loadedByNumber.get(target.number);
            const ans = await client.askCustom({
              questions: question,
              state: { source, photo: '__IMG_PHOTO__' },
              assets: { ...refAssets, __IMG_PHOTO__: { buf: loaded.buf, mime: loaded.mime } },
            });
            const tm = ans?.taste_match;
            if (!tm) return null;
            return { photo: target.number, normalized: tm.normalized, score: tm.score, confidence: tm.confidence };
          }));
          tasteHits[category].push(...batchRes.filter(Boolean));
        }
      }
    }

    const budget = typeof client.budgetUsed === 'function' ? client.budgetUsed() : null;
    const profile = mode === 'taste_only' ? null : aggregateVisualProfile(rows, payload?.priorGallery || null);
    const taste = finalizeTaste(tasteHits);

    return {
      kind: 'daft_visual',
      mode,
      profile,
      taste,
      stats: {
        ...client.stats,
        total: images.length,
        scanned: rows.length,
        skipped_plans: skippedPlans,
        ...(budget ? { budget_tokens: budget.tokens, budget_limit: budget.limit } : {}),
      },
    };
  } finally {
    client.close();
  }
}

async function runCustomQueryTask(payload, { fetchImage = null, createClient = openClient } = {}) {
  if (typeof fetchImage !== 'function') {
    fetchImage = require('../daft').fetchImageBuffer;
  }
  const images = Array.isArray(payload?.images) ? payload.images : [];
  const questionText = String(payload?.question || '').trim().slice(0, 260);
  const sceneFilter = String(payload?.scene || 'all_photos');
  const scenesMap = payload?.scenes && typeof payload.scenes === 'object' ? payload.scenes : {};
  const source = buildPublicSource(payload);

  if (!questionText) throw new Error('Custom visual question is required.');

  const allIdx = images.map((_, i) => i + 1);
  let candidates;
  if (sceneFilter === 'all_photos') {
    const nonPlans = allIdx.filter(n => (scenesMap[n] || scenesMap[String(n)]) !== 'non_photo');
    candidates = pickEvenly(nonPlans, 8);
  } else {
    const matched = allIdx.filter(n => (scenesMap[n] || scenesMap[String(n)]) === sceneFilter);
    const cap = sceneFilter === 'other_inside' ? 8 : 10;
    candidates = matched.length ? pickEvenly(matched, cap) : [];
  }

  let client;
  try { client = createClient(); } catch {
    return {
      kind: 'daft_visual_query',
      query_id: payload?.queryId || '',
      matched: false,
      max_score: 0,
      matched_photos: [],
      checked_photos: 0,
      stats: { calls: 0, cached: 0, tokens: 0, warning: 'Jev unavailable on this worker' },
    };
  }

  const deadline = Date.now() + 90_000;
  const questionMap = {
    custom_hit: {
      type: 'noul',
      instructions: `Judge strictly from what is visible in \`photo\`. ${questionText}`,
    },
  };
  const hits = [];
  let checked = 0;
  let maxScore = 0;

  try {
    for (let i = 0; i < candidates.length; i += 4) {
      if (Date.now() > deadline) { client.stats.warning ||= 'Question time limit reached'; break; }
      const batch = await Promise.all(candidates.slice(i, i + 4).map(async num => {
        const loaded = await loadVisualPhoto(images[num - 1], num, fetchImage, 800);
        if (!loaded) return null;
        const known = scenesMap[num] || scenesMap[String(num)];
        if (known === 'non_photo') return null;
        const ans = await client.askCustom({
          questions: questionMap,
          state: { source, photo: '__IMG_PHOTO__' },
          assets: { __IMG_PHOTO__: { buf: loaded.buf, mime: loaded.mime } },
        });
        if (typeof ans?.custom_hit !== 'number') return null;
        return { number: num, score: Number(ans.custom_hit.toFixed(3)) };
      }));
      for (const r of batch) {
        if (!r) continue;
        checked++;
        if (r.score > maxScore) maxScore = r.score;
        if (r.score >= 0.72) hits.push(r);
      }
    }
    hits.sort((a, b) => b.score - a.score || a.number - b.number);
    const budget = typeof client.budgetUsed === 'function' ? client.budgetUsed() : null;
    return {
      kind: 'daft_visual_query',
      query_id: payload?.queryId || '',
      matched: maxScore >= 0.72,
      max_score: Number(maxScore.toFixed(3)),
      matched_photos: hits.slice(0, 8),
      checked_photos: checked,
      stats: {
        ...client.stats,
        ...(budget ? { budget_tokens: budget.tokens, budget_limit: budget.limit } : {}),
      },
    };
  } finally {
    client.close();
  }
}

async function runTask(payload, deps = {}) {
  if (payload?.subtask === 'custom_query') return runCustomQueryTask(payload, deps);
  return runPropertyVisual(payload, deps);
}

module.exports = {
  ensureJevDimensions,
  loadVisualPhoto,
  buildTasteQuestion,
  aggregateVisualProfile,
  runPropertyVisual,
  runCustomQueryTask,
  runTask,
  pickEvenly,
};
