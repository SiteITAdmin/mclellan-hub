'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument } = require('pdf-lib');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-boox-'));
process.env.CRM_DB_PATH = path.join(tmp, 'crm.db');
process.env.HUB_DB_PATH = path.join(tmp, 'hub.db');
process.env.HUB_DISABLE_JOBS = '1';

const hubDb = require('../lib/db');
const db = require('../lib/crm/db');
const boox = require('../lib/crm/boox');
const planner = require('../lib/crm/planner');
const identity = require('../lib/crm/identity');
const turn = require('../lib/crm/turn');
const modelRoutes = require('../lib/model-routes');
const jobs = require('../lib/subscription-agent-jobs');

const T = Math.floor(Date.now() / 1000);
const TODAY = planner.local(T).date;

async function makePdf(pages = 1, markers = []) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) {
    const p = doc.addPage([595, 842]);
    if (markers[i]) p.drawText(markers[i], { x: 40, y: 780, size: 12 });
  }
  return Buffer.from(await doc.save());
}

// Builds a minimal valid uncompressed ZIP buffer containing named entries.
function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + dataBuf.length;
  }
  const cdSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

beforeEach(() => {
  db._reset();
  fs.rmSync(process.env.CRM_DB_PATH, { force: true });
  hubDb.hub().exec('DELETE FROM subscription_agent_jobs; DELETE FROM model_routes;');
});

