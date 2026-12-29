'use strict';

const { crm } = require('../db');
const { emailParts } = require('../text');

const labels = {
  request: 'Action or reply', commitment: 'Commitment', deadline: 'Deadline', decision: 'Decision',
  supersedes: 'Correction', remember: 'New information', acknowledgement: 'Acknowledgement',
};

function *incoming(space, since, clean) {
  const rows = crm().prepare(`SELECT s.id,s.title,s.text,s.text_fresh,s.created_at,s.atomise_status,
      EXISTS(SELECT 1 FROM atom_sources x JOIN atoms a ON a.id=x.atom_id
        WHERE x.source_id=s.id AND a.space=s.space AND a.status='active') AS has_fact,
      EXISTS(SELECT 1 FROM atom_sources x JOIN atoms a ON a.id=x.atom_id JOIN promises p ON p.atom_id=a.id
        WHERE x.source_id=s.id AND a.space=s.space AND a.status='active' AND p.direction='mine') AS mine,
      EXISTS(SELECT 1 FROM atom_sources x JOIN atoms a ON a.id=x.atom_id
        WHERE x.source_id=s.id AND a.space=s.space AND a.status='active' AND a.kind='decision') AS has_decision
    FROM sources s WHERE s.space=? AND s.created_at>=? AND s.kind='email' AND s.direction='in'
      AND s.readable AND NOT s.is_history AND s.origin NOT IN ('upload','attachment') AND s.atomise_status IN ('pending','queued','done','failed')
    ORDER BY s.created_at DESC`).all(space,since);
  for (const r of rows) {
    const authored = emailParts({ title:r.title, text:r.text_fresh || r.text }).authored;
    const state = { subject: clean(r.title,220), message: clean(authored,3000) };
    if (!state.subject && !state.message) continue;
    yield { source: r.id, state, title: r.title, at: r.created_at, link:'/crm/' + space + '/sources/' + encodeURIComponent(r.id),
      status:r.atomise_status, mine:r.mine, fact:r.has_fact, decision:r.has_decision, clipped:authored.length>3000 };
  }
}

function gap(row, scores) {
  if (!scores || row.status !== 'done') return '';
  if (scores.request >= .85 && !row.mine) return 'Possible missed request for you';
  if (scores.decision >= .85 && !row.decision) return 'Possible missed decision';
  if (!row.fact && Math.max(scores.commitment,scores.deadline,scores.supersedes) >= .85) return 'Possible missed update';
  return '';
}

module.exports = { incoming, gap, labels };
