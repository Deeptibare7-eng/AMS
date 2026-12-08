IT-AMS — Asset Management System 

> **Team members: start with [TEAM_SETUP.md](TEAM_SETUP.md)** (install, load the shared database, run with F5).

Node.js + PostgreSQL replication of the AMS platform.

Stack
- Backend: Node.js (Express 4), raw SQL via `pg`
- Database: PostgreSQL (`it_hams`)
- Views: EJS + Tailwind CSS (CDN) + Alpine.js + ApexCharts + Lucide icons
- Auth: Session-based (DB-backed store), bcrypt, TOTP 2FA, CSRF, login rate limiting
- API: REST v1 with SHA-256-hashed Bearer tokens, ability scoping, rate limiting

Setup

```bash
npm install
node bin/hams-cli.js migrate   # apply database/schema.sql
node bin/hams-cli.js seed      # roles, modules, permissions, settings, admin + demo assets
npm start                      # http://localhost:3000
```

Configuration lives in `.env` (DB credentials, port, session secret).

 CLI (`node bin/hams-cli.js <command>`)
| Command | Purpose |
|---|---|
| `migrate` | Apply database schema |
| `seed` | Seed reference + demo data |
| `archive:purge` | Purge expired soft-deleted records |
| `logs:cleanup` | Enforce log retention |
| `reports:run-schedules` | Run due report schedules |
| `backup:run-schedules` | Run due backup schedules (pg_dump) |
| `tokens:prune` | Delete expired API tokens |

Modules
Dashboard · Assets (CRUD, checkout/checkin, labels/QR, scanner, custom fields, bulk ops) ·
Procurement · Inventory (accessories, consumables, components, licenses) ·
Inventory Setup catalog (categories, models, manufacturers, suppliers, locations, sub-locations,
status labels, custom fields/fieldsets) · Stock Movements ledger (rollback, export) ·
Maintenance (repair lifecycle automation) · Alerts · Audit · Archive (retention purge) ·
Requests + approval auto-checkout · Employee Portal · Users/Departments/Roles/Permissions
(RBAC + location scopes) · Settings (branding, organization, security, identity, notifications,
monitoring, modules, backups, report schedules, automations, API tokens) · Reports/Exports ·
Import Center (validated CSV) · Data Transfer (column mapper) · Log Viewer · REST API v1.

AI (Settings → AI; in-house, no external AI service)

Every algorithm is the app's own JavaScript in `src/ai/`: no LLM, no ML library, no API key, no network
call and no separate service to run. AI only recommends; a person approves every change (AI Approvals).

```bash
npm run migrate      # ai.sql, ai_m2.sql, ai_m7.sql, ai_m8.sql: new ai_* tables, the 'ai' module (off), ai.* permissions
```

Then Settings → **AI**: the master switch (also on Settings → Feature Modules) and one switch per capability,
all off by default: feature snapshots & history, data health, intake suggestions, smart search, refresh risk,
unusual assets, cost forecast & refresh plan (Refresh Planning), licence compliance, questions in plain
language (the Ask box on Hardware and in Ctrl+K) and agents working together (AI Runs). The same page shows
the AI jobs, models (retrain, roll back, pin), drift and feedback. `node bin/hams-cli.js ai:eval` measures the
AI on the current database (read-only). Details: [docs/ai/RUNBOOK.md](docs/ai/RUNBOOK.md),
[docs/ai/ARCHITECTURE.md](docs/ai/ARCHITECTURE.md), [docs/ai/MODELS.md](docs/ai/MODELS.md).

The earlier AI Insights page (the Python `ai-service/`) has been removed. `npm run migrate` keeps its tables'
rows on databases that have them, renamed `legacy_ai_insights_predictions`, `legacy_ai_insights_model_runs`
and `legacy_ai_insights_documents` (nothing reads them; drop them when no longer needed).

New joiner approval, employee exit and asset lifecycle