after(() => {
  db._reset();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('dayNote and dayNoteTitle validate dates, spaces, and supported suffixes', () => {
  assert.equal(boox.dayNoteTitle('2026-12-31', 'work'), '2026-12-31 Work');
  assert.equal(boox.dayNoteTitle('2026-12-31'), '2026-12-31 Work');
  assert.equal(boox.dayNoteTitle('2026-12-31', 'personal'), '2026-12-31 Personal');
  assert.throws(() => boox.dayNoteTitle('2026-02-30', 'work'), /date/);
  assert.throws(() => boox.dayNoteTitle('2026-12-31', 'other'), /space/);

  assert.deepEqual(boox.dayNote('2026-12-31 Work.pdf'), { day: '2026-12-31', space: 'work' });
  assert.deepEqual(boox.dayNote('2026-12-31 Work (2).pdf'), { day: '2026-12-31', space: 'work' });
  assert.deepEqual(boox.dayNote('2026-12-31 Work.note'), { day: '2026-12-31', space: 'work' });
  assert.deepEqual(boox.dayNote('2026-12-31 Personal'), { day: '2026-12-31', space: 'personal' });
  assert.equal(boox.dayNote('2026-02-30 Work.pdf'), null);
  assert.equal(boox.dayNote('Notebook-5.pdf'), null);
});

test('discover and capture split PDFs, deduplicate unchanged pages, and replace superseded unread day pages', async () => {
  const drive = {
    files: {
      list: async () => ({
        data: {
          files: [
            { id: 'drv-day', name: `${TODAY} Work.pdf`, mimeType: 'application/pdf', createdTime: new Date(T * 1000).toISOString(), modifiedTime: new Date(T * 1000).toISOString() },
            { id: 'drv-other', name: 'Random Notes.pdf', mimeType: 'application/pdf', createdTime: new Date(T * 1000).toISOString(), modifiedTime: new Date(T * 1000).toISOString() },
          ],
        },
      }),
    },
  };
  const found = await boox.discover(drive, T);
  assert.equal(found, 2);

  const dayRow = db.crm().prepare('SELECT * FROM notebooks WHERE id = ?').get('drv-day');
  assert.equal(dayRow.space, 'work');
  assert.equal(dayRow.kind, 'day');
  assert.equal(dayRow.day, TODAY);
  const otherRow = db.crm().prepare('SELECT * FROM notebooks WHERE id = ?').get('drv-other');
  assert.equal(otherRow.space, null);

  const v1 = await makePdf(2, ['Line one', 'Page two']);
  assert.equal(await boox.capture(dayRow, v1, T), 2);
  // Capturing identical PDF again adds 0 duplicate pages.
  assert.equal(await boox.capture(dayRow, v1, T + 60), 0);

  // Capturing updated page 1 marks earlier unread page 1 as replaced while keeping page 2 deduplicated.
  const v2 = await makePdf(2, ['Line one updated', 'Page two']);
  const refreshedRow = { ...db.crm().prepare('SELECT * FROM notebooks WHERE id = ?').get('drv-day'), modified_at: T + 120 };
  assert.equal(await boox.capture(refreshedRow, v2, T + 120), 1);

  const p1Rows = db.crm().prepare('SELECT status FROM notebook_pages WHERE notebook_id = ? AND page_no = 1 ORDER BY rowid').all('drv-day');
  assert.deepEqual(p1Rows.map(r => r.status), ['replaced', 'pending']);
  assert.equal(db.crm().prepare('SELECT page_count FROM notebooks WHERE id = ?').get('drv-day').page_count, 2);
});

test('ingestUpload handles PDF and .note ZIP uploads and rejects invalid inputs with status 400', async () => {
  await assert.rejects(() => boox.ingestUpload({ filename: '', buffer: Buffer.from('x') }), err => err.status === 400);
  await assert.rejects(() => boox.ingestUpload({ filename: 'x.txt', buffer: Buffer.from('x') }), err => err.status === 400);
  await assert.rejects(() => boox.ingestUpload({ filename: 'x.pdf', buffer: Buffer.from('not-pdf') }), err => err.status === 400);
  await assert.rejects(() => boox.ingestUpload({ filename: 'x.note', buffer: Buffer.from('not-zip') }), err => err.status === 400);
  const samplePdf = await makePdf(1);
  await assert.rejects(() => boox.ingestUpload({ filename: 'x.pdf', buffer: samplePdf, date: '2026-02-30' }), err => err.status === 400);

  const pdfRes = await boox.ingestUpload({ filename: `${TODAY} Work.pdf`, buffer: await makePdf(2, ['A', 'B']), t: T });
  assert.equal(pdfRes.notebookId, `upload:${TODAY}:${TODAY}-work`);
  assert.equal(pdfRes.pages, 2);
  assert.equal(pdfRes.totalPages, 2);

  const zipBuf = makeZip([
    { name: 'meta.json', content: JSON.stringify({ updatedAt: T * 1000 }) },
    { name: 'page/1.bin', content: Buffer.from([0x01, 0x02, 0xff, 0x00]) },
  ]);
  const noteRes = await boox.ingestUpload({ filename: `${TODAY} Work.note`, buffer: zipBuf, t: T });
  assert.equal(noteRes.note, true);
  assert.equal(noteRes.pages, 0);
  assert.deepEqual(noteRes.entries, ['meta.json', 'page/1.bin']);
});

test('personal handwriting vocabulary merges Notebook-5 defaults, custom corrections, and Work context', () => {
  const initial = boox.getCorrections();
  assert.equal(initial.defaults.length, 9);
  assert.ok(initial.defaults.some(c => c.misread === 'Inture' && c.actual === 'Intune'));
  assert.ok(boox.DEFAULT_TERMS.includes('Beacon Hospital'));
  assert.equal(initial.custom.length, 0);

  boox.addCorrection('Becon', 'Beacon');
  boox.addCorrection('Sntinel', 'Sentinel');
  let cur = boox.getCorrections();
  assert.equal(cur.custom.length, 2);
  assert.equal(cur.all.length, 11);

  boox.removeCorrection(0);
  cur = boox.getCorrections();
  assert.deepEqual(cur.custom, [{ misread: 'Sntinel', actual: 'Sentinel' }]);

  identity.createPerson({ space: 'work', name: 'Jane Whelan' });
  identity.createPerson({ space: 'personal', name: 'Private Friend' });
  db.crm().prepare("INSERT INTO projects(id, space, name, name_norm) VALUES ('p1', 'work', 'M365 Rollout', 'm365 rollout')").run();
  db.crm().prepare("INSERT INTO projects(id, space, name, name_norm) VALUES ('p2', 'personal', 'House Move', 'house move')").run();
  db.crm().prepare("INSERT INTO calendar_events(id, calendar_id, space, title, start_at, end_at) VALUES ('e1', 'primary', 'work', 'Intune Steering', ?, ?)")
    .run(planner.epoch(TODAY, 600), planner.epoch(TODAY, 660));

  const lines = boox.workContextLines(TODAY).join('\n');
  assert.match(lines, /Jane Whelan/);
  assert.match(lines, /M365 Rollout/);
  assert.match(lines, /Intune Steering/);
  assert.doesNotMatch(lines, /Private Friend/);
  assert.doesNotMatch(lines, /House Move/);
});

test('enqueueNext, collect, review, confirm, and turn.items flow end-to-end with vocabulary hints and newLines delta', async () => {
  identity.createPerson({ space: 'work', name: 'Jane Whelan' });
  const pdf1 = await makePdf(1, ['Inture rollout']);
  await boox.ingestUpload({ filename: `${TODAY} Work.pdf`, buffer: pdf1, t: T });

  assert.equal(await boox.enqueueNext(jobs, true, T), true);
  const pageRow = boox.writing();
  assert.ok(pageRow);
  const queuedJob = hubDb.hub().prepare('SELECT * FROM subscription_agent_jobs WHERE id = ?').get(pageRow.job_id);
  const payload = JSON.parse(queuedJob.payload);
  assert.equal(queuedJob.feature, 'crm_boox_read');
  assert.equal(payload.fn, 'boox_read');
  assert.deepEqual(payload.lanes.map(l => l.key), ['chatgpt-sol', 'chatgpt-terra', 'chatgpt-luna']);
  assert.match(payload.userPrompt, /Jane Whelan/);
  assert.match(payload.userPrompt, /"Inture" → "Intune"/);
  assert.match(payload.systemPrompt, /---/);

  // Complete job with [unclear] -> routes to review + appears in Your turn.
  hubDb.hub().prepare("UPDATE subscription_agent_jobs SET status = 'completed', result_json = ? WHERE id = ?")
    .run(JSON.stringify({ output: JSON.stringify({ text: 'Intune rollout\n---\nCheck [unclear] with Jane', uncertain: true, reason: 'Unclear word before Jane' }) }), queuedJob.id);
  boox.collect(jobs, T + 30);

  const reviewList = boox.reviewPages('work');
  assert.equal(reviewList.length, 1);
  assert.equal(reviewList[0].id, pageRow.id);

  const turnOut = turn.items(T + 30);
  const card = turnOut.items.find(i => i.kind === 'boox');
  assert.ok(card);
  assert.equal(card.actions[0].href, `/crm/work/boox#review-${pageRow.id}`);

  // Confirm review with optional misread/actual pair -> admits Work source and saves vocab rule.
  const src1 = boox.confirm(pageRow.id, 'Intune rollout\n---\nCheck Purview with Jane', { misread: 'Puvue', actual: 'Purview' });
  assert.equal(src1.space, 'work');
  assert.equal(src1.origin, 'boox');
  assert.equal(src1.kind, 'note');
  assert.ok(boox.getCorrections().custom.some(c => c.misread === 'Puvue' && c.actual === 'Purview'));

  // Updated page 1 on the same day admits only newly added lines as fresh text.
  const pdf2 = await makePdf(1, ['Inture rollout plus follow-up']);
  await boox.ingestUpload({ filename: `${TODAY} Work.pdf`, buffer: pdf2, t: T + 120 });
  assert.equal(await boox.enqueueNext(jobs, true, T + 120), true);
  const page2 = boox.writing();
  hubDb.hub().prepare("UPDATE subscription_agent_jobs SET status = 'completed', result_json = ? WHERE id = ?")
    .run(JSON.stringify({ output: JSON.stringify({ text: 'Intune rollout\n---\nCheck Purview with Jane\nSend DPO summary Friday', uncertain: false, reason: '' }) }), page2.job_id);
  boox.collect(jobs, T + 150);

  const updatedPage2 = db.crm().prepare('SELECT * FROM notebook_pages WHERE id = ?').get(page2.id);
  assert.equal(updatedPage2.status, 'done');
  const src2 = db.crm().prepare('SELECT * FROM sources WHERE id = ?').get(updatedPage2.source_id);
  assert.equal(src2.text_fresh, 'Send DPO summary Friday');
  assert.match(src2.text, /Already read from this page:/);
});

test('model-routes routes crm_boox_read to boox_read on SOL_VISION with zero Claude defaults', () => {
  const route = modelRoutes.forJob('crm_boox_read', { meta: { notebookPage: 'p1' } });
  assert.ok(route);
  assert.equal(route.fn, 'boox_read');
  assert.deepEqual(route.lanes.map(l => l.key), ['chatgpt-sol', 'chatgpt-terra', 'chatgpt-luna']);
  for (const l of route.lanes) assert.notEqual(l.runner, 'claude');
});
