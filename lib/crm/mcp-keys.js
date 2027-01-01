'use strict';

// Scoped API keys, authentication, global pause switch, and audit logging
// for the McLellan Hub Streamable HTTP MCP server (/api/mcp).

const { createHash, randomBytes } = require('node:crypto');
const { crm, setting, setSetting } = require('./db');
const { uuid } = require('../id');
const { tokenMatches } = require('../security');

const PAUSED_SETTING = 'mcp_paused';
const KEY_RE = /^hub_mcp_[\w-]{43}$/;

const ALL_SPACES = ['personal', 'work'];
const DEFAULT_SPACES = ['personal', 'work'];

const ALL_SCOPES = ['core', 'whatsapp', 'notes_projects', 'life', 'money', 'write'];
const DEFAULT_SCOPES = ['core', 'whatsapp', 'notes_projects', 'life'];

const SCOPE_META = [
  {
    id: 'core',
    label: 'Core CRM',
    description: 'Today overview, search, calendar, tasks, promises, people, upcoming dates, keep-in-touch.',
    defaultOn: true,
  },
  {
    id: 'whatsapp',
    label: 'WhatsApp (Personal)',
    description: 'Read-only search of approved Personal WhatsApp chats & verified knowledge quotes.',
    defaultOn: true,
  },
  {
    id: 'notes_projects',
    label: 'Notes, Projects & BOOX',
    description: 'Projects, current brief, saved reports, and Work BOOX daily notes summary.',
    defaultOn: true,
  },
  {
    id: 'life',
    label: 'Life (House & Flights)',
    description: 'Personal house hunting dashboard/properties and flight tracker log.',
    defaultOn: true,
  },
  {
    id: 'money',
    label: 'Money (Personal · opt-in)',
    description: 'Read-only Personal budgets, subscriptions, and spending overview.',
    defaultOn: false,
  },
  {
    id: 'write',
    label: 'Safe writes (opt-in)',
    description: 'Create/update tasks, add notes, and mark promises done or keep open.',
    defaultOn: false,
  },
];

const digest = key => createHash('sha256').update(String(key)).digest('hex');

function badInput(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return value ? [value] : [];
  return [];
}

function normaliseName(name) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ');
  if (!clean || clean.length > 80) throw badInput('Give the key a name between 1 and 80 characters.');
  return clean;
}

function normaliseSpaces(input) {
  const raw = new Set(asArray(input).map(s => String(s || '').trim().toLowerCase()));
  const out = ALL_SPACES.filter(s => raw.has(s));
  if (!out.length) throw badInput('Choose at least one space (Personal or Work).');
  return out;
}

function normaliseScopes(input) {
  const raw = new Set(asArray(input).map(s => String(s || '').trim().toLowerCase()));
  const out = ALL_SCOPES.filter(s => raw.has(s));
  if (!out.length) throw badInput('Choose at least one scope.');
  return out;
}

function safeJsonArray(str) {
  try {
    const parsed = JSON.parse(str);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function hydrate(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    key_prefix: row.key_prefix,
    spaces: safeJsonArray(row.spaces),
    scopes: safeJsonArray(row.scopes),
    paused: !!row.paused,
    created_at: row.created_at,
    last_used_at: row.last_used_at || null,
    call_count: Number(row.call_count) || 0,
    revoked_at: row.revoked_at || null,
    status: row.revoked_at ? 'revoked' : row.paused ? 'paused' : 'active',
  };
}

function isPaused() {
  return setting(PAUSED_SETTING, '0') === '1';
}

function setPaused(paused) {
  setSetting(PAUSED_SETTING, paused ? '1' : '0');
  return isPaused();
}

function createKey({ name, spaces = DEFAULT_SPACES, scopes = DEFAULT_SCOPES } = {}) {
  const cleanName = normaliseName(name);
  const cleanSpaces = normaliseSpaces(spaces);
  const cleanScopes = normaliseScopes(scopes);
  const key = 'hub_mcp_' + randomBytes(32).toString('base64url');
  const id = uuid();
  const prefix = key.slice(0, 14) + '…';
  const hash = digest(key);
  const createdAt = new Date().toISOString();

  crm().prepare(`
    INSERT INTO mcp_keys (id, name, key_prefix, key_hash, spaces, scopes, paused, created_at, call_count)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, 0)
  `).run(id, cleanName, prefix, hash, JSON.stringify(cleanSpaces), JSON.stringify(cleanScopes), createdAt);

  return {
    key,
    record: getKey(id),
  };
}

function getKey(id) {
  const row = crm().prepare('SELECT * FROM mcp_keys WHERE id = ?').get(String(id || ''));
  return hydrate(row);
}

function listKeys({ includeRevoked = true } = {}) {
  const where = includeRevoked ? '' : 'WHERE revoked_at IS NULL';
  const rows = crm().prepare(`
    SELECT * FROM mcp_keys
    ${where}
    ORDER BY (revoked_at IS NOT NULL) ASC, created_at DESC, id DESC
  `).all();
  return rows.map(hydrate);
}

function activeKeyCount() {
  return crm().prepare('SELECT COUNT(*) AS n FROM mcp_keys WHERE revoked_at IS NULL AND paused = 0').get().n;
}

function updateKey(id, patch = {}) {
  const db = crm();
  const row = db.prepare('SELECT * FROM mcp_keys WHERE id = ?').get(String(id || ''));
  if (!row) throw Object.assign(new Error('MCP key not found.'), { status: 404 });
  if (row.revoked_at) throw badInput('Revoked keys cannot be edited.');

  const name = patch.name !== undefined ? normaliseName(patch.name) : row.name;
  const spaces = patch.spaces !== undefined ? normaliseSpaces(patch.spaces) : safeJsonArray(row.spaces);
  const scopes = patch.scopes !== undefined ? normaliseScopes(patch.scopes) : safeJsonArray(row.scopes);
  const paused = patch.paused !== undefined ? (patch.paused ? 1 : 0) : row.paused;

  db.prepare(`
    UPDATE mcp_keys
       SET name = ?, spaces = ?, scopes = ?, paused = ?
     WHERE id = ?
  `).run(name, JSON.stringify(spaces), JSON.stringify(scopes), paused, row.id);

  return getKey(row.id);
}

function revokeKey(id) {
  const db = crm();
  const row = db.prepare('SELECT * FROM mcp_keys WHERE id = ?').get(String(id || ''));
  if (!row) throw Object.assign(new Error('MCP key not found.'), { status: 404 });
  if (!row.revoked_at) {
    db.prepare('UPDATE mcp_keys SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
  }
  return getKey(row.id);
}

function headerValue(headers, targetName) {
  if (!headers || typeof headers !== 'object') return '';
  const needle = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === needle) {
      if (Array.isArray(v)) return String(v[0] || '');
      return v == null ? '' : String(v);
    }
  }
  return '';
}