* **Workflow** — joiners are imported (New Joinees) → the agent recommends a laptop (+ headphones) from the
  joiner's site stock → the Location SPOC (or IT) reviews, may change *any* detail (name, email,
  designation, employment status, joining date, office, laptop, headphones, notes) → **Approve & allocate**
  checks the laptop out, activates the account and emails the joiner. The approved details are stored as
  the final record (`new_joinees.approved_snapshot`); every change is in `new_joinee_history`.
* **Latest approved wins** — each joinee has a `version`; saves and approvals carry the version the reviewer
  opened, so a stale screen, a second tab or a double click is refused (409) instead of overwriting newer
  details. The agent never re-drafts a reviewer's choice, and re-importing the joinee sheet doesn't
  overwrite details a reviewer corrected.
* **SPOC notifications** — a bell in the header lists joiners awaiting approval (SPOCs: their own sites
  only; IT: all). The review window opens from the bell, the Location Workspace or New Joinees, and can be
  maximised. After sign-in a SPOC gets a one-time pop-up (and an in-app notification, once a day) for
  joiners starting within 14 days.
* **Employee exit** — Enterprise Directory → user → *Employee exit*: every device, accessory and licence is
  returned; devices go to **Pending Preparation** and the employee is archived (no sign-in).
* **Preparation** — sidebar → *Preparation Queue* (or *Mark prepared* on the device): confirm wipe + re-image
  → back In Stock, or send for repair. A returned device can't be allocated until it is prepared.
* **Asset Lifecycle** — the device page lists every allocation, return, exit, preparation, repair, stock
  movement and audit entry in order. Re-allocation adds a new assignment row; nothing earlier is changed.
  `asset_lifecycle_events` is append-only (a database trigger rejects updates and deletes).
* Run `npm run migrate` once to apply `database/joinee_lifecycle.sql`.

Asset Planning (sidebar → Asset Planning, `/planning`)

Turns the staffing team's projected joiners (month × location, optional designation) into a month-wise
asset demand forecast and compares it with live, issuable stock from the Hardware register (the imported
Asset Data Excel). Runs inside the Node app (`src/services/assetPlanningService.js`) — the AI service is
not required.

* **Forecast input** — type it in, or upload the e-mailed table (`Joining in | Mumbai | Pune | …`) or a
  long sheet (`Month, Location, Designation, Joiners`) as .xlsx/.csv. Stored in `staffing_forecasts`.
* **Prediction** — joiners × assets-per-joiner, learned per city from who holds what in the register
  (organisation-wide rate when a city has few holders), or a fixed rule per asset type.
* **Availability** — same stock-site and fitness rules as the New Joinee allocation agent
  (Machine Name stock code; not reserved, faulty or old / low spec).
* **Recommendations** — shortages, transfers from surplus cities, purchase quantities with order-by dates,
  cost savings (register median purchase price), over/understock risks — each with its reasoning and every
  figure tagged *Actual*, *Forecast input*, *Predicted* or *Assumption*. Export: `/planning/export` (.xlsx).
* **Assumptions** (city → stock sites, safety stock, lead time, overstock threshold, unit costs …) are
  editable on the page and saved in settings (`asset_planning.config`).
* Recommendations only: nothing purchases, moves, edits or deletes assets. Viewing needs `assets.view`;
  changing the forecast or assumptions needs `assets.checkout`. Run `npm run migrate` once to add the table.

REST API v1
```
GET  /api/v1/assets           Authorization: Bearer hams_<token>
GET  /api/v1/assets/:id
POST /api/v1/assets
POST /api/v1/assets/:id/update
POST /api/v1/assets/:id/delete
```
Create tokens under Settings → API Tokens (super admin only).

 Asset Health Check Agent (heartbeat)

Monitors registered assets for reachability (ICMP ping, TCP port, or HTTP health
endpoint), keeps a current-status table plus full heartbeat history, and raises
alert records on UP→DOWN / DOWN→UP transitions.

