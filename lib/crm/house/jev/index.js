'use strict';

const sharp = require('sharp');
const { openClient } = require('../../jev/client');

async function load(image, number, fetchImage) {
  for (const url of new Set([image.url, image.thumb])) {
    if (!/^https:\/\/media\.daft\.ie\//i.test(url || '')) continue;
    try {
      const original = await fetchImage(url, { maxBytes: 4_000_000 });
      const input = sharp(original, { limitInputPixels: 16_000_000 }).rotate();
      const { width, height, orientation } = await input.metadata();
      const narrow = Math.min(width, height) / Math.max(width, height) < 280 / 1200;
      const portrait = (orientation >= 5 ? width : height) > (orientation >= 5 ? height : width);
      const resize = narrow
        ? { width: portrait ? 280 : 1200, height: portrait ? 1200 : 280, fit: 'contain' }
        : { width: 1200, height: 1200, fit: 'inside', withoutEnlargement: Math.min(width, height) >= 280 };
      const buf = await input.resize(resize).jpeg({ quality: 87 }).toBuffer();
      return { number, buf, mime: 'image/jpeg' };
    } catch { /* The smaller gallery variant can still be readable. */ }
  }
  return null;
}

function finding(photo) {
  const a = photo.answers;
  if (!a) return { number: photo.number, scene: 'unscanned' };
  const scene = a.scene.value;
  const result = { number: photo.number, scene };
  if (scene === 'non_photo') return result;
  if (scene === 'washroom') {
    result.fixture = a.bathing_fixture;
    result.coverage = a.washroom_coverage.value;
    result.toilet = a.toilet;
  }
  if (scene === 'outside') {
    result.tank = Math.max(a.oil_tank, a.oil_candidate);
    result.shape = a.tank_shape.value;
  }
  for (const key of ['external_boiler_candidate', 'wall_boiler_candidate', 'wet_radiator', 'electric_heater', 'possible_heat_pump', 'surface_marks', 'cracks']) {
    if (a[key] >= 0.7) result[key] = a[key];
  }
  return result;
}

function select(rows, maxPhotos, maxBytes) {
  const picked = new Set();
  let bytes = 0;
  function take(group, count) {
    for (const p of group) {
      if (!count || picked.size >= maxPhotos) break;
      if (picked.has(p) || p.buf.length + bytes > maxBytes) continue;
      picked.add(p);
      bytes += p.buf.length;
      count--;
    }
  }
  const photos = rows.filter(p => p.hint.scene !== 'non_photo');
  const outside = photos.filter(p => p.hint.scene === 'outside');
  const baths = photos.filter(p => p.hint.scene === 'washroom');
  const heating = p => Math.max(...['external_boiler_candidate','wall_boiler_candidate','wet_radiator','electric_heater','possible_heat_pump'].map(k => p.hint[k] || 0));
  // Keep late garden views even when the tank detector is uncertain.
  take(outside.slice().sort((a,b) => b.hint.tank - a.hint.tank || b.number - a.number), 2);
  take(outside.slice().reverse(), 1);
  take(baths, 5);
  take(photos.slice().sort((a,b) => heating(b) - heating(a)).filter(heating), 2);
  take(photos.filter(p => p.hint.scene === 'kitchen_utility'), 1);
  take(baths, 2);
  take(photos.filter(p => p.hint.cracks || p.hint.surface_marks), 1);
  // Fill remaining slots across the entire gallery, including API outages.
  while (picked.size < maxPhotos) {
    const pool = photos.filter(p => !picked.has(p) && bytes + p.buf.length <= maxBytes);
    if (!pool.length) break;
    const distance = p => picked.size ? Math.min(...Array.from(picked, q => Math.abs(q.number - p.number))) : 0;
    take(pool.sort((a,b) => distance(b) - distance(a)), 1);
  }
  return [...picked].sort((a,b) => a.number - b.number);
}

async function screen(listing, { fetchImage, maxPhotos, maxBytes, createClient = openClient }) {
  const source = { publisher: 'Daft.ie', advertiser: listing.seller_agency, property_type: listing.property_type,
    ber: listing.ber, advertised_bathrooms: listing.baths };
  let client;
  try { client = createClient(); } catch { /* Missing key or inaccessible local state. */ }
  const stats = client?.stats || { calls: 0, cached: 0, tokens: 0, warning: 'Jev unavailable on this worker' };
  const rows = [];
  const pairs = [];
  const deadline = Date.now() + 120000;
  try {
    for (let i = 0; i < listing.images.length; i += 3) {
      if (Date.now() > deadline) { stats.warning ||= 'Gallery time limit reached'; break; }
      const batch = await Promise.all(listing.images.slice(i, i + 3).map(async (image, j) => {
        const photo = await load(image, i + j + 1, fetchImage);
        if (!photo) return null;
        photo.answers = await client?.ask('photo', [photo], source);
        photo.hint = finding(photo);
        return photo;
      }));
      rows.push(...batch.filter(Boolean));
    }
    const selected = select(rows, maxPhotos, maxBytes);
    const baths = selected.filter(p => p.hint.scene === 'washroom').slice(0, 5);
    for (const [i, first] of baths.entries()) {
      for (const second of baths.slice(i + 1)) {
        if (Date.now() > deadline) { stats.warning ||= 'Room comparison time limit reached'; break; }
        const answer = await client?.ask('pair', [first, second], source);
        if (answer) pairs.push({ photos: [first.number, second.number], ...answer.room_identity });
        else stats.warning ||= 'Room comparison incomplete';
      }
    }
    const budget = typeof client?.budgetUsed === 'function' ? client.budgetUsed() : null;
    const receipt = { ...stats, total: listing.images.length, readable: rows.length,
      scanned: rows.filter(p => p.answers).length, selected: selected.map(p => p.number),
      excluded: rows.filter(p => p.hint.scene === 'non_photo').map(p => p.number),
      findings: rows.map(p => p.hint), pairs,
      ...(budget ? { budget_tokens: budget.tokens, budget_limit: budget.limit } : {}) };
    if (receipt.scanned < receipt.total) receipt.warning ||= 'Some gallery images could not be screened';
    const hints = selected.map((p, index) => ({ attachment: index + 1, ...p.hint }));
    return {
      documents: selected.map(p => ({ type: 'image', mime: p.mime, data: p.buf.toString('base64') })),
      receipt,
      context: [
        'These are unverified Jev suggestions. Inspect the attached photos yourself. Cite only attachment numbers (1..N) in evidence.photo. The Hub maps these to original gallery numbers. Do not write photo numbers in prose.',
        'Inspect every exterior even if the tank score is low. Never infer fuel or damage from scores alone. A floor plan cannot verify a fixture. A toilet in a partial view does not prove a WC-only room. Check for frosted shower doors and screens. Compare the room layout across angles and count each room once.',
        'Selected images with gallery number and attachment index: ' + JSON.stringify(hints),
        'Possible room matches by gallery number: ' + JSON.stringify(pairs),
      ].join('\n'),
    };
  } finally { client?.close(); }
}

module.exports = { screen };
