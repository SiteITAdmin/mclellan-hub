'use strict';

// Broadband availability & speed/price checker for Irish residential properties.
// 1. Uses saved Eircode or extracts it from the property / Daft listing.
// 2. When missing, looks up the Eircode via finder.eircode.ie (api-finder3.eircode.ie).
// 3. Verifies premises-level wholesale availability by Eircode (Open Eir FTTH/FTTC,
//    SIRO, Virgin Media Fibre, NBI) and fetches matching live speed/price plans
//    from switcher.ie/broadband/.

const { crm, now } = require('../db');

const UA = 'Mozilla/5.0 (compatible; McLellanHub/1.0; +https://douglas.mclellan.scot)';
const FINDER_URL = 'https://finder.eircode.ie/#/';
const FINDER_API_HOST = 'api-finder3.eircode.ie';
const FINDER_HEADERS = Object.freeze({
  origin: 'https://finder.eircode.ie',
  referer: 'https://finder.eircode.ie/',
  accept: 'application/json',
  'user-agent': UA,
});
const VIATEL_URL = 'https://productchecker.viatel.com/';
const SWITCHER_BASE = 'https://switcher.ie/broadband/compare/broadband-packages/';
const SWITCHER_CACHE_TTL_MS = 30 * 60 * 1000;

