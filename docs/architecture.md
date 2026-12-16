# Architecture

One Python process serves the API and the built web app. A background thread runs the daily routine. Data is in SQLite (or any SQLAlchemy database).

```
browser / PWA ──HTTP──► FastAPI (backend/app/main.py) ──► services.py
MCP client ──Streamable HTTP──► FastAPI /api/mcp ──► mcp_http.py ──► ai/coach.py
MCP client ──stdio──► mcp_server.py ──► ai/coach.py (local DB) or FastAPI /api/tools/v1/* (HTTPS)
ai/coach.py ──► services.py ──► training/ (pure rules), integrations/ (Garmin, files, weather…)
scheduler.py (thread): daily routine, intraday sync, backups ──► services.py
```

## Backend (`backend/app/`)

| Module | Role |
|---|---|
| `main.py` | FastAPI app: auth middleware, all `/api/*` endpoints, serves `frontend/dist` |
| `services.py` | Use cases: plans, workouts, sync, readiness, replanning, races, reviews, notifications. Endpoints, the scheduler and the coach tools all go through it |
| `training/` | Pure, unit-tested training rules: `vdot.py` (Daniels), `plan.py` (plan generator), `workouts.py` (session library), `load.py` (TRIMP, CTL/ATL, readiness), `adapt.py` (readiness adjustments), `replan.py` (missed sessions, breaks), `analysis.py` (post-run analysis, pace insights), `heat.py`, `race_plan.py` (race strategy), `records.py` (PRs, predictions), `strength.py` |
| `integrations/` | `garmin.py` (python-garminconnect, one session per user), `history_import.py` (FIT/GPX/TCX/Strava), `zepp.py`, `orycron.py` (race calendar) |
| `ai/coach.py` | System prompt, tool definitions and the tool loop for Anthropic and OpenAI-compatible providers; `run_tool()` is shared with the MCP server |
| `ai/measurements.py`, `ai/tool_inputs.py`, `ai/tool_results.py` | Account-scoped model vocabulary, validated input mapping and allowlisted projections shared by chat, MCP and background coaching |
| `mcp_server.py` | MCP stdio server: same tools, run against the local database or a compatible remote server's `/api/tools/v1/*` |
| `mcp_http.py` | Stateless Streamable HTTP adapter for `/api/mcp`; FastAPI authenticates each request with a personal bearer token and tools run with a fresh session scoped to that account |
| `db.py` | SQLModel tables and lightweight migrations (new nullable columns are added on start) |
| `tenancy.py` | Per-user data isolation (below) |
| `auth.py` | Passwords (scrypt), signed sessions, personal API tokens, rate limiting |
| `scheduler.py` | Per-user daily routine, intraday sync, daily backup, health state |
| `push.py` | Web Push (VAPID) |
| `i18n.py`, `locales/` | Server-side translations: `_()` picks the current user's language ([CONTRIBUTING.md](../CONTRIBUTING.md#translations)) |

### Multi-user

Every data table carries `user_id`. The current user lives in a context variable set by the auth middleware (web requests) or `as_user()` (scheduler, background jobs, MCP). Two SQLAlchemy hooks do the rest: SELECTs on tenant tables get `WHERE user_id = <current>` added, and new rows get the current `user_id` on flush. Without a current user, touching a tenant table raises, so data never leaks across accounts by accident. Code that really needs every user's rows passes `execution_options(all_users=True)`.

### Daily routine

At each user's local sync time (06:30 by default): Garmin sync → post-run analysis → missed sessions → pace insights → weekly review (Mondays) → readiness adjustment → push changed workouts for the next 7 days → at most one morning notification. The routine uses an optional IANA timezone; unset means server local time. A skipped clock hour runs on the first scheduler pass after the target time, and completion is persisted across a repeated hour or restart. The API publishes the training day and its next rollover for the web app. Recorded runs keep their original local dates; elapsed limits (including the 48-hour match review hold) use UTC instants. Backups use the server clock.

Training decisions report `applied`, `proposed`, `deferred`, or `no_action`, with a reason code, the relevant dates, and a retry time when known. The scheduler records completion independently from decisions waiting for evidence. Activity coverage advances after import and matching. An empty day from a complete retrieval is covered; provider failure or a disconnected saved connection is not. File-only athletes do not need Garmin coverage. Intraday sync (9:00–22:00 local) and bounded retries reconcile coverage and recheck only affected actions.

### Pace and readiness evidence

