'use strict';

// Douglas's own corrections to where a fact is filed: which projects and which
// people it is about. The reader and the name matcher make the first guess;
// these override it and are never undone by them. Who belongs to a project is
// also his to say, and is kept apart from the facts: being on a project never
// files a person's facts there (a person on a project isn't proof a fact is
// about that project).

const { crm, now } = require('./db');
const { uuid } = require('../id');
const { normName } = require('./text');
const check = require('./project-check');

function atom(id, space) {
  const a = crm().prepare("SELECT * FROM atoms WHERE id = ? AND space = ?").get(String(id), space);
  if (!a) throw new Error('Fact not found');
  return a;
}
function inSpace(table, id, space, what) {
  const row = crm().prepare(`SELECT * FROM ${table} WHERE id = ? AND space = ?`).get(String(id || ''), space);
  if (!row) throw new Error(`Choose a ${what} in the same space`);
  return row;
}
function refresh(type, id) {
  crm().prepare('UPDATE standings SET tried_at = 0 WHERE entity_type = ? AND entity_id = ?').run(type, id);
}

function addProject(atomId, projectId, space) {
  atom(atomId, space);
  const p = inSpace('projects', projectId, space, 'project');
  crm().transaction(() => {
    crm().prepare('DELETE FROM project_removals WHERE atom_id = ? AND project_id = ?').run(atomId, p.id);
    crm().prepare('INSERT OR REPLACE INTO atom_projects (atom_id, project_id, checked, kept_by_you) VALUES (?, ?, ?, 1)').run(atomId, p.id, check.hashFor(p.id));
  })();
  refresh('project', p.id);
  return p;
}

function removeProject(atomId, projectId, space) {
  atom(atomId, space);
  const p = inSpace('projects', projectId, space, 'project');
  check.remove(atomId, p.id, 'you', 'You took it off');
  return p;
}

function addPerson(atomId, personId, space) {
  atom(atomId, space);
  const p = inSpace('people', personId, space, 'person');
  const db = crm();
  if (!db.prepare("SELECT 1 FROM atom_mentions WHERE atom_id = ? AND person_id = ? AND status = 'resolved'").get(atomId, p.id)) {
    db.prepare("INSERT INTO atom_mentions (id, atom_id, name, name_norm, status, person_id, how) VALUES (?, ?, ?, ?, 'resolved', ?, 'you')")
      .run(uuid(), atomId, p.name, normName(p.name), p.id);
  }
  refresh('person', p.id);
  return p;
}

// The mention row is kept, marked "not a person", so the matcher never links the name again.
function removePerson(atomId, personId, space) {
  atom(atomId, space);
  const p = inSpace('people', personId, space, 'person');
  const db = crm();
  for (const m of db.prepare("SELECT id FROM atom_mentions WHERE atom_id = ? AND person_id = ?").all(atomId, p.id)) {
    db.prepare("UPDATE atom_mentions SET status = 'none', person_id = NULL, how = 'you' WHERE id = ?").run(m.id);
    db.prepare("DELETE FROM review_items WHERE item_key = ? AND status = 'open'").run(`mention:${m.id}`);
  }
  refresh('person', p.id);
  return p;
}

// Deletes a fact and everything hanging off it (its people, projects, topics
// and any promise). The email or note it came from stays. Anything summarised
// from it is rewritten. A task already made from it is left alone: that is
// Douglas's to keep or delete.
function deleteFact(atomId, space) {
  return dropAtom(atom(atomId, space), { tombstone: true });
}

// Every id is checked before any is deleted, so a stale or foreign id deletes nothing.
function deleteMany(atomIds, space) {
  const ids = [...new Set((Array.isArray(atomIds) ? atomIds : [atomIds]).filter(Boolean).map(String))];
  if (!ids.length) throw new Error('Tick at least one fact first');
  if (ids.length > 500) throw new Error('Delete at most 500 facts at a time');
  const list = ids.map(id => atom(id, space));
  crm().transaction(() => { for (const a of list) dropAtom(a, { tombstone: true }); })();
  return { count: list.length };
}

