'use strict';

const { crm, now } = require('./db');
const { quoteDirection } = require('./promise-review');
const { actionText, quoteChecker } = require('./text');

const labels = {
  direction: 'Wrong person responsible',
  request: 'Request only',
  duplicate: 'Duplicate',
  casual: 'Just conversation',
};
const advice = {
  direction: 'Check who spoke, who was asked and who needs to act next. A reply can move the next action back to the requester.',
  request: 'Look for explicit acceptance before attributing a commitment. Keep unanswered practical requests as requests.',
  duplicate: 'Check the recipient and deliverable against existing entries. Link a repeat to the original entry and replace a request when it is accepted. Keep separate deliverables distinct.',
  casual: 'Check neighbouring messages for banter and social questions. Look for a concrete outstanding action before tracking anything.',
};
const channels = { whatsapp: 'WhatsApp', imessage: 'iMessage', email: 'Email', meeting: 'Meeting' };
const voices = { in: 'Incoming messages', out: 'Messages you sent' };

// The closed list is capped and includes automatic closures. Only Douglas's
// dismissals and items he explicitly labelled belong in the feedback history.
function entries(ids) {
  const scope = ids ? 'p.atom_id IN (SELECT value FROM json_each(?))'
    : "(f.atom_id IS NOT NULL OR p.state='dismissed')";
  const rows = crm().prepare(`SELECT p.atom_id,p.action,p.who,p.direction,p.is_request,p.closed_at,
      x.source_id,x.quote,s.kind,s.title,f.reason,f.author,f.recorded_at
    FROM promises p JOIN atoms a ON a.id=p.atom_id AND a.space=p.space
    JOIN atom_sources x ON x.atom_id=p.atom_id
    JOIN sources s ON s.id=x.source_id AND s.space=p.space
    LEFT JOIN promise_feedback f ON f.atom_id=p.atom_id
    LEFT JOIN tasks t ON t.id=p.task_id
    WHERE p.space='personal' AND p.direction!='other'
      AND s.readable AND s.atomise_status='done' AND x.quote_verified
      AND s.kind IN ('whatsapp','imessage','email','meeting')
      AND (f.source_id IS NULL OR f.source_id=s.id)
      AND (f.atom_id IS NOT NULL OR (a.status='active' AND
        ((p.state='dismissed' AND p.closed_by='douglas') OR
         (p.state='open' AND (p.task_id IS NULL OR (t.space=p.space AND t.status='needsAction'))))))
      AND ${scope}
    ORDER BY COALESCE(f.recorded_at,p.closed_at) DESC,p.atom_id,s.occurred_at,s.id`)
    .all(ids ? [JSON.stringify(ids)] : []);
  const byId = new Map();
  for (const row of rows) if (!byId.has(row.atom_id)) byId.set(row.atom_id,row);
  return byId;
}

function forLedger(space, ledger) {
  if (space !== 'personal') return null;
  const items = [...ledger.mine, ...ledger.owed];
  const byId = entries(items.map(p => p.atom_id));
  for (const p of items) {
    if (byId.get(p.atom_id)?.source_id !== p.source_id) byId.delete(p.atom_id);
  }
  return { labels, byId };
}

function record({ space, atomId, sourceId, reason, previous }) {
  if (space !== 'personal' || typeof reason !== 'string' || typeof sourceId !== 'string'
      || (!Object.hasOwn(labels, reason) && reason !== 'undo')) throw new Error('Invalid feedback.');
  const db = crm();
  return db.transaction(() => {
    const item = entries([atomId]).get(atomId);
    if (!item || item.source_id !== sourceId || (item.reason || '') !== previous) {
      throw new Error('This entry or its feedback has changed. Refresh and try again.');
    }
    if (reason === 'undo' && item.reason) {
      db.prepare('DELETE FROM promise_feedback WHERE atom_id=?').run(atomId);
      return;
    }
    const s = db.prepare('SELECT * FROM sources WHERE id=?').get(sourceId);
    if (reason === 'undo' || !quoteChecker(actionText(s))(item.quote)) {
      throw new Error('The original wording could not be verified. Check the source.');
    }
    const author = s.kind === 'meeting' ? null : quoteDirection(s, item.quote);
    db.prepare(`INSERT INTO promise_feedback(atom_id,source_id,reason,author,recorded_at)
      VALUES (?,?,?,?,?) ON CONFLICT(atom_id) DO UPDATE SET reason=excluded.reason,
      author=excluded.author,recorded_at=excluded.recorded_at`).run(atomId,sourceId,reason,
        Object.hasOwn(voices, author) ? author : null,now());
  })();
}

// Several atoms from one source must never turn one mistake into a pattern.
function patterns(excludeId = '') {
  return crm().prepare(`SELECT s.kind,f.author,f.reason,COUNT(DISTINCT f.source_id) AS count
    FROM promise_feedback f JOIN promises p ON p.atom_id=f.atom_id
    JOIN atoms a ON a.id=f.atom_id AND a.space=p.space
    JOIN atom_sources x ON x.atom_id=f.atom_id AND x.source_id=f.source_id
    JOIN sources s ON s.id=f.source_id AND s.space=p.space
    WHERE p.space='personal' AND s.readable AND s.atomise_status='done' AND x.quote_verified
      AND f.author IS NOT NULL AND s.id<>?
    GROUP BY s.kind,f.author,f.reason HAVING COUNT(DISTINCT f.source_id)>=2
    ORDER BY count DESC,s.kind,f.author,f.reason`).all(excludeId).map(g => ({
      ...g, label: labels[g.reason], channel: channels[g.kind], voice: voices[g.author], advice: advice[g.reason],
    }));
}

function history() {
  return { labels, channels, patterns: patterns(), rows: [...entries().values()],
    decisions: require('./promise-decisions').history() };
}

function guidance(source) {
  if (source.space !== 'personal' || !Object.hasOwn(channels, source.kind) || source.kind === 'meeting') return '';
  const checks = patterns(source.id).filter(g => g.kind === source.kind
    && (source.direction === g.author || (!source.direction && source.kind !== 'email')));
  if (!checks.length) return '';
  // Only fixed checks reach the model. Never promote quotes or user-entered
  // content into instructions, or infer a new rule about a particular person.
  return '\n\nDouglas flagged recurring mistakes in this channel. Apply each check only to lines by the indicated speaker. Preserve genuine commitments.\n'
    + checks.map(g => '- ' + (g.author === 'out' ? 'When Douglas wrote the line: ' : 'When someone else wrote the line: ') + g.advice).join('\n');
}

module.exports = { record, forLedger, history, guidance };