function authenticate(headers) {
  const authHeader = headerValue(headers, 'authorization');
  const apiKeyHeader = headerValue(headers, 'x-api-key');
  const hasAuth = authHeader.trim().length > 0;
  const hasApiKey = apiKeyHeader.trim().length > 0;

  if (!hasAuth && !hasApiKey) return { ok: false, code: 'missing_key' };
  if (hasAuth && hasApiKey) return { ok: false, code: 'multiple_credentials' };

  const raw = hasAuth ? authHeader : apiKeyHeader;
  // Some connector UIs prepend Bearer even when the pasted token already includes it.
  const key = raw.trim().replace(/^(?:Bearer[ \t]+){1,2}/i, '');
  if (!KEY_RE.test(key)) return { ok: false, code: 'invalid_format' };

  const hash = digest(key);
  const row = crm().prepare('SELECT * FROM mcp_keys WHERE key_hash = ?').get(hash);
  if (!row || !tokenMatches(hash, row.key_hash)) return { ok: false, code: 'invalid_key' };
  if (row.revoked_at) return { ok: false, code: 'key_revoked' };
  if (isPaused()) return { ok: false, code: 'mcp_paused' };
  if (row.paused) return { ok: false, code: 'key_paused' };

  return { ok: true, key, record: hydrate(row) };
}

function recordUsage(keyId) {
  if (!keyId) return;
  crm().prepare('UPDATE mcp_keys SET call_count = call_count + 1, last_used_at = ? WHERE id = ?')
    .run(new Date().toISOString(), String(keyId));
}

const ALLOWED_ERROR_CODES = new Set([
  'unknown_tool',
  'forbidden_scope',
  'forbidden_space',
  'invalid_space',
  'invalid_argument',
  'not_found',
  'invalid_state',
  'stale_evidence',
  'no_pending_evidence',
  'no_changes',
  'whatsapp_paused',
  'tool_error',
  'internal_error',
]);

function allowedToolName(toolName) {
  const raw = typeof toolName === 'string' ? toolName.trim() : '';
  if (!raw) return 'unknown';
  const { TOOL_NAMES } = require('./mcp-tools');
  return TOOL_NAMES.has(raw) ? raw : 'unknown';
}

function allowedAuditSpace(space) {
  if (space === null || space === undefined || space === '') return null;
  const raw = typeof space === 'string' ? space.trim() : '';
  return ALL_SPACES.includes(raw) ? raw : null;
}

function allowedErrorCode(errorCode) {
  if (errorCode === null || errorCode === undefined || errorCode === '') return null;
  const raw = typeof errorCode === 'string' ? errorCode.trim() : '';
  return ALLOWED_ERROR_CODES.has(raw) ? raw : 'tool_error';
}

function recordAudit({ keyId = null, keyName = null, toolName, space = null, ok, durationMs = 0, errorCode = null }) {
  const dur = Math.max(0, Math.round(Number(durationMs) || 0));
  crm().prepare(`
    INSERT INTO mcp_audit_log (created_at, key_id, key_name, tool_name, space, ok, duration_ms, error_code)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    new Date().toISOString(),
    keyId ? String(keyId) : null,
    keyName ? String(keyName).slice(0, 80) : null,
    allowedToolName(toolName),
    allowedAuditSpace(space),
    ok ? 1 : 0,
    dur,
    allowedErrorCode(errorCode),
  );
}

function recentAudit(limit = 50) {
  const n = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
  return crm().prepare(`
    SELECT id, created_at, key_id, key_name, tool_name, space, ok, duration_ms, error_code
      FROM mcp_audit_log
     ORDER BY id DESC
     LIMIT ?
  `).all(n).map(r => ({ ...r, ok: !!r.ok }));
}

module.exports = {
  ALL_SPACES,
  DEFAULT_SPACES,
  ALL_SCOPES,
  DEFAULT_SCOPES,
  SCOPE_META,
  ALLOWED_ERROR_CODES,
  KEY_RE,
  isPaused,
  setPaused,
  createKey,
  getKey,
  listKeys,
  activeKeyCount,
  updateKey,
  revokeKey,
  authenticate,
  recordUsage,
  recordAudit,
  recentAudit,
};
