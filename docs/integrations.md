# Integrations

## Garmin

Garmin's official API is only for approved companies, so OpenRun uses [python-garminconnect](https://github.com/cyberjunky/python-garminconnect) (mobile SSO login with MFA, auto-refreshed tokens). Tested with a Forerunner 265; any watch that syncs with Garmin Connect and supports structured workouts should work.

- **In**: activities (with laps and detailed series for maps and charts), overnight HRV, sleep, resting HR, Body Battery, Training Readiness, LTHR, VO₂max, Garmin's race predictions and personal records.
- **Out**: structured workouts (steps with pace targets in m/s) uploaded and scheduled in the Garmin Connect calendar; the watch downloads them on its next sync. Only new or changed workouts are pushed. Easy-effort steps (easy, recovery and long-run pace, warm-ups and cool-downs) carry no target, so the watch doesn't beep on relaxed runs; their pace range goes in the step note as a guide. Intervals, tempo, race pace and fast finishes keep their pace alerts.
- **Connect**: *Settings › Garmin*, email and password (the password is not stored, only the session tokens). Each user connects their own account; tokens live in the data folder.
- **Cleanup**: After syncing activities, OpenRun removes the structured workouts it sent to the connected Garmin account, along with their Garmin calendar entries, once the linked workout is complete or the scheduled date is at least 7 calendar days in the past. For example, a workout scheduled for June 1 qualifies on June 8. Change this threshold under *Settings › Garmin › Keep scheduled workouts for (days)*; it takes effect on the next sync. Cleanup also runs when automatic sending is off. Recorded activities stay in both apps, and the OpenRun plan keeps its completion status and activity links.
- It is an unofficial API: Garmin can change it without notice. Logging in from a datacenter IP can trigger extra verification; logging in at home and copying the tokens to the server avoids it ([self-hosting.md](self-hosting.md#moving-from-your-computer-to-a-server)).

### Post-run effort and feeling

If your watch supports Garmin's [Self Evaluation](https://support.garmin.com/en-US/?faq=8nISJXqSZVAI3Td4IWRqsA), enable it for your running activity and answer on the watch after saving the run. When Garmin Connect receives the answers, OpenRun can show them in the activity opened from **Today** or **Activities**, including unplanned runs and runs without a map or charts. Effort (1–10) and feeling (Very Weak through Very Strong) are independent; a skipped answer stays unknown and OpenRun does not ask again. This import uses the Garmin connection, not uploaded activity files.

Daily and intraday sync read answers Garmin includes in its activity list. To fill missing answers, each sync also checks up to five running summaries within the last 21 calendar days, prioritizing newly imported runs and then the newest remaining runs. A run first checked on the day of the run or the next day can get one more automatic check after at least two hours; individual failures retry up to three total attempts, subject to Garmin's cooldown. For later edits or older runs, open **Map & charts › Refresh Garmin feedback**. Garmin can omit answers without indicating whether they were deleted, so omission never erases a saved answer.

The coach and weekly review use the recorded responses as context. Any expected effort range is a whole-run coaching estimate, separate from measured pace and morning readiness. A personal median uses at least five earlier rated runs of the same planned type within the six weeks before the reporting window. Reported feedback does not change training automatically.

Verified offline with the pinned `garminconnect==0.3.20` list and activity-summary methods, synthetic fixtures, and a [public Garmin summary example](https://github.com/cyberjunky/python-garminconnect/issues/64#issuecomment-1008103857) containing both fields. The watch-to-Garmin Connect round trip was not verified on a live device or account.

### Saved sessions and reconnect recovery

Only session tokens are persisted, never your Garmin password. Healthy saved sessions restore
without credentials or additional MFA after OpenRun restarts. The first user's session is
`/data/garmin/garmin_tokens.json` in Docker; additional users have separate
`/data/garmin/users/<id>/garmin_tokens.json` files. Directories are owner-only (`0700`) and
token files are `0600`. Treat token files like passwords; do not paste them into logs or issues.

In **Settings › Garmin**:

- **Disconnected** means there is no active connection or saved session. Connect normally.
- **Reconnect required** means Garmin rejected the saved session. Use **Reconnect with
  credentials** for a fresh login, then complete MFA if requested. The old saved session is
  retained until authentication and saving the replacement both succeed.
- **Temporarily unavailable** means restoration failed, not that your account is unpaired.
  Read the displayed reason. For network errors or throttling, wait and use **Retry saved
  session**. For unreadable or malformed files, check the data volume and permissions;
  reconnect if needed. Failed restoration never deletes the saved session.
- **Disconnect** deliberately removes only your saved session and cancels pending MFA. It
  also works when restoration fails. If removal fails, the error remains visible: correct
  directory permissions and retry. A saved session left on disk can still restore after restart.

A connection is only reported successful after its tokens have been saved. A save error means
the replacement was not activated: fix storage permissions/free space and reconnect. Existing
connections remain intact on failed reconnect. The indicator reports restoration state; it
does not continuously validate an already active Garmin session on every status check.

See [Docker storage troubleshooting](self-hosting.md#garmin-session-storage-troubleshooting).

### Coverage and retry

**Settings › Garmin › Sync coverage** shows the last successful retrieval by source, covered dates, measurement dates and any scheduled retry. Activity coverage, lap comparisons, each wellness source, optional feedback and workout delivery can succeed independently. A successful request does not make a measurement current. Overnight Garmin sleep is labeled by wake date when provided; otherwise OpenRun uses the provider's calendar date. Missing feedback does not delay pace analysis or morning readiness.

If activity coverage is missing, Today pauses missed-session checks until the affected days have been fetched and matched. Recovery catches up over the most recent seven days; use manual sync for older history. Retries back off and respect Garmin's throttling cooldown. A saved account that became unavailable still requires coverage; explicitly disconnecting switches to file-only behavior. After a pace or readiness change, the local plan remains updated during a delivery outage. OpenRun retries the latest workout version and checks the Garmin calendar before repeating an uncertain schedule request.

The reliability checks use provider fixtures, including partial wellness and interrupted workout scheduling. No live watch-to-Connect-to-OpenRun round trip was available for this release.

## Any other watch, app or Strava

- **Upload runs** in *Progress › Activities › Upload activity*: `.fit`, `.gpx`, `.tcx` (also `.gz`) from any device or app. FIT and TCX use the device's distance; GPX distance is computed from the track with light smoothing. Uploaded runs get a map, pace/HR/elevation charts and km splits, match the planned session of that day (or of the previous two days) and feed records, load and predictions.
- **Import history** in *Settings › Import history*: a full Strava export (Strava › Settings › My Account › *Download or Delete Your Account* › *Request Archive*), a full Garmin export, or many files at once. Best efforts (1K, mile, 5K, 10K, half, marathon) are computed from each track; runs already present are skipped. Detailed series are kept for the last 12 months.
- A direct Strava connection is not included: new Strava API applications are limited to a single athlete until Strava reviews them.

## Heart-rate straps (e.g. Amazfit Helio Strap)

Zepp has no public API; the strap broadcasts the standard Bluetooth heart-rate profile (0x180D) with RR intervals.

- **While running**: pair it with your watch as an external HR sensor; its heart rate ends up in the watch's activity.
- **Morning HRV**: *Settings › Connect strap › Measure HRV* (Web Bluetooth, Chrome/Edge). RMSSD is computed on the server.
- **History**: import the Zepp data export (.zip or CSV) in *Settings*.

## Weather

[Open-Meteo](https://open-meteo.com) (no key needed): hourly forecast at your usual training hour (shown with the next sessions), the race-day forecast in the race strategy, and terrain elevation for courses without altitude. Location comes from *Settings* or your latest run.

## Maps

[MapLibre GL JS](https://maplibre.org/) renders [OpenStreetMap](https://www.openstreetmap.org) data from [OpenFreeMap](https://openfreemap.org/) without an API key. Activity and race maps follow the app theme. OpenRun serves the [Positron and Dark styles and their shared sprites](../frontend/public/maps/) locally. The browser still fetches tile metadata, map tiles and font glyphs from OpenFreeMap on demand. The route is drawn locally.

To change providers, set `VITE_MAP_STYLE_LIGHT` and `VITE_MAP_STYLE_DARK` to MapLibre style JSON URLs before building the frontend. For a single style, set both to the same URL. Include attribution in the style's sources or TileJSON. See [vector map options](vector-maps.md) for hosting details.

## Race calendar

The coach and the Races page can search [Orycron Sport](https://www.orycronsport.com)'s calendar (races around Salamanca, Spain). It has no API: the public listing and event pages are read and cached for 12 h. Races can always be added by hand. Calendars for other regions are a welcome contribution: see `backend/app/integrations/orycron.py` for the shape a provider needs.

You can save upcoming races for a future season on the Races page. A race only changes your training schedule if its date falls within the active plan.