Pace recalibration uses at most the latest three eligible quality runs in 21 days. At least two distinct supporting runs must have been performed against the current prescription since the last effective change. The seven-day cooldown, half-point VDOT step and goal-race guard remain. A revision records the effective UTC instant, evidence IDs and affected prescriptions. Applying a proposal checks its revision and evidence under the athlete's write lock. Undo is another revision and keeps the evidence consumed; it refuses to overwrite conflicting edits. Watch delivery runs after the local commit.

Readiness reports a score separately from confidence and includes observation dates, source and baseline coverage. The current day and previous day can contribute usable readings; only current readings are described as current, and only today's check-in can contribute. High confidence needs two independent current physiological signals with their required baselines and current load; moderate needs two usable inputs with at least one current observation or today's check-in. Related metrics count once. Limited confidence leaves automatic adjustments for review; normal reductions need moderate confidence, and major substitutions need high confidence. Explicit illness guidance is independent of sensor coverage. Manual adjustments and restoration remain available.

### Matching recorded runs to workouts

Garmin sync and file import ingest their batches before choosing links. OpenRun looks at the recording's local day and the two previous days, including standalone workouts. It compares the current prescription (including warm-up, recovery and cooldown) with recorded distance, duration and, when available, compatible indexed repeat laps. A distance workout favors distance; a timed workout favors duration. Missing values and target pace are not treated as failures. No verified executed-workout identifier is available in the Garmin payloads used here; Garmin activity IDs are never interpreted as workout IDs.

The thresholds in `training/matching.py` are heuristics, not probabilities. Within 12% of the prescribed total is strong evidence; within 35% can warrant review. Each late day subtracts 0.06 from the ranking score and late automatic links also require matching repeat structure. A lead of at least 0.12 is required over alternatives on both sides. Ties and other plausible alternatives get review; substantial mismatches and date alone leave the run unplanned. A credible review temporarily holds missed-workout advice for up to 48 hours from the first suggestion. Syncing again does not extend that time.

Open **Workout link** in the activity sheet (Activities or Today) or in a running workout's detail on Plan. Compare the planned and recorded totals, then link, change or unlink the run. You can look up a workout by date from an activity, or look up an unlinked run by date from Plan. Manual linking works within 14 days and requires confirmation for skipped workouts. Corrections preview the status the old workout will return to, keep the recording and recompute its comparison when saved laps exist. Deleting a linked workout also keeps the recording and its laps, and clears the obsolete comparison. **Keep unplanned** turns off suggestions for that recording until re-enabled. Each workout can have one recording, and each recording can link to one workout. A better recording never silently replaces an existing link. Upgrades keep existing links and do not rematch past history in bulk.

On eight labeled synthetic batches (`backend/tests/test_matching.py`), the old first-match rule produced 1 correct automatic link, 7 incorrect links, 2 missed valid links and no reviews. The new rules produce 3 correct automatic links, no incorrect or missed valid links, and 3 batches for review (37.5%). The test checks every permutation of each input batch.

### The coach never computes paces

The model chooses what to do; the server computes paces from the athlete's VDOT and checks the plan rules. Model-facing distances and pace labels use the account's configured vocabulary. The measurement adapter maps writes to canonical service values after validating the account revision. Each turn freezes that revision; provider history and background prose caches are partitioned by it, while visible chat history remains available. The web API, stored prescriptions and Garmin execution continue to use canonical values.

## Frontend (`frontend/src/`)

React + TypeScript + Vite, no UI framework. `pages/` are the six tabs (Today, Plan, Races, Progress, Coach, Settings); `components/` the shared pieces; `api.ts` the typed API client; `i18n.ts` + `locales/` the translations (`t()`); `index.css` the design tokens (light and dark). Charts use Recharts, maps Leaflet. The service worker (`public/sw.js`) only handles push notifications.

## Tests

`backend/tests/` covers the training rules, imports, the plan and readiness adaptations, multi-user isolation, auth, the coach tool loop and the MCP endpoints. The automation fixture runs four weeks of frozen time with a fake Garmin provider, including outage recovery, link correction, restoration, the fall clock change and a goal race. Run `pytest` in `backend/`; CI runs Ruff and the frontend lint, translation checks, Garmin auth and unit regression scripts, and build.

A read-only replay with two qualifying runs and no fresh evidence produced three proposals under the old rule and one under the new rule. A low sleep score from three days earlier triggered a “poor sleep last night” warning under the old rule; the new rule returned unknown readiness and no sleep warning.
