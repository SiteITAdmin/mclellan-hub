'use strict';

const { crm, now, setting, setSetting, SPACES } = require('./db');
const { uuid } = require('../id');
const tasks = require('./tasks');
const taskJobs = require('./task-jobs');
const runs = require('./runs');

const FIELDS = ['title', 'notes', 'due', 'status'];
const options = { timeout: 30000, retry: false };
const code = e => Number(e.response?.status || e.code);

const PUSH_DEBOUNCE_MS = 2000;
const PUSH_MAX_WAIT_MS = 5000;
const PUSH_BUSY_RETRY_MS = 3000;
const PUSH_MAX_BUSY_RETRIES = 3;

const pushState = {
  timer: null,
  firstAt: 0,
  inFlight: false,
  repush: false,
  busyRetries: 0,
  force: false,
  runner: null,
  debounceMs: PUSH_DEBOUNCE_MS,
  maxWaitMs: PUSH_MAX_WAIT_MS,
  busyRetryMs: PUSH_BUSY_RETRY_MS,
};

function nudgeJobQueue() {
  if (process.env.HUB_DISABLE_JOBS === '1') return;
  try {
    const jobs = require('../jobs');
    const hub = require('../db').hub();
    if (jobs.hasPending('crm_tasks_sync')) {
      hub.prepare("UPDATE system_jobs SET run_at = unixepoch() WHERE type = 'crm_tasks_sync' AND status = 'pending'").run();
    } else {
      jobs.scheduleJob('crm_tasks_sync', {}, null, 'crm_tasks_push');
    }
  } catch { /* fallback queue nudge is best-effort */ }
}

async function firePush() {
  pushState.timer = null;
  pushState.firstAt = 0;
  if (pushState.inFlight) {
    pushState.repush = true;
    return;
  }
  pushState.inFlight = true;
  pushState.repush = false;
  let result = null;
  try {
    result = await (pushState.runner || run)();
  } catch (err) {
    // runs.track inside run() already records sync errors visibly on Today/Tasks.
    if (process.env.NODE_ENV !== 'test') console.error('[tasks-sync] instant push error:', err.message);
  } finally {
    pushState.inFlight = false;
  }
  if (result?.busy && pushState.busyRetries < PUSH_MAX_BUSY_RETRIES) {
    pushState.busyRetries += 1;
    pushState.timer = setTimeout(firePush, pushState.busyRetryMs);
    pushState.timer.unref?.();
    return;
  }
  pushState.busyRetries = 0;
  if (pushState.repush) {
    pushState.repush = false;
    pushSoon({ delayMs: 250 });
  }
}

// Debounced near-instant push to Google Tasks after Hub edits. Coalesces rapid
// edits into one pass and respects HUB_DISABLE_JOBS=1 unless forced in tests.
function pushSoon({ delayMs, immediate = false } = {}) {
  if (process.env.HUB_DISABLE_JOBS === '1' && !pushState.force) return false;
  nudgeJobQueue();
  if (pushState.inFlight) {
    pushState.repush = true;
    return true;
  }
  const nowMs = Date.now();
  if (!pushState.firstAt) pushState.firstAt = nowMs;
  const targetDelay = immediate ? 0 : (delayMs ?? pushState.debounceMs);
  const remainingCap = Math.max(0, pushState.maxWaitMs - (nowMs - pushState.firstAt));
  const wait = Math.min(targetDelay, remainingCap);
  if (pushState.timer) clearTimeout(pushState.timer);
  pushState.timer = setTimeout(firePush, wait);
  pushState.timer.unref?.();
  return true;
}

function _configurePush(opts = {}) {
  if (pushState.timer) clearTimeout(pushState.timer);
  Object.assign(pushState, {
    timer: null, firstAt: 0, inFlight: false, repush: false, busyRetries: 0,
    force: !!opts.force, runner: opts.runner || null,
    debounceMs: opts.debounceMs ?? PUSH_DEBOUNCE_MS,
    maxWaitMs: opts.maxWaitMs ?? PUSH_MAX_WAIT_MS,
    busyRetryMs: opts.busyRetryMs ?? PUSH_BUSY_RETRY_MS,
  });
}

function _resetPush() {
  _configurePush({});
}

