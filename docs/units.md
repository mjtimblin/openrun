# Metric and imperial units

Settings → Appearance → Units controls presentation independently of language. New accounts and legacy settings default to metric. The preference is per-user Meta JSON; no measurement-schema migration or Garmin account change is required.

## Canonical contract

API/persisted measurements remain meters/kilometers, kilograms, seconds and seconds per kilometer. Garmin executable distances remain meters, timed bouts seconds and pace targets m/s. Numeric pace values accompany legacy formatted prediction/record strings. Frontend inputs convert at submission; untouched rounded plan/weight displays retain their original canonical values.

New plans persist `prescription_policy` in request, summary and workouts. `metric-v1` is the legacy baseline; `imperial-v1` selects native distances before recovery/dose and budget calculations. Switching units does **not** regenerate plans or rewrite completed workouts, activities or official race distances. Alternatives, extra sessions and readiness/illness/break adjustments use the stored plan/workout policy, not the current preference. Explicit custom distances are exact and never snapped. Legacy/custom prose without structured metadata is preserved verbatim.

## Imperial-v1 catalog

The user approved 100 m → **0.06 mi (96.56064 m)**, 200 m → **0.125 mi (201.168 m)**, 400 m → 0.25 mi, 800 m → 0.5 mi, and 1600 m → 1 mi.

The following are **delegated implementation decisions**, not previously user-approved catalog values:

- 300/600/1000/1200 m equivalents: 0.1875/0.375/0.625/0.75 mi.
- Other longer repetitions: floor to quarter miles. The fallback minimum for a repetition is 0.0625 mi. Equal-distance recoveries use exactly the selected repetition distance.
- Easy/long/progression blocks and warmups/cooldowns: floor to quarter-mile increments (e.g. nominal 2 km warmup → 1 mi; 2.5 km → 1.5 mi; 1.5 km cooldown → 0.75 mi).
- Short distributed blocks and padding: floor to sixteenth-mile increments. No upward minimum is imposed on an exhausted session/weekly budget.
- Timed work/recovery durations and ratios are not converted. Safety fitting reduces complete repetitions, uniformly for multi-set sessions, or simplifies the session if a complete variant cannot fit (long runs retain their long-run role).

Actual recursive totals—not rounded labels—are revalidated against weekly volume, rolling single-session spike limits, intensity budgets and long-run duration/distance ceilings. Non-recovery progression is capped against the previous actual loading week. Race week retains its exact official race exception. Weekly fitting reserves the long-run slot and positive quarter-mile blocks for the other runs, reducing non-long sessions first. If an exceptionally low weekly ceiling cannot support the requested frequency, exhausted slots are omitted rather than saved or uploaded as zero-distance workouts. Serialization preserves canonical totals without one-decimal truncation.

## Presentation and segmentation

Shared frontend helpers render mi, ft, lb, min/mi and mph; small running-dynamics lengths use inches. Scientific nutritional recommendations (e.g. g carbohydrate/kg/day), temperatures, VDOT and official kilometer course landmarks retain their original meanings. Generated measurement titles and race-export descriptions carry canonical template metadata. Arbitrary custom/legacy prose is never parsed to replace units.

Activity `splits` and race `kms` remain kilometer-compatible fields. Additive `segments` use true 1609.344 m boundaries for imperial and 1000 m for metric. Sparse samples/profile pieces are interpolated and partitioned with partial final segments; total distance/time are conserved. Race landmarks retain their original meter coordinates even when they fall inside a mile segment. Uploaded geometry and official races are not snapped.

Frontend account loading resets presentation state and gates unit-sensitive content until preferences arrive. Backend training policies are explicit arguments, not process-global preferences. HTTP, scheduler and MCP tool execution use the existing tenant contexts.

## Garmin export and acceptance gap

`GARMIN_FORMAT = 5`. Imperial distance leaves recursively include:

```json
{"endConditionValue": 201.168, "preferredEndConditionUnit": {"unitKey": "mile", "factor": 160934.4}}
```

The factor is Garmin's metadata factor, **not meters per mile**. No invented `preferredTargetUnit`, pace-display `targetValueUnit`, swimming-yard semantics or account-settings changes are used. Easy guidance and structured titles/descriptions use the current preference within existing length limits. Export hashes include format version, units and structured presentation fields so future workouts resynchronize. Completed/past workouts are excluded from replacement.

The pinned `garminconnect==0.3.20` is unchanged: upload forwards the generated JSON; no library upgrade is needed for these extra fields.

