'use strict';

const { crm } = require('../db');

// Compare two existing readings of the same gallery. Never send a property
// record, a private upload or the user's own assessment back to the provider.
function *disagreements() {
  const rows = crm().prepare(`SELECT p.id,p.title,p.confirmed_baths,a.photo_result_json,a.updated_at
    FROM house_listing_analysis a JOIN house_properties p ON p.id=a.property_id
    WHERE a.photo_status='done' AND a.photo_result_json IS NOT NULL`).all();
  for (const r of rows) {
    let p;
    try { p = JSON.parse(r.photo_result_json); } catch { continue; }
    const g = p?.gallery;
    if (p?.uploaded || !g?.findings || g.warning || g.scanned !== g.total) continue;
    const reasons = [];
    const tank = g.findings.find(f=>f.scene === 'outside' && f.tank >= .9);
    if (tank && !p.oil_tank_visible) reasons.push('Possible tank in photo ' + tank.number);
    if (r.confirmed_baths == null) {
      const fixture = n => g.findings.some(f=>f.number===n && f.scene==='washroom' &&
        ['both','bath','separate_shower'].includes(f.fixture?.value) && f.fixture.confidence >= .8);
      const pair = g.pairs?.find(x=>x.value==='different' && x.confidence >= .85 && x.photos.every(fixture));
      if (pair && p.full_bathrooms_visible != null && p.full_bathrooms_visible < 2)
        reasons.push('Possible separate bathing rooms in photos ' + pair.photos.join(' and '));
      const bathPhotos = new Set((p.bathroom_evidence || []).filter(e => e.photo && e.has_bath_or_shower).map(e => e.photo));
      const seenNoBath = new Set();
      for (const e of p.bathroom_evidence || []) {
        if (e.photo && !e.has_bath_or_shower && !bathPhotos.has(e.photo) && !seenNoBath.has(e.photo) && fixture(e.photo)) {
          seenNoBath.add(e.photo);
          reasons.push('Possible bath or shower in photo ' + e.photo);
        }
      }
    }
    if (!reasons.length) continue;
    yield { key: r.id, title: r.title, at: r.updated_at, link: '/house/properties/' + encodeURIComponent(r.id),
      state: { claim: { statement: [p.heating_summary, p.bathroom_summary].filter(Boolean).join(' ') },
        evidence: { quote: reasons.join('. ') } } };
  }
}
module.exports = { disagreements };