Configure monitored assets — one row per asset in `asset_monitors`
(FK to `assets`). Via API:
```
POST /api/v1/asset-monitors/:assetId     Authorization: Bearer hams_<token>
     hostname=..., ip_address=..., check_method=icmp|tcp|http,
     port=<for tcp>, health_url=<for http>, monitoring_enabled=true
```
or via service call: `heartbeatService.upsertMonitor(assetId, {...})`. Only rows
with `monitoring_enabled = TRUE` are checked. `ip_address` wins over `hostname`
when both are set.

Run the agent
```bash
npm run heartbeat           continuous, on the configured interval
npm run heartbeat:once      single cycle, then exit (cron-friendly)
HEARTBEAT_ENABLED=1 npm start    or run it inside the web process
```

Check interval — every `HEARTBEAT_INTERVAL` seconds (default 60) the agent
loads all enabled monitors and checks them concurrently (`HEARTBEAT_CONCURRENCY`
workers, default 10; per-check timeout `HEARTBEAT_TIMEOUT_MS`, default 3000).
If a cycle is still running when the next tick fires, the tick is skipped —
cycles never stack. A failing host never crashes the agent: each check is
isolated, and unexpected errors are logged (`storage/logs/hams.log`) and recorded
as DOWN.

View current health status
```
GET /api/v1/health-status                       all assets (status, latency, error, context)
GET /api/v1/health-status/:assetId              one asset
GET /api/v1/health-status/:assetId/heartbeats   history (?limit=, default 100)
GET /api/v1/heartbeat-alerts                    unresolved alerts
POST /api/v1/heartbeat-alerts/:id/resolve       mark an alert resolved
```

**How alerts are generated** — after every check the new status is compared with
the previous one in `asset_health_status`. `UP→DOWN` inserts a `down` alert;
`DOWN→UP` inserts a `recovered` alert and auto-resolves the open `down` alert.
Unchanged status never creates a duplicate, and the very first check of an asset
(UNKNOWN→…) sets state without alerting.

Tests: `npm test` (node:test — checkers, state transitions, agent resilience).

Endpoint Agents (real-time, agent-reported)

For machines you can't reach with an active probe (laptops off-network, NAT'd
endpoints), install a lightweight agent that pushes its state to the server:
it reports full system details on first run (enrollment), then a
heartbeat every 15 minutes. Agent-reported assets appear on the Health
Monitor exactly like probed ones (`check_method = 'agent'`).

Manage & download — Administration → Endpoint Agents(`/agents`, admin only):
- Roster of enrolled machines with live status (online / stale / offline),
  OS, logged-in user, IP, serial, and linked asset.
- Download for Windows(`hams-agent.ps1`) and macOS (`hams-agent.sh`).
  The server URL and enrollment key are baked into the downloaded file.
- Rotate the enrollment key (existing agents keep their tokens).

Install (Windows) — PowerShell as Administrator:
```powershell
powershell -ExecutionPolicy Bypass -File .\hams-agent.ps1 -Install
```
Registers a Scheduled Task that runs every 15 minutes. `-Uninstall` removes it.

Install (macOS) — Terminal:
```bash
chmod +x hams-agent.sh && ./hams-agent.sh install
```
Installs a launchd agent (`StartInterval` 900s). `uninstall` removes it.

How enrollment maps to assets — the machine's serial number is matched to an
existing asset; if none matches, a new asset is auto-created. On first run the
agent gets a unique bearer token (stored locally) and is linked to that asset.

Agent API (called by the installed agent, header-authenticated — not the session):
```
POST /api/v1/agent/enroll      X-Enrollment-Key: <key>    -> { token, asset_id }
POST /api/v1/agent/heartbeat    X-Agent-Token: <token>     -> records a beat
```
An agent is online if it beat within 20 min, stale up to 45 min,
offline beyond that (15-min cadence tolerates one missed beat).
