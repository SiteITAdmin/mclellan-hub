'use strict';

// CRM job handlers for the shared SQLite queue (lib/jobs.js). Each one
// re-schedules itself. Capture jobs look back over a fixed 7-day window, so a
// long outage never turns into weeks of catch-up.

function now() { return Math.floor(Date.now() / 1000); }

function every(type, seconds, fn) {
  return async function handler(payload = {}) {
    const { scheduleJob, hasPending } = require('../jobs');
    try {
      await fn(payload);
    } finally {
      if (!hasPending(type)) scheduleJob(type, {}, now() + seconds, 'self');
    }
  };
}

const handlers = {
  crm_tasks_sync: every('crm_tasks_sync', 15 * 60, async () => {
    // A promise failure is recorded on its own run and must not hold up Google.
    await require('./promises').run().catch(() => {});
    return require('./tasks-sync').run();
  }),
  crm_gmail_capture: every('crm_gmail_capture', 15 * 60, () => require('./gmail').runAllGmailCapture()),
  crm_push_notifications: every('crm_push_notifications', 60, () => require('./notifications').run()),
  crm_contacts_sync: every('crm_contacts_sync', 86400, () => require('./imports').run()),
  crm_agentmail_capture: every('crm_agentmail_capture', 15 * 60, () => require('./agentmail').run()),
  crm_wispr_capture: every('crm_wispr_capture', 15 * 60, () => require('./wispr-capture').run()),
  crm_boox_capture: every('crm_boox_capture', 15 * 60, () => require('./boox').run()),
  crm_outlook_capture: every('crm_outlook_capture', 15 * 60, () => require('./outlook').runOutlookCapture()),
  crm_atomise_tick: every('crm_atomise_tick', 60, () => require('./atoms').runAtomiseTick()),
  // Plans the current 30 days only and replaces the plan each time, so a missed run leaves nothing to catch up.
  crm_calendar_sync: every('crm_calendar_sync', 5 * 60, () => require('./calendar').run()),
  crm_money_tick: every('crm_money_tick', 60, () => require('./money').tick()),
  crm_house_tick: every('crm_house_tick', 60, () => require('./house').tick()),
  // One briefing a working morning; a missed day is never written afterwards (lib/crm/briefing.js).
  crm_briefing_tick: every('crm_briefing_tick', 120, () => require('./runs').track('briefing', () => require('./briefing').tick())),
  // Drafts each space from 06:45 and sends one joined morning email at or after 07:30 (lib/crm/digest-narrative.js).
  crm_digest_tick: every('crm_digest_tick', 120, () => require('./runs').track('digest_narrative', () => require('./digest-narrative').tick())),
  // Keeps the Your turn snapshot and score current, and sends the one weekday work-inbox reminder (lib/crm/turn.js).
  crm_turn_tick: every('crm_turn_tick', 120, () => require('./runs').track('turn', () => require('./turn').tick())),
  crm_self_chat: every('crm_self_chat', 60, () => require('./runs').track('self_chat', async () => require('./self-chat').tick())),
  crm_imessage_settle: every('crm_imessage_settle', 60, () => require('./runs').track('imessage_settle', async () => require('./imessage').settle())),
  crm_whatsapp_settle: every('crm_whatsapp_settle', 60, () => require('./runs').track('whatsapp_settle', async () => require('./whatsapp').settle())),
  // A failed look-back tries again hourly; it is one-off, so nothing else would.
  crm_gmail_bootstrap: () => require('./gmail').runAllGmailBootstraps()
    .catch(err => { scheduleBootstrap(3600, 'retry'); throw err; }),
};

function seed() {
  const { scheduleJob, hasPending } = require('../jobs');
  if (!hasPending('crm_tasks_sync')) scheduleJob('crm_tasks_sync', {}, now() + 45, 'seed');
  if (!hasPending('crm_gmail_capture')) scheduleJob('crm_gmail_capture', {}, now() + 60, 'seed');
  if (!hasPending('crm_outlook_capture')) scheduleJob('crm_outlook_capture', {}, now() + 90, 'seed');
  if (!hasPending('crm_push_notifications')) scheduleJob('crm_push_notifications', {}, now() + 125, 'seed');
  if (!hasPending('crm_contacts_sync')) scheduleJob('crm_contacts_sync', {}, now() + 115, 'seed');
  if (!hasPending('crm_agentmail_capture')) scheduleJob('crm_agentmail_capture', {}, now() + 100, 'seed');
  if (!hasPending('crm_wispr_capture')) scheduleJob('crm_wispr_capture', {}, now() + 95, 'seed');
  if (!hasPending('crm_boox_capture')) scheduleJob('crm_boox_capture', {}, now() + 110, 'seed');
  if (!hasPending('crm_atomise_tick')) scheduleJob('crm_atomise_tick', {}, now() + 120, 'seed');
  if (!hasPending('crm_self_chat')) scheduleJob('crm_self_chat', {}, now() + 85, 'seed');
  if (!hasPending('crm_imessage_settle')) scheduleJob('crm_imessage_settle', {}, now() + 80, 'seed');
  if (!hasPending('crm_whatsapp_settle')) scheduleJob('crm_whatsapp_settle', {}, now() + 75, 'seed');
  // The 07:30 list digest was retired on 24 Nov 2026; crm_digest_tick sends the one morning email.
  require('../db').hub().prepare("DELETE FROM system_jobs WHERE type = 'crm_morning_digest' AND status = 'pending'").run();
  if (!hasPending('crm_money_tick')) scheduleJob('crm_money_tick', {}, now() + 130, 'seed');
  if (!hasPending('crm_house_tick')) scheduleJob('crm_house_tick', {}, now() + 140, 'seed');
  if (!hasPending('crm_briefing_tick')) scheduleJob('crm_briefing_tick', {}, now() + 135, 'seed');
  if (!hasPending('crm_digest_tick')) scheduleJob('crm_digest_tick', {}, now() + 145, 'seed');
  if (!hasPending('crm_turn_tick')) scheduleJob('crm_turn_tick', {}, now() + 150, 'seed');
  if (!hasPending('crm_calendar_sync')) scheduleJob('crm_calendar_sync', {}, now() + 105, 'seed');
  const { setting, setSetting } = require('./db');
  if (!setting('starting_projects_done')) {
    require('./review').createProject('work', 'M365 Rollout');
    setSetting('starting_projects_done', String(now()));
  }
  require('./channels').seedOnce();
  require('./cleanup').removeNakaiReports();
  require('./promises').recheckOnce();
  scheduleBootstrap(300, 'seed');
}

// Runs once per mailbox: at first start, and again whenever a new one is connected.
function scheduleBootstrap(delay = 30, source = 'connect') {
  const { scheduleJob, hasPending } = require('../jobs');
  if (require('./gmail').bootstrapPending().length && !hasPending('crm_gmail_bootstrap')) {
    scheduleJob('crm_gmail_bootstrap', {}, now() + delay, source);
  }
}

module.exports = { handlers, seed, scheduleBootstrap };
