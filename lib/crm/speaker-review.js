'use strict';
const { createHash } = require('crypto');
const { normEmail, normName } = require('./text');

const PLACEHOLDER = /^(speaker|unknown|unidentified)(\s*\d+)?$/i;
const NO_EMAIL = /@noemail\.krisp\.ai$/i;

function isValidName(name) {
  return typeof name === 'string' && !!name.trim() && name.trim().length <= 120
    && !/[\r\n\u2028\u2029\x00-\x1f:]/.test(name) && !PLACEHOLDER.test(name.trim());
}

// Deliberately bounded: unsupported evidence must be reviewed rather than guessed.
function review(payload, transcript) {
  let turns = [];
  if (Object.hasOwn(payload.data || {}, 'content')) {
    const content = payload.data.content;
    if (Array.isArray(content)) turns = content.map(x => {
      if (!x || typeof x.text !== 'string' || !x.text.trim()) return null;
      if (x.speakerIndex !== undefined && (!Number.isInteger(x.speakerIndex) || x.speakerIndex < 0)) return null;
      if (x.speaker !== undefined && (typeof x.speaker !== 'string' || !x.speaker.trim())) return null;
      const key = x.speakerIndex !== undefined ? `index:${x.speakerIndex}` : typeof x.speaker === 'string' ? `label:${x.speaker}` : null;
      return key ? { key, label: x.speaker || `Speaker ${x.speakerIndex}`, text: x.text } : null;
    });
  } else if (typeof transcript === 'string') {
    for (const line of transcript.split('\n')) {
      if (!line.trim()) continue;
      const match = /^([\p{L}\p{N}][\p{L}\p{N} ._'’-]{0,79}):[ \t]+(\S.*)$/u.exec(line);
      if (match) turns.push({ key: `label:${match[1]}`, label: match[1], text: match[2] });
      else if (turns.length) turns[turns.length - 1].text += '\n' + line;
      else return blocked();
    }
  }
  if (!turns.length || turns.some(x => !x)) return blocked();
  const speakers = [...new Set(turns.map(x => x.key))].map(key => ({ key, label: turns.find(x => x.key === key).label, previews: turns.filter(x => x.key === key).slice(0, 3).map(x => x.text.slice(0, 400)) }));
  if (speakers.length > 50) return blocked();
  return { speakers, turns, revision: createHash('sha256').update(JSON.stringify([payload, turns])).digest('hex') };
}
function blocked() { return { speakers: [], turns: [], revision: '', reason: 'No supported, complete speaker attribution. Keep held or Ignore; a labelled transcript is required.' }; }

function nameForms(label) {
  const raw = String(label || '').trim();
  if (!raw) return [];
  const out = [];
  const add = s => {
    const v = String(s || '').trim();
    if (!v) return;
    if (!out.includes(v)) out.push(v);
    const straight = v.replace(/[’‘]/g, "'");
    if (!out.includes(straight)) out.push(straight);
  };
  add(raw);
  const stripped = raw.replace(/\s*\([^)]*\)\s*$/g, '').trim();
  add(stripped);
  const comma = /^([^,]+),\s*([^,]+)$/.exec(stripped);
  if (comma) add(`${comma[2].trim()} ${comma[1].trim()}`);
  return out;
}

function uniqueName(list) {
  const seen = new Map();
  for (const name of list) {
    const k = normName(name);
    if (k && !seen.has(k)) seen.set(k, name);
  }
  return seen.size === 1 ? [...seen.values()][0] : '';
}

function canonicalSelfName(selfNames, label) {
  if (selfNames.includes('douglas mclellan')) return 'Douglas McLellan';
  const clean = String(label || '').trim();
  if (clean.includes(' ') && selfNames.includes(normName(clean)) && isValidName(clean)) return clean;
  const longest = [...selfNames].sort((a, b) => b.length - a.length)[0] || 'Douglas McLellan';
  return longest.replace(/\b\w/g, c => c.toUpperCase());
}

function speakerMetaEmail(payload, key) {
  if (!key.startsWith('index:')) return '';
  const idx = Number(key.slice(6));
  const list = payload?.data?.meeting?.speakers;
  if (!Array.isArray(list)) return '';
  const hit = list.find(s => s && s.index === idx && typeof s.email === 'string');
  const email = hit ? normEmail(hit.email) : '';
  return email && !NO_EMAIL.test(email) ? email : '';
}

function resolveSpeakers(rev, opts = {}) {
  if (!rev || !Array.isArray(rev.speakers) || !rev.speakers.length) return [];
  const selfNames = (opts.selfNames || ['douglas', 'douglas mclellan', 'dougie']).map(normName).filter(Boolean);
  const selfSet = new Set(selfNames);
  const people = Array.isArray(opts.people) ? opts.people : [];
  const aliasesByPerson = new Map();
  for (const a of (Array.isArray(opts.aliases) ? opts.aliases : [])) {
    if (!a || !a.person_id || !a.alias_norm) continue;
    if (!aliasesByPerson.has(a.person_id)) aliasesByPerson.set(a.person_id, new Set());
    aliasesByPerson.get(a.person_id).add(a.alias_norm);
  }
  const preferredSpace = opts.preferredSpace || opts.event?.space || null;
  const pools = preferredSpace
    ? [people.filter(p => p.space === preferredSpace), people]
    : [people];
  const isSelfEmail = typeof opts.isSelfEmail === 'function' ? opts.isSelfEmail : () => false;
  const personForEmail = typeof opts.personForEmail === 'function' ? opts.personForEmail : () => null;

  const attendeeNames = [];
  const addAttendee = name => {
    const clean = String(name || '').trim();
    if (!clean || clean.includes('@') || !isValidName(clean)) return;
    if (selfSet.has(normName(clean))) return;
    if (!attendeeNames.some(x => normName(x) === normName(clean))) attendeeNames.push(clean);
  };
  if (opts.event && opts.event.attendees) {
    try {
      for (const a of JSON.parse(opts.event.attendees || '[]')) {
        if (!a) continue;
        const email = normEmail(a.email);
        if (email && isSelfEmail(email)) continue;
        const linked = email ? personForEmail(email) : null;
        if (linked && isValidName(linked.name)) addAttendee(linked.name);
        else if (a.name) addAttendee(a.name);
      }
    } catch { /* ignore malformed calendar attendee JSON */ }
  }
  for (const a of (Array.isArray(opts.attendees) ? opts.attendees : [])) addAttendee(a);

  const matchExactPerson = forms => {
    for (const pool of pools) {
      if (!pool.length) continue;
      for (const form of forms) {
        const n = normName(form);
        if (!n) continue;
        const hit = uniqueName(
          pool.filter(p => normName(p.name) === n || aliasesByPerson.get(p.id)?.has(n)).map(p => p.name)
        );
        if (hit && isValidName(hit)) return hit;
      }
    }
    return '';
  };

  const matchFirstName = word => {
    const att = uniqueName(attendeeNames.filter(a => normName(a).split(' ')[0] === word));
    if (att) return { name: matchExactPerson([att]) || att, via: 'attendee' };
    for (const pool of pools) {
      if (!pool.length) continue;
      const hit = uniqueName(pool.filter(p => normName(p.name).split(' ')[0] === word).map(p => p.name));
      if (hit && isValidName(hit)) return { name: hit, via: 'person' };
    }
    return null;
  };

  return rev.speakers.map((speaker, index) => {
    const label = String(speaker.label || '').trim();
    const email = speakerMetaEmail(opts.payload, speaker.key);
    if (email && isSelfEmail(email)) {
      return { ...speaker, index, resolved: canonicalSelfName(selfNames, label), via: 'self', needsName: false };
    }
    if (email) {
      const linked = personForEmail(email);
      if (linked && isValidName(linked.name)) {
        return { ...speaker, index, resolved: linked.name, via: 'email', needsName: false };
      }
    }
    if (PLACEHOLDER.test(label)) {
      return { ...speaker, index, resolved: '', via: null, needsName: true };
    }
    const forms = nameForms(label);
    if (forms.some(f => { const n = normName(f); return n === 'me' || selfSet.has(n); })) {
      return { ...speaker, index, resolved: canonicalSelfName(selfNames, label), via: 'self', needsName: false };
    }
    const exact = matchExactPerson(forms);
    if (exact) return { ...speaker, index, resolved: exact, via: 'person', needsName: false };

    const strippedNorm = normName(label.replace(/\s*\([^)]*\)\s*$/g, '').replace(/[’‘]/g, "'"));
    if (strippedNorm && !strippedNorm.includes(' ')) {
      const byFirst = matchFirstName(strippedNorm);
      if (byFirst) return { ...speaker, index, resolved: byFirst.name, via: byFirst.via, needsName: false };
    }
    for (const form of forms) {
      const n = normName(form);
      const att = uniqueName(attendeeNames.filter(a => normName(a) === n));
      if (att && isValidName(att)) return { ...speaker, index, resolved: att, via: 'attendee', needsName: false };
    }
    if (isValidName(label)) {
      return { ...speaker, index, resolved: label, via: 'label', needsName: false };
    }
    return { ...speaker, index, resolved: '', via: null, needsName: true };
  });
}

