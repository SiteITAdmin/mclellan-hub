'use strict';

// crm.db: the personal CRM. Raw sources are stored faithfully; people links,
// project membership and "last contact" are derived from them, never typed in.
// Atoms are the compiled knowledge layer built from sources by the Mac worker.

const Database = require('better-sqlite3');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const SPACES = ['work', 'personal'];

let _db;

function dbPath() {
  return process.env.CRM_DB_PATH ? path.resolve(process.env.CRM_DB_PATH) : path.join(DATA_DIR, 'crm.db');
}

function crm() {
  if (_db) return _db;
  _db = new Database(dbPath());
  _db.pragma('journal_mode = WAL');
  _db.pragma('synchronous = NORMAL');
  _db.pragma('busy_timeout = 5000');
  _db.pragma('temp_store = MEMORY');
  _db.pragma('cache_size = -32000');
  _db.pragma('foreign_keys = ON');
  _db.exec(`
    CREATE TABLE IF NOT EXISTS boox_work_samples (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, correction TEXT NOT NULL, original TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS boox_work_pages (
      date TEXT NOT NULL, page INTEGER NOT NULL, id TEXT UNIQUE NOT NULL,
      revision INTEGER NOT NULL, payload TEXT NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY(date,page)
    );
    CREATE TABLE IF NOT EXISTS krisp_intake (
      id TEXT PRIMARY KEY,
      raw_json TEXT NOT NULL,
      title TEXT NOT NULL,
      transcript TEXT NOT NULL,
      occurred_at INTEGER,
      readable INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','classified','ignored')),
      space TEXT CHECK(space IN ('work','personal')),
      source_ids TEXT NOT NULL DEFAULT '[]',
      received_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS organisations (
      id TEXT PRIMARY KEY,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      name TEXT NOT NULL,
      name_norm TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(space, name_norm)
    );

    -- An email domain that belongs to an organisation, e.g. beaconhospital.ie.
    -- Used only to suggest the organisation for a new person; Douglas confirms.
    CREATE TABLE IF NOT EXISTS org_domains (
      org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
      space TEXT NOT NULL,
      domain TEXT NOT NULL,
      PRIMARY KEY (space, domain)
    );

    -- Departments and teams inside an organisation. A team always sits under a
    -- department of the same organisation (enforced in lib/crm/orgs.js).
    CREATE TABLE IF NOT EXISTS org_units (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
      parent_id TEXT REFERENCES org_units(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('department','team')),
      name TEXT NOT NULL,
      name_norm TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_org_units_name ON org_units(org_id, COALESCE(parent_id, ''), name_norm);

    CREATE TABLE IF NOT EXISTS people (
      id TEXT PRIMARY KEY,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      name TEXT NOT NULL,
      org_id TEXT REFERENCES organisations(id) ON DELETE SET NULL,
      unit_id TEXT REFERENCES org_units(id) ON DELETE SET NULL,
      role TEXT NOT NULL DEFAULT '',
      hue INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_people_space ON people(space, name);

    -- An address the Hub has seen. person_id is set once Douglas decides who it
    -- is; status 'ignored' means "not a person" (newsletters, system senders).
    CREATE TABLE IF NOT EXISTS identifiers (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('email','phone')),
      value TEXT NOT NULL,
      person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'linked' CHECK (status IN ('linked','ignored')),
      label TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(kind, value)
    );
    CREATE INDEX IF NOT EXISTS idx_identifiers_person ON identifiers(person_id);

    CREATE TABLE IF NOT EXISTS aliases (
      id TEXT PRIMARY KEY,
      person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
      alias TEXT NOT NULL,
      alias_norm TEXT NOT NULL,
      UNIQUE(person_id, alias_norm)
    );
    CREATE INDEX IF NOT EXISTS idx_aliases_norm ON aliases(alias_norm);

    -- "Not the same as": recorded when Douglas added a new person while another
    -- was shown as a possible match.
    CREATE TABLE IF NOT EXISTS distinct_pairs (
      person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
      other_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
      decided_at INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (person_id, other_id)
    );

    CREATE TABLE IF NOT EXISTS identity_log (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL DEFAULT (unixepoch()),
      action TEXT NOT NULL,
      person_id TEXT,
      detail TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      name TEXT NOT NULL,
      name_norm TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(space, name_norm)
    );

    CREATE TABLE IF NOT EXISTS topics (
      id TEXT PRIMARY KEY,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      name TEXT NOT NULL,
      name_norm TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(space, name_norm)
    );

    CREATE TABLE IF NOT EXISTS sources (
      id TEXT PRIMARY KEY,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      kind TEXT NOT NULL,
      origin TEXT NOT NULL,
      external_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      occurred_at INTEGER NOT NULL,
      direction TEXT,
      text TEXT NOT NULL DEFAULT '',
      text_fresh TEXT NOT NULL DEFAULT '',
      raw_ref TEXT NOT NULL DEFAULT '',
      readable INTEGER NOT NULL DEFAULT 1,
      unreadable_reason TEXT NOT NULL DEFAULT '',
      is_history INTEGER NOT NULL DEFAULT 0,
      atomise_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (atomise_status IN ('pending','held','queued','done','failed','ignored','skipped')),
      atomise_job_id TEXT,
      atomise_error TEXT NOT NULL DEFAULT '',
      atomise_attempts INTEGER NOT NULL DEFAULT 0,
      atomised_at INTEGER,
      atom_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(origin, external_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sources_space_time ON sources(space, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sources_atomise ON sources(atomise_status, is_history, occurred_at DESC);

    -- Every participant address on a source. People are derived by joining to
    -- identifiers, so approving someone links their past sources automatically.
    CREATE TABLE IF NOT EXISTS source_addresses (
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'email',
      value TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('from','to','cc')),
      name TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (source_id, kind, value, role)
    );
    CREATE INDEX IF NOT EXISTS idx_source_addresses_value ON source_addresses(kind, value);

    CREATE TABLE IF NOT EXISTS atoms (
      id TEXT PRIMARY KEY,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      statement TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'fact',
      confidence TEXT NOT NULL DEFAULT 'medium',
      said_at INTEGER NOT NULL,
      valid_from TEXT,
      valid_until TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded')),
      superseded_by TEXT,
      is_history INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_atoms_space_time ON atoms(space, said_at DESC);
    CREATE INDEX IF NOT EXISTS idx_atoms_compiled ON atoms(space, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_atoms_replacement ON atoms(superseded_by, space, status);

    CREATE TABLE IF NOT EXISTS atom_sources (
      atom_id TEXT NOT NULL REFERENCES atoms(id) ON DELETE CASCADE,
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      quote TEXT NOT NULL DEFAULT '',
      quote_verified INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (atom_id, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_atom_sources_source ON atom_sources(source_id);

    -- Names as the model saw them. person_id is filled only by the
    -- deterministic matcher or by Douglas, never by the model.
    CREATE TABLE IF NOT EXISTS atom_mentions (
      id TEXT PRIMARY KEY,
      atom_id TEXT NOT NULL REFERENCES atoms(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      name_norm TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('resolved','ambiguous','unresolved','self','none')),
      person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
      how TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_atom_mentions_atom ON atom_mentions(atom_id);
    CREATE INDEX IF NOT EXISTS idx_atom_mentions_person ON atom_mentions(person_id);
    CREATE INDEX IF NOT EXISTS idx_atom_mentions_open ON atom_mentions(status, name_norm);

    CREATE TABLE IF NOT EXISTS atom_projects (
      atom_id TEXT NOT NULL REFERENCES atoms(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      PRIMARY KEY (atom_id, project_id)
    );
    CREATE INDEX IF NOT EXISTS idx_atom_projects_project ON atom_projects(project_id);

    CREATE TABLE IF NOT EXISTS atom_topics (
      atom_id TEXT NOT NULL REFERENCES atoms(id) ON DELETE CASCADE,
      topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
      PRIMARY KEY (atom_id, topic_id)
    );
    CREATE INDEX IF NOT EXISTS idx_atom_topics_topic ON atom_topics(topic_id);

    CREATE TABLE IF NOT EXISTS review_items (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('person','mention','project')),
      item_key TEXT NOT NULL,
      space TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','decided')),
      snooze_until INTEGER,
      payload TEXT NOT NULL DEFAULT '{}',
      decision TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      decided_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_review_open_key ON review_items(item_key) WHERE status = 'open';

    -- Last outcome of each scheduled CRM job, so a failure or a silent stop
    -- shows on the Today screens (CLAUDE.md rule 5).
    CREATE TABLE IF NOT EXISTS job_runs (
      name TEXT PRIMARY KEY,
      last_started INTEGER,
      last_ok INTEGER,
      last_error TEXT NOT NULL DEFAULT '',
      last_error_at INTEGER,
      detail TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Current task input and its Google sync checkpoint. context is Douglas's
    -- explicit input; inferred relationships remain in the source/atom layer.
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      title TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      due TEXT,
      start_date TEXT,
      status TEXT NOT NULL DEFAULT 'needsAction' CHECK (status IN ('needsAction','completed','deleted')),
      context TEXT NOT NULL DEFAULT '{}',
      source_id TEXT REFERENCES sources(id),
      origin TEXT NOT NULL,
      google_list_id TEXT,
      google_id TEXT,
      remote_json TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      synced_revision INTEGER NOT NULL DEFAULT 0,
      synced_at INTEGER,
      sync_error TEXT NOT NULL DEFAULT '',
      conflict TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(google_list_id, google_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_space ON tasks(space, status, due);

    -- What a promise atom means for Douglas, and what became of it. Whether it
    -- is still open also reads the linked task, so ticking in Google closes it.
    CREATE TABLE IF NOT EXISTS promises (
      atom_id TEXT PRIMARY KEY REFERENCES atoms(id) ON DELETE CASCADE,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      direction TEXT NOT NULL CHECK (direction IN ('mine','owed_to_me','other')),
      who TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      due TEXT,
      certainty TEXT NOT NULL CHECK (certainty IN ('clear','unsure')),
      state TEXT NOT NULL CHECK (state IN ('open','kept','dismissed','stale','untracked')),
      said_at INTEGER NOT NULL,
      task_id TEXT REFERENCES tasks(id),
      closed_at INTEGER,
      closed_by TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS promise_feedback (
      atom_id TEXT PRIMARY KEY REFERENCES promises(atom_id) ON DELETE CASCADE,
      source_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN ('direction','request','duplicate','casual')),
      author TEXT CHECK (author IN ('in','out')),
      recorded_at INTEGER NOT NULL,
      FOREIGN KEY (atom_id,source_id) REFERENCES atom_sources(atom_id,source_id) ON UPDATE CASCADE ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS promise_decisions (
      id INTEGER PRIMARY KEY,
      atom_id TEXT NOT NULL REFERENCES promises(atom_id) ON DELETE CASCADE,
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      decision TEXT NOT NULL CHECK(decision IN ('reader','check','confirmed','kept_open','unknown')),
      action TEXT NOT NULL,
      direction TEXT NOT NULL,
      is_request INTEGER NOT NULL,
      quote TEXT NOT NULL,
      decided_at INTEGER,
      reopened_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_promise_decisions_atom ON promise_decisions(atom_id,source_id);
    CREATE INDEX IF NOT EXISTS idx_promise_decisions_source ON promise_decisions(source_id);
    CREATE TABLE IF NOT EXISTS promise_rechecks (
      atom_id TEXT PRIMARY KEY REFERENCES promises(atom_id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL,
      checked_at INTEGER NOT NULL,
      failed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS task_email_evidence (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      quote TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('done','likely','rejected')),
      checked_at INTEGER NOT NULL,
      PRIMARY KEY (task_id, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_promises_ledger ON promises(space, state, direction, said_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_promises_task ON promises(task_id) WHERE task_id IS NOT NULL;

    -- A written summary of a person, project or organisation. Disposable: it is
    -- rebuilt from atoms, and nothing else reads it as a source of truth.
    CREATE TABLE IF NOT EXISTS standings (
      entity_type TEXT NOT NULL CHECK (entity_type IN ('person','project','organisation')),
      entity_id TEXT NOT NULL,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      lines TEXT NOT NULL DEFAULT '[]',
      fingerprint TEXT NOT NULL DEFAULT '',
      fact_count INTEGER NOT NULL DEFAULT 0,
      written_at INTEGER,
      tried_at INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (entity_type, entity_id)
    );

    CREATE TABLE IF NOT EXISTS effects (
      id TEXT PRIMARY KEY,
      module TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      request TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('started','done','failed','uncertain')),
      result TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      finished_at INTEGER
    );

    -- A channel (a mailbox, a WhatsApp chat) Douglas has said belongs to one
    -- project. It is a hint to the reader, which still decides per fact.
    CREATE TABLE IF NOT EXISTS channel_projects (
      channel TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      set_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    -- WhatsApp through Hermes. A chat is stored only once Douglas approves it
    -- and gives it a space; until then only its name and when it was seen.
    CREATE TABLE IF NOT EXISTS whatsapp_chats (
      chat_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      is_group INTEGER NOT NULL DEFAULT 0,
      is_self INTEGER NOT NULL DEFAULT 0,
      peer_phone TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','approved','ignored')),
      space TEXT CHECK (space IN ('work','personal')),
      first_seen INTEGER NOT NULL DEFAULT (unixepoch()),
      last_seen INTEGER NOT NULL DEFAULT (unixepoch()),
      seen_count INTEGER NOT NULL DEFAULT 0,
      decided_at INTEGER
    );

    -- Raw messages from approved chats. They wait here until the chat has been
    -- quiet for 5 minutes, then the burst becomes one source.
    CREATE TABLE IF NOT EXISTS whatsapp_messages (
      chat_id TEXT NOT NULL REFERENCES whatsapp_chats(chat_id),
      message_id TEXT NOT NULL,
      from_me INTEGER NOT NULL DEFAULT 0,
      sender_phone TEXT NOT NULL DEFAULT '',
      sender_name TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      received_at INTEGER NOT NULL DEFAULT (unixepoch()),
      source_id TEXT,
      PRIMARY KEY (chat_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_chat ON whatsapp_messages(chat_id, sent_at);
    CREATE INDEX IF NOT EXISTS idx_whatsapp_source ON whatsapp_messages(source_id);

    -- Google Calendar events inside the planning window, as Google has them.
    -- flexible is Douglas's own word that the Hub may move that appointment.
    CREATE TABLE IF NOT EXISTS calendar_events (
      id TEXT PRIMARY KEY,
      calendar_id TEXT NOT NULL,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      title TEXT NOT NULL DEFAULT '',
      start_at INTEGER NOT NULL,
      end_at INTEGER NOT NULL,
      all_day INTEGER NOT NULL DEFAULT 0,
      busy INTEGER NOT NULL DEFAULT 1,
      solo INTEGER NOT NULL DEFAULT 0,
      flexible INTEGER NOT NULL DEFAULT 0,
      link TEXT NOT NULL DEFAULT '',
      seen_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_calendar_events_start ON calendar_events(start_at);

    -- The current plan: when each open task gets done. Disposable and rebuilt on
    -- every run; pushed_* is what Google was last told, so a block Douglas drags
    -- in Google can be told apart from one the Hub moved.
    CREATE TABLE IF NOT EXISTS plan_blocks (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      start_at INTEGER NOT NULL,
      end_at INTEGER NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      late INTEGER NOT NULL DEFAULT 0,
      google_event_id TEXT,
      pushed_start INTEGER,
      pushed_end INTEGER,
      pushed_title TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_plan_blocks_start ON plan_blocks(start_at);

    -- Dated report syntheses retain their evidence snapshot for later review.
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      title TEXT NOT NULL, kind TEXT NOT NULL, question TEXT NOT NULL DEFAULT '',
      date_from TEXT NOT NULL DEFAULT '', date_to TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('waiting','done','failed')),
      request_key TEXT NOT NULL, job_id TEXT,
      evidence TEXT NOT NULL DEFAULT '[]', coverage TEXT NOT NULL DEFAULT '{}',
      result TEXT NOT NULL DEFAULT '{}', error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_reports_space ON reports(space,created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_reports_request ON reports(request_key,status);

    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      question TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('waiting','done','failed')),
      job_id TEXT,
      refs TEXT NOT NULL DEFAULT '{}',
      answer TEXT NOT NULL DEFAULT '[]',
      error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      answered_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS whatsapp_outbox (
      id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, item_key TEXT NOT NULL UNIQUE, body TEXT NOT NULL DEFAULT '',
      question_id TEXT, status TEXT NOT NULL DEFAULT 'pending', expires_at INTEGER NOT NULL,
      effect_id TEXT, error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS imessage_messages (
      id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, space TEXT NOT NULL, participants TEXT NOT NULL,
      sender TEXT NOT NULL, from_me INTEGER NOT NULL, body TEXT NOT NULL, sent_at INTEGER NOT NULL,
      received_at INTEGER NOT NULL, source_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_imessage_settle ON imessage_messages(source_id,chat_id,sent_at);
    CREATE INDEX IF NOT EXISTS idx_imessage_chat ON imessage_messages(chat_id,sent_at);
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY, endpoint TEXT NOT NULL UNIQUE, subscription TEXT NOT NULL,
      spaces TEXT NOT NULL, created_at INTEGER NOT NULL, last_sent INTEGER, error TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS identity_imports (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, external_id TEXT NOT NULL, data TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', person_id TEXT REFERENCES people(id), error TEXT NOT NULL DEFAULT '',
      seen_at INTEGER NOT NULL, fingerprint TEXT NOT NULL, UNIQUE(provider,external_id)
    );
    CREATE TABLE IF NOT EXISTS connections (
      id TEXT PRIMARY KEY, space TEXT NOT NULL, person_a TEXT NOT NULL REFERENCES people(id), person_b TEXT NOT NULL REFERENCES people(id),
      statement TEXT NOT NULL, facts TEXT NOT NULL, written_at INTEGER NOT NULL
    );
    -- Written help for an open task. Disposable: rebuilt from the task and its
    -- evidence, and removed when the task is closed.
    CREATE TABLE IF NOT EXISTS task_help (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      task_print TEXT NOT NULL, evidence_print TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('waiting','done','failed')),
      job_id TEXT, refs TEXT NOT NULL DEFAULT '{}', help TEXT NOT NULL DEFAULT '{}',
      error TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0,
      tried_at INTEGER NOT NULL, written_at INTEGER,
      model_label TEXT NOT NULL DEFAULT '', model_meta TEXT NOT NULL DEFAULT '{}'
    );
    -- A job: open tasks that are really one piece of work. Membership is on
    -- tasks.job_id; job_by says who put the task there ('source', 'model', 'douglas').
    -- title_by is 'douglas' once he renames it, so the reader never renames it back.
    CREATE TABLE IF NOT EXISTS task_jobs (
      id TEXT PRIMARY KEY,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      title TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      made_by TEXT NOT NULL CHECK (made_by IN ('source','model','douglas')),
      title_by TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    -- A task taken out of a job (by Douglas, or by the reader for a job made only
    -- because tasks shared a source). Nothing automatic puts it back.
    CREATE TABLE IF NOT EXISTS job_removals (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL REFERENCES task_jobs(id) ON DELETE CASCADE,
      removed_by TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (task_id, job_id)
    );
    -- Steps the job needs that no open task covers. Suggested ones are replaced at
    -- each rewrite; accepted and dismissed ones are Douglas's decisions and stay.
    CREATE TABLE IF NOT EXISTS job_steps (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES task_jobs(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      why TEXT NOT NULL DEFAULT '',
      refs TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL CHECK (state IN ('suggested','accepted','dismissed')),
      task_id TEXT REFERENCES tasks(id),
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    -- The reader's view of a whole job. Disposable, like task_help.
    CREATE TABLE IF NOT EXISTS job_help (
      job_id TEXT PRIMARY KEY REFERENCES task_jobs(id) ON DELETE CASCADE,
      shape_print TEXT NOT NULL, evidence_print TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('waiting','done','failed')),
      queue_job_id TEXT, refs TEXT NOT NULL DEFAULT '{}', help TEXT NOT NULL DEFAULT '{}',
      error TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0,
      tried_at INTEGER NOT NULL, written_at INTEGER
    );
    -- What finishing a task should come back to Douglas as. One reading per
    -- finished task (status), and the follow-up promises it suggested, which
    -- wait for him: an accepted one becomes an ordinary promise (atom_id).
    CREATE TABLE IF NOT EXISTS task_followups (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      said TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('waiting','queued','done','failed','stale')),
      ref TEXT NOT NULL DEFAULT '', queue_job_id TEXT,
      error TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0,
      tried_at INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS followup_suggestions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      direction TEXT NOT NULL CHECK (direction IN ('mine','owed_to_me')),
      who TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, due TEXT, why TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL CHECK (state IN ('suggested','accepted','dismissed')),
      atom_id TEXT REFERENCES atoms(id),
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    -- A task that waits for a meeting: linked to a calendar entry (with a copy
    -- of its title and times, since a cancelled entry is deleted), or 'needs'
    -- one that is not booked yet, with the task the Hub made to arrange it.
    CREATE TABLE IF NOT EXISTS task_meetings (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK (state IN ('needs','linked')),
      event_id TEXT, event_title TEXT NOT NULL DEFAULT '', event_start INTEGER, event_end INTEGER,
      arrange_task_id TEXT REFERENCES tasks(id),
      lost INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS meeting_preps (
      event_id TEXT PRIMARY KEY REFERENCES calendar_events(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL, status TEXT NOT NULL, job_id TEXT, refs TEXT NOT NULL DEFAULT '[]',
      lines TEXT NOT NULL DEFAULT '[]', error TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0,
      tried_at INTEGER NOT NULL, written_at INTEGER, repair_id TEXT
    );
    -- Short-lived audit trail for verifiable regeneration of stale meeting preps
    -- (e.g. a prep that still cited a superseded fact). Strictly per-space,
    -- never copies message bodies and is never ingested as facts.
    CREATE TABLE IF NOT EXISTS meeting_prep_repairs (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
      space TEXT NOT NULL CHECK (space IN ('work','personal')),
      reason TEXT NOT NULL CHECK (reason IN ('superseded_fact','stale_evidence')),
      before_fingerprint TEXT NOT NULL,
      after_fingerprint TEXT NOT NULL,
      before_refs TEXT NOT NULL DEFAULT '[]',
      stale_refs TEXT NOT NULL DEFAULT '[]',
      replacements TEXT NOT NULL DEFAULT '[]',
      after_refs TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL CHECK (status IN ('queued','verified','failed')),
      detail TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_meeting_prep_repairs_event ON meeting_prep_repairs(event_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_meeting_prep_repairs_space ON meeting_prep_repairs(space, created_at DESC);
    -- A transcript part that was joined into one source once every part was read.
    CREATE TABLE IF NOT EXISTS source_merges (
      old_id TEXT PRIMARY KEY, into_id TEXT NOT NULL, at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS meeting_titles (
      key TEXT PRIMARY KEY, title TEXT NOT NULL, set_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS notebooks (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, modified_at INTEGER NOT NULL,
      space TEXT CHECK(space IN ('work','personal')), kind TEXT CHECK(kind IN ('meetings','todos','journal','day')),
      baseline_at INTEGER NOT NULL, page_count INTEGER NOT NULL DEFAULT 0, captured_version INTEGER,
      error TEXT NOT NULL DEFAULT '', seen_at INTEGER NOT NULL DEFAULT (unixepoch()), day TEXT
    );
    CREATE TABLE IF NOT EXISTS notebook_pages (
      id TEXT PRIMARY KEY, notebook_id TEXT NOT NULL REFERENCES notebooks(id), page_no INTEGER NOT NULL,
      fingerprint TEXT NOT NULL, pdf BLOB NOT NULL, occurred_at INTEGER NOT NULL, is_history INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', job_id TEXT, text TEXT NOT NULL DEFAULT '',
      uncertainty TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', source_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, UNIQUE(notebook_id, page_no, fingerprint)
    );
    CREATE INDEX IF NOT EXISTS idx_notebook_pages_status ON notebook_pages(status);

    -- A fact taken off a project, by Douglas or by the project check, with the
    -- reason. Kept so the fact can be put back and is never filed there again.
    CREATE TABLE IF NOT EXISTS project_removals (
      atom_id TEXT NOT NULL REFERENCES atoms(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      by TEXT NOT NULL CHECK (by IN ('you','check')),
      reason TEXT NOT NULL DEFAULT '',
      hash TEXT,
      at INTEGER NOT NULL,
      PRIMARY KEY (atom_id, project_id)
    );

    -- People Douglas has said are on a project. His word, kept apart from the
    -- facts: it helps tell same-named people apart and is shown to the reader,
    -- but never files a person's facts under the project by itself.
    CREATE TABLE IF NOT EXISTS project_people (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, person_id)
    );

    -- A fact Douglas deleted, kept only so that reading the same source again
    -- cannot bring it back. The source itself is never deleted.
    CREATE TABLE IF NOT EXISTS deleted_facts (
      atom_id TEXT PRIMARY KEY,
      space TEXT NOT NULL,
      statement TEXT NOT NULL,
      source_ids TEXT NOT NULL DEFAULT '[]',
      quotes TEXT NOT NULL DEFAULT '[]',
      at INTEGER NOT NULL
    );

    -- Salespeople and suppliers Douglas put in the Vendor bucket. Their address
    -- is also an 'ignored' identifier, so nothing they send is read; this table
    -- is what lets them be listed and taken back out.
    CREATE TABLE IF NOT EXISTS vendors (
      kind TEXT NOT NULL,
      value TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      space TEXT,
      at INTEGER NOT NULL,
      PRIMARY KEY (kind, value)
    );
    -- A whole company Douglas marked as a vendor: nobody new at the domain is asked about.
    CREATE TABLE IF NOT EXISTS vendor_domains (
      domain TEXT PRIMARY KEY,
      at INTEGER NOT NULL
    );

    -- Scoped external MCP API keys and non-sensitive call audit log.
    CREATE TABLE IF NOT EXISTS mcp_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      spaces TEXT NOT NULL,
      scopes TEXT NOT NULL,
      paused INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      call_count INTEGER NOT NULL DEFAULT 0,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS mcp_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      key_id TEXT,
      key_name TEXT,
      tool_name TEXT NOT NULL,
      space TEXT,
      ok INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      error_code TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_audit_log_created ON mcp_audit_log(created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_mcp_audit_log_key ON mcp_audit_log(key_id, created_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS atoms_fts USING fts5(atom_id UNINDEXED, space UNINDEXED, statement, topics, tokenize = 'unicode61 remove_diacritics 2');
    CREATE VIRTUAL TABLE IF NOT EXISTS sources_fts USING fts5(source_id UNINDEXED, space UNINDEXED, title, body, tokenize = 'unicode61 remove_diacritics 2');
  `);
  require('./money').schema(_db);
  _db.exec(require('./briefing').SCHEMA);
  _db.exec(require('./jev/quality').SCHEMA);
  _db.exec(require('./digest-narrative').SCHEMA);
  _db.exec(require('./agent-runs').SCHEMA);
  _db.exec(require('./turn').SCHEMA);
  addColumnIfMissing(_db, 'digest_drafts', 'sent_at', 'INTEGER');
  addColumnIfMissing(_db, 'digest_drafts', 'refs_json', "TEXT NOT NULL DEFAULT '{}'");
  _db.exec(require('./house/schema'));
  addColumnIfMissing(_db, 'house_properties', 'baths', 'INTEGER');
  addColumnIfMissing(_db, 'house_properties', 'confirmed_baths', 'INTEGER');
  addColumnIfMissing(_db, 'house_properties', 'eircode', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(_db, 'house_properties', 'lat', 'REAL');
  addColumnIfMissing(_db, 'house_properties', 'lng', 'REAL');
  addColumnIfMissing(_db, 'house_properties', 'commute_json', 'TEXT');
  addColumnIfMissing(_db, 'house_properties', 'broadband_json', 'TEXT');
  addColumnIfMissing(_db, 'house_properties', 'seller_agency', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(_db, 'house_listing_analysis', 'eircode', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(_db, 'house_listing_analysis', 'lat', 'REAL');
  addColumnIfMissing(_db, 'house_listing_analysis', 'lng', 'REAL');
  for (const col of ['seller_agency', 'seller_agent', 'seller_licence', 'seller_key']) {
    addColumnIfMissing(_db, 'house_daft_sold', col, "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(_db, 'house_listing_analysis', col, "TEXT NOT NULL DEFAULT ''");
  }
  _db.exec(`
    CREATE INDEX IF NOT EXISTS house_daft_sold_seller ON house_daft_sold(seller_key, day);
    CREATE INDEX IF NOT EXISTS house_daft_sold_licence ON house_daft_sold(seller_licence, day DESC) WHERE seller_licence != '';
  `);
  backfillHouseBaths(_db);
  backfillHouseEircodes(_db);
  cleanupPollutedDaftSold(_db);
  addColumnIfMissing(_db, 'krisp_intake', 'speaker_review', "TEXT NOT NULL DEFAULT '{}'");
  // The holding area also takes Wispr meetings; version is Wispr's modified_at for a held copy.
  addColumnIfMissing(_db, 'krisp_intake', 'origin', "TEXT NOT NULL DEFAULT 'krisp'");
  addColumnIfMissing(_db, 'krisp_intake', 'version', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(_db, 'sources', 'atomise_attempts', 'INTEGER NOT NULL DEFAULT 0');
  migrateOrgText(_db);
  for (const [column, definition] of [
    ['is_request', 'INTEGER NOT NULL DEFAULT 0'],
    ['looked_back_at', 'INTEGER'], ['final_checked_at', 'INTEGER'], ['check_attempts', 'INTEGER NOT NULL DEFAULT 0'], ['check_failed', 'INTEGER NOT NULL DEFAULT 0'],
    ['looks_done_source_id', 'TEXT'], ['looks_done_quote', "TEXT NOT NULL DEFAULT ''"], ['not_done_sources', "TEXT NOT NULL DEFAULT '[]'"],
  ]) addColumnIfMissing(_db, 'promises', column, definition);
  addColumnIfMissing(_db, 'promises', 'looks_done_parts', 'TEXT');
  addColumnIfMissing(_db, 'promise_decisions', 'parts', 'TEXT');
  // How long a task takes: minutes_by is 'you' (Douglas set it) or 'guess' (the model's estimate).
  for (const [column, definition] of [['minutes', 'INTEGER'], ['minutes_by', "TEXT NOT NULL DEFAULT ''"], ['minutes_tries', 'INTEGER NOT NULL DEFAULT 0']]) addColumnIfMissing(_db, 'tasks', column, definition);
  addColumnIfMissing(_db, 'tasks', 'job_id', 'TEXT REFERENCES task_jobs(id)');
  addColumnIfMissing(_db, 'tasks', 'job_by', "TEXT NOT NULL DEFAULT ''");
  // When the Hub learned a task was finished. Tasks finished before this column
  // existed stay NULL, so they never get follow-ups guessed.
  addColumnIfMissing(_db, 'tasks', 'completed_at', 'INTEGER');
  addColumnIfMissing(_db, 'tasks', 'start_date', 'TEXT');
  // Hash of the Hub-managed [Hub task] notes block last synced to Google; project_unfiled
  // records an explicit move back to Work/Personal so inferred project tags don't move it back.
  addColumnIfMissing(_db, 'tasks', 'google_meta_hash', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(_db, 'tasks', 'project_unfiled', 'INTEGER NOT NULL DEFAULT 0');
  // Google Tasks sync for projects (one list per project) and jobs (parent task with subtasks).
  addColumnIfMissing(_db, 'projects', 'google_list_id', 'TEXT');
  addColumnIfMissing(_db, 'projects', 'google_list_title', "TEXT NOT NULL DEFAULT ''");
  for (const [column, definition] of [
    ['google_list_id', 'TEXT'], ['google_id', 'TEXT'], ['remote_json', 'TEXT'],
    ['synced_at', 'INTEGER'], ['sync_error', "TEXT NOT NULL DEFAULT ''"],
  ]) addColumnIfMissing(_db, 'task_jobs', column, definition);
  _db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_google_list ON projects(google_list_id) WHERE google_list_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_task_jobs_google ON task_jobs(google_list_id, google_id) WHERE google_id IS NOT NULL;
  `);
  // Douglas's keep-in-touch cadence: NULL not decided, 0 none wanted.
  addColumnIfMissing(_db, 'people', 'cadence_days', 'INTEGER');
  addColumnIfMissing(_db, 'calendar_events', 'description', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(_db, 'calendar_events', 'attendees', "TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing(_db, 'calendar_events', 'event_type', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(_db, 'calendar_events', 'event_status', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(_db, 'atoms', 'yearly', 'INTEGER NOT NULL DEFAULT 0');
  // How a source's space was decided when its channel didn't say: '' (the channel said),
  // 'clues' (people and organisations named), 'ask' (the reader will decide), 'reader', 'kept'
  // (the reader couldn't tell), 'you'.
  addColumnIfMissing(_db, 'sources', 'space_by', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(_db, 'sources', 'space_why', "TEXT NOT NULL DEFAULT ''");
  // The reader judged this note an AI assistant's account of Douglas's work (a Copilot review).
  addColumnIfMissing(_db, 'sources', 'work_record', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(_db, 'calendar_events', 'space_by', "TEXT NOT NULL DEFAULT ''");
  // What a project covers, in Douglas's words, and who it is about.
  addColumnIfMissing(_db, 'projects', 'about', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(_db, 'projects', 'person_id', 'TEXT REFERENCES people(id) ON DELETE SET NULL');
  // checked: the project description a link was last checked against; kept_by_you: Douglas put it back.
  addColumnIfMissing(_db, 'atom_projects', 'checked', 'TEXT');
  addColumnIfMissing(_db, 'atom_projects', 'kept_by_you', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(_db, 'people', 'unit_id', 'TEXT REFERENCES org_units(id) ON DELETE SET NULL');
  addColumnIfMissing(_db, 'task_help', 'model_label', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(_db, 'task_help', 'model_meta', "TEXT NOT NULL DEFAULT '{}'");
  addColumnIfMissing(_db, 'meeting_preps', 'repair_id', 'TEXT');
  allowDayNotebooks(_db);
  _db.exec(`
    CREATE INDEX IF NOT EXISTS idx_tasks_job ON tasks(job_id) WHERE job_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_tasks_source ON tasks(source_id) WHERE source_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_tasks_status_completed ON tasks(status, completed_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_google_id ON tasks(google_id) WHERE google_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_atoms_space_status_stmt ON atoms(space, status, statement);
    CREATE INDEX IF NOT EXISTS idx_atoms_kind_status_said ON atoms(kind, status, said_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sources_origin_rawref ON sources(origin, raw_ref);
    CREATE INDEX IF NOT EXISTS idx_sources_kind_occurred ON sources(kind, occurred_at);
    CREATE INDEX IF NOT EXISTS idx_sources_space_created ON sources(space, created_at);
    CREATE INDEX IF NOT EXISTS idx_sources_space_status ON sources(space, atomise_status);
    CREATE INDEX IF NOT EXISTS idx_plan_blocks_task ON plan_blocks(task_id);
    CREATE INDEX IF NOT EXISTS idx_calendar_events_end ON calendar_events(end_at);
    CREATE INDEX IF NOT EXISTS idx_calendar_events_space_start ON calendar_events(space, start_at);
    CREATE INDEX IF NOT EXISTS idx_effects_entity_op ON effects(entity_id, operation, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_effects_module_entity ON effects(module, entity_id);
    CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_unsettle ON whatsapp_messages(chat_id, sent_at) WHERE source_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_promises_open ON promises(state, direction, said_at);
    CREATE INDEX IF NOT EXISTS idx_people_org ON people(org_id);
    CREATE INDEX IF NOT EXISTS idx_people_unit ON people(unit_id);
    CREATE INDEX IF NOT EXISTS idx_org_domains_org ON org_domains(org_id);
    CREATE INDEX IF NOT EXISTS idx_org_domains_domain ON org_domains(domain);
    CREATE INDEX IF NOT EXISTS idx_org_units_parent ON org_units(parent_id);
    CREATE INDEX IF NOT EXISTS idx_job_steps_job_state ON job_steps(job_id, state);
    CREATE INDEX IF NOT EXISTS idx_task_jobs_space ON task_jobs(space);
    CREATE INDEX IF NOT EXISTS idx_task_jobs_google_id ON task_jobs(google_id) WHERE google_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_followup_suggestions_state ON followup_suggestions(state, space);
    CREATE INDEX IF NOT EXISTS idx_followup_suggestions_task ON followup_suggestions(task_id, state);
    CREATE INDEX IF NOT EXISTS idx_task_meetings_event ON task_meetings(event_id) WHERE event_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_task_email_evidence_verdict ON task_email_evidence(verdict, checked_at DESC);
    CREATE INDEX IF NOT EXISTS idx_project_removals_project ON project_removals(project_id);
    CREATE INDEX IF NOT EXISTS idx_project_people_person ON project_people(person_id);
    CREATE INDEX IF NOT EXISTS idx_deleted_facts_space ON deleted_facts(space);
    CREATE INDEX IF NOT EXISTS idx_krisp_intake_status ON krisp_intake(status);
    CREATE INDEX IF NOT EXISTS idx_whatsapp_chats_status ON whatsapp_chats(status);
    CREATE INDEX IF NOT EXISTS idx_whatsapp_outbox_status ON whatsapp_outbox(status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_connections_a ON connections(space, person_a);
    CREATE INDEX IF NOT EXISTS idx_connections_b ON connections(space, person_b);
    CREATE INDEX IF NOT EXISTS idx_identity_imports_status ON identity_imports(status);
    CREATE INDEX IF NOT EXISTS idx_review_items_open_space ON review_items(status, space);
    CREATE INDEX IF NOT EXISTS idx_task_help_space_status ON task_help(space, status);
    CREATE INDEX IF NOT EXISTS idx_standings_space_error ON standings(space) WHERE error != '';
    CREATE INDEX IF NOT EXISTS idx_turn_log_cleared ON turn_log(cleared_at);
    CREATE INDEX IF NOT EXISTS idx_digest_drafts_sent ON digest_drafts(space, sent_at DESC);
    CREATE INDEX IF NOT EXISTS idx_digest_drafts_status ON digest_drafts(status);
    CREATE INDEX IF NOT EXISTS idx_briefing_delivered_day ON briefing_delivered(day);
  `);
  _db.exec(`
    DROP VIEW IF EXISTS people_v;
    CREATE VIEW people_v AS
      SELECT p.*, COALESCE(o.name, '') AS org,
             CASE u.kind WHEN 'team' THEN d.name WHEN 'department' THEN u.name ELSE '' END AS dept,
             CASE u.kind WHEN 'team' THEN u.name ELSE '' END AS team
        FROM people p
        LEFT JOIN organisations o ON o.id = p.org_id
        LEFT JOIN org_units u ON u.id = p.unit_id
        LEFT JOIN org_units d ON d.id = u.parent_id;
  `);
  return _db;
}

// (Boox capture was removed on 23 Nov 2026; these tables keep its earlier pages.)
// A day note made from the Boox app is its own kind of notebook, with the day
// it belongs to. SQLite cannot widen a CHECK in place, so an older table is
// rebuilt once; its pages keep pointing at it by name.
function allowDayNotebooks(db) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notebooks'").get().sql;
  if (sql.includes("'day'")) return;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE notebooks_next (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, modified_at INTEGER NOT NULL,
          space TEXT CHECK(space IN ('work','personal')), kind TEXT CHECK(kind IN ('meetings','todos','journal','day')),
          baseline_at INTEGER NOT NULL, page_count INTEGER NOT NULL DEFAULT 0, captured_version INTEGER,
          error TEXT NOT NULL DEFAULT '', seen_at INTEGER NOT NULL DEFAULT (unixepoch()), day TEXT
        );
        INSERT INTO notebooks_next (id, name, created_at, modified_at, space, kind, baseline_at, page_count, captured_version, error, seen_at)
          SELECT id, name, created_at, modified_at, space, kind, baseline_at, page_count, captured_version, error, seen_at FROM notebooks;
        DROP TABLE notebooks;
        ALTER TABLE notebooks_next RENAME TO notebooks;
      `);
      const broken = db.prepare('PRAGMA foreign_key_check').all();
      if (broken.length) throw new Error(`notebooks rebuild left ${broken.length} broken references`);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

// Older crm.db files predate a column; CREATE TABLE IF NOT EXISTS won't add it.
function addColumnIfMissing(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

// Older Daft alert imports stored the verbatim quote ("3 Bed · 2 Bath · 104 m²")
// before house_properties.baths was extracted. Backfill missing bath counts once
// without overwriting manual edits or Daft listing inspections.
function backfillHouseBaths(db) {
  const missing = db.prepare(`SELECT p.id, (
      SELECT e.quote FROM house_events e
      WHERE e.property_id = p.id AND e.kind = 'listing' AND e.quote != ''
      ORDER BY e.occurred_at DESC, e.rowid DESC LIMIT 1
    ) AS quote
    FROM house_properties p
    WHERE p.baths IS NULL`).all();
  if (!missing.length) return;
  const update = db.prepare('UPDATE house_properties SET baths = ? WHERE id = ? AND baths IS NULL');
  db.transaction(() => {
    for (const row of missing) {
      if (!row.quote) continue;
      const found = [...new Set(
        Array.from(String(row.quote).matchAll(/\b(\d{1,2})\s*[- ]?\s*bath(?:room)?s?\b/gi)).map(m => Number(m[1]))
      )];
      if (found.length === 1 && found[0] >= 0 && found[0] <= 100) update.run(found[0], row.id);
    }
  })();
}

// Backfill Eircodes already present in saved titles, addresses, Daft listing
// analyses, or listing email quotes without overwriting manual edits.
function backfillHouseEircodes(db) {
  const missing = db.prepare(`SELECT p.id, p.title, p.address, a.description, (
      SELECT e.quote FROM house_events e
      WHERE e.property_id = p.id AND e.kind = 'listing' AND e.quote != ''
      ORDER BY e.occurred_at DESC, e.rowid DESC LIMIT 1
    ) AS quote
    FROM house_properties p
    LEFT JOIN house_listing_analysis a ON a.property_id = p.id
    WHERE COALESCE(p.eircode, '') = ''`).all();
  if (!missing.length) return;
  const { extractEircode } = require('./house/broadband');
  const update = db.prepare("UPDATE house_properties SET eircode = ? WHERE id = ? AND COALESCE(eircode, '') = ''");
  db.transaction(() => {
    for (const row of missing) {
      const hit = extractEircode(row.address) || extractEircode(row.title) || extractEircode(row.quote) || extractEircode(row.description);
      if (hit) update.run(hit, row.id);
    }
  })();
}

// Older fetchSoldArea runs fell back to whole-county "dublin" when a suburb
// returned fewer than 25 sales, stamping unrelated €1M–€5M addresses with that
// suburb's locality. Also strip anomalous non-residential / €1M+ / broken-gap
// rows so Area history and estate-agent comparisons stay realistic.
function cleanupPollutedDaftSold(db) {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'house_daft_sold_cleaned_v2'").get();
  if (done?.value === '1') return;
  const { isAnomalousSold } = require('./house/daft');
  const rows = db.prepare('SELECT source_id, locality, address, sold, asking, area, property_type FROM house_daft_sold').all();
  const byLoc = new Map();
  const dropIds = new Set();
  for (const r of rows) {
    if (isAnomalousSold(r)) {
      dropIds.add(r.source_id);
      continue;
    }
    if (!r.locality) continue;
    if (!byLoc.has(r.locality)) byLoc.set(r.locality, []);
    byLoc.get(r.locality).push(r);
  }
  for (const [loc, list] of byLoc.entries()) {
    if (list.length < 10) continue;
    const locLower = loc.toLowerCase();
    const exactCount = list.filter(r => r.address.toLowerCase().includes(locLower)).length;
    const distCounts = new Map();
    for (const r of list) {
      const m = r.address.match(/\b(dublin\s+\d{1,2}w?)\b/i);
      if (m) {
        const d = m[1].toLowerCase().replace(/\s+/g, ' ');
        distCounts.set(d, (distCounts.get(d) || 0) + 1);
      }
    }
    const topDist = [...distCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    const dominantDist = topDist && topDist[1] >= list.length * 0.5 ? topDist[0] : '';
    const dominantExact = exactCount >= list.length * 0.5;
    if (!dominantExact && !dominantDist) continue;
    const outsiders = list.filter(r => {
      const addr = r.address.toLowerCase();
      if (addr.includes(locLower)) return false;
      const m = addr.match(/\b(dublin\s+\d{1,2}w?)\b/i);
      const d = m ? m[1].replace(/\s+/g, ' ') : '';
      if (dominantDist && d === dominantDist) return false;
      return true;
    });
    const outsiderAreas = new Set(outsiders.map(r => {
      const m = r.address.match(/\b(dublin\s+\d{1,2}w?)\b/i);
      return m ? m[1].toLowerCase().replace(/\s+/g, ' ') : r.address.split(',').slice(-2).join(',').trim().toLowerCase();
    }));
    if (outsiderAreas.size >= 4) {
      for (const r of outsiders) dropIds.add(r.source_id);
    }
  }
  db.transaction(() => {
    if (dropIds.size) {
      const del = db.prepare('DELETE FROM house_daft_sold WHERE source_id = ?');
      for (const id of dropIds) del.run(id);
    }
    db.prepare("INSERT INTO settings (key, value) VALUES ('house_daft_sold_cleaned_v2', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
  })();
}

// Phase 1 stored a person's organisation as free text. Turn each distinct
// name into an organisation in the person's space, link it, and retire the
// text column so nothing reads it again.
function migrateOrgText(db) {
  const cols = db.prepare('PRAGMA table_info(people)').all().map(c => c.name);
  if (!cols.includes('org_id')) db.exec('ALTER TABLE people ADD COLUMN org_id TEXT REFERENCES organisations(id) ON DELETE SET NULL');
  if (!cols.includes('org')) return;
  const { randomUUID } = require('crypto');
  const norm = v => String(v).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9'\- ]+/g, ' ').replace(/\s+/g, ' ').trim();
  db.transaction(() => {
    for (const r of db.prepare("SELECT id, space, org FROM people WHERE TRIM(org) != ''").all()) {
      const n = norm(r.org);
      if (!n) continue;
      let org = db.prepare('SELECT id FROM organisations WHERE space = ? AND name_norm = ?').get(r.space, n);
      if (!org) {
        org = { id: randomUUID() };
        db.prepare('INSERT INTO organisations (id, space, name, name_norm) VALUES (?, ?, ?, ?)').run(org.id, r.space, r.org.trim(), n);
      }
      db.prepare('UPDATE people SET org_id = ? WHERE id = ?').run(org.id, r.id);
    }
    db.exec('ALTER TABLE people RENAME COLUMN org TO org_legacy');
  })();
}

function setting(key, fallback = null) {
  const row = crm().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  crm().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

function now() { return Math.floor(Date.now() / 1000); }

// Test hook: drop the cached handle so a fresh CRM_DB_PATH takes effect.
function _reset() { if (_db) { _db.close(); _db = null; } }

module.exports = { crm, setting, setSetting, addColumnIfMissing, now, SPACES, _reset };
