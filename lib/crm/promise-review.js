'use strict';

// Who wrote a line and who has the next move are separate questions. Only
// use the original message envelope for attribution, never the chat title.
const { crm } = require('./db');
const { quoteChecker, normName } = require('./text');

const chat = kind => kind === 'whatsapp' || kind === 'imessage';

function messages(space, evidence) {
  const groups = new Map();
  for (const kind of ['whatsapp', 'imessage']) {
    const ids = [...new Set(evidence.filter(e => e.source_kind === kind).map(e => e.source_id))];
    if (!ids.length) continue;
    const rows = crm().prepare(`SELECT m.source_id, m.body, m.from_me FROM ${kind}_messages m
      JOIN sources s ON s.id=m.source_id
      WHERE s.space=? AND s.kind=? AND s.readable AND s.atomise_status NOT IN ('held','ignored','skipped')
        AND m.source_id IN (SELECT value FROM json_each(?))`).all(space, kind, JSON.stringify(ids));
    for (const m of rows) {
      if (!groups.has(m.source_id)) groups.set(m.source_id, []);
      groups.get(m.source_id).push({ direction: m.from_me ? 'out' : 'in', matches: quoteChecker(m.body) });
    }
  }
  return groups;
}

function author(group, quote) {
  const hits = group?.filter(m => m.matches(quote)) || [];
  return hits.length === 1 ? hits[0].direction : null;
}

function quoteDirection(s, quote) {
  if (!chat(s.kind)) return s.direction;
  const group = messages(s.space, [{ source_kind: s.kind, source_id: s.id }]).get(s.id);
  return author(group, quote);
}

function sourceLabel(s) {
  if (s.kind === 'note') return 'Note by Douglas';
  const direction = quoteDirection(s, s.quote);
  return s.kind + (direction === 'out' ? ' — Douglas wrote this' : direction === 'in' ? ' — incoming message' : ' — speaker unverified');
}

// These are prompts to check the source. Never reverse a promise or change
// a synced task on the strength of a pronoun or two similar descriptions.
function inspect(space, rows) {
  const chats = messages(space, rows);
  const sameAction = new Map();
  for (const p of rows) {
    const isChat = chat(p.source_kind);
    const dir = isChat ? author(chats.get(p.source_id), p.quote) : p.source_kind === 'email' ? p.source_direction : null;
    p.quote_by = p.quote_verified ? dir : null;
    const text = String(p.quote || '').trim();
    const asks = /^(?:(?:can|could|would|will|do|did|are|have) you\b|please\b|do send\b|i need (?:your )?help\b)/i.test(text);
    if (!p.quote_verified) p.review = 'The original wording could not be verified.';
    else if (isChat && !dir) p.review = 'The quote could not be traced to a single message.';
    else if (p.source_origin === 'task_followup') p.quote_by = 'followup';
    else if (p.source_kind === 'meeting' && p.direction === 'owed_to_me' && !p.is_request && asks) {
      p.review = 'The meeting quote sounds like a request. Check who was asked and whether they agreed.';
    } else if (dir) {
      const mine = p.direction === 'mine';
      const firstPerson = /^i(?:['’]ll| will| shall| promise to)\s/i.test(text);
      if (firstPerson && (mine !== (dir === 'out') || p.is_request)) {
        p.review = 'Check who made this commitment. The quoted speaker and the recorded responsibility may differ.';
      } else if (asks && mine === (dir === 'out')) {
        p.review = 'Check who was asked to act. The request may be assigned to its sender.';
      } else if (asks && dir === 'out' && !p.is_request && p.certainty !== 'clear') {
        p.review = 'This reads like your request. Check for an agreement in the conversation.';
      }
    }
    if (!isChat || !p.who || !dir) continue;
    const key = JSON.stringify([p.source_id, p.direction, normName(p.who), normName(p.action)]);
    const other = sameAction.get(key);
    if (other && other.quote_by !== dir) {
      p.review = other.review = 'Both sides of this exchange were recorded separately. Check whether the reply covered the request.';
    } else sameAction.set(key, p);
  }
}

module.exports = { quoteDirection, sourceLabel, inspect };