async function pages(fn, params, renew = () => {}) {
  let pageToken;
  const items = [];
  do {
    renew();
    const { data } = await fn({ ...params, maxResults: 100, pageToken }, options);
    items.push(...(data.items || []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return items;
}

async function effect(entityId, operation, request, fn) {
  const id = uuid();
  crm().prepare("INSERT INTO effects (id, module, entity_id, operation, request, status) VALUES (?, 'crm_tasks_sync', ?, ?, ?, 'started')")
    .run(id, entityId, operation, JSON.stringify(request));
  try {
    const result = await fn();
    crm().prepare("UPDATE effects SET status = 'done', result = ?, finished_at = ? WHERE id = ?")
      .run(JSON.stringify(result?.data || {}), now(), id);
    return result?.data || {};
  } catch (err) {
    const definite = code(err) >= 400 && code(err) < 500 && code(err) !== 408;
    crm().prepare('UPDATE effects SET status = ?, result = ?, finished_at = ? WHERE id = ?')
      .run(definite ? 'failed' : 'uncertain', String(err.message).slice(0, 500), now(), id);
    throw err;
  }
}

function unresolvedInsert(entityId, operation) {
  // A dissolved single-step job may grow into a parent again.
  return crm().prepare(`SELECT * FROM effects WHERE entity_id = ? AND operation = ? AND status IN ('started','uncertain','done')
    AND rowid > COALESCE((SELECT MAX(rowid) FROM effects WHERE entity_id = ? AND operation = 'job.delete' AND status = 'done'), 0)
    ORDER BY rowid DESC LIMIT 1`).get(entityId, operation, entityId);
}

function desiredProjectListTitle(project, nameCounts) {
  const collidesSpace = project.name_norm === 'work' || project.name_norm === 'personal';
  const collidesOtherSpace = (nameCounts.get(project.name_norm) || 0) > 1;
  if (collidesSpace || collidesOtherSpace) {
    return `${project.name} (${project.space === 'work' ? 'Work' : 'Personal'})`;
  }
  return project.name;
}

async function ensureLists(api, renew) {
  const all = await pages(api.tasklists.list.bind(api.tasklists), {}, renew);
  const spaces = {};
  const byListId = new Map();
  const claimedIds = new Set();

  for (const space of SPACES) {
    const key = `tasks_list:${space}`, saved = setting(key);
    const title = space === 'work' ? 'Work' : 'Personal';
    if (saved) {
      const existing = all.find(x => x.id === saved);
      if (!existing) throw new Error(`${space} Google Tasks list is missing. Restore the list or choose a replacement; tasks will not be recreated automatically.`);
      spaces[space] = saved;
      claimedIds.add(saved);
      byListId.set(saved, { space, projectId: null, title: existing.title || title });
      continue;
    }
    const found = all.filter(x => x.title === title);
    if (found.length > 1) throw new Error(`More than one Google Tasks list is named ${title}. Rename the extra list before syncing.`);
    let list = found[0];
    if (!list) {
      if (unresolvedInsert(space, 'list.insert')) throw new Error(`Creation of the ${title} list needs checking after an interrupted request; no duplicate was created.`);
      renew();
      list = await effect(space, 'list.insert', { title }, () => api.tasklists.insert({ requestBody: { title } }, options));
    }
    setSetting(key, list.id);
    spaces[space] = list.id;
    claimedIds.add(list.id);
    byListId.set(list.id, { space, projectId: null, title: list.title || title });
  }

  const projectRows = crm().prepare('SELECT * FROM projects ORDER BY space, created_at, id').all();
  const nameCounts = new Map();
  for (const p of projectRows) nameCounts.set(p.name_norm, (nameCounts.get(p.name_norm) || 0) + 1);

  const projects = new Map();
  const failedProjects = new Set();
  const failedProjectListIds = new Set();
  const errors = [];

  for (const p of projectRows) {
    const title = desiredProjectListTitle(p, nameCounts);
    try {
      if (p.google_list_id) {
        const existing = all.find(x => x.id === p.google_list_id);
        if (!existing) {
          failedProjects.add(p.id);
          failedProjectListIds.add(p.google_list_id);
          errors.push(`${p.name} Google Tasks list is missing. Restore the list or reconnect it; tasks will not be recreated automatically.`);
          continue;
        }
        claimedIds.add(existing.id);
        let activeTitle = existing.title || title;
        if (p.google_list_title && p.google_list_title !== title && existing.title === p.google_list_title && typeof api.tasklists.patch === 'function') {
          renew();
          const patched = await effect(`project:${p.id}`, 'list.patch', { tasklist: existing.id, requestBody: { title } },
            () => api.tasklists.patch({ tasklist: existing.id, requestBody: { title } }, options));
          activeTitle = patched.title || title;
          crm().prepare('UPDATE projects SET google_list_title = ? WHERE id = ?').run(activeTitle, p.id);
        } else if (p.google_list_title !== activeTitle) {
          crm().prepare('UPDATE projects SET google_list_title = ? WHERE id = ?').run(activeTitle, p.id);
        }
        projects.set(p.id, existing.id);
        byListId.set(existing.id, { space: p.space, projectId: p.id, title: activeTitle });
        continue;
      }

      const found = all.filter(x => x.title === title && !claimedIds.has(x.id));
      if (found.length > 1) {
        failedProjects.add(p.id);
        errors.push(`More than one Google Tasks list is named ${title}. Rename the extra list before syncing.`);
        continue;
      }
      let list = found[0];
      if (!list) {
        if (unresolvedInsert(`project:${p.id}`, 'list.insert')) {
          failedProjects.add(p.id);
          errors.push(`Creation of the ${title} list needs checking after an interrupted request; no duplicate was created.`);
          continue;
        }
        renew();
        list = await effect(`project:${p.id}`, 'list.insert', { title }, () => api.tasklists.insert({ requestBody: { title } }, options));
      }
      const finalTitle = list.title || title;
      crm().prepare('UPDATE projects SET google_list_id = ?, google_list_title = ? WHERE id = ?').run(list.id, finalTitle, p.id);
      claimedIds.add(list.id);
      projects.set(p.id, list.id);
      byListId.set(list.id, { space: p.space, projectId: p.id, title: finalTitle });
    } catch (err) {
      failedProjects.add(p.id);
      if (p.google_list_id) failedProjectListIds.add(p.google_list_id);
      errors.push(`${p.name}: ${String(err.message).slice(0, 300)}`);
    }
  }

  return { spaces, projects, byListId, failedProjects, failedProjectListIds, errors };
}

function reconcile(t, remote) {
  const incoming = tasks.remoteFields(remote, t);
  const base = t.remote_json ? tasks.remoteFields(JSON.parse(t.remote_json), t) : incoming;
  const merged = {}, conflicts = JSON.parse(t.conflict || '{}');
  for (const key of FIELDS) {
    const localChanged = t[key] !== base[key], remoteChanged = incoming[key] !== base[key];
    merged[key] = remoteChanged ? incoming[key] : t[key];
    if (localChanged && remoteChanged && t[key] !== incoming[key]) conflicts[key] = { hub: t[key], google: incoming[key] };
  }
  // A deletion is terminal, including when a stale local edit is waiting.
  if (t.status === 'deleted' || incoming.status === 'deleted') merged.status = 'deleted';
  const changed = FIELDS.some(k => merged[k] !== t[k]);
  const revision = t.revision + (changed ? 1 : 0);
  const clean = t.revision === t.synced_revision || incoming.status === 'deleted';
  crm().transaction(() => {
    crm().prepare(`UPDATE tasks SET title = ?, notes = ?, due = ?, status = ?, remote_json = ?, revision = ?,
      synced_revision = ?, synced_at = ?, conflict = ?, sync_error = '', completed_at = ? WHERE id = ?`)
      .run(merged.title, merged.notes, merged.due, merged.status, JSON.stringify(remote), revision,
        clean ? revision : t.synced_revision, now(), Object.keys(conflicts).length ? JSON.stringify(conflicts) : t.conflict,
        tasks.completedAt(t, merged.status), t.id);
    if (changed) tasks.snapshot(t.id);
  })();
  return tasks.get(t.id);
}

function acknowledge(sent, remote, listId, metaHashValue = null) {
  const hash = metaHashValue ?? tasks.metaHash(tasks.get(sent.id) || sent);
  crm().prepare(`UPDATE tasks SET google_list_id = ?, google_id = ?, remote_json = ?, synced_revision = ?, synced_at = ?, google_meta_hash = ?, sync_error = '' WHERE id = ?`)
    .run(listId, remote.id || sent.google_id, JSON.stringify(remote), sent.revision, now(), hash, sent.id);
}

function importTask(space, listId, remote, projectId = null, jobId = null) {
  if (remote.deleted) return null;
  // Google permits longer notes than the Hub editor's reserved-link allowance.
  const f = tasks.remoteFields(remote);
  const id = uuid();
  const context = projectId ? { projectId } : {};
  crm().transaction(() => {
    crm().prepare(`INSERT INTO tasks (id, space, title, notes, due, status, context, origin, job_id, job_by, google_list_id, google_id, remote_json, synced_revision, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'google', ?, ?, ?, ?, ?, 1, ?)`)
      .run(id, space, f.title, f.notes, f.due, f.status, JSON.stringify(context), jobId, jobId ? 'douglas' : '', listId, remote.id, JSON.stringify(remote), now());
    tasks.snapshot(id);
  })();
  const created = tasks.get(id);
  const hash = tasks.metaHash(created);
  crm().prepare('UPDATE tasks SET google_meta_hash = ? WHERE id = ?').run(hash, id);
  return tasks.get(id);
}

function stripJobBlock(notes, jobId) {
  return String(notes || '').replace(new RegExp(`\\n?\\n?\\[Hub job ${jobId}\\][\\s\\S]*?\\[/Hub job\\]`, 'g'), '').trim();
}

function jobPayload(job, status) {
  const brief = taskJobs.brief(job.id);
  const lines = [];
  if (job.goal) lines.push(`Goal: ${String(job.goal).replace(/\s+/g, ' ').trim().slice(0, 320)}`);
  if (brief?.line && brief.line !== job.goal) lines.push(`Next: ${String(brief.line).replace(/\s+/g, ' ').trim().slice(0, 320)}`);
  lines.push(`Hub: ${tasks.baseUrl()}/crm/${job.space}/jobs/${job.id}`);
  const block = `[Hub job ${job.id}]\n${lines.join('\n')}\n[/Hub job]`;
  const existing = job.remote_json ? stripJobBlock(JSON.parse(job.remote_json).notes, job.id) : '';
  let notes = `${existing}${existing ? '\n\n' : ''}${block}`;
  if (notes.length > 8192) notes = block;
  return {
    title: String(job.title || 'Untitled job').slice(0, 1024),
    notes,
    status,
    ...(status === 'needsAction' ? { completed: null } : {}),
  };
}

function targetListForJob(job, allMembers, lists) {
  const counts = new Map();
  const order = [];
  const consider = list => {
    for (const m of list) {
      const p = tasks.primaryProject(m);
      const listId = p && lists.projects.get(p.id);
      if (!listId) continue;
      if (!counts.has(listId)) order.push(listId);
      counts.set(listId, (counts.get(listId) || 0) + 1);
    }
  };
  const open = allMembers.filter(m => m.status === 'needsAction');
  consider(open.length ? open : allMembers);
  if (!order.length) return lists.spaces[job.space];
  order.sort((a, b) => counts.get(b) - counts.get(a));
  return order[0];
}

function reconcileJob(job, listId, info, remote) {
  const db = crm();
  if (remote.deleted) {
    db.prepare("UPDATE task_jobs SET google_list_id = NULL, google_id = NULL, remote_json = NULL, synced_at = ?, sync_error = '' WHERE id = ?")
      .run(now(), job.id);
    return null;
  }
  const prev = job.remote_json ? JSON.parse(job.remote_json) : null;
  const incomingTitle = String(remote.title || '').trim();
  const titleChanged = prev && incomingTitle && incomingTitle !== (prev.title || '') && incomingTitle !== job.title;
  const movedList = !!(job.google_list_id && listId !== job.google_list_id && info.space === job.space);
  db.transaction(() => {
    if (titleChanged) {
      db.prepare("UPDATE task_jobs SET title = ?, title_by = 'douglas', updated_at = ? WHERE id = ?")
        .run(incomingTitle.slice(0, 200), now(), job.id);
    }
    db.prepare("UPDATE task_jobs SET google_list_id = ?, google_id = ?, remote_json = ?, synced_at = ?, sync_error = '' WHERE id = ?")
      .run(listId, remote.id, JSON.stringify(remote), now(), job.id);
  })();
  return { job: taskJobs.get(job.id), movedList };
}

function applyCrossListMove(t, listId, info, remote) {
  const db = crm();
  if (info.space === t.space) {
    const context = JSON.parse(t.context || '{}');
    if (info.projectId) context.projectId = info.projectId;
    else delete context.projectId;
    const projectUnfiled = info.projectId ? 0 : 1;
    db.transaction(() => {
      db.prepare('UPDATE tasks SET google_list_id = ?, google_id = ?, context = ?, project_unfiled = ?, updated_at = ? WHERE id = ?')
        .run(listId, remote.id, JSON.stringify(context), projectUnfiled, now(), t.id);
      tasks.snapshot(t.id);
    })();
    return { moved: true };
  }
  const hasPromise = !!db.prepare('SELECT 1 FROM promises WHERE task_id = ?').get(t.id);
  if (hasPromise) {
    const msg = `This task is tied to a ${t.space} promise and cannot be moved to ${info.space} from Google.`;
    db.prepare('UPDATE tasks SET sync_error = ? WHERE id = ?').run(msg, t.id);
    return { moved: false, error: msg };
  }
  const context = info.projectId ? { projectId: info.projectId } : {};
  const projectUnfiled = info.projectId ? 0 : 1;
  db.transaction(() => {
    db.prepare("UPDATE tasks SET space = ?, google_list_id = ?, google_id = ?, context = ?, project_unfiled = ?, job_id = NULL, job_by = '', updated_at = ? WHERE id = ?")
      .run(info.space, listId, remote.id, JSON.stringify(context), projectUnfiled, now(), t.id);
    tasks.snapshot(t.id);
  })();
  return { moved: true };
}

function needsMetaSync(t, d, mHash) {
  if (t.google_meta_hash) return t.google_meta_hash !== mHash;
  // Existing tasks synced before google_meta_hash existed: upgrade once if they already carry a Hub block or have rich context.
  const remoteNotes = t.remote_json ? (JSON.parse(t.remote_json).notes || '') : '';
  const hasBlock = remoteNotes.includes(`[Hub task ${t.id}]`);
  if (!hasBlock && t.origin === 'google' && !tasks.hasRichContext(d)) return false;
  return tasks.payload(t, d).notes !== remoteNotes;
}

function isMoveConstraintError(err) {
  const s = code(err);
  return s === 400 || /repeat|recurr|assign|parent|hidden|subtask/i.test(String(err.message || ''));
}

// Google cascades parent deletion. A child moved out of a job is no longer
// in members(), and a failed move, hidden child or late Google edit can leave
// it attached. Check the remote list AFTER the moves, under the parent's ETag.
async function dissolveParents(api, space, lists, renew, errors) {
  const db = crm();
  const parents = db.prepare(`SELECT j.* FROM task_jobs j WHERE j.space = ? AND google_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM tasks WHERE job_id = j.id AND status = 'completed')
    AND (SELECT COUNT(*) FROM tasks WHERE job_id = j.id AND status = 'needsAction') < 2`).all(space);
  for (const j of parents) {
    if (lists.failedProjectListIds.has(j.google_list_id)) continue;
    const params = { tasklist: j.google_list_id, task: j.google_id };
    try {
      renew();
      let parent;
      try {
        parent = (await api.tasks.get(params, options)).data;
      } catch (err) {
        if (![404, 410].includes(code(err))) throw err;
      }
      if (parent && !parent.deleted) {
        if (!parent.etag) throw new Error('Cannot safely remove the Google parent without its version.');
        const rows = await pages(api.tasks.list.bind(api.tasks),
          { tasklist: params.tasklist, showCompleted: true, showHidden: true, showDeleted: true }, renew);
        if (rows.some(r => !r.deleted && r.parent === j.google_id)) {
          throw new Error('Keeping the old Google parent until all its subtasks have moved.');
        }
        const current = taskJobs.members(j.id);
        if (current.length >= 2 || current.some(t => t.status === 'completed')) continue;
        renew();
        await effect(`job:${j.id}`, 'job.delete', params, async () => {
          try {
            return await api.tasks.delete(params, { ...options, headers: { 'If-Match': parent.etag } });
          } catch (err) {
            if (![404, 410].includes(code(err))) throw err;
            return { data: {} };
          }
        });
      }
      reconcileJob(j, j.google_list_id, { space }, { deleted: true });
    } catch (err) {
      const message = String(err.message).slice(0, 400);
      db.prepare('UPDATE task_jobs SET sync_error = ? WHERE id = ?').run(message, j.id);
      errors.push(`Job "${j.title}": ${message}`);
    }
  }
}

async function syncJobsOutbound(api, space, lists, renew, errors) {
  const db = crm();
  const jobs = db.prepare('SELECT * FROM task_jobs WHERE space = ? ORDER BY created_at, rowid').all(space);
  for (let j of jobs) {
    try {
      const allMembers = taskJobs.members(j.id);
      const open = allMembers.filter(m => m.status === 'needsAction');
      const done = allMembers.filter(m => m.status === 'completed');

      if (j.google_id && !done.length && allMembers.length < 2) continue;

      if (!j.google_id && (allMembers.length < 2 || open.length === 0)) continue;

      const targetListId = targetListForJob(j, allMembers, lists);
      if (j.google_list_id && lists.failedProjectListIds.has(j.google_list_id)) continue;
      const desiredStatus = open.length > 0 ? 'needsAction' : 'completed';
      const body = jobPayload(j, desiredStatus);

      if (!j.google_id) {
        if (unresolvedInsert(`job:${j.id}`, 'job.insert')) {
          throw new Error(`An interrupted Google create for job "${j.title}" needs checking. Automatic recreation is paused.`);
        }
        renew();
        const remote = await effect(`job:${j.id}`, 'job.insert', { tasklist: targetListId, requestBody: body },
          () => api.tasks.insert({ tasklist: targetListId, requestBody: body }, options));
        db.prepare("UPDATE task_jobs SET google_list_id = ?, google_id = ?, remote_json = ?, synced_at = ?, sync_error = '' WHERE id = ?")
          .run(targetListId, remote.id, JSON.stringify(remote), now(), j.id);
        continue;
      }

      j = taskJobs.get(j.id);
      let prev = j.remote_json ? JSON.parse(j.remote_json) : {};
      if (j.google_list_id !== targetListId && open.length > 0 && typeof api.tasks.move === 'function') {
        const oldList = j.google_list_id, prevParentId = j.google_id;
        renew();
        const moved = await effect(`job:${j.id}`, 'job.move', { tasklist: oldList, task: j.google_id, destinationTasklist: targetListId },
          () => api.tasks.move({ tasklist: oldList, task: j.google_id, destinationTasklist: targetListId }, options));
        db.prepare("UPDATE task_jobs SET google_list_id = ?, google_id = ?, remote_json = ?, synced_at = ?, sync_error = '' WHERE id = ?")
          .run(targetListId, moved.id || j.google_id, JSON.stringify(moved), now(), j.id);
        j = taskJobs.get(j.id);
        prev = moved;
        // Google may move subtasks along with their parent; probe the destination so we don't try moving them from the old list.
        // Recently reassigned children may still travel with the old parent.
        for (const m of db.prepare('SELECT id, google_id, remote_json FROM tasks WHERE google_list_id = ? AND google_id IS NOT NULL').all(oldList)) {
          const mPrev = m.remote_json ? JSON.parse(m.remote_json) : {};
          if (mPrev.parent !== prevParentId) continue;
          try {
            renew();
            const r = await api.tasks.get({ tasklist: targetListId, task: m.google_id }, options);
            db.prepare('UPDATE tasks SET google_list_id = ?, remote_json = ?, synced_at = ? WHERE id = ?')
              .run(targetListId, JSON.stringify(r.data), now(), m.id);
          } catch (err) {
            if (![404, 410].includes(code(err))) throw err;
          }
        }
      }

      const prevStatus = prev.status === 'completed' ? 'completed' : 'needsAction';
      const dirty = (prev.title || '') !== body.title || (prev.notes || '') !== body.notes || prevStatus !== body.status;
      if (dirty) {
        renew();
        const patched = await effect(`job:${j.id}`, 'job.patch', { tasklist: j.google_list_id, task: j.google_id, requestBody: body },
          () => api.tasks.patch({ tasklist: j.google_list_id, task: j.google_id, requestBody: body },
            prev.etag ? { ...options, headers: { 'If-Match': prev.etag } } : options));
        db.prepare("UPDATE task_jobs SET remote_json = ?, synced_at = ?, sync_error = '' WHERE id = ?")
          .run(JSON.stringify(patched), now(), j.id);
      }
    } catch (err) {
      const message = code(err) === 412 ? 'Google changed during sync; both versions will be checked on the next pass.' : String(err.message).slice(0, 400);
      db.prepare('UPDATE task_jobs SET sync_error = ? WHERE id = ?').run(message, j.id);
      errors.push(`Job "${j.title}": ${message}`);
    }
  }
}

async function run({ api } = {}) {
  const token = uuid();
  const acquired = crm().transaction(() => {
    const old = JSON.parse(setting('tasks_sync_lock', '{}'));
    if (old.until > now()) return false;
    setSetting('tasks_sync_lock', JSON.stringify({ token, until: now() + 120 }));
    return true;
  })();
  if (!acquired) return { busy: true };
  const renew = () => {
    const lock = JSON.parse(setting('tasks_sync_lock', '{}'));
    if (lock.token !== token) throw new Error('Task sync lock was lost');
    setSetting('tasks_sync_lock', JSON.stringify({ token, until: now() + 120 }));
  };
  try {
    return await runs.track('tasks_sync', async () => {
      api ||= require('./google').tasks();
      const lists = await ensureLists(api, renew);
      const detail = {};
      const errors = [...lists.errors];

      // Phase 1: scan all lists per space before any deletion check or write.
      const scanned = { work: [], personal: [] };
      const spaceReadOk = { work: false, personal: false };
      for (const space of SPACES) {
        const listIds = [lists.spaces[space]];
        for (const [listId, info] of lists.byListId.entries()) {
          if (info.space === space && info.projectId) listIds.push(listId);
        }
        try {
          let readCount = 0;
          for (const listId of listIds) {
            const remotes = await pages(api.tasks.list.bind(api.tasks),
              { tasklist: listId, showCompleted: true, showHidden: true, showDeleted: true }, renew);
            scanned[space].push({ listId, info: lists.byListId.get(listId), remotes });
            readCount += remotes.length;
          }
          spaceReadOk[space] = true;
          detail[space] = { read: readCount, lists: listIds.length, tasks: 0 };
        } catch (err) {
          errors.push(`${space}: ${err.message}`);
        }
      }

      const allRemotes = [];
      const allRemotesByKey = new Set();
      for (const space of SPACES) {
        if (!spaceReadOk[space]) continue;
        for (const bucket of scanned[space]) {
          for (const remote of bucket.remotes) {
            allRemotes.push({ listId: bucket.listId, info: bucket.info, remote });
            allRemotesByKey.add(`${bucket.listId}:${remote.id}`);
          }
        }
      }

      // Phase 2a: reconcile Job parent tasks first so they are never imported as regular tasks.
      const db = crm();
      const jobRemoteKeys = new Set();
      const seenJobIds = new Set();
      const jobByGoogleId = new Map();
      const jobByListGoogle = new Map();
      for (const j of db.prepare('SELECT * FROM task_jobs WHERE google_id IS NOT NULL').all()) {
        jobByGoogleId.set(j.google_id, j);
        if (j.google_list_id) jobByListGoogle.set(`${j.google_list_id}:${j.google_id}`, j);
      }

      for (const { listId, info, remote } of allRemotes) {
        let job = jobByListGoogle.get(`${listId}:${remote.id}`) || jobByGoogleId.get(remote.id) || null;
        if (!job) {
          const match = (remote.notes || '').match(/\[Hub job ([a-zA-Z0-9-]+)\]/);
          const candidate = match && taskJobs.get(match[1]);
          if (candidate && candidate.space === info.space && !remote.deleted) {
            const insertion = !candidate.google_id && unresolvedInsert(`job:${candidate.id}`, 'job.insert');
            if (insertion) {
              db.prepare("UPDATE effects SET status = 'done', result = ?, finished_at = ? WHERE id = ?")
                .run(JSON.stringify(remote), now(), insertion.id);
              job = candidate;
            } else if (!candidate.google_id || !allRemotesByKey.has(`${candidate.google_list_id}:${candidate.google_id}`)) {
              job = candidate;
            }
          }
        }
        if (!job) continue;
        jobRemoteKeys.add(`${listId}:${remote.id}`);
        seenJobIds.add(job.id);
        const rec = reconcileJob(job, listId, info, remote);
        if (rec?.job?.google_id) {
          jobByGoogleId.set(rec.job.google_id, rec.job);
          if (rec.job.google_list_id) jobByListGoogle.set(`${rec.job.google_list_id}:${rec.job.google_id}`, rec.job);
        }
      }

      // Phase 2b: reconcile and import regular tasks across all scanned lists.
      const parentFor = googleId => {
        const job = jobByGoogleId.get(googleId);
        return job && taskJobs.get(taskJobs.survivor(job.id));
      };
      const seenTaskIds = new Set();
      const taskByGoogleId = new Map();
      const taskByListGoogle = new Map();
      for (const row of db.prepare('SELECT * FROM tasks WHERE google_id IS NOT NULL').all()) {
        taskByGoogleId.set(row.google_id, row);
        if (row.google_list_id) taskByListGoogle.set(`${row.google_list_id}:${row.google_id}`, row);
      }
      for (const { listId, info, remote } of allRemotes) {
        if (jobRemoteKeys.has(`${listId}:${remote.id}`)) continue;
        let t = taskByListGoogle.get(`${listId}:${remote.id}`) || taskByGoogleId.get(remote.id) || null;
        if (t && seenTaskIds.has(t.id)) t = tasks.get(t.id);
        if (!t) {
          const match = (remote.notes || '').match(/\[Hub task ([a-zA-Z0-9-]+)\]/);
          const candidate = match && tasks.get(match[1]);
          const insertion = candidate && candidate.space === info.space && !candidate.google_id
            ? unresolvedInsert(candidate.id, 'task.insert')
            : null;
          if (insertion) {
            const request = JSON.parse(insertion.request);
            // The request snapshot, not today's edit, is the common ancestor.
            acknowledge({ ...candidate, revision: request.revision }, remote, listId);
            t = tasks.get(candidate.id);
            db.prepare("UPDATE effects SET status = 'done', result = ?, finished_at = ? WHERE id = ?")
              .run(JSON.stringify(remote), now(), insertion.id);
          } else if (candidate && candidate.google_id && !allRemotesByKey.has(`${candidate.google_list_id}:${candidate.google_id}`)) {
            t = candidate;
          }
        }

        if (t) {
          seenTaskIds.add(t.id);
          let blockedCrossSpace = false;
          if (!remote.deleted && t.google_list_id && listId !== t.google_list_id) {
            const moveRes = applyCrossListMove(t, listId, info, remote);
            if (!moveRes.moved && moveRes.error) {
              errors.push(moveRes.error);
              blockedCrossSpace = true;
            }
            t = tasks.get(t.id);
          }
          if (!remote.deleted && !blockedCrossSpace) {
            const prevParent = t.remote_json ? (JSON.parse(t.remote_json).parent || null) : null;
            const newParent = remote.parent || null;
            if (newParent !== prevParent) {
              if (newParent) {
                const parentJob = parentFor(newParent);
                if (parentJob && parentJob.space === t.space && t.job_id !== parentJob.id) {
                  taskJobs.addByHand(t.id, parentJob.id, { push: false });
                  t = tasks.get(t.id);
                }
              } else if (prevParent) {
                const oldParentJob = jobByGoogleId.get(prevParent);
                if (oldParentJob && t.job_id === oldParentJob.id) {
                  taskJobs.takeOut(t.id, 'douglas', now(), { push: false });
                  t = tasks.get(t.id);
                }
              }
            }
            reconcile(t, remote);
          } else if (remote.deleted) {
            reconcile(t, remote);
          }
        } else {
          const parentJob = remote.parent ? parentFor(remote.parent) : null;
          const jobId = parentJob && parentJob.space === info.space ? parentJob.id : null;
          importTask(info.space, listId, remote, info.projectId, jobId);
        }
      }

      // Phase 3: per-space missing confirmation + outbound jobs + outbound tasks.
      for (const space of SPACES) {
        if (!spaceReadOk[space]) continue;
        const spaceErrors = [];

        // Confirm missing tasks and jobs individually before treating them as deleted.
        for (const j of db.prepare('SELECT * FROM task_jobs WHERE space = ? AND google_id IS NOT NULL').all(space)) {
          if (seenJobIds.has(j.id) || lists.failedProjectListIds.has(j.google_list_id)) continue;
          renew();
          try {
            const r = await api.tasks.get({ tasklist: j.google_list_id, task: j.google_id }, options);
            reconcileJob(j, j.google_list_id, lists.byListId.get(j.google_list_id) || { space, projectId: null }, r.data);
          } catch (err) {
            if ([404, 410].includes(code(err))) {
              db.prepare("UPDATE task_jobs SET google_list_id = NULL, google_id = NULL, remote_json = NULL, synced_at = ?, sync_error = '' WHERE id = ?")
                .run(now(), j.id);
            } else {
              spaceErrors.push(`Job "${j.title}": ${String(err.message).slice(0, 300)}`);
            }
          }
        }

        const ids = db.prepare('SELECT id FROM tasks WHERE space = ?').all(space);
        detail[space].tasks = ids.length;
        for (const { id } of ids) {
          let t = tasks.get(id);
          if (!t.google_id || seenTaskIds.has(t.id) || t.status === 'deleted') continue;
          if (lists.failedProjectListIds.has(t.google_list_id)) continue;
          renew();
          try {
            const r = await api.tasks.get({ tasklist: t.google_list_id, task: t.google_id }, options);
            reconcile(tasks.get(id), r.data);
          } catch (err) {
            if ([404, 410].includes(code(err))) {
              reconcile(tasks.get(id), { ...JSON.parse(t.remote_json || '{}'), id: t.google_id, deleted: true });
            } else {
              const message = String(err.message).slice(0, 400);
              db.prepare('UPDATE tasks SET sync_error = ? WHERE id = ?').run(message, id);
              spaceErrors.push(message);
            }
          }
        }

        // Outbound regular task deletions run BEFORE job dissolution, so deleting a
        // dissolved job parent doesn't cascade-delete a child with an older ETag first.
        for (const { id } of ids) {
          try {
            const t = tasks.get(id);
            if (!t || t.space !== space || t.status !== 'deleted') continue;
            if (t.google_list_id && lists.failedProjectListIds.has(t.google_list_id)) continue;
            if (!t.google_id) {
              if (!unresolvedInsert(id, 'task.insert')) {
                db.prepare('UPDATE tasks SET synced_revision = revision, synced_at = ? WHERE id = ?').run(now(), id);
              }
              continue;
            }
            if (t.revision === t.synced_revision) continue;
            renew();
            const prev = JSON.parse(t.remote_json || '{}');
            await effect(id, 'task.delete', { tasklist: t.google_list_id, task: t.google_id }, async () => {
              try {
                return await api.tasks.delete({ tasklist: t.google_list_id, task: t.google_id },
                  prev.etag ? { ...options, headers: { 'If-Match': prev.etag } } : options);
              } catch (err) {
                if (![404, 410].includes(code(err))) throw err;
                return { data: {} };
              }
            });
            acknowledge(t, { ...prev, deleted: true }, t.google_list_id, t.google_meta_hash);
          } catch (err) {
            const message = code(err) === 412 ? 'Google changed during sync; both versions will be checked on the next pass.' : String(err.message).slice(0, 400);
            db.prepare('UPDATE tasks SET sync_error = ? WHERE id = ?').run(message, id);
            spaceErrors.push(message);
          }
        }

        // Outbound Job parent tasks run before regular task creates/moves/patches so subtasks can attach to their parent.
        await syncJobsOutbound(api, space, lists, renew, spaceErrors);

        const allKnownJobGoogleIds = new Set(db.prepare('SELECT google_id FROM task_jobs WHERE google_id IS NOT NULL').all().map(r => r.google_id));
        const spaceJobs = new Map(db.prepare('SELECT * FROM task_jobs WHERE space = ?').all(space).map(j => [j.id, j]));
        const membersByJob = new Map();
        for (const m of db.prepare("SELECT job_id, status FROM tasks WHERE space = ? AND job_id IS NOT NULL AND status != 'deleted'").all(space)) {
          let list = membersByJob.get(m.job_id);
          if (!list) { list = []; membersByJob.set(m.job_id, list); }
          list.push(m);
        }
        const activeRows = db.prepare("SELECT * FROM tasks WHERE space = ? AND status != 'deleted'").all(space);
        const detailById = new Map(tasks.detailMany(activeRows).map(d => [d.id, d]));

        for (const row of activeRows) {
          const id = row.id;
          try {
            let t = tasks.get(id);
            if (!t || t.space !== space || t.status === 'deleted') continue;
            if (t.google_list_id && lists.failedProjectListIds.has(t.google_list_id)) continue;

            const d = detailById.get(id) || tasks.detail(t);
            if (d.context.projectId && lists.failedProjects.has(d.context.projectId)) continue;

            const job = t.job_id ? spaceJobs.get(t.job_id) || null : null;
            const jobRemote = job?.remote_json ? JSON.parse(job.remote_json) : null;
            const jobMembers = job ? (membersByJob.get(job.id) || []) : [];
            const jobActiveParent = !!(job?.google_id && job.google_list_id && jobRemote?.status !== 'completed' && !jobRemote?.hidden
              && (jobMembers.length >= 2 || jobMembers.some(m => m.status === 'completed')));
            const explicitListId = d.context.projectId && lists.projects.get(d.context.projectId);
            let targetListId;
            if (explicitListId) targetListId = explicitListId;
            else if (jobActiveParent) targetListId = job.google_list_id;
            else {
              const primary = tasks.primaryProject(t, d);
              targetListId = (primary && lists.projects.get(primary.id)) || lists.spaces[space];
            }
            const targetParentId = (t.status === 'needsAction' && jobActiveParent && job.google_list_id === targetListId) ? job.google_id : null;

            if (!t.google_id) {
              if (unresolvedInsert(id, 'task.insert')) throw new Error('An interrupted Google create needs checking. Automatic recreation is paused to avoid a duplicate.');
              renew();
              const body = tasks.payload(t, d);
              const mHash = tasks.metaHash(t, d);
              const insertParams = { tasklist: targetListId, requestBody: body, ...(targetParentId ? { parent: targetParentId } : {}) };
              const remote = await effect(id, 'task.insert', { ...insertParams, revision: t.revision },
                () => api.tasks.insert(insertParams, options));
              acknowledge(t, remote, targetListId, mHash);
              continue;
            }

            // Move list and/or parent if needed for open tasks.
            const actualRemote = JSON.parse(t.remote_json || '{}');
            const actualParent = actualRemote.parent || null;
            const needListMove = t.google_list_id !== targetListId;
            const managedParent = !!targetParentId || (actualParent && allKnownJobGoogleIds.has(actualParent));
            const needParentMove = managedParent && actualParent !== targetParentId;

            // Completed children normally stay put, except when their old
            // parent is no longer their job. Preserve completion on promotion.
            const leavingParent = actualParent && allKnownJobGoogleIds.has(actualParent) && actualParent !== job?.google_id;
            if ((t.status === 'needsAction' || leavingParent) && (needListMove || needParentMove) && typeof api.tasks.move === 'function') {
              renew();
              const moveParams = {
                tasklist: t.google_list_id,
                task: t.google_id,
                ...(needListMove ? { destinationTasklist: targetListId } : {}),
                ...(targetParentId ? { parent: targetParentId } : {}),
              };
              try {
                const moved = await effect(id, 'task.move', moveParams, () => api.tasks.move(moveParams, options));
                db.prepare("UPDATE tasks SET google_list_id = ?, google_id = ?, remote_json = ?, synced_at = ?, sync_error = '' WHERE id = ?")
                  .run(targetListId, moved.id || t.google_id, JSON.stringify(moved), now(), id);
                t = tasks.get(id);
              } catch (err) {
                if (isMoveConstraintError(err)) {
                  const message = 'Google Tasks would not move or nest this task (repeating or assigned tasks cannot be moved between lists or nested).';
                  db.prepare('UPDATE tasks SET sync_error = ? WHERE id = ?').run(message, id);
                  spaceErrors.push(message);
                  continue;
                }
                throw err;
              }
            }

            const fieldsDirty = t.revision !== t.synced_revision;
            const mHash = tasks.metaHash(t, d);
            const metaDirty = t.status === 'needsAction' && needsMetaSync(t, d, mHash);

            if (fieldsDirty || metaDirty) {
              renew();
              const body = tasks.payload(t, d);
              const prev = JSON.parse(t.remote_json || '{}');
              const remote = await effect(id, 'task.patch', { tasklist: t.google_list_id, task: t.google_id, requestBody: body },
                () => api.tasks.patch({ tasklist: t.google_list_id, task: t.google_id, requestBody: body },
                  prev.etag ? { ...options, headers: { 'If-Match': prev.etag } } : options));
              acknowledge(t, remote, t.google_list_id, mHash);
            } else if (t.status === 'needsAction' && t.google_meta_hash !== mHash) {
              db.prepare('UPDATE tasks SET google_meta_hash = ? WHERE id = ?').run(mHash, id);
            }
          } catch (err) {
            const message = code(err) === 412 ? 'Google changed during sync; both versions will be checked on the next pass.' : String(err.message).slice(0, 400);
            db.prepare('UPDATE tasks SET sync_error = ? WHERE id = ?').run(message, id);
            spaceErrors.push(message);
          }
        }
        await dissolveParents(api, space, lists, renew, spaceErrors);
        if (spaceErrors.length) errors.push(`${space}: ${spaceErrors.length} task(s) need sync attention. ${spaceErrors[0]}`);
      }

      if (errors.length) throw new Error(errors.join('; '));
      return detail;
    });
  } finally {
    if (JSON.parse(setting('tasks_sync_lock', '{}')).token === token) crm().prepare("DELETE FROM settings WHERE key = 'tasks_sync_lock'").run();
  }
}

module.exports = { run, reconcile, pages, pushSoon, _configurePush, _resetPush };
