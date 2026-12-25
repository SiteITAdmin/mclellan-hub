'use strict';

const { crm } = require('./db');
const { actionText, courtesyOnly, quoteChecker } = require('./text');
const { bind } = require('./action-binding');

function message(source, quote) {
  const wa = source.kind === 'whatsapp';
  if (!wa && source.kind !== 'imessage') return null;
  const rows = wa ? crm().prepare(
    "SELECT m.*, c.status='approved' AND NOT c.is_group AND NOT c.is_self AND c.space=? AS direct FROM whatsapp_messages m JOIN whatsapp_chats c ON c.chat_id=m.chat_id WHERE m.source_id=?"
  ).all(source.space,source.id) : crm().prepare(
    'SELECT m.*, m.space=? AND json_array_length(m.participants)=1 AS direct FROM imessage_messages m WHERE m.source_id=?'
  ).all(source.space,source.id);
  const hits = rows.filter(m => quoteChecker(m.body)(quote));
  return hits.length === 1 && hits[0].direct ? hits[0] : null;
}

// A snippet can omit "if" or turn a question into an apparent commitment.
// The whole authored message has to support the new automatic chase.
function incomingCommitment(source, quote, spec) {
  const m = message(source, quote);
  if (!m || m.from_me || !m.body.includes(quote) || m.body.includes('?')) return false;
  if (/\b(?:maybe|might|possibly|assuming|provided|depending|subject to|try to)\b/i.test(m.body)) return false;
  if (!/^(?:(?:yes|sure|ok(?:ay)?|of course)[,!. ]+\s*)?i(?:['’]ll| will| shall| promise to| agree to)\s/i.test(m.body.trim())) return false;
  return bind(m.body, spec.action, '', spec.who) === 'supported';
}

// The reader sees one burst. A later check can cite replies in several
// bursts. Revalidate every piece as a unit before display or confirmation.
function verify(parts, p, current = null) {
  if (!Array.isArray(parts) || parts.length < 2 || parts.length > 4 || p.direction === 'other') return false;
  let previous;
  const seen = new Set();
  for (const part of parts) {
    const { sourceId, quote } = part || {};
    if (typeof sourceId !== 'string' || typeof quote !== 'string' || quote.trim().length < 3 ||
        quote.length > 400 || courtesyOnly(quote)) return false;
    const s = current || crm().prepare("SELECT * FROM sources WHERE id=? AND atomise_status='done'").get(sourceId);
    if (!s || s.id !== sourceId || !s.readable || s.space !== 'personal' ||
        !['imessage','whatsapp'].includes(s.kind) || !actionText(s).includes(quote)) return false;
    const m = message(s, quote);
    if (!m || !m.body.includes(quote) || !!m.from_me !== (p.direction === 'mine') ||
        bind(quote, p.action, '', p.who) === 'unrelated') return false;
    if (previous && (previous.kind !== s.kind || previous.chat !== m.chat_id || m.sent_at < previous.at)) return false;
    const id = m.message_id || m.id;
    if (seen.has(id)) return false;
    seen.add(id);
    previous = {kind:s.kind, chat:m.chat_id, at:m.sent_at};
  }
  return true;
}

function visible(row) {
  if (!row.looks_done_parts) return row;
  const parts = JSON.parse(row.looks_done_parts);
  const { looks_done_parts, ...rest } = row;
  if (!verify(parts,row)) return {...rest, looks_done_source_id:null, looks_done_quote:''};
  return {...rest, citations:parts, looks_done_quote:display(parts)};
}

function display(parts) {
  return parts.map(part=>part.quote).join('” · “');
}

module.exports = { incomingCommitment, verify, visible, display };