function loadCrmContext() {
  const db = require('./db').crm();
  const config = require('./config');
  const identity = require('./identity');
  return {
    people: db.prepare('SELECT id, name, space FROM people').all(),
    aliases: db.prepare('SELECT person_id, alias_norm FROM aliases').all(),
    selfNames: config.selfNames(),
    isSelfEmail: email => identity.isSelf(email),
    personForEmail: email => identity.personForAddress('email', email),
  };
}

function matchSpeakers(rev, opts = {}) {
  const ctx = opts.context || loadCrmContext();
  return resolveSpeakers(rev, { ...ctx, ...opts });
}

function release(review, form) {
  const fail = () => { const e = new Error('Name every speaker using the current review form before release'); e.status = 400; throw e; };
  if (!review.speakers.length || !form || form.revision !== review.revision || !Array.isArray(form.names) || form.names.length !== review.speakers.length) fail();
  const names = form.names.map(name => {
    if (!isValidName(name)) fail();
    return name.trim();
  });
  let mapping;
  if (form.speakerKeys !== undefined) {
    if (!Array.isArray(form.speakerKeys) || form.speakerKeys.length !== review.speakers.length) fail();
    const byFormKey = new Map();
    for (let i = 0; i < form.speakerKeys.length; i++) {
      const k = form.speakerKeys[i];
      if (typeof k !== 'string' || byFormKey.has(k)) fail();
      byFormKey.set(k, names[i]);
    }
    if (review.speakers.some(s => !byFormKey.has(s.key))) fail();
    mapping = review.speakers.map(s => ({ key: s.key, name: byFormKey.get(s.key) }));
  } else {
    mapping = review.speakers.map((s, i) => ({ key: s.key, name: names[i] }));
  }
  const byKey = new Map(mapping.map(x => [x.key, x.name]));
  const parts = [];
  for (const turn of review.turns) {
    const prefix = `${byKey.get(turn.key)}: `;
    let remaining = turn.text.replace(/\r\n?|[\u2028\u2029]/g, '\n');
    // Each independently read source repeats attribution, including cut turns.
    while (remaining.length) {
      let end = Math.min(3500, remaining.length);
      if (end < remaining.length && end > 1 && /[\uD800-\uDBFF]/.test(remaining[end - 1])) end--;
      const fragment = prefix + remaining.slice(0, end).replace(/\n/g, '\n    ');
      const last = parts.length - 1;
      if (last >= 0 && parts[last].length + 2 + fragment.length <= 20000) parts[last] += '\n\n' + fragment;
      else parts.push(fragment);
      remaining = remaining.slice(end);
    }
  }
  return { mapping, parts, text: parts.join('\n\n') };
}
module.exports = { review, release, resolveSpeakers, matchSpeakers, loadCrmContext, PLACEHOLDER, isValidName };