const EIRCODE_EXACT_RE = /^((?:[AC-FHKNPRTV-Y]\d{2}|D6W))\s?([0-9AC-FHKNPRTV-Y]{4})$/i;
const EIRCODE_PROSE_RE = /\b((?:[AC-FHKNPRTV-Y]\d{2}|D6W)\s?[0-9AC-FHKNPRTV-Y]{4})\b/g;
const EIRCODE_LABELED_RE = /\beircode\s*[:#-]?\s*((?:[AC-FHKNPRTV-Y]\d{2}|D6W)\s?[0-9AC-FHKNPRTV-Y]{4})\b/i;

const switcherCache = new Map();

function normalizeEircode(value) {
  const clean = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  const m = clean.match(EIRCODE_EXACT_RE);
  if (!m) return '';
  return `${m[1]} ${m[2]}`;
}

function compactEircode(value) {
  return normalizeEircode(value).replace(/\s+/g, '');
}

function extractEircode(text) {
  const raw = String(text || '');
  if (!raw) return '';
  const labeled = raw.match(EIRCODE_LABELED_RE);
  if (labeled) return normalizeEircode(labeled[1]);
  for (const m of raw.matchAll(EIRCODE_PROSE_RE)) {
    const candidate = m[1];
    // Require uppercase in unlabelled prose to avoid false hits on mixed-case tokens.
    if (candidate !== candidate.toUpperCase()) continue;
    const norm = normalizeEircode(candidate);
    if (!norm) continue;
    const tail = norm.slice(4);
    // Avoid mistaking a year like "2026" after a code prefix for a postcode suffix.
    if (/^20[1-3]\d$/.test(tail)) continue;
    return norm;
  }
  return '';
}

function switcherUrl(eircode) {
  const compact = compactEircode(eircode);
  if (!compact) return 'https://switcher.ie/broadband/';
  return `${SWITCHER_BASE}?eircode=${encodeURIComponent(compact)}`;
}

function parseBroadband(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&euro;/g, '€')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanAddressForFinder(raw) {
  let s = String(raw || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(?:eircode\s*[:#-]?\s*)?(?:[AC-FHKNPRTV-Y]\d{2}|D6W)\s?[0-9AC-FHKNPRTV-Y]{4}\b/gi, ' ')
    .replace(/,?\s*\bireland\b\s*$/i, '')
    .replace(/\b(?:apt\.?|flat)\s+/gi, 'Apartment ')
    .replace(/\bno\.?\s+(?=\d)/gi, '')
    .replace(/\s*,\s*/g, ', ')
    .replace(/,\s*,+/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/^,\s*|,\s*$/g, '')
    .trim();
  return s;
}

// Build progressive address queries for finder.eircode.ie. An Post postal addresses
// often omit Dublin suburbs when a Dublin postal district is present (e.g. "Cabra"
// before "Dublin 7"), so dropping intermediate segments dramatically improves hits.
function buildAddressQueries(rawAddress) {
  const cleaned = cleanAddressForFinder(rawAddress);
  if (!cleaned) return [];
  const parts = cleaned.split(',').map(p => p.trim()).filter(Boolean);
  const queries = [];
  const add = q => {
    const clean = String(q || '').replace(/\s+/g, ' ').trim();
    if (clean.length >= 5 && !queries.includes(clean)) queries.push(clean);
  };
  add(cleaned);
  if (parts.length >= 3) {
    const first = parts[0];
    const last = parts[parts.length - 1];
    if (/^(?:apartment|unit)\b/i.test(first)) {
      add(`${first}, ${parts[1]}, ${last}`);
      add(`${first}, ${parts[1]}`);
    }
    add(`${first}, ${last}`);
    if (parts.length >= 4) add(`${first}, ${parts[1]}, ${last}`);
  }
  if (parts.length >= 2 && /\d/.test(parts[0]) && parts[0].split(/\s+/).length >= 2) {
    add(parts[0]);
  }
  return queries;
}

function tokenizeAddress(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\b(?:apt|flat)\b/g, 'apartment')
    .replace(/\brd\b/g, 'road')
    .replace(/\bst\b/g, 'street')
    .replace(/\bave\b/g, 'avenue')
    .replace(/\bdr\b/g, 'drive')
    .replace(/\bpk\b/g, 'park')
    .replace(/\bco\b/g, 'county')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function leadingNumber(value) {
  const m = String(value || '').match(/^(?:(?:apartment|apt|flat|unit|no\.?)\s+)?(\d+[a-z]?)\b/i);
  return m ? m[1].toLowerCase() : '';
}

function scoreCandidate(inputAddress, candidateLabel) {
  const inTokens = tokenizeAddress(inputAddress);
  const candTokens = tokenizeAddress(candidateLabel);
  if (!inTokens.length || !candTokens.length) return 0;
  const candSet = new Set(candTokens);
  const inNum = leadingNumber(inputAddress);
  const candNum = leadingNumber(candidateLabel);
  let score = 0;
  if (inNum) {
    if (candNum === inNum) score += 45;
    else if (candSet.has(inNum)) score += 20;
    else score -= 25;
  }
  const stop = new Set(['the', 'and', 'of', 'co', 'county', 'ireland']);
  const meaningful = inTokens.filter(t => !stop.has(t) && t.length > 1);
  let matched = 0;
  for (const t of meaningful) {
    if (candSet.has(t)) matched += 1;
  }
  if (meaningful.length) score += Math.round((matched / meaningful.length) * 50);
  // Slight preference for residential over named businesses when input has no business name.
  if (inNum && !/^[A-Z0-9&'\s]{6,},/.test(String(candidateLabel || ''))) score += 5;
  return score;
}

function assertFinderUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (u.protocol !== 'https:' || u.hostname !== FINDER_API_HOST) {
    throw new Error('Unexpected Eircode Finder endpoint.');
  }
  return u.href;
}

async function fetchFinderJson(url, fetcher) {
  const safeUrl = assertFinderUrl(url);
  const res = await fetcher(safeUrl, {
    headers: FINDER_HEADERS,
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Eircode Finder returned HTTP ${res.status}`);
  return res.json();
}

function parseFinderLookup(data, fallbackLabel = '') {
  const eircode = normalizeEircode(data?.address?.postcode?.value || '');
  if (!eircode) return null;
  const labelArr = Array.isArray(data?.address?.label) ? data.address.label.filter(Boolean) : [];
  const address = labelArr.join(', ') || fallbackLabel;
  const loc = data?.data?.location;
  const lat = Number.isFinite(Number(loc?.latitude)) ? Number(loc.latitude) : null;
  const lng = Number.isFinite(Number(loc?.longitude)) ? Number(loc.longitude) : null;
  return { eircode, address, lat, lng };
}

async function resolveFinderOption(option, fetcher) {
  const href = option?.link?.href;
  if (!href) return null;
  const data = await fetchFinderJson(href, fetcher);
  return parseFinderLookup(data, option.value || '');
}

// Number(null) and Number('') are 0, so a property with no coordinates would
// otherwise send latitude=null to Finder's reverse geocode, which answers HTTP 500.
function hasCoordinates(lat, lng) {
  if (lat == null || lng == null || lat === '' || lng === '') return false;
  return Number.isFinite(Number(lat)) && Number.isFinite(Number(lng));
}

async function lookupEircode(rawAddress, { lat = null, lng = null, fetcher = fetch } = {}) {
  const queries = buildAddressQueries(rawAddress);
  if (!queries.length && (lat == null || lng == null)) {
    return { status: 'not_found', reason: 'Add an address or Eircode on this property first.' };
  }

  const tokData = await fetchFinderJson(`https://${FINDER_API_HOST}/createtoken`, fetcher);
  const token = String(tokData?.token || '').trim();
  if (!token) throw new Error('Eircode Finder did not return a lookup session.');

  let matchedOptions = [];
  for (const q of queries) {
    const url = `https://${FINDER_API_HOST}/autocomplete?token=${encodeURIComponent(token)}&address=${encodeURIComponent(q)}&country=IE&language=en`;
    const ac = await fetchFinderJson(url, fetcher);
    const opts = Array.isArray(ac?.options) ? ac.options.filter(o => o?.link?.href) : [];
    if (opts.length) {
      matchedOptions = opts;
      break;
    }
  }

  // Follow one drilldown level if Finder grouped results under a single building/estate.
  if (matchedOptions.length && matchedOptions.every(o => o.link?.rel === 'drilldown')) {
    const scored = matchedOptions
      .map(o => ({ opt: o, score: scoreCandidate(rawAddress, o.value) }))
      .sort((a, b) => b.score - a.score);
    const drill = await fetchFinderJson(scored[0].opt.link.href, fetcher);
    const subOpts = Array.isArray(drill?.options) ? drill.options.filter(o => o?.link?.href) : [];
    if (subOpts.length) matchedOptions = subOpts;
  }

  const lookupOpts = matchedOptions.filter(o => o.link?.rel === 'lookup');
  if (lookupOpts.length) {
    const scored = lookupOpts
      .map(opt => ({ opt, score: scoreCandidate(rawAddress, opt.value) }))
      .sort((a, b) => b.score - a.score);

    const clearSingle = scored.length === 1
      || (scored[0].score >= 70 && scored[0].score - (scored[1]?.score ?? 0) >= 15);

    if (clearSingle) {
      const hit = await resolveFinderOption(scored[0].opt, fetcher);
      if (hit) {
        return {
          status: 'found',
          eircode: hit.eircode,
          matched_address: hit.address,
          lat: hit.lat,
          lng: hit.lng,
          source: 'finder.eircode.ie',
        };
      }
    }

    // Resolve top candidates so the user can pick the exact unit with one click.
    const candidates = [];
    const seen = new Set();
    for (const item of scored.slice(0, 6)) {
      try {
        const hit = await resolveFinderOption(item.opt, fetcher);
        if (hit && !seen.has(hit.eircode)) {
          seen.add(hit.eircode);
          candidates.push(hit);
        }
      } catch {
        // Skip failed candidate lookup and continue with the rest.
      }
      if (candidates.length >= 5) break;
    }
    if (candidates.length === 1) {
      return {
        status: 'found',
        eircode: candidates[0].eircode,
        matched_address: candidates[0].address,
        lat: candidates[0].lat,
        lng: candidates[0].lng,
        source: 'finder.eircode.ie',
      };
    }
    if (candidates.length > 1) {
      return { status: 'ambiguous', candidates };
    }
  }

  // Fallback to reverse geocode when coordinates are known and address text had no direct hit.
  if (hasCoordinates(lat, lng)) {
    const rgUrl = `https://${FINDER_API_HOST}/reversegeocode?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lng)}&maxDistance=35&geographicAddress=true&language=en&token=${encodeURIComponent(token)}`;
    const rg = await fetchFinderJson(rgUrl, fetcher);
    const hits = Array.isArray(rg?.hits) ? rg.hits : [];
    const candidates = [];
    const seen = new Set();
    for (const h of hits.slice(0, 4)) {
      const addrLine = Array.isArray(h.postalAddress) ? h.postalAddress.filter(Boolean).join(', ') : '';
      if (!addrLine) continue;
      try {
        const ac = await fetchFinderJson(
          `https://${FINDER_API_HOST}/autocomplete?token=${encodeURIComponent(token)}&address=${encodeURIComponent(addrLine)}&country=IE&language=en`,
          fetcher,
        );
        const first = (ac?.options || []).find(o => o.link?.rel === 'lookup');
        if (!first) continue;
        const resolved = await resolveFinderOption(first, fetcher);
        if (resolved && !seen.has(resolved.eircode)) {
          seen.add(resolved.eircode);
          candidates.push(resolved);
        }
      } catch {}
    }
    if (candidates.length === 1 && scoreCandidate(rawAddress, candidates[0].address) >= 40) {
      return {
        status: 'found',
        eircode: candidates[0].eircode,
        matched_address: candidates[0].address,
        lat: candidates[0].lat,
        lng: candidates[0].lng,
        source: 'finder.eircode.ie',
      };
    }
    if (candidates.length) {
      return { status: 'ambiguous', candidates };
    }
  }

  return {
    status: 'not_found',
    reason: `Could not match "${rawAddress}" on Eircode Finder. Enter the Eircode manually or check finder.eircode.ie.`,
  };
}

function classifyWholesaleProducts(types, links = []) {
  const networks = new Set();
  const eligible = new Set();
  let maxSpeed = 0;
  let fullFibre = false;
  let partFibre = false;
  let dsl = false;

  const inspect = (rawType, href = '', img = '') => {
    const t = String(rawType || '').toUpperCase();
    const meta = `${t} ${href} ${img}`.toLowerCase();
    const speedHint = /5\s*gb|5000/.test(meta) ? 5000
      : /2\s*gigabit|2\s*gb|2000/.test(meta) ? 2000
        : /1\s*gigabit|1\s*gb|1000/.test(meta) ? 1000
          : /500\s*mb|500/.test(meta) ? 500
            : /100\s*mb|100/.test(meta) ? 100
              : 0;

    if (t.includes('SIRO')) {
      networks.add('SIRO');
      for (const p of ['vodafone', 'sky', 'digiweb', 'pure-telecom']) eligible.add(p);
      fullFibre = true;
      maxSpeed = Math.max(maxSpeed, speedHint || 1000);
    } else if (t.includes('VIRGIN')) {
      networks.add('Virgin Media Fibre');
      for (const p of ['virgin-media', 'sky', 'vodafone', 'digiweb']) eligible.add(p);
      fullFibre = true;
      maxSpeed = Math.max(maxSpeed, speedHint || 1000);
    } else if (t.includes('NBI')) {
      networks.add('NBI Full Fibre');
      for (const p of ['eir', 'vodafone', 'sky', 'pure-telecom', 'digiweb']) eligible.add(p);
      fullFibre = true;
      maxSpeed = Math.max(maxSpeed, speedHint || 1000);
    } else if (t.includes('FTTH') || t.includes('FIBRE TO THE HOME')) {
      networks.add('Open Eir FTTH');
      for (const p of ['eir', 'vodafone', 'sky', 'pure-telecom', 'digiweb']) eligible.add(p);
      fullFibre = true;
      maxSpeed = Math.max(maxSpeed, speedHint || 1000);
    } else if (t.includes('FTTC') || t.includes('VDSL') || t.includes('SUPERFAST')) {
      networks.add('Open Eir FTTC');
      for (const p of ['eir', 'vodafone', 'sky', 'pure-telecom', 'digiweb']) eligible.add(p);
      partFibre = true;
      maxSpeed = Math.max(maxSpeed, speedHint || 100);
    } else if (t.includes('NGB') || t.includes('DSL') || t.includes('ADSL')) {
      networks.add('Copper DSL');
      for (const p of ['eir', 'vodafone', 'pure-telecom', 'digiweb']) eligible.add(p);
      dsl = true;
      maxSpeed = Math.max(maxSpeed, 24);
    }
  };

  for (let i = 0; i < types.length; i++) {
    inspect(types[i], links[i]?.href, links[i]?.img);
  }

  let tier = 'none_fixed';
  let tierLabel = 'No fixed broadband found (5G / mobile only)';
  if (fullFibre && maxSpeed >= 2000) {
    tier = 'fibre_2gb';
    tierLabel = maxSpeed >= 5000 ? 'Full Fibre (up to 5 Gb)' : 'Full Fibre (up to 2 Gb)';
  } else if (fullFibre) {
    tier = 'fibre_1gb';
    tierLabel = maxSpeed >= 1000 ? 'Full Fibre (up to 1 Gb)' : `Full Fibre (up to ${maxSpeed || 500} Mb)`;
  } else if (partFibre) {
    tier = 'part_fibre';
    tierLabel = 'Part Fibre (up to 100 Mb)';
  } else if (dsl) {
    tier = 'dsl';
    tierLabel = 'Copper DSL (up to 24 Mb)';
  }

  if (tier === 'none_fixed' || tier === 'dsl') {
    for (const p of ['three', 'vodafone', 'eir']) eligible.add(p);
  }

  return {
    tier,
    tier_label: tierLabel,
    full_fibre: fullFibre,
    max_speed_mbps: maxSpeed,
    networks: [...networks],
    eligible_providers: [...eligible],
    raw_products: types,
  };
}

function parseViatelAvailabilityHtml(html) {
  const s = String(html || '');
  if (/please enter a valid eircode/i.test(s)) {
    throw new Error('That Eircode was not recognised. Double-check the Eircode on finder.eircode.ie.');
  }
  const types = [...s.matchAll(/hdnFieldType_\d+"\s+value="([^"]+)"/gi)].map(m => decodeHtml(m[1]));
  const links = [...s.matchAll(/<div class="thumbnail">\s*<a href="([^"]+)"[^>]*>\s*<img src="([^"]+)"/gi)]
    .map(m => ({ href: m[1], img: m[2] }));
  if (!types.length && /no available broadband services/i.test(s)) {
    return classifyWholesaleProducts([], []);
  }
  if (!types.length && !/the following broadband services are available/i.test(s)) {
    return classifyWholesaleProducts([], []);
  }
  return classifyWholesaleProducts(types, links);
}

async function checkAvailabilityByEircode(rawEircode, { fetcher = fetch } = {}) {
  const compact = compactEircode(rawEircode);
  if (!compact) throw new Error('Enter a valid Irish Eircode (e.g. D18 AK68).');

  const getRes = await fetcher(VIATEL_URL, {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(12000),
  });
  if (!getRes.ok) throw new Error(`Broadband availability checker returned HTTP ${getRes.status}`);
  const formHtml = await getRes.text();
  const vs = formHtml.match(/name="__VIEWSTATE"[^>]*value="([^"]+)"/)?.[1] || '';
  const vsg = formHtml.match(/name="__VIEWSTATEGENERATOR"[^>]*value="([^"]+)"/)?.[1] || '';
  const ev = formHtml.match(/name="__EVENTVALIDATION"[^>]*value="([^"]+)"/)?.[1] || '';
  if (!vs || !ev) throw new Error('Broadband availability checker changed its form layout.');

  const rawCookies = typeof getRes.headers?.getSetCookie === 'function'
    ? getRes.headers.getSetCookie()
    : [getRes.headers?.get?.('set-cookie')].filter(Boolean);
  const cookieHeader = rawCookies.map(c => String(c).split(';')[0]).filter(Boolean).join('; ');

  const body = new URLSearchParams({
    __VIEWSTATE: vs,
    __VIEWSTATEGENERATOR: vsg,
    __EVENTVALIDATION: ev,
    'ctl00$ContentPlaceHolder1$txtEircodeSearch': compact,
    'ctl00$ContentPlaceHolder1$btnEircodeSearch': 'Search',
  });

  const postRes = await fetcher(VIATEL_URL, {
    method: 'POST',
    headers: {
      'user-agent': UA,
      'content-type': 'application/x-www-form-urlencoded',
      referer: VIATEL_URL,
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    },
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!postRes.ok) throw new Error(`Broadband availability lookup returned HTTP ${postRes.status}`);
  const resultHtml = await postRes.text();
  return parseViatelAvailabilityHtml(resultHtml);
}

function parseSpeedMbps(label) {
  const s = String(label || '').trim();
  const gb = s.match(/(\d+(?:\.\d+)?)\s*Gb/i);
  if (gb) return Math.round(Number(gb[1]) * 1000);
  const mb = s.match(/(\d+(?:\.\d+)?)\s*Mb/i);
  if (mb) return Math.round(Number(mb[1]));
  return 0;
}

function parsePriceEur(label) {
  const m = String(label || '').match(/€\s*([\d,]+(?:\.\d{1,2})?)/);
  if (!m) return null;
  const n = Number(m[1].replaceAll(',', ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function normalizeProviderSlug(rawSlug, providerName) {
  const s = String(rawSlug || providerName || '').toLowerCase().trim();
  if (s.includes('virgin')) return 'virgin-media';
  if (s.includes('vodafone')) return 'vodafone';
  if (s.includes('pure')) return 'pure-telecom';
  if (s.includes('digiweb')) return 'digiweb';
  if (s.includes('sky')) return 'sky';
  if (s.includes('three') || s === '3') return 'three';
  if (s.includes('eir')) return 'eir';
  return s.replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
}

function parseSwitcherDealsHtml(html, connectionType = '') {
  const rows = String(html || '').split(/data-tid="result-row"/).slice(1);
  const plans = [];
  for (const chunk of rows) {
    const brandClass = chunk.match(/c-result-row--([a-z0-9-]+)/i)?.[1] || '';
    const altMatch = chunk.match(/class="c-result-row__supplier-logo"[^>]*alt="([^"]+)"|alt="([^"]+)"[^>]*class="c-result-row__supplier-logo"/i);
    const providerRaw = decodeHtml((altMatch?.[1] || altMatch?.[2] || brandClass).replace(/\s*logo$/i, ''));
    const planRaw = chunk.match(/c-result-row__plan-name__supplier">([\s\S]*?)<\/div>/i)?.[1] || '';
    const planName = decodeHtml(planRaw.replace(/<[^>]+>/g, ' '));
    if (!planName) continue;

    const detailMap = new Map();
    for (const m of chunk.matchAll(/c-result-row__plan-detail__value">([^<]+)<\/div>\s*<div class="c-result-row__plan-detail__label">([^<]+)<\/div>/gi)) {
      detailMap.set(decodeHtml(m[2]).toLowerCase(), decodeHtml(m[1]));
    }
    const speedLabel = detailMap.get('speed (up to)*') || detailMap.get('speed (up to)') || (connectionType === '5G' ? '5G' : '');
    const technology = detailMap.get('technology') || (connectionType === '5G' ? '5G' : '');
    const contract = detailMap.get('contract') || '';
    const firstYearLabel = detailMap.get('first-year cost') || '';
    const monthlyRaw = chunk.match(/c-result-row__plan-detail__price-amount">([^<]+)/i)?.[1] || '';
    const monthlyLabel = decodeHtml(monthlyRaw);
    const discRaw = chunk.match(/c-result-row__plan-detail__discounts">([\s\S]*?)<\/span>\s*<\/div>/i)?.[1] || '';
    const promoDetails = decodeHtml(discRaw.replace(/<[^>]+>/g, ' '));

    const monthlyEur = parsePriceEur(monthlyLabel);
    const firstYearEur = parsePriceEur(firstYearLabel);
    if (monthlyEur == null && firstYearEur == null) continue;

    const providerSlug = normalizeProviderSlug(brandClass, providerRaw);
    const provider = providerRaw || providerSlug;
    plans.push({
      provider,
      provider_slug: providerSlug,
      plan_name: planName,
      speed_label: speedLabel || technology || '—',
      speed_mbps: parseSpeedMbps(speedLabel),
      technology: technology || (connectionType === '5G' ? '5G' : ''),
      contract,
      monthly_eur: monthlyEur,
      monthly_label: monthlyLabel,
      promo_details: promoDetails,
      first_year_eur: firstYearEur,
      first_year_label: firstYearLabel,
      connection_type: connectionType,
    });
  }
  return plans;
}

async function fetchSwitcherDealsForType(connectionType, { fetcher = fetch, useCache = fetcher === fetch } = {}) {
  const nowMs = Date.now();
  if (useCache) {
    const cached = switcherCache.get(connectionType);
    if (cached && nowMs - cached.at < SWITCHER_CACHE_TTL_MS) return cached.plans;
  }
  const url = `${SWITCHER_BASE}?connection_type[]=${encodeURIComponent(connectionType)}`;
  const res = await fetcher(url, {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`Switcher.ie returned HTTP ${res.status}`);
  const html = await res.text();
  const plans = parseSwitcherDealsHtml(html, connectionType);
  if (useCache && plans.length) {
    switcherCache.set(connectionType, { at: nowMs, plans });
  }
  return plans;
}

function selectSwitcherPlans(allPlans, availability, limit = 8) {
  const eligible = new Set(availability.eligible_providers || []);
  const maxSpeed = availability.max_speed_mbps || 0;
  const isMobileOnly = availability.tier === 'none_fixed' || availability.tier === 'dsl';

  const matching = allPlans.filter(p => {
    if (eligible.size && !eligible.has(p.provider_slug)) return false;
    if (!isMobileOnly && maxSpeed > 0 && p.speed_mbps > maxSpeed) return false;
    return true;
  });

  const seen = new Set();
  const deduped = [];
  for (const p of matching) {
    const key = `${p.provider_slug}|${p.plan_name.toLowerCase()}|${p.monthly_eur}|${p.contract}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(p);
  }

  deduped.sort((a, b) => {
    const costA = a.first_year_eur ?? (a.monthly_eur != null ? a.monthly_eur * 12 : 99999);
    const costB = b.first_year_eur ?? (b.monthly_eur != null ? b.monthly_eur * 12 : 99999);
    if (costA !== costB) return costA - costB;
    return (b.speed_mbps || 0) - (a.speed_mbps || 0);
  });

  if (deduped.length <= limit) return deduped;

  // Ensure the fastest available speed tier is represented alongside best-value deals.
  const picked = deduped.slice(0, limit - 1);
  const pickedKeys = new Set(picked.map(p => `${p.provider_slug}|${p.plan_name}`));
  const topSpeed = Math.max(...deduped.map(p => p.speed_mbps || 0));
  if (topSpeed > 0 && !picked.some(p => p.speed_mbps === topSpeed)) {
    const fastestCheapest = deduped.find(p => p.speed_mbps === topSpeed && !pickedKeys.has(`${p.provider_slug}|${p.plan_name}`));
    if (fastestCheapest) return [...picked, fastestCheapest];
  }
  return deduped.slice(0, limit);
}

function resolveKnownEircode(property) {
  if (!property) return { eircode: '', source: '' };
  const saved = normalizeEircode(property.eircode);
  if (saved) return { eircode: saved, source: 'saved' };

  const fromProp = extractEircode(`${property.address || ''} ${property.title || ''}`);
  if (fromProp) return { eircode: fromProp, source: 'daft' };

  const db = crm();
  const analysis = db.prepare('SELECT eircode, description, features_json FROM house_listing_analysis WHERE property_id = ?').get(property.id);
  if (analysis) {
    const fromAnalysis = normalizeEircode(analysis.eircode)
      || extractEircode(`${analysis.description || ''} ${analysis.features_json || ''}`);
    if (fromAnalysis) return { eircode: fromAnalysis, source: 'daft' };
  }

  const quotes = db.prepare("SELECT quote, listing FROM house_events WHERE property_id = ? AND kind = 'listing' ORDER BY occurred_at DESC LIMIT 5").all(property.id);
  for (const q of quotes) {
    const hit = extractEircode(`${q.quote || ''} ${q.listing || ''}`);
    if (hit) return { eircode: hit, source: 'daft' };
  }
  return { eircode: '', source: '' };
}

async function lookupEircodeViaWorker(rawAddress, {
  lat = null,
  lng = null,
  background = false,
  jobs = require('../../subscription-agent-jobs'),
  timeoutMs = 25000,
} = {}) {
  const res = await jobs.enqueueWorkerTask({
    feature: 'crm_house_eircode',
    dedupeKey: `house-eircode:${String(rawAddress || '').toLowerCase().slice(0, 80)}:${Date.now()}`,
    timeoutMs,
    payload: {
      task: 'eircode_lookup',
      requiresWorkerCapability: 'eircode',
      maxAttempts: 1,
      address: String(rawAddress || ''),
      lat,
      lng,
      ...(background ? { meta: { background: true } } : {}),
    },
  });
  return JSON.parse(res.output || '{}');
}

async function checkForProperty(property, {
  eircode: explicitEircode = '',
  background = false,
  fetcher = fetch,
  jobs = require('../../subscription-agent-jobs'),
  useWorker = null,
  t = now(),
} = {}) {
  if (!property?.id) throw new Error('Property not found.');
  const db = crm();

  let eircode = '';
  let eircodeSource = '';
  let matchedAddress = '';
  let foundLat = null;
  let foundLng = null;

  if (String(explicitEircode || '').trim()) {
    eircode = normalizeEircode(explicitEircode);
    if (!eircode) throw new Error('Enter a valid Irish Eircode (e.g. D18 AK68).');
    eircodeSource = 'manual';
  } else {
    const known = resolveKnownEircode(property);
    eircode = known.eircode;
    eircodeSource = known.source;
  }

  if (!eircode) {
    const addr = String(property.address || property.title || '').trim();
    const lat = property.listing_lat ?? property.lat ?? null;
    const lng = property.listing_lng ?? property.lng ?? null;
    // api-finder3.eircode.ie blocks non-Irish datacentre IPs (403 on Hetzner VPS),
    // so delegate Finder lookups to the Irish home dev-server worker when enabled.
    const routeViaWorker = useWorker !== null
      ? Boolean(useWorker)
      : (fetcher === fetch && typeof jobs.enabled === 'function' && jobs.enabled());
    const lookup = routeViaWorker
      ? await lookupEircodeViaWorker(addr, { lat, lng, background, jobs })
      : await lookupEircode(addr, { lat, lng, fetcher });
    if (lookup.status === 'ambiguous') {
      const pending = {
        status: 'needs_eircode',
        candidates: lookup.candidates,
        checked_at: t,
      };
      db.prepare('UPDATE house_properties SET broadband_json = ? WHERE id = ?').run(JSON.stringify(pending), property.id);
      return pending;
    }
    if (lookup.status !== 'found') {
      throw new Error(lookup.reason || 'Could not find an Eircode for this address.');
    }
    eircode = lookup.eircode;
    eircodeSource = lookup.source;
    matchedAddress = lookup.matched_address || '';
    foundLat = lookup.lat;
    foundLng = lookup.lng;
  }

  // Persist Eircode (and coordinates if Finder gave them and property lacked them).
  const updates = ['eircode = ?'];
  const params = [eircode];
  if (property.lat == null && property.lng == null && foundLat != null && foundLng != null) {
    updates.push('lat = ?', 'lng = ?');
    params.push(foundLat, foundLng);
  }
  params.push(property.id);
  db.prepare(`UPDATE house_properties SET ${updates.join(', ')} WHERE id = ?`).run(...params);

  const availability = await checkAvailabilityByEircode(eircode, { fetcher });

  const connTypes = availability.full_fibre
    ? ['fibre-plus', 'fibre']
    : availability.tier === 'part_fibre'
      ? ['broadband']
      : ['5G'];

  let plans = [];
  let switcherError = '';
  try {
    const batches = await Promise.all(connTypes.map(ct => fetchSwitcherDealsForType(ct, { fetcher })));
    plans = selectSwitcherPlans(batches.flat(), availability, 8);
  } catch (err) {
    switcherError = err.message || 'Could not load live packages from Switcher.ie.';
  }

  const monthlyPrices = plans.map(p => p.monthly_eur).filter(Number.isFinite);
  const firstYearPrices = plans.map(p => p.first_year_eur).filter(Number.isFinite);
  const result = {
    status: 'ok',
    eircode,
    eircode_source: eircodeSource,
    matched_address: matchedAddress,
    tier: availability.tier,
    tier_label: availability.tier_label,
    full_fibre: availability.full_fibre,
    max_speed_mbps: availability.max_speed_mbps,
    networks: availability.networks,
    eligible_providers: availability.eligible_providers,
    cheapest_monthly_eur: monthlyPrices.length ? Math.min(...monthlyPrices) : null,
    cheapest_first_year_eur: firstYearPrices.length ? Math.min(...firstYearPrices) : null,
    plans,
    switcher_url: switcherUrl(eircode),
    switcher_error: switcherError,
    checked_at: t,
  };

  db.prepare('UPDATE house_properties SET broadband_json = ? WHERE id = ?').run(JSON.stringify(result), property.id);
  return result;
}

function formatSpeed(mbps) {
  if (!Number.isFinite(mbps) || mbps <= 0) return '5G / Mobile';
  if (mbps >= 1000) {
    const gb = mbps / 1000;
    return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} Gb`;
  }
  return `${mbps} Mb`;
}

function formatPrice(eur) {
  if (!Number.isFinite(eur)) return '—';
  const formatted = Number.isInteger(eur) ? String(eur) : eur.toFixed(2);
  return `€${formatted}/mo`;
}

function _clearCache() {
  switcherCache.clear();
}

module.exports = {
  FINDER_URL,
  normalizeEircode,
  compactEircode,
  extractEircode,
  switcherUrl,
  parseBroadband,
  buildAddressQueries,
  scoreCandidate,
  lookupEircode,
  lookupEircodeViaWorker,
  resolveKnownEircode,
  classifyWholesaleProducts,
  parseViatelAvailabilityHtml,
  checkAvailabilityByEircode,
  parseSwitcherDealsHtml,
  fetchSwitcherDealsForType,
  selectSwitcherPlans,
  checkForProperty,
  formatSpeed,
  formatPrice,
  _clearCache,
};
