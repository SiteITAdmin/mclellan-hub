'use strict';

const { crm } = require('./db');
const citations = require('./promise-citations');
const { actionText, quoteChecker } = require('./text');

const completionCheck = 'Check every required step, quantity and recipient against the original request. Partial progress alone is insufficient even for a possible completion. One of two requested documents leaves the request open. An invitation to visit completes an invitation request, but arranging a visit requires agreement on a time. A reply can complete a request for information without completing the underlying work.';

// Keep the choice and its evidence in the same transaction as the ledger change.
// A later completion must not erase a previous "Keep open".
function record(p, sourceId, decision, quote, at, reopenedAt = null, parts = null) {
  if (p.space !== 'personal') return;
  crm().prepare(`INSERT INTO promise_decisions
    (atom_id,source_id,decision,action,direction,is_request,quote,decided_at,reopened_at,parts)
    SELECT ?,id,?,?,?,?,?,?,?,? FROM sources WHERE id=? AND space='personal' AND readable
      AND atomise_status NOT IN ('held','ignored','skipped')`)
    .run(p.atom_id,decision,p.action,p.direction,p.is_request,String(quote || '').slice(0,600),at,reopenedAt,parts,sourceId);
}

function reopened(p, sourceId, at) {
  if (p.space !== 'personal') return;
  const result = crm().prepare(`UPDATE promise_decisions SET reopened_at=? WHERE id=(
    SELECT id FROM promise_decisions WHERE atom_id=? AND source_id=? AND decided_at=?
      AND decision IN ('reader','check','confirmed') AND reopened_at IS NULL ORDER BY id DESC LIMIT 1
  ) RETURNING parts`).get(at,p.atom_id,sourceId,p.closed_at);
  // Before decision recording, a confirmation and an automatic closure left
  // identical traces. Only the reopening itself is known.
  if (!result) record(p,sourceId,'unknown','',p.closed_at,at);
  return result?.parts;
}

const labels = {
  reader: 'Hub marked done while reading',
  check: 'Hub marked done during a check',
  confirmed: 'You confirmed completion',
  kept_open: 'You chose Keep open',
  unknown: 'Earlier closure, method unknown',
};

const visible = `FROM promise_decisions d
  JOIN promises p ON p.atom_id=d.atom_id AND p.space='personal'
  JOIN atoms a ON a.id=p.atom_id AND a.space=p.space
  JOIN sources s ON s.id=d.source_id AND s.space=p.space
  WHERE s.readable AND s.atomise_status='done'`;

function history() {
  const db = crm();
  const totals = db.prepare(`SELECT COUNT(*) AS decisions,
    COUNT(*) FILTER (WHERE d.decision='kept_open') AS keptOpen,
    COUNT(*) FILTER (WHERE d.decision IN ('reader','check')) AS automatic,
    COUNT(*) FILTER (WHERE d.decision IN ('reader','check') AND d.reopened_at IS NOT NULL) AS reopened,
    COUNT(*) FILTER (WHERE d.decision='confirmed') AS confirmed,
    COUNT(*) FILTER (WHERE d.decision='confirmed' AND d.reopened_at IS NOT NULL) AS reconsidered,
    COUNT(*) FILTER (WHERE d.decision='unknown') AS unknown ${visible}`).get();
  const recent = db.prepare(`SELECT d.*,s.kind,s.title,s.text,s.text_fresh,
    (SELECT x.source_id FROM atom_sources x JOIN sources original ON original.id=x.source_id
     WHERE x.atom_id=d.atom_id AND x.quote_verified AND original.space=p.space
       AND original.readable AND original.atomise_status='done'
     ORDER BY original.occurred_at,original.id LIMIT 1) AS original_id
    ${visible} ORDER BY COALESCE(d.reopened_at,d.decided_at) DESC,d.id DESC LIMIT 12`).all();
  const items = recent.map(row => {
    const { text, text_fresh, quote, parts, ...item } = row;
    if (parts) {
      const excerpts = JSON.parse(parts);
      const valid = citations.verify(excerpts,row);
      return { ...item, label:labels[row.decision], quote:valid ? citations.display(excerpts) : '',
        citations:valid ? excerpts : [] };
    }
    return { ...item, label: labels[row.decision], quote: quoteChecker(actionText(row))(quote) ? quote : '' };
  });
  return { totals, items };
}

module.exports = { record, reopened, history, completionCheck };
