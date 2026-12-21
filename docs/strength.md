# Strength evidence — 18 December 2026

## Calendar

`test_calendar` exercises shared template edits, local targets, overlapping plans, rolling shifts, end bounds and paused restoration. `test_migration` replays migration on mixed dates. The athlete workspace materializes a rolling 180-day horizon on access. Original rows remain recoverable; unidentified legacy exercise text stays local without a mapping. The generator regression now asserts legacy preferences never insert strength. TypeScript build passed for calendar and authoring. Mobile interaction is not yet device-tested.

## Execution

`test_execution` exercises scheduled and ad hoc starts, three repeat bases, early finish, explicit zero, and replay of confirmed sets. `test_warmup_and_repeat_edits` covers editing generated steps and repeat prescriptions. Adaptive warm-ups mark only the first generated set optional on a repeated movement pattern; explicit sets remain intact.

Mobile Chromium (390 × 844, isolated FastAPI router and SQLite tenant): started empty, created Squat, confirmed a 10-rep set offline and saw one pending set. Reconnecting saved exactly one set, retained after reload. Finished and verified the History result without horizontal overflow. Physical wake lock and vibration remain unverified.

## Progression and records

Nine workspace tests and TypeScript passed. `test_progression_replay` covers two successes, adaptation, review at three and deload at five, approval resets and corrections. `test_effort_and_strategies` covers strategies, weaker side, inverse assistance, ceilings and effort holds. Implementation decisions: flag two repeated effort holds; show Epley estimates only on combined total-load sets of 2–10 reps (one rep is the observed load); omit tonnage where independent sled base allocation is unknown. Seven-day snooze is scoped to unchanged evidence. Compare only within the displayed equipment and load basis. Mobile charts and wearable results still require hands-on review.

## Running, goals and coaching

`test_race_precedence` checks Accept, Customize, Skip, Keep Original and unanswered prompts, scoped reductions, race priority and re-evaluation against changed running work. `test_coach_strength_approval` checks stale units, changed payloads, preview without a write, approval and unknown loads through the shared coach/MCP dispatcher. `test_ai_measurements` exercises the tool measurement contracts. Date-only guidance uses a conservative inclusive two-day window for goal races; muscle overlap uses the previous and current local dates. These are coaching heuristics, not schedule mutations. No live model or external MCP client was used.

## Compatibility matrix · Forerunner 970 (firmware unknown)

Use **Settings → Devices & HRV → Garmin strength test** (`#settings/strength-test`) with a connected account. Send schedules a uniquely named bodyweight workout for today and checks Connect’s saved steps and calendar. Sync the watch, complete and save the named workout, sync the watch again, then select **Sync and verify**. The test checks the linked activity’s two air squat sets (3 and 5 reps) and does not enable production delivery. Delete from Garmin first, then OpenRun. Only a recording linked by workout ID is eligible for cleanup; an unlinked recording must be checked in Garmin Connect.

|Probe|Library evidence|Connect acceptance|Watch|Returned activity|
|---|---|---|---|---|
|Catalogue|Pinned garminconnect.exercises documents upload/readback on 2026-11-25. Use its 1,830 category/variant pairs, not numeric FIT IDs. Exclude 38 category-only rows.|Library evidence only|Unverified|Unverified|
|Steps and scheduling|garminconnect exposes upload_strength_workout, sport 5, segments, create_strength_set and calendar scheduling. No validated representation yet.|Unverified|Unverified|Unverified|
|Sets, units and correlation|Garmin.get_activity_exercise_sets exists. No captured unit, alias, revision or effort evidence.|Unverified|Unverified|Unverified|
|Unmapped, asymmetric, assisted, per-hand, range, timed, AMRAP, 8+, warm-up, grouped and combined work|No verified fallback; exclude from delivery.|Unverified|Unverified|Unverified|

Local library checks: `tests/test_strength_workspace.py` covers same-mapping independent defaults, account isolation, unknown vs zero, equipment precedence, increments, per-hand and shared sled totals. Machine specificity is explicit; a missing gym has its own context.

Phase 4: **implementation complete, device verification pending**. `test_watch` validates the library payload, exclusion, schedule replay, move cleanup and ambiguous timeout with a simulated adapter. `test_watch_revision_and_unmatched_sets` checks sent revisions and uncertain matches. `test_import` checks explicit unit conversion, observations, manual conflict resolution and repeated review. No firmware, account or watch observation. Production strength delivery and automatic import are gated. Manual backfill is review-only; unknown wire units have no numeric projection. Verify observed fields, step/revision correlation, fallback notes, account changes and every §6.3 probe before enabling.
