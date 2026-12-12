'use strict';

const { createHash, createHmac, randomBytes } = require('node:crypto');
const { crm, setting, setSetting, now } = require('./db');
const { tokenMatches } = require('../security');
const whatsapp = require('./whatsapp');

const KEY = 'muse_whatsapp_key_hash';
const digest = key => createHash('sha256').update(key).digest('hex');
const enabled = () => !!setting(KEY);

function issueKey() {
  const key = 'muse_wa_' + randomBytes(32).toString('base64url');
  setSetting(KEY, digest(key));
  return key;
}

function revoke() { setSetting(KEY, ''); }

function authenticate(headers) {
  const raw = headers.authorization || headers['x-api-key'];
  if (!raw) return { code: 'missing_key' };
  if (headers.authorization && headers['x-api-key']) return { code: 'multiple_credentials' };
  // Some connector forms prepend Bearer even if the saved value already includes it.
  const key = raw.trim().replace(/^(?:Bearer[ \t]+){1,2}/i, '');
  if (!/^muse_wa_[\w-]{43}$/.test(key)) return { code: 'invalid_key_format' };
  if (!tokenMatches(digest(key), setting(KEY))) return { code: 'key_not_recognised' };
  return { key };
}

function invalid() {
  throw Object.assign(new Error('Invalid WhatsApp search parameters'), { status: 400 });
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) invalid();
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) invalid();
  return ms / 1000;
}

function parameters(body) {
  const fields = ['view', 'query', 'chat', 'since', 'until', 'limit', 'offset'];
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !fields.includes(k))) invalid();
  const { view, query = '', chat = '', limit = 15, offset = 0 } = body;
  if (!['chats', 'messages', 'knowledge'].includes(view) ||
      typeof query !== 'string' || query.length > 150 || query.includes('\0') ||
      typeof chat !== 'string' || (chat && !/^[a-f0-9]{24}$/.test(chat)) ||
      !Number.isInteger(limit) || limit < 1 || limit > 30 ||
      !Number.isSafeInteger(offset) || offset < 0) invalid();
  const since = body.since === undefined ? 0 : timestamp(body.since);
  const until = body.until === undefined ? 253402300800 : timestamp(body.until);
  if (since >= until) invalid();
  return { view, query: query.trim(), chat, since, until, limit, offset };
}

// Chat approval can change between capture and settlement. Check both the source
// and the current approval interval, and never search the appended earlier thread.
// CROSS JOIN keeps SQLite from scanning the entire Personal archive first.
const evidence = `
  WITH eligible AS (
    SELECT c.chat_id, c.name, c.is_group, m.message_id, m.sent_at, m.from_me,
           m.sender_name, m.source_id, m.body, s.is_history
      FROM whatsapp_chats c JOIN whatsapp_messages m ON m.chat_id=c.chat_id
      CROSS JOIN sources s ON s.id=m.source_id AND s.raw_ref=c.chat_id
     WHERE c.status='approved' AND c.space='personal' AND c.is_self=0
       AND m.received_at >= c.decided_at
       AND s.space='personal' AND s.kind='whatsapp' AND s.origin='whatsapp' AND s.readable=1
       AND (@chat='' OR c.chat_id=@chat)
  )`;

const interval = 'sent_at >= @since AND sent_at < @until';
const matchName = 'instr(lower(name), lower(@query)) > 0';
const queries = {
  chats: `SELECT chat_id, name, is_group, max(sent_at) AS sent_at FROM eligible
           WHERE ${interval} AND ${matchName} GROUP BY chat_id ORDER BY sent_at DESC, chat_id`,
  messages: `SELECT * FROM eligible WHERE ${interval}
              AND (${matchName} OR instr(lower(sender_name), lower(@query)) OR instr(lower(body), lower(@query)))
              ORDER BY sent_at DESC, chat_id, message_id DESC`,
  // A merged statement could reveal other channels. Only share statements
  // with one source and a quote attributable to exactly one eligible message.
  knowledge: `SELECT e.*, a.statement, a.kind, x.quote, a.id AS atom_id
               FROM eligible e JOIN atom_sources x ON x.source_id=e.source_id
               JOIN atoms a ON a.id=x.atom_id
              WHERE a.space='personal' AND a.status='active' AND x.quote_verified=1
                AND trim(x.quote)<>'' AND instr(e.body, x.quote)>0
                AND NOT EXISTS (SELECT 1 FROM atom_sources y WHERE y.atom_id=a.id AND y.source_id<>x.source_id)
                AND (${matchName} OR instr(lower(a.statement), lower(@query)) OR instr(lower(x.quote), lower(@query)))
              GROUP BY a.id HAVING count(*)=1 AND ${interval}
              ORDER BY sent_at DESC, chat_id, message_id DESC, atom_id`,
};

function search(body, key) {
  const { view, chat, limit, ...filters } = parameters(body);
  const ref = id => createHmac('sha256', key).update(id).digest('hex').slice(0, 24);
  let chatId = '';
  if (chat) {
    const ids = crm().prepare("SELECT chat_id FROM whatsapp_chats WHERE status='approved' AND space='personal' AND is_self=0").all();
    chatId = ids.find(c => ref(c.chat_id) === chat)?.chat_id;
  }
  const rows = chatId === undefined ? [] : crm().prepare(`${evidence} ${queries[view]} LIMIT @limit OFFSET @offset`)
    .all({ ...filters, chat: chatId, limit: limit + 1 });
  const results = rows.slice(0, limit).map(r => {
    const item = { chat: ref(r.chat_id), name: r.name || 'Unnamed chat', group: !!r.is_group,
      at: new Date(r.sent_at * 1000).toISOString() };
    if (view === 'chats') return item;
    item.from_me = !!r.from_me;
    item.sender = r.from_me ? 'Douglas' : r.sender_name || 'Unknown';
    item.history = !!r.is_history;
    if (view === 'knowledge') return { ...item, statement: r.statement, kind: r.kind, quote: r.quote };
    return { ...item, text: r.body };
  });
  const hb = whatsapp.lastHeartbeat();
  const current = !!hb && hb.at >= now() - 1800 && hb.whatsapp === 'connected' && !hb.blocked_private &&
    !(hb.last_error && hb.last_error_at >= now() - 1800);
  return { view, results, next_offset: rows.length > limit ? filters.offset + limit : null,
    capture: current ? 'connected' : 'possibly_stale', coverage: 'Settled messages only. Active chats may be missing recent messages.' };
}

module.exports = { enabled, issueKey, revoke, authenticate, search };