**Verified locally:** 202 backend tests (including 42 unit-policy regressions), Ruff, recursive payload comparisons, metric execution invariance, resynchronization/history guards, genuine mile segmentation, precision round-trips, tenant isolation, frontend conversion, auth-error/retry and unit-display regression tests, TypeScript/Vite build, ESLint and localization checks. ESLint retains five pre-existing Fast Refresh warnings; Vite reports its large-chunk advisory.

**Not verified:** live Garmin Connect acceptance/editor preservation or physical watch rendering. No account/device access was available. Metadata is based on external running integrations, not a universal Garmin guarantee. Pace display may still follow the account/device unit settings; OpenRun never changes those automatically.

Live acceptance procedure:
1. In Connect, create equivalent kilometer/mile workouts and compare `get_workout_by_id()` responses.
2. Upload an OpenRun workout containing 0.06/0.125/0.25 mi nested repeats; read back and inspect executable meters, preferred units and pace m/s.
3. Reopen/save in the Connect editor; read back again to distinguish editor preservation from upload acceptance. Optionally compare `download_workout()` FIT output.
4. Sync a physical watch and inspect distance and pace presentation; record device/account settings and model/firmware separately.

Run backend `python -m pytest`, frontend `npm run test:units`, `npm run test:garmin-auth`, `npm run build`, `npm run lint`, and `npm run i18n:check` with the project's development dependencies installed.

Imperial duration labels use `h`, `min`, and `s` in step rows, summaries, profile legends/tooltips, and generated workout text (including Garmin exports). Metric prime notation and conventional colon-delimited pace/race clocks are unchanged. Custom prose is not rewritten. Export format 4 resynchronizes future workouts with the updated notation.

Weather temperature and dew point use °F in imperial mode and °C in metric mode, on both Today and race strategy. API weather values and heat calculations remain Celsius; the explicitly labeled temperature-plus-dew-point heat index remains Fahrenheit.

### Distance display precision

App-owned distance labels (including generated workout titles, summaries, steps, chart axes and tooltips) use at most two decimal places and omit trailing zeros. For example, an exact 0.125-mile prescription is shown as 0.13 mi. This rounding is presentation-only: native prescriptions, stored measurements, race distances, chart geometry, and Garmin executable distances retain their full precision. Hydrated plan fields and race presets show rounded values but submit the original canonical distance unless edited; explicitly typed distances are not rounded.

Pace ranges are presented fastest first (lower seconds per distance), across workout details, zone tables, lap targets, profile tooltips, coach/MCP instructions and Garmin guide notes and native pace targets. Canonical named `pace_slow`/`pace_fast` fields are unchanged. Garmin `pace.zone` targets send the faster bound as `targetValueOne` (higher m/s) and the slower bound as `targetValueTwo`; heart-rate ranges remain low-to-high. Export format 5 makes future workouts eligible for resynchronization with this corrected order. Existing saved AI prose is not rewritten.

Garmin pace-bound ordering is corroborated by live checks reported in [garmin-mcp #58](https://github.com/tamcore/garmin-mcp/pull/58) and [waypoint #109](https://github.com/gordcurrie/waypoint/pull/109). Local tests cover both measurement preferences, nested repeat targets, the reported 7:11–7:21 /mi range, unchanged HR order, and unchanged canonical workout data. These are not a substitute for an OpenRun live upload/device check.

## AI coach and MCP measurement contract

Every tool result carries a `units` legend and `contract_revision` for the requesting account. Distance quantities use one scale throughout, including short workout steps: km in metric accounts and mi in imperial accounts. Use exact numeric distances when editing (e.g. `0.125` mi); pace strings are labelled and ranges run fastest first. Durations are seconds. Elevation, weight, speed and weather follow the account's legend. Language is independent of units.

Read `get_athlete_profile` before measurement writes. Send the current revision with the new neutral fields; if the revision is stale, read the profile again and reconfirm the values. Exact race events and numbered calendar courses have separate references. See [MCP tools and upgrade instructions](mcp.md#measurement-contract).

`get_activity` uses the internal ID from `get_recent_activities`. The result supplies configured `distance`, `pace` and `target_pace` on the applicable objects. Missing measurements remain null, and zero-distance recorded laps remain present. Cached data is projected on each request; scoring and whole-activity aggregates are independent of presentation and pagination. Imported prose containing unverifiable measurements may be withheld from model context. The stored text remains available in the web app.
