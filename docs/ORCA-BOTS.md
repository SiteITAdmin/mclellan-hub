# Orca Bots Integration

Two scoped Orca bots run on `dev-server` (`orca-serve.service`, headless `orca-ide serve` over Tailscale) using the Antigravity CLI (`agy`):

1. **`hub-ops`** — operational watchdog and dev buddy.
   - Polls `GET /api/crm/health` (pure telemetry: failed/stale jobs, heartbeats, queue depths, worker status, 7-day `/models` stats, and sanitized alerts with no job/project titles or email addresses).
   - Uses `/home/douglas/.local/share/orca-bots/hub-ops/check-health.sh --precheck` so scheduled checks stay silent and spend zero quota when the Hub is green.
   - `status` / `silent` reflect the Hub's own health only. Things waiting on Douglas (tasks that won't fit, WhatsApp chats to approve, transactions or receipts to check, imported contacts, task sync conflicts, a deliberately paused capture) come back under `triage` and never wake the watchdog. A check opts in by setting `triage: true` on its `views.health()` item.
   - `queues.sources.failedItems` (newest 10) gives each failed source's `id`, `space`, `kind`, `origin`, `attempts`, `ageSec`, a `reason` bucket (`quote_mismatch` / `reply_unusable` / `worker_error` / `unknown`) and the error with quoted text and addresses removed — never the title or body.
   - Reproduces code bugs in isolated worktrees (`HUB_DISABLE_JOBS=1 npm test`) and never touches production or runs `scripts/deploy.sh`.

2. **`hub-workbench`** — on-demand "first 80%" workbench for Hub Tasks and Jobs.
   - Triggered only when Douglas clicks **Hand to bot** on `/crm/:space/tasks/:id` or `/crm/:space/jobs/:id`.
   - Receives a space-isolated JSON packet (only that task/job, its `task_help`/`job_help`, and its cited same-space facts/sources — never Money, never cross-space, never raw `crm.db`).
   - Returns finished drafts/research packs via `POST /api/crm/agent-runs/:id/result` into `agent_runs` (disposable; never auto-ingested into `sources` or `atoms`).

## Environment variables

### VPS (`/app/.env`)
- `HUB_ORCA_TOKEN` — 32-byte shared bearer token authenticating `GET /api/crm/health` and `POST /api/crm/agent-runs/:id/result`.
- `HUB_ORCA_WORKBENCH_WEBHOOK_URL` — webhook URL copied from the `hub-workbench` bot's Connectors tab in Orca.
- `HUB_ORCA_WORKBENCH_WEBHOOK_SECRET` — optional HMAC-SHA256 signing secret matching the Orca webhook (`X-Hub-Signature-256`).

### `dev-server` (`~/.config/orca-hub.env`, mode `0600`)
- `HUB_URL=https://douglas.mclellan.scot`
- `HUB_ORCA_TOKEN=<same token as VPS>`

## One-time pairing & activation on `dev-server`

1. Sign `dev-server` into Orca Cloud (needed for webhooks & mobile relay):
   ```sh
   orca-ide auth login
   ```
2. Pair Orca Mobile or Mac Orca desktop over Tailscale:
   ```sh
   orca-ide pair --mobile --address 100.114.19.59
   orca-ide pair --address 100.114.19.59
   ```
3. In Orca (desktop or mobile), create the two bots on `dev-server` using **Antigravity (`agy`)** and paste the briefs from:
   - `/home/douglas/.local/share/orca-bots/hub-ops/SOUL.md`
   - `/home/douglas/.local/share/orca-bots/hub-workbench/SOUL.md`
4. Ask `hub-workbench` to add a **Webhook** connector, copy its URL (and signing secret) into VPS `/app/.env`, then deploy via `scripts/deploy.sh`.
5. Enable the scheduled watchdog once deployed:
   ```sh
   orca-ide automations edit <id> --enabled
   ```