// tombstone: Douglas deleted it, so reading the same source again must not
// bring it back. Without it the fact is only being taken back so its source
// can be read again (in the other space, say).
function dropAtom(a, { tombstone }) {
  const db = crm();
  const space = a.space;
  const sources = db.prepare('SELECT source_id, quote FROM atom_sources WHERE atom_id = ?').all(a.id);
  const people = db.prepare("SELECT DISTINCT person_id FROM atom_mentions WHERE atom_id = ? AND person_id IS NOT NULL").all(a.id).map(r => r.person_id);
  const projectIds = db.prepare('SELECT project_id FROM atom_projects WHERE atom_id = ?').all(a.id).map(r => r.project_id);
  db.transaction(() => {
    if (tombstone) db.prepare('INSERT OR REPLACE INTO deleted_facts (atom_id, space, statement, source_ids, quotes, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(a.id, space, a.statement, JSON.stringify(sources.map(s => s.source_id)), JSON.stringify(sources.map(s => s.quote).filter(Boolean)), now());
    // A fact it replaced is current again: otherwise deleting a wrong update would lose the original too.
    db.prepare("UPDATE atoms SET status = 'active', superseded_by = NULL, updated_at = ? WHERE superseded_by = ? AND space = ?").run(now(), a.id, space);
    for (const m of db.prepare('SELECT id FROM atom_mentions WHERE atom_id = ?').all(a.id)) db.prepare("DELETE FROM review_items WHERE item_key = ? AND status = 'open'").run(`mention:${m.id}`);
    for (const r of db.prepare("SELECT id, payload FROM review_items WHERE kind = 'project' AND status = 'open'").all()) {
      const p = JSON.parse(r.payload);
      if (!(p.atomIds || []).includes(a.id)) continue;
      p.atomIds = p.atomIds.filter(x => x !== a.id);
      if (p.atomIds.length) db.prepare('UPDATE review_items SET payload = ? WHERE id = ?').run(JSON.stringify(p), r.id);
      else db.prepare('DELETE FROM review_items WHERE id = ?').run(r.id);
    }
    // Keep the accepted decision in the task's history after its promise is gone.
    db.prepare('UPDATE followup_suggestions SET atom_id = NULL WHERE atom_id = ?').run(a.id);
    db.prepare('DELETE FROM atoms_fts WHERE atom_id = ?').run(a.id);
    db.prepare('DELETE FROM atoms WHERE id = ?').run(a.id);
    for (const s of sources) db.prepare('UPDATE sources SET atom_count = MAX(0, atom_count - 1) WHERE id = ?').run(s.source_id);
  })();
  for (const id of people) refresh('person', id);
  for (const id of projectIds) refresh('project', id);
  return a;
}

// Takes back everything read from one source, so it can be read afresh. A fact
// another source also says stays, citing only that other source.
function unreadSource(sourceId) {
  const db = crm();
  let dropped = 0;
  for (const a of db.prepare('SELECT a.* FROM atom_sources x JOIN atoms a ON a.id = x.atom_id WHERE x.source_id = ?').all(sourceId)) {
    const others = db.prepare('SELECT COUNT(*) AS n FROM atom_sources WHERE atom_id = ? AND source_id != ?').get(a.id, sourceId).n;
    if (others) db.prepare('DELETE FROM atom_sources WHERE atom_id = ? AND source_id = ?').run(a.id, sourceId);
    else { dropAtom(a, { tombstone: false }); dropped += 1; }
  }
  db.prepare('UPDATE sources SET atom_count = 0 WHERE id = ?').run(sourceId);
  return dropped;
}

// Preload deleted tombstones for one source so applyAtoms checks in O(1).
function deletedChecker(space, sourceId) {
  const rows = crm().prepare('SELECT statement, source_ids, quotes FROM deleted_facts WHERE space = ? AND instr(source_ids, ?) > 0').all(space, sourceId);
  const stmts = new Set();
  const quotes = new Set();
  for (const d of rows) {
    if (!JSON.parse(d.source_ids).includes(sourceId)) continue;
    stmts.add(d.statement);
    for (const q of JSON.parse(d.quotes)) {
      const clean = String(q || '').trim().toLowerCase();
      if (clean) quotes.add(clean);
    }
  }
  return (statement, quote) => {
    if (!stmts.size && !quotes.size) return false;
    if (stmts.has(statement)) return true;
    const q = String(quote || '').trim().toLowerCase();
    return !!q && quotes.has(q);
  };
}

// True when the reader offers again a fact Douglas deleted from this same source.
function wasDeleted(space, sourceId, statement, quote) {
  return deletedChecker(space, sourceId)(statement, quote);
}

// Files several facts under one project at once. Moving out of a project
// takes each off it too; projectId 'none' only takes them off. All or nothing.
function moveMany(atomIds, projectId, space, { from = null } = {}) {
  const ids = [...new Set((Array.isArray(atomIds) ? atomIds : [atomIds]).filter(Boolean).map(String))];
  if (!ids.length) throw new Error('Tick at least one fact first');
  if (ids.length > 500) throw new Error('Move at most 500 facts at a time');
  const to = projectId === 'none' ? null : inSpace('projects', projectId, space, 'project');
  const out = from ? inSpace('projects', from, space, 'project') : null;
  if (!to && !out) throw new Error('Choose a project');
  if (to && out && to.id === out.id) throw new Error('They are already in that project');
  crm().transaction(() => {
    for (const id of ids) {
      if (to) addProject(id, to.id, space);
      if (out) check.remove(atom(id, space).id, out.id, 'you', to ? `You moved it to ${to.name}` : 'You took it off');
    }
  })();
  return { count: ids.length, to, from: out };
}

function detail(id, space) {
  const db = crm();
  const a = atom(id, space);
  return {
    ...a,
    sources: db.prepare(`SELECT s.id, s.title, s.kind, s.occurred_at, x.quote, x.quote_verified FROM atom_sources x JOIN sources s ON s.id = x.source_id
      WHERE x.atom_id = ? ORDER BY s.occurred_at DESC`).all(id),
    projects: db.prepare(`SELECT p.id, p.name, x.kept_by_you FROM atom_projects x JOIN projects p ON p.id = x.project_id WHERE x.atom_id = ? ORDER BY p.name`).all(id),
    removedFrom: db.prepare(`SELECT p.id, p.name, r.by, r.reason FROM project_removals r JOIN projects p ON p.id = r.project_id WHERE r.atom_id = ? ORDER BY p.name`).all(id),
    people: db.prepare(`SELECT DISTINCT p.id, p.name, m.how FROM atom_mentions m JOIN people p ON p.id = m.person_id WHERE m.atom_id = ? AND m.status = 'resolved' ORDER BY p.name`).all(id),
    unclear: db.prepare(`SELECT name, status FROM atom_mentions WHERE atom_id = ? AND status IN ('unresolved','ambiguous')`).all(id),
    projectChoices: db.prepare('SELECT id, name FROM projects WHERE space = ? ORDER BY name COLLATE NOCASE').all(space),
    peopleChoices: db.prepare('SELECT id, name FROM people WHERE space = ? ORDER BY name COLLATE NOCASE').all(space),
  };
}

// Facts in no project. Nothing is lost by being here: they still show on
// people, topics, sources and search.
function unfiled(space, { limit = 100, offset = 0 } = {}) {
  const db = crm();
  const where = `a.space = ? AND a.status = 'active' AND NOT EXISTS (SELECT 1 FROM atom_projects x WHERE x.atom_id = a.id)`;
  return {
    total: db.prepare(`SELECT COUNT(*) n FROM atoms a WHERE ${where}`).get(space).n,
    rows: db.prepare(`SELECT a.* FROM atoms a WHERE ${where} ORDER BY a.said_at DESC LIMIT ? OFFSET ?`).all(space, limit, offset),
  };
}

const normSubject = t => String(t || '').replace(/^(?:(?:re|fw|fwd)\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();

function pickWinner(counts, projectsById, { minCount = 1, minShare = 0.51 } = {}) {
  const entries = [...counts.entries()].filter(([id, n]) => n > 0 && projectsById.has(id)).sort((a, b) => b[1] - a[1]);
  if (!entries.length || entries[0][1] < minCount) return null;
  if (entries.length > 1 && entries[0][1] === entries[1][1]) return null;
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  if (entries[0][1] / total < minShare) return null;
  return { projectId: entries[0][0], projectName: projectsById.get(entries[0][0]), count: entries[0][1] };
}

// Deterministic project hints for unfiled facts: same source, then same email
// thread, then strong FTS overlap with already-filed facts. Never suggests a
// project that was removed from the fact.
function suggestProjects(space, atomRows) {
  const out = new Map();
  if (!Array.isArray(atomRows) || !atomRows.length) return out;
  const db = crm();
  const projectsById = new Map(db.prepare('SELECT id, name FROM projects WHERE space = ?').all(space).map(p => [p.id, p.name]));
  if (!projectsById.size) return out;
  const ids = atomRows.map(a => a.id);
  const ph = ids.map(() => '?').join(',');

  const removedByAtom = new Map();
  for (const r of db.prepare(`SELECT atom_id, project_id FROM project_removals WHERE atom_id IN (${ph})`).all(...ids)) {
    if (!removedByAtom.has(r.atom_id)) removedByAtom.set(r.atom_id, new Set());
    removedByAtom.get(r.atom_id).add(r.project_id);
  }

  const sourcesByAtom = new Map();
  let hasEmail = false;
  for (const r of db.prepare(`SELECT x.atom_id, s.id AS source_id, s.kind, s.title FROM atom_sources x JOIN sources s ON s.id = x.source_id WHERE x.atom_id IN (${ph})`).all(...ids)) {
    if (!sourcesByAtom.has(r.atom_id)) sourcesByAtom.set(r.atom_id, []);
    sourcesByAtom.get(r.atom_id).push(r);
    if (r.kind === 'email') hasEmail = true;
  }

  const emailIdsBySubj = new Map();
  if (hasEmail) {
    for (const s of db.prepare(`SELECT id, title FROM sources WHERE space = ? AND kind = 'email'`).all(space)) {
      const k = normSubject(s.title);
      if (k.length < 4) continue;
      if (!emailIdsBySubj.has(k)) emailIdsBySubj.set(k, []);
      emailIdsBySubj.get(k).push(s.id);
    }
  }

  const { ftsQuery } = require('./atoms');
  const ftsStmt = db.prepare(`
    SELECT ap.project_id
    FROM atoms_fts f
    JOIN atoms a ON a.id = f.atom_id
    JOIN atom_projects ap ON ap.atom_id = a.id
    WHERE atoms_fts MATCH ? AND f.space = ? AND a.status = 'active' AND a.id != ?
    ORDER BY bm25(atoms_fts) LIMIT 8
  `);

  for (const a of atomRows) {
    const blocked = removedByAtom.get(a.id) || new Set();
    const srcs = sourcesByAtom.get(a.id) || [];

    if (srcs.length) {
      const sph = srcs.map(() => '?').join(',');
      const counts = new Map();
      for (const r of db.prepare(`SELECT ap.project_id, COUNT(DISTINCT ap.atom_id) n FROM atom_sources x JOIN atoms a ON a.id = x.atom_id JOIN atom_projects ap ON ap.atom_id = a.id WHERE x.source_id IN (${sph}) AND a.space = ? AND a.status = 'active' AND a.id != ? GROUP BY ap.project_id`).all(...srcs.map(s => s.source_id), space, a.id)) {
        if (!blocked.has(r.project_id)) counts.set(r.project_id, r.n);
      }
      const win = pickWinner(counts, projectsById, { minCount: 1, minShare: 0.51 });
      if (win) {
        const k = srcs[0].kind;
        out.set(a.id, { projectId: win.projectId, projectName: win.projectName, via: 'source', reason: k === 'meeting' ? 'same meeting' : k === 'note' ? 'same note' : k === 'whatsapp' ? 'same chat' : 'same email' });
        continue;
      }

      const threadSrcIds = [...new Set(srcs.filter(s => s.kind === 'email').flatMap(s => emailIdsBySubj.get(normSubject(s.title)) || []))];
      if (threadSrcIds.length) {
        const tph = threadSrcIds.map(() => '?').join(',');
        const tcounts = new Map();
        for (const r of db.prepare(`SELECT ap.project_id, COUNT(DISTINCT ap.atom_id) n FROM atom_sources x JOIN atoms a ON a.id = x.atom_id JOIN atom_projects ap ON ap.atom_id = a.id WHERE x.source_id IN (${tph}) AND a.space = ? AND a.status = 'active' AND a.id != ? GROUP BY ap.project_id`).all(...threadSrcIds, space, a.id)) {
          if (!blocked.has(r.project_id)) tcounts.set(r.project_id, r.n);
        }
        const twin = pickWinner(tcounts, projectsById, { minCount: 1, minShare: 0.51 });
        if (twin) {
          out.set(a.id, { projectId: twin.projectId, projectName: twin.projectName, via: 'thread', reason: 'same thread' });
          continue;
        }
      }
    }

    const q = ftsQuery(a.statement, 10);
    if (q) {
      const fcounts = new Map();
      try {
        for (const r of ftsStmt.all(q, space, a.id)) {
          if (!blocked.has(r.project_id)) fcounts.set(r.project_id, (fcounts.get(r.project_id) || 0) + 1);
        }
      } catch { /* ignore malformed FTS term */ }
      const fwin = pickWinner(fcounts, projectsById, { minCount: 2, minShare: 0.6 });
      if (fwin) {
        out.set(a.id, { projectId: fwin.projectId, projectName: fwin.projectName, via: 'related', reason: `${fwin.count} related facts` });
      }
    }
  }
  return out;
}

function addMember(projectId, personId, space) {
  const project = inSpace('projects', projectId, space, 'project');
  const person = inSpace('people', personId, space, 'person');
  crm().prepare('INSERT OR IGNORE INTO project_people (project_id, person_id, added_at) VALUES (?, ?, ?)').run(project.id, person.id, now());
  return { project, person };
}

function removeMember(projectId, personId, space) {
  const project = inSpace('projects', projectId, space, 'project');
  const person = inSpace('people', personId, space, 'person');
  crm().prepare('DELETE FROM project_people WHERE project_id = ? AND person_id = ?').run(project.id, person.id);
  return { project, person };
}

// A project's people: those Douglas added, then those its facts name, with how many facts each.
function projectPeople(projectId) {
  const db = crm();
  const facts = new Map(db.prepare(`SELECT pe.id, COUNT(DISTINCT m.atom_id) n FROM atom_projects ap JOIN atom_mentions m ON m.atom_id = ap.atom_id
    JOIN people pe ON pe.id = m.person_id WHERE ap.project_id = ? AND m.status = 'resolved' GROUP BY pe.id`).all(projectId).map(r => [r.id, r.n]));
  const added = db.prepare(`SELECT pe.id, pe.name, pe.hue FROM project_people x JOIN people pe ON pe.id = x.person_id WHERE x.project_id = ? ORDER BY pe.name COLLATE NOCASE`).all(projectId);
  const addedIds = new Set(added.map(p => p.id));
  const fromFacts = facts.size ? db.prepare(`SELECT id, name, hue FROM people WHERE id IN (${[...facts.keys()].map(() => '?').join(',')})`).all(...facts.keys())
    .filter(p => !addedIds.has(p.id)).map(p => ({ ...p, n: facts.get(p.id) })).sort((a, b) => b.n - a.n) : [];
  return { added: added.map(p => ({ ...p, n: facts.get(p.id) || 0 })), fromFacts };
}

function personProjects(personId) {
  const db = crm();
  const facts = new Map(db.prepare(`SELECT ap.project_id id, COUNT(DISTINCT m.atom_id) n FROM atom_mentions m JOIN atom_projects ap ON ap.atom_id = m.atom_id
    WHERE m.person_id = ? AND m.status = 'resolved' GROUP BY ap.project_id`).all(personId).map(r => [r.id, r.n]));
  const added = db.prepare(`SELECT pr.id, pr.name FROM project_people x JOIN projects pr ON pr.id = x.project_id WHERE x.person_id = ? ORDER BY pr.name COLLATE NOCASE`).all(personId);
  const addedIds = new Set(added.map(p => p.id));
  const fromFacts = facts.size ? db.prepare(`SELECT id, name FROM projects WHERE id IN (${[...facts.keys()].map(() => '?').join(',')})`).all(...facts.keys())
    .filter(p => !addedIds.has(p.id)).map(p => ({ ...p, n: facts.get(p.id) })).sort((a, b) => b.n - a.n) : [];
  return { added: added.map(p => ({ ...p, n: facts.get(p.id) || 0 })), fromFacts };
}

function memberIds(projectIds) {
  if (!projectIds.length) return [];
  return crm().prepare(`SELECT DISTINCT person_id FROM project_people WHERE project_id IN (${projectIds.map(() => '?').join(',')})`).all(...projectIds).map(r => r.person_id);
}

module.exports = { moveMany, deleteMany, deleteFact, unreadSource, wasDeleted, deletedChecker, addProject, removeProject, addPerson, removePerson, detail, unfiled, suggestProjects, addMember, removeMember, projectPeople, personProjects, memberIds };
