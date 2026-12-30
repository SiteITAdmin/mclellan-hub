'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { crm, now, setting, setSetting } = require('../db');
const { emailParts, squashQuote } = require('../text');
const email = require('./email');
const { disagreements } = require('./property');
const questions = require('./questions');
const { MODEL } = require('./client');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jev_checks (
  id TEXT PRIMARY KEY, space TEXT NOT NULL, kind TEXT NOT NULL,
  source_id TEXT REFERENCES sources(id) ON DELETE CASCADE,
  lease TEXT, expires INTEGER NOT NULL, attempts INTEGER NOT NULL,
  checked_at INTEGER, answer TEXT, error TEXT, decision TEXT, tokens INTEGER,
  model TEXT, review_job TEXT, opinion TEXT
);
CREATE INDEX IF NOT EXISTS idx_jev_checks_space ON jev_checks(space, expires);
INSERT OR IGNORE INTO settings(key,value) VALUES ('jev_public_since',unixepoch()),
  ('jev_since_personal',unixepoch()),('jev_since_work',unixepoch());
`;
const WEEK = 7 * 86400;
const enabled = space => Number(setting('jev_since_' + space, 0));
function enable(space, on, t = now()) {
  setSetting('jev_since_' + space, on ? enabled(space) || t : 0);
}

function clean(s, length = 1000) {
  return String(s || '').slice(0, length)
    .replace(/\b(password|passcode|otp|verification code|security code|api key|bearer)\b[\s:=]+(?:is\s+)?\S+/gi, '[secret]')
    .replace(/https?:\/\/\S+/gi, '[link]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]+/gi, '[email]')
    .replace(/\b(?:[a-z]{2}\d{2}[a-z\d]{11,30}|[a-z\d_+\/-]{32,})\b/gi, '[identifier]')
    .replace(/\+?\d(?:[ ().-]*\d){9,}/g, '[number]');
}

function sourceExcerpt(r, quote, maxLen = 1200) {
  const baseText = r.kind === 'email'
    ? (emailParts({ title: r.title, text: r.text_fresh || r.text }).authored || r.text_fresh || r.text || '')
    : (r.text || r.text_fresh || '');
  const trimmed = String(baseText || '').trim();
  if (!trimmed) return '';
  const q = String(quote || '').trim();
  let pos = -1;
  if (q) {
    pos = trimmed.toLowerCase().indexOf(q.toLowerCase());
    if (pos < 0) {
      const needle = squashQuote(q).slice(0, 40);
      if (needle.length >= 6) {
        let offset = 0;
        for (const line of trimmed.split('\n')) {
          if (squashQuote(line).includes(needle)) { pos = offset; break; }
          offset += line.length + 1;
        }
      }
    }
  }
  let raw;
  if (trimmed.length <= maxLen) {
    raw = trimmed;
  } else if (pos >= 0) {
    if (r.kind === 'whatsapp' || r.kind === 'imessage') {
      const targetStart = Math.max(0, pos - 650);
      const nl = targetStart > 0 ? trimmed.indexOf('\n', targetStart - 1) : -1;
      const lineStart = targetStart === 0 ? 0 : (nl >= 0 && nl < pos ? nl + 1 : targetStart);
      raw = trimmed.slice(lineStart, lineStart + maxLen);
    } else if (pos > 220) {
      const head = trimmed.slice(0, 180).trim();
      const budget = Math.max(100, maxLen - head.length - 3);
      const start = Math.max(180, pos - 450);
      raw = head + '\n…\n' + trimmed.slice(start, start + budget);
    } else {
      raw = trimmed.slice(0, maxLen);
    }
  } else {
    raw = trimmed.slice(0, maxLen);
  }
  const cleaned = clean(raw, maxLen).trim();
  const cleanedQuote = clean(q, 600).trim();
  return cleaned && cleaned !== cleanedQuote ? cleaned : '';
}

function item(space, kind, key, state, details) {
  const type = kind === 'Email' ? 'triage' : 'check';
  const id = createHash('sha256').update(JSON.stringify([MODEL, questions[type], space, kind, key, state])).digest('hex');
  return { space, kind, id, type, state, ...details };
}

function *evidence(space, since) {
  const rows = crm().prepare(`SELECT s.id, s.title, s.direction, s.kind, s.occurred_at, s.created_at, s.text, s.text_fresh,
      a.id AS atom, a.statement, a.kind AS category, x.quote, x.quote_verified,
      p.direction AS responsibility, p.due, p.action, p.who, p.is_request, p.certainty,
      t.id AS task, t.title AS task_title, t.due AS task_due
    FROM sources s JOIN atom_sources x ON x.source_id=s.id
    JOIN atoms a ON a.id=x.atom_id AND a.space=s.space
    LEFT JOIN promises p ON p.atom_id=a.id AND p.space=a.space
    LEFT JOIN tasks t ON t.id=p.task_id AND t.space=a.space AND t.status='needsAction' AND t.origin='promise'
    WHERE s.space=? AND s.created_at>=? AND s.readable AND NOT s.is_history AND s.atomise_status='done'
      AND s.kind IN ('email','meeting','note','whatsapp','imessage') AND s.origin NOT IN ('upload','attachment') AND a.status='active' AND NOT a.is_history
    ORDER BY s.created_at DESC`).all(space, since);
  const participantsBySource = new Map();
  if (rows.length) {
    const addrRows = crm().prepare(`SELECT sa.source_id, sa.role, COALESCE(NULLIF(p.name, ''), NULLIF(sa.name, ''), '') AS label
      FROM source_addresses sa
      JOIN sources s ON s.id = sa.source_id
      LEFT JOIN identifiers i ON i.kind = sa.kind AND i.value = sa.value
      LEFT JOIN people p ON p.id = i.person_id AND p.space = s.space
      WHERE s.space = ? AND s.created_at >= ?`).all(space, since);
    for (const a of addrRows) {
      const label = clean(a.label, 100).trim();
      if (!label) continue;
      let entry = participantsBySource.get(a.source_id);
      if (!entry) { entry = { from: [], to: [], all: [] }; participantsBySource.set(a.source_id, entry); }
      if (!entry.all.includes(label)) entry.all.push(label);
      if (a.role === 'from') {
        if (!entry.from.includes(label)) entry.from.push(label);
      } else if (!entry.to.includes(label) && entry.to.length < 6) {
        entry.to.push(label);
      }
    }
  }
  for (const r of rows) {
    const evidence = { kind: r.kind, day: new Date(r.occurred_at*1000).toISOString().slice(0,10),
      direction: r.direction, subject: clean(r.title, 220), quote: clean(r.quote, 600) };
    const parts = participantsBySource.get(r.id);
    if (r.kind === 'email' && parts) {
      if (parts.from.length) evidence.from = parts.from.join(', ');
      if (parts.to.length) evidence.to = parts.to.join(', ');
    } else if (r.kind === 'whatsapp' || r.kind === 'imessage') {
      const chatNames = parts?.all?.length
        ? parts.all
        : [clean(String(r.title || '').replace(/^iMessage\s*·\s*/i, ''), 100).trim()].filter(Boolean);
      if (chatNames.length) evidence.chat_with = chatNames.join(', ');
    }
    const excerpt = sourceExcerpt(r, r.quote);
    if (excerpt && excerpt !== evidence.quote) evidence.excerpt = excerpt;
    const claim = { statement: clean(r.statement), kind: r.category };
    if (r.responsibility) {
      const incomingRequest = r.responsibility === 'mine' && r.certainty === 'unsure' && !r.is_request;
      Object.assign(claim, { responsibility: r.responsibility, other_party: clean(r.who,100),
        action: clean(r.action,500), due: r.due, certainty: r.certainty || 'clear',
        request: Boolean(r.is_request || incomingRequest) });
    }
    const details = { source: r.id, title: r.title, at: r.created_at, unverified: !r.quote_verified || !r.quote.trim(),
      link: '/crm/' + space + '/sources/' + encodeURIComponent(r.id) };
    yield item(space, r.category === 'promise' ? 'Promise' : 'Fact', [r.id, r.atom, r.quote_verified], { evidence, claim }, details);
    if (r.task) {
      const task = { action: clean(r.task_title), ...(r.responsibility === 'mine' ? { due: r.task_due } : {}) };
      yield item(space, 'Task', [r.id, r.task, r.quote_verified], { evidence, claim: task },
        { ...details, target: '/crm/' + space + '/tasks/' + encodeURIComponent(r.task) });
    }
  }
}

function *briefings(since) {
  const rows = crm().prepare("SELECT id,day,items,finished_at FROM briefings WHERE status='done' AND finished_at>=?").all(since);
  for (const row of rows) {
    let items;
    try { items = JSON.parse(row.items); } catch { continue; }
    if (!Array.isArray(items)) continue;
    for (const b of items) {
      if (!b.quote || !b.headline) continue;
      yield item('work', 'Briefing', [row.id,b.url], { evidence: { quote: clean(b.quote,600) },
        claim: { statement: clean(b.headline + ' ' + (b.summary || '')) } },
        { title: 'Work briefing · ' + row.day, at: row.finished_at, link: '/crm/work/briefing' });
    }
  }
}

function *candidates(space, t) {
  if (space === 'work') yield* briefings(Math.max(t-WEEK, Number(setting('jev_public_since'))));
  const start = enabled(space);
  if (!start) return;
  const since = Math.max(start, t-WEEK);
  for (const data of email.incoming(space,since,clean)) {
    yield item(space,'Email',data.source,data.state,data);
  }
  yield* evidence(space, since);
}

function verdict(row, result) {
  if (row.type === 'triage') return email.gap(row, result);
  if (row.unverified) return 'Citation could not be verified';
  if (!result) return '';
  const reasons = [];
  if (result.support.value === 'contradicted' && result.support.confidence >= .7) reasons.push('Conflicting evidence');
  if (row.kind !== 'Briefing' && result.support.value === 'unsupported' && result.support.confidence >= .8) reasons.push('Detail missing from citation');
  if (result.wrong_person >= .8) reasons.push('Check who is responsible');
  if (result.wrong_date >= .8) reasons.push('Check the date');
  if (result.overstated >= .8) reasons.push('Possibly overstated');
  return reasons.join(' · ');
}

function *inventory(space, t) {
  const records = new Map(crm().prepare('SELECT * FROM jev_checks WHERE space=?').all(space).map(r=>[r.id,r]));
  for (const row of candidates(space, t)) {
    const rec = records.get(row.id);
    const result = rec?.answer ? JSON.parse(rec.answer) : null;
    yield { ...row, rec, result, reason: verdict(row, result) };
  }
}

function claim(t = now()) {
  const db = crm();
  return db.transaction(() => {
    setSetting('jev_worker_seen', t);
    db.prepare("DELETE FROM jev_checks WHERE kind != 'Property' AND expires<?").run(t - 30*86400);
    if (Number(setting('jev_backoff')) > t) return null;
    const space = setting('jev_last_space') === 'work' ? 'personal' : 'work';
    for (const sp of [space, space === 'work' ? 'personal' : 'work']) {
      for (const row of inventory(sp, t)) {
        const { rec, id, kind, source, type, state } = row;
        if (rec && (rec.checked_at || rec.expires > t || rec.attempts >= 3)) continue;
        const lease = randomUUID();
        db.prepare(`INSERT INTO jev_checks(id,space,kind,source_id,lease,expires,attempts) VALUES (?,?,?,?,?,?,1)
          ON CONFLICT(id) DO UPDATE SET lease=excluded.lease, expires=excluded.expires, attempts=attempts+1, error=NULL`)
          .run(id,sp,kind,source || null,lease,t+120);
        setSetting('jev_last_space', sp);
        return { id, lease, type, state };
      }
    }
    return null;
  }).immediate();
}

function valid(type, result) {
  const unit = p => Number.isFinite(p) && p >= 0 && p <= 1;
  return result?.model === MODEL && Number.isSafeInteger(result.tokens) && result.tokens >= 0 && result.tokens <= 65536 &&
    Object.keys(result.answers || {}).length === Object.keys(questions[type]).length &&
    Object.entries(questions[type]).every(([k,q]) => {
      const a = result.answers[k];
      return q.type === 'choice' ? typeof a?.value === 'string' && Object.hasOwn(q.criteria,a.value) &&
        Object.keys(a).length === 2 && unit(a.confidence) : unit(a);
    });
}

function complete({ id, lease, result } = {}, t = now()) {
  if (typeof id !== 'string' || typeof lease !== 'string') return false;
  const db = crm();
  const rec = db.prepare('SELECT * FROM jev_checks WHERE id=? AND lease=? AND expires>?').get(id,lease,t);
  if (!rec) return false;
  if (Number.isSafeInteger(result?.budgetTokens) && result.budgetTokens >= 0) {
    setSetting('house_jev_budget_tokens', String(result.budgetTokens));
  }
  if (Number.isSafeInteger(result?.budgetLimit) && result.budgetLimit > 0) {
    setSetting('house_jev_budget_limit', String(result.budgetLimit));
  }
  const type = rec.kind === 'Email' ? 'triage' : 'check';
  if (!valid(type, result)) {
    const error = /^(Jev HTTP \d{3}|Jev input budget reached|Jev unavailable on home worker)$/.test(result?.error) ? result.error : 'Jev check failed';
    const retry = t + (error.includes('budget') || /40[123]/.test(error) ? 3600 : 60 * rec.attempts);
    db.prepare('UPDATE jev_checks SET error=?,lease=NULL,expires=? WHERE id=?').run(error,retry,id);
    setSetting('jev_backoff',retry);
    setSetting('jev_error',error);
    return true;
  }
  db.prepare('UPDATE jev_checks SET checked_at=?,answer=?,tokens=?,model=?,lease=NULL,error=NULL WHERE id=?')
    .run(t, JSON.stringify(result.answers),result.tokens,result.model,id);
  setSetting('jev_error','');
  return true;
}

function report(space, t = now()) {
  const rows = Array.from(inventory(space,t));
  if (space === 'personal') {
    const get = crm().prepare("SELECT * FROM jev_checks WHERE id=? AND space='personal'");
    for (const data of disagreements()) {
      const row = item(space, 'Property', data.key, data.state, data);
      rows.push({ ...row, reason:'Compare gallery readings', rec:get.get(row.id), local:true });
    }
  }
  for (const row of rows) {
    if (row.rec?.opinion) row.opinion = JSON.parse(row.rec.opinion);
    if (row.type === 'triage' && row.result) row.signals = Object.entries(email.labels)
      .filter(([k])=>row.result[k]>=.7).map(([k,label])=>label + ' ' + Math.round(100*row.result[k]) + '%');
    if (!row.result && !row.local && row.rec?.attempts>=3 && row.rec.expires<=t && !row.rec.error)
      row.rec.error = 'Worker timed out';
  }
  const review = rows.filter(r=>r.reason && !r.rec?.decision && r.opinion?.verdict !== 'clear');
  const seen = Number(setting('jev_worker_seen'));
  return { start: enabled(space), seen, offline: !seen || t-seen>300, error: setting('jev_error'),
    rows, review, emails: rows.filter(r=>r.type === 'triage' && r.result).length, done: rows.filter(r=>r.result).length };
}

function decide(space, id, decision) {
  if (decision === 'second') return !!crm().prepare(`UPDATE jev_checks SET review_job=NULL,opinion=NULL WHERE space=? AND id=?
    AND json_extract(opinion,'$.verdict')='failed'`).run(space,id).changes;
  if (!['confirmed','dismissed','retry','undo'].includes(decision)) return false;
  const db = crm();
  if (space === 'personal' && ['confirmed','dismissed'].includes(decision) &&
      report(space).rows.some(row=>row.local && row.id===id)) {
    db.prepare(`INSERT OR IGNORE INTO jev_checks(id,space,kind,expires,attempts,checked_at)
      VALUES (?,'personal','Property',unixepoch(),0,unixepoch())`).run(id);
  }
  if (decision === 'retry') {
    const changed = !!db.prepare('DELETE FROM jev_checks WHERE space=? AND id=? AND checked_at IS NULL AND (error IS NOT NULL OR expires<=unixepoch())').run(space, id).changes;
    if (changed) setSetting('jev_backoff', 0);
    return changed;
  }
  return !!db.prepare('UPDATE jev_checks SET decision=? WHERE space=? AND id=? AND checked_at IS NOT NULL')
    .run(decision === 'undo' ? null : decision,space,id).changes;
}

module.exports = { SCHEMA, inventory, enable, claim, complete, report, decide, clean };
