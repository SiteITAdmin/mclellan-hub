'use strict';

// Shared pieces of Personal money: categories, merchant names, euro formatting.
// Money is a Personal-only tool. Nothing here reads Work sources, and nothing
// written here is ever offered to the knowledge pipeline as a source or fact.

const SPACE = 'personal';

// Order matters: it is the order of the category pickers and the chart legend.
const CATEGORIES = Object.freeze([
  'Groceries', 'Eating out', 'Coffee', 'Transport', 'Fuel', 'Home & utilities', 'Subscriptions',
  'Health', 'Shopping', 'Entertainment', 'Travel', 'Insurance', 'Fees & interest', 'Cash', 'Gifts & charity', 'Other',
]);
const BUILT_IN_BILLS = Object.freeze(['Home & utilities', 'Insurance', 'Subscriptions', 'Fees & interest']);

// The built-in list with the categories Douglas added (money_categories), his own just before Other.
// Read afresh each call: a category added on the Categories screen is everywhere at once.
function ownCategories() {
  try { return require('../db').crm().prepare('SELECT name, bill FROM money_categories ORDER BY created_at, name').all(); } catch (_) { return []; }
}
function categories() {
  return Object.freeze([...CATEGORIES.filter(c => c !== 'Other'), ...ownCategories().map(c => c.name), 'Other']);
}
// Paid in one go when the bank takes it, so judged against the plan and left out of weekday habits.
function billCategories() {
  return new Set([...BUILT_IN_BILLS, ...ownCategories().filter(c => c.bill).map(c => c.name)]);
}

// 'spend' counts toward spending totals; income and transfers (own accounts, card payments) never do.
const KINDS = Object.freeze(['spend', 'income', 'transfer']);

// "POS 1234 TESCO STORES 5821 DUBLIN IE 12/11" -> "tesco stores". Used to match
// the same merchant across screenshots, rules, subscriptions and mail.
function normMerchant(text) {
  return String(text || '').toLowerCase()
    .replace(/\b\d{1,2}[/.-]\d{1,2}([/.-]\d{2,4})?\b/g, ' ')
    .replace(/\b(pos|crd|card|visa|mastercard|debit|purchase|payment|contactless|apple pay|google pay|direct debit|d\/d|sepa|dd|ref|trf)\b/g, ' ')
    .replace(/[*#_/\\|]+/g, ' ')
    .replace(/\b[a-z]*\d[a-z\d]*\b/g, ' ')
    .replace(/\b(dublin|cork|galway|limerick|ie|ireland|ltd|limited|dac|plc|inc|www|com)\b/g, ' ')
    .replace(/[^a-z& ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function eur(cents, { sign = false } = {}) {
  const n = Math.round(Number(cents) || 0), abs = Math.abs(n);
  const body = `€${Math.floor(abs / 100).toLocaleString('en-IE')}.${String(abs % 100).padStart(2, '0')}`;
  return n < 0 ? `-${body}` : sign && n > 0 ? `+${body}` : body;
}

const DUBLIN_DAY_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin' });

// YYYY-MM-DD in Dublin, today or for an epoch.
function dublinDay(epoch = Math.floor(Date.now() / 1000)) {
  return DUBLIN_DAY_FMT.format(new Date(epoch * 1000));
}

function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}

const validDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) === s;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const parseJson = (s, fallback = {}) => { try { const v = JSON.parse(s); return v ?? fallback; } catch { return fallback; } };
const monthOf = day => day.slice(0, 7);
const addMonths = (m, n) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 7);
const daysIn = m => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate();
const monthEnd = m => `${m}-${String(daysIn(m)).padStart(2, '0')}`;
const dayDiff = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const hasTable = name => !!require('../db').crm().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

// Counted in spending totals.
const SPEND_SQL = "kind = 'spend' AND status != 'ignored' AND amount_cents < 0";

module.exports = {
  SPACE, CATEGORIES, categories, billCategories, KINDS, normMerchant, eur, dublinDay, addDays, validDay,
  plural, clean, parseJson, monthOf, addMonths, daysIn, monthEnd, dayDiff, hasTable, SPEND_SQL,
};
