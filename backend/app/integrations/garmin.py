"""Garmin Connect integration via python-garminconnect (unofficial API, mobile SSO tokens).

Garmin's official Health/Training APIs are only for approved business partners, so personal
projects use the same endpoints as the Connect app. Tokens are stored locally
(~/.openrun/garmin) and auto-refresh; credentials are never stored.
"""

from __future__ import annotations

import datetime as dt
import logging
import os
from contextlib import nullcontext
from pathlib import Path
from threading import RLock
from typing import Any

from ..i18n import _
from ..training.workouts import present_workout
from ..units import pace

log = logging.getLogger(__name__)

TOKEN_DIR = Path(os.getenv("OPENRUN_GARMIN_TOKENS", Path.home() / ".openrun" / "garmin"))

STEP_TYPES = {"warmup": (1, "warmup"), "cooldown": (2, "cooldown"), "run": (3, "interval"),
              "recovery": (4, "recovery"), "rest": (5, "rest"), "repeat": (6, "repeat")}
END_CONDITIONS = {"open": (1, "lap.button"), "time": (2, "time"), "distance": (3, "distance")}
# Easy-effort steps go to the watch without a pace target, so it doesn't beep every time you drift
# out of a narrow band on a relaxed run: easy pace is a ceiling, not a target to hit (Seiler 2010).
# The range stays in the step's note as a guide. Bump GARMIN_FORMAT when the conversion changes so
# workouts already on the watch are sent again.
NO_ALERT_ZONES = {"recovery", "easy", "long"}
GARMIN_FORMAT = 5


# ---------------------------------------------------------------- workout conversion


def _speed(pace_s_per_km: float) -> float:
    return round(1000.0 / pace_s_per_km, 4)


def _step_to_garmin(step: dict, order: list[int], child_id: int | None, unit_system: str = "metric") -> dict:
    order[0] += 1
    sid, skey = STEP_TYPES[step["kind"]]
    if step["kind"] == "repeat":
        order_here = order[0]
        group_id = order_here
        children = [_step_to_garmin(s, order, group_id, unit_system) for s in step["steps"]]
        return {
            "type": "RepeatGroupDTO", "stepOrder": order_here, "childStepId": child_id,
            "stepType": {"stepTypeId": sid, "stepTypeKey": skey, "displayOrder": sid},
            "numberOfIterations": int(step["repeat"]), "smartRepeat": False,
            "endCondition": {"conditionTypeId": 7, "conditionTypeKey": "iterations", "displayOrder": 7, "displayable": False},
            "endConditionValue": float(step["repeat"]), "workoutSteps": children,
        }
    cid, ckey = END_CONDITIONS[step.get("duration_type", "open")]
    out: dict[str, Any] = {
        "type": "ExecutableStepDTO", "stepOrder": order[0], "childStepId": child_id,
        "stepType": {"stepTypeId": sid, "stepTypeKey": skey, "displayOrder": sid},
        "endCondition": {"conditionTypeId": cid, "conditionTypeKey": ckey, "displayOrder": cid, "displayable": True},
        "endConditionValue": float(step.get("duration_value") or 0) if cid != 1 else None,
        "description": (step.get("note") or "")[:500] or None,
    }
    if cid == 3 and unit_system == "imperial":
        out["preferredEndConditionUnit"] = {"unitKey": "mile", "factor": 160934.4}
    easy = step.get("zone") in NO_ALERT_ZONES
    if easy and step.get("pace_slow") and step.get("pace_fast"):
        guide = _("garmin.guidePace", fast=pace(step["pace_fast"], unit_system), slow=pace(step["pace_slow"], unit_system))
        out["description"] = " · ".join(x for x in (out["description"], guide) if x)[:500]
    if step.get("pace_slow") and step.get("pace_fast") and not easy:
        # Garmin displays pace.zone bounds in wire order: faster pace (higher m/s) first.
        # Unlike pace.zone, HR bounds below still use low-to-high numeric order.
        out["targetType"] = {"workoutTargetTypeId": 6, "workoutTargetTypeKey": "pace.zone", "displayOrder": 6}
        out["targetValueOne"] = _speed(step["pace_fast"])
        out["targetValueTwo"] = _speed(step["pace_slow"])
    elif step.get("hr_low") and step.get("hr_high") and not easy:
        out["targetType"] = {"workoutTargetTypeId": 4, "workoutTargetTypeKey": "heart.rate.zone", "displayOrder": 4}
        out["targetValueOne"] = float(step["hr_low"])
        out["targetValueTwo"] = float(step["hr_high"])
    else:
        out["targetType"] = {"workoutTargetTypeId": 1, "workoutTargetTypeKey": "no.target", "displayOrder": 1}
    return out


def workout_to_garmin(workout: dict) -> dict:
    sport = {"sportTypeId": 1, "sportTypeKey": "running", "displayOrder": 1}
    order = [0]
    unit_system = workout.get("unit_system", "metric")
    workout = present_workout(workout, unit_system)
    steps = [_step_to_garmin(s, order, None, unit_system) for s in workout["steps"]]
    name = workout["title"][:60]
    if workout.get("date"):
        name = f"OR {workout['date'][5:]} {name}"[:60]
    return {
        "workoutName": name,
        "description": (workout.get("description") or "")[:1000],
        "sportType": sport,
        "estimatedDurationInSecs": int(workout.get("duration_min", 0) * 60),
        "estimatedDistanceInMeters": float(workout.get("distance_km", 0) * 1000),
        "workoutSegments": [{"segmentOrder": 1, "sportType": sport, "workoutSteps": steps}],
    }


# ---------------------------------------------------------------- client

# Garmin throttles per IP: every user of this server shares it. After a 429 the scheduler
# backs off for a while instead of hammering the API (which can lead to longer blocks).
COOLDOWN_S = 30 * 60
_cooldown = {"until": 0.0}


def is_rate_limit(e: BaseException) -> bool:
    return type(e).__name__ == "GarminConnectTooManyRequestsError" or "429" in str(e) or "too many requests" in str(e).lower()


def note_error(e: BaseException) -> None:
    import time
    if is_rate_limit(e) or _failure_kind(e) == "rate_limit":
        _cooldown["until"] = time.time() + COOLDOWN_S
        log.warning("garmin rate limit hit: pausing automatic syncs for %s min", COOLDOWN_S // 60)


def cooling_down() -> bool:
    import time
    return time.time() < _cooldown["until"]


class GarminError(RuntimeError):
    pass


def _http_status(error: BaseException) -> int | None:
    """Return an attached HTTP status without matching arbitrary error text."""
    response = getattr(error, "response", None)
    status = getattr(response, "status_code", None)
    if status is None:
        status = getattr(error, "status_code", None)
    if status is None:
        status = getattr(error, "code", None)
    return status if isinstance(status, int) and 100 <= status <= 599 else None


def _failure_kind(error: BaseException) -> str:
    """Inspect the explicit exception cause chain, preferring the deepest typed cause.

    Garmin's library wraps errors in both directions: profile loading can wrap a
    transport error in an authentication error, or wrap an authentication error
    in a status-less connection error. Never infer rejection from arbitrary error
    text; a structurally invalid cache is a connection error at its boundary.
    """
    from garminconnect import (
        GarminConnectAuthenticationError,
        GarminConnectConnectionError,
        GarminConnectTooManyRequestsError,
    )

    seen = set()
    kind = "unavailable"
    generic_connections = 0
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        status = _http_status(error)
        if isinstance(error, GarminConnectTooManyRequestsError):
            return "rate_limit"
        if isinstance(error, GarminConnectConnectionError):
            # The pinned transport uses connection errors for HTTP failures too.
            if status in (401, 403):
                kind = "reconnect_required"
            elif status == 429:
                return "rate_limit"
            else:
                generic_connections += 1
                kind = "unavailable"
        elif isinstance(error, OSError):
            # requests.HTTPError is an OSError; preserve its HTTP rejection status.
            if status in (401, 403):
                kind = "reconnect_required"
            elif status == 429:
                return "rate_limit"
            else:
                kind = "unavailable"
        elif isinstance(error, GarminConnectAuthenticationError):
            # A single status-less connection wrapper is profile loading's wrapper
            # around the real failure. Nested connection errors instead describe a
            # structural cache failure (e.g. malformed tokens wrapping a parse error).
            if generic_connections <= 1:
                kind = "reconnect_required"
        error = error.__cause__
    return kind


def auth_error_message(error: BaseException) -> str:
    """Only controlled messages cross the API boundary (library errors may contain secrets)."""
    if isinstance(error, GarminError):
        return str(error)
    kind = _failure_kind(error)
    if kind == "rate_limit":
        return _("garmin.garminLimitingRequestsWait")
    if kind == "reconnect_required":
        return _("garmin.garminRejectedLoginSaved")
    return _("garmin.garminTemporarilyUnavailableCheck")


def cleanup_stop_reason(error: BaseException) -> str | None:
    if is_rate_limit(error):
        return "rate_limit"
    kind = _failure_kind(error)
    return kind if kind in ("rate_limit", "reconnect_required") else None


class GarminService:
    def __init__(self, token_dir: Path = TOKEN_DIR) -> None:
        self.token_dir = token_dir
        self._client = None
        self._pending_mfa: tuple[Any, Any] | None = None
        # Workout writes and the activity-import/cleanup phase share this per-user lock.
        # An explicit account change must wait until those operations finish.
        self.workout_lock = RLock()
        # Serialize activity imports and explicit feedback refreshes without holding
        # the workout lock during optional summary requests.
        self.activity_sync_lock = RLock()
        self._auth_lock = RLock()

    # --- auth
    def _new(self, email=None, password=None):
        from garminconnect import Garmin
        return Garmin(email=email, password=password, return_on_mfa=True)

    def _connected(self) -> dict:
        return {"connected": True, "state": "connected", "name": getattr(self._client, "full_name", None)}

    def status(self) -> dict:
        with self._auth_lock:
            try:
                # Polling must neither restore the old account nor cancel a fresh
                # challenge. This also lets the UI recover after an MFA error.
                if self._pending_mfa:
                    return {"connected": False, "needs_mfa": True}
                if self._client:
                    return self._connected()
                try:
                    (self.token_dir / "garmin_tokens.json").stat()
                except FileNotFoundError:
                    return {"connected": False, "state": "disconnected"}
                self.client()
                return self._connected()
            except Exception as e:  # noqa: BLE001 - restoration never destroys the saved session
                log.warning("Garmin session restoration failed (%s)", type(e).__name__)
                state = "reconnect_required" if _failure_kind(e) == "reconnect_required" else "unavailable"
                return {"connected": False, "state": state, "error": auth_error_message(e)}

    def login(self, email: str, password: str) -> dict:
        with self.activity_sync_lock, self.workout_lock, self._auth_lock:
            self._pending_mfa = None
            g = self._new(email, password)
            try:
                # Garmin.login(None) falls back to GARMINTOKENS. The pinned low-level
                # credential API never loads a cache and retains return_on_mfa support.
                status, state = g.client.login(email, password, return_on_mfa=True)
            finally:
                g.password = None
            if status == "needs_mfa":
                self._pending_mfa = (g, state)
                return {"connected": False, "needs_mfa": True}
            # Required authentication completion, not optional profile enrichment.
            try:
                g._load_profile_and_settings()
            except Exception as e:
                if _failure_kind(e) == "reconnect_required":
                    from garminconnect import GarminConnectAuthenticationError
                    raise GarminConnectAuthenticationError(str(e)) from e
                raise
            self._activate(g)
            return self._connected()

    def _persist(self, g) -> None:
        try:
            self.token_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            # The library suppresses chmod errors; enforce directory protection before
            # its atomic, owner-only file writer can replace the previous session.
            self.token_dir.chmod(0o700)
            g.client.dump(str(self.token_dir))
        except Exception as e:  # noqa: BLE001
            log.warning("Garmin token persistence failed (%s)", type(e).__name__)
            raise GarminError(_("garmin.couldNotSaveGarmin")) from e

    def _activate(self, g) -> None:
        previous = self._client
        # An old data request may still refresh its tokens: serialize that writer
        # with replacement, then detach its persistence target before releasing it.
        with previous.client._token_lock if previous else nullcontext():
            self._persist(g)
            if previous:
                previous.client._tokenstore_path = None
            # dump() alone does not set this target in garminconnect 0.3.20.
            g.client._tokenstore_path = str(self.token_dir)
            self._client = g
            # Only explicit login/MFA/logout owns challenge lifetime. A lazy data
            # request may restore the old client while a new login awaits MFA.

    def submit_mfa(self, code: str) -> dict:
        with self.activity_sync_lock, self.workout_lock, self._auth_lock:
            if not self._pending_mfa:
                raise GarminError(_("garmin.noLoginWaitingMfa"))
            g, state = self._pending_mfa
            try:
                g.resume_login(state, code)
            except Exception:
                # A rejected code is retryable; a completed challenge whose profile
                # failed is not. Never replay that obsolete challenge on another client.
                if not g.client._mfa_pending:
                    self._pending_mfa = None
                raise
            self._pending_mfa = None
            self._activate(g)
            return self._connected()

    def logout(self) -> None:
        with self.activity_sync_lock, self.workout_lock, self._auth_lock:
            previous = self._client
            self._client = None
            self._pending_mfa = None
            with previous.client._token_lock if previous else nullcontext():
                if previous:
                    # Do not call Garmin.logout(): its environment fallback could
                    # remove a different user's cache. Only unlink our canonical file.
                    previous.client._clear_auth_state()
                try:
                    (self.token_dir / "garmin_tokens.json").unlink(missing_ok=True)
                except OSError as e:
                    log.warning("Garmin token deletion failed (%s)", type(e).__name__)
                    raise GarminError(_("garmin.couldNotRemoveSaved")) from e

    def client(self):
        with self._auth_lock:
            if self._client is None:
                try:
                    (self.token_dir / "garmin_tokens.json").stat()
                except FileNotFoundError as e:
                    raise GarminError(_("garmin.garminNotConnected")) from e
                g = self._new()
                # Use the pinned loader directly: Garmin.login() swallows load errors
                # and misreports unreadable/malformed files as missing credentials.
                g.client.load(str(self.token_dir))
                g.client._tokenstore_path = None
                if g.client.di_refresh_token and g.client._token_expires_soon():
                    g.client._refresh_session()
                g._load_profile_and_settings()
                self._activate(g)
            return self._client

    # --- workouts
    def workout_account_id(self) -> str | None:
        profile_id = self.client().profile_id
        return str(profile_id) if profile_id else None

    def owns_workout(self, workout_id: str, account_id: str) -> bool:
        from garminconnect import GarminConnectNotFoundError

        try:
            workout = self.client().get_workout_by_id(workout_id)
        except GarminConnectNotFoundError:
            # A legacy ID that isn't visible may belong to a previous Garmin account.
            return False
        return str(workout.get("workoutId")) == workout_id and str(workout.get("ownerId")) == account_id

    def upload_workout(self, workout: dict) -> str:
        res = self.client().upload_workout(workout_to_garmin(workout))
        wid = res.get("workoutId")
        if not wid:
            raise GarminError(_("garmin.garminDidNotReturn"))
        return str(wid)

    def schedule_workout(self, workout_id: str, date: str) -> None:
        # 0.3.20 returns the schedule DTO; an HTTP error raises before we record the date.
        self.client().schedule_workout(workout_id, date)

    def workout_is_scheduled(self, workout_id: str, date: str) -> bool:
        rows = self.client().get_scheduled_workouts_by_period(date, date)
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError("Incomplete Garmin workout schedule response")
        return any(str(row.get("workoutId")) == workout_id for row in rows)

    def delete_workout(self, workout_id: int | str) -> None:
        from garminconnect import GarminConnectNotFoundError

        client = self.client()
        try:
            # This endpoint deletes the workout template and Garmin cascades its calendar entries.
            # Verified with two schedules: github.com/PatrykPodworski/garmin-cli/issues/88.
            client.delete_workout(workout_id)
        except GarminConnectNotFoundError:
            pass  # the pinned transport raises this only for HTTP 404

    # --- data
    def upload_activity_image(self, activity_id: str, image: bytes) -> None:
        # The pinned client predates upload_activity_image; use its authenticated transport.
        g = self.client()
        url = f"{g.garmin_connect_activity}/{int(activity_id)}/image"
        g.client.post("connectapi", url, files={"file": ("openrun.png", image, "image/png")})

    def fetch_activities(self, start: dt.date, end: dt.date) -> list[dict]:
        raw = self.client().get_activities_by_date(start.isoformat(), end.isoformat())
        if not isinstance(raw, list):
            raise ValueError("Incomplete Garmin activity response")
        return [normalize_activity(a) for a in raw]

    def fetch_all_activities(self, max_n: int = 5000) -> list[dict]:
        """Whole history (summaries only), newest first."""
        c, out, start = self.client(), [], 0
        while start < max_n:
            page = c.get_activities(start, 100)
            if not isinstance(page, list):
                raise ValueError("Incomplete Garmin activity history response")
            out += [normalize_activity(a) for a in page]
            if len(page) < 100:
                break
            start += 100
        return out

    def fetch_laps(self, external_id: str) -> list[dict]:
        """Raw lapDTOs of a Garmin activity (one lap per executed workout step)."""
        aid = external_id.split(":", 1)[1]
        return (self.client().get_activity_splits(aid) or {}).get("lapDTOs") or []

    def fetch_self_evaluation(self, external_id: str) -> dict:
        """Read the activity summary, not the get_activity_details streams endpoint."""
        aid = external_id.split(":", 1)[1]
        payload = self.client().get_activity(aid)
        summary = payload.get("summaryDTO") if isinstance(payload, dict) else None
        if not isinstance(summary, dict):
            raise GarminError("Garmin activity summary unavailable")
        return normalize_self_evaluation(summary)

    def fetch_streams(self, external_id: str) -> dict:
        """Second-by-second-ish series of an activity (Garmin returns up to 2000 samples)."""
        aid = external_id.split(":", 1)[1]
        return streams_from_details(self.client().get_activity_details(aid, 2000, 0))

    def fetch_personal_records(self) -> dict:
        """Garmin's own all-time running PRs: {distance_key: {time_s, date, activity_id}}."""
        keys = {1: "1k", 2: "mile", 3: "5k", 4: "10k", 5: "half", 6: "marathon"}
        out = {}
        for r in self.client().get_personal_record() or []:
            k = keys.get(r.get("typeId"))
            if k and r.get("value") and (r.get("activityType") or "").endswith("running"):
                out[k] = {"time_s": r["value"], "date": (r.get("activityStartDateTimeLocalFormatted") or "")[:10],
                          "garmin_activity_id": r.get("activityId"), "name": r.get("activityName")}
        return out

    def fetch_wellness(self, day: dt.date) -> dict:
        c = self.client()
        d = day.isoformat()
        row: dict[str, Any] = {"date": d, "source": "garmin"}
        outcomes = row["_outcomes"] = dict.fromkeys(("hrv", "sleep", "stats", "provider_readiness"), True)
        try:
            hrv = c.get_hrv_data(d) or {}
            summ = hrv.get("hrvSummary") or {}
            if summ.get("calendarDate", d) == d:
                row["hrv_rmssd"] = summ.get("lastNightAvg")
                row["hrv_status"] = summ.get("status")
        except Exception as exc:  # noqa: BLE001
            outcomes["hrv"] = False
            note_error(exc)
            log.debug("hrv fetch failed", exc_info=True)
        try:
            sleep = (c.get_sleep_data(d) or {}).get("dailySleepDTO") or {}
            row["sleep_score"] = ((sleep.get("sleepScores") or {}).get("overall") or {}).get("value")
            row["sleep_hours"] = round((sleep.get("sleepTimeSeconds") or 0) / 3600, 2) or None
            if wake := sleep.get("sleepEndTimestampLocal"):
                # Garmin encodes local wall time here as epoch milliseconds.
                row["_sleep_date"] = dt.datetime.fromtimestamp(wake / 1000, dt.UTC).date().isoformat()
            else:
                row["_sleep_date"] = sleep.get("calendarDate") or d
        except Exception as exc:  # noqa: BLE001
            outcomes["sleep"] = False
            note_error(exc)
            log.debug("sleep fetch failed", exc_info=True)
        try:
            stats = c.get_stats(d) or {}
            row["_stats_date"] = dt.date.fromisoformat(stats.get("calendarDate") or d).isoformat()
            row["rest_hr"] = stats.get("restingHeartRate")
            row["body_battery"] = stats.get("bodyBatteryMostRecentValue")
            row["stress"] = stats.get("averageStressLevel")
        except Exception as exc:  # noqa: BLE001
            outcomes["stats"] = False
            note_error(exc)
            log.debug("stats fetch failed", exc_info=True)
        try:
            tr = c.get_training_readiness(d) or []
            if tr:
                row["training_readiness"] = tr[0].get("score")
        except Exception as exc:  # noqa: BLE001
            outcomes["provider_readiness"] = False
            note_error(exc)
            log.debug("readiness fetch failed", exc_info=True)
        return row

    def fetch_profile_metrics(self) -> dict:
        c = self.client()
        out: dict[str, Any] = {}
        try:
            mm = c.get_max_metrics(dt.date.today().isoformat())
            if isinstance(mm, list) and mm:
                out["vo2max"] = ((mm[0].get("generic") or {}).get("vo2MaxPreciseValue"))
        except Exception:  # noqa: BLE001
            pass
        try:
            lt = c.get_lactate_threshold()
            shr = (lt or {}).get("speed_and_heart_rate") or {}
            out["lthr"] = shr.get("heartRate")
        except Exception:  # noqa: BLE001
            pass
        try:
            rp = c.get_race_predictions()
            if isinstance(rp, dict):
                out["race_predictions"] = {k: rp.get(k) for k in ("time5K", "time10K", "timeHalfMarathon", "timeMarathon")}
        except Exception:  # noqa: BLE001
            pass
        return out


FEELINGS = {0: "very_weak", 25: "weak", 50: "normal", 75: "strong", 100: "very_strong"}


def normalize_self_evaluation(payload: dict) -> dict:
    raw_rpe, raw_feel = payload.get("directWorkoutRpe"), payload.get("directWorkoutFeel")
    answers = {}
    # Missing/null cannot distinguish a skipped response from a cleared response.
    if type(raw_rpe) in (int, float) and raw_rpe in range(10, 101, 10):
        answers["rpe"] = int(raw_rpe) // 10
    if type(raw_feel) in (int, float) and raw_feel in FEELINGS:
        answers["feeling"] = FEELINGS[raw_feel]
    return {"source": "garmin", **answers} if answers else {}


def normalize_activity(a: dict) -> dict:
    type_key = ((a.get("activityType") or {}).get("typeKey") or "").lower()
    sport = "running" if "running" in type_key or type_key in ("track_running", "treadmill_running", "trail_running") else type_key
    start = a.get("startTimeLocal") or ""
    evaluation = normalize_self_evaluation(a) if sport == "running" else {}
    return {
        "external_id": f"garmin:{a.get('activityId')}",
        "date": start[:10],
        "start_time": start,
        "start_time_utc": a.get("startTimeGMT"),
        "name": a.get("activityName"),
        "sport": sport,
        "distance_m": a.get("distance") or 0,
        "duration_s": a.get("movingDuration") or a.get("duration") or 0,
        "avg_hr": a.get("averageHR"),
        "max_hr": a.get("maxHR"),
        "elevation_gain": a.get("elevationGain"),
        "avg_cadence": a.get("averageRunningCadenceInStepsPerMinute"),
        "training_effect": a.get("aerobicTrainingEffect"),
        "anaerobic_effect": a.get("anaerobicTrainingEffect"),
        "training_load": a.get("activityTrainingLoad"),
        "vo2max": a.get("vO2MaxValue"),
        "start_lat": a.get("startLatitude"),
        "start_lon": a.get("startLongitude"),
        # fastest contiguous segment per distance, e.g. {"1000": 257.9, "5000": 1376.3}
        "best_efforts": {k.split("_", 1)[1]: v for k, v in a.items() if k.startswith("fastestSplit_") and v},
        "source": "garmin",
        **({"self_evaluation": evaluation} if evaluation else {}),
    }


STREAM_KEYS = {"t": "sumDuration", "d": "sumDistance", "hr": "directHeartRate", "speed": "directSpeed",
               "gap": "directGradeAdjustedSpeed", "ele": "directElevation", "cad": "directDoubleCadence",
               "lat": "directLatitude", "lon": "directLongitude", "power": "directPower", "stride": "directStrideLength",
               "gct": "directGroundContactTime", "vo": "directVerticalOscillation"}


def streams_from_details(details: dict, max_points: int = 900) -> dict:
    idx = {m["key"]: m["metricsIndex"] for m in details.get("metricDescriptors") or []}
    rows = [r.get("metrics") or [] for r in details.get("activityDetailMetrics") or []]
    out: dict[str, list] = {}
    for k, key in STREAM_KEYS.items():
        i = idx.get(key)
        if i is None:
            continue
        col = [r[i] if i < len(r) else None for r in rows]
        if any(v not in (None, 0, 0.0) for v in col):
            out[k] = col
    n = len(rows)
    if n > max_points:  # keep evenly spaced samples
        keep = [round(j * (n - 1) / (max_points - 1)) for j in range(max_points)]
        out = {k: [v[j] for j in keep] for k, v in out.items()}
    rnd = {"lat": 5, "lon": 5, "d": 1, "t": 1, "speed": 3, "gap": 3, "ele": 1, "stride": 1, "gct": 0, "vo": 1}
    return {k: [None if x is None else round(x, rnd.get(k, 0)) for x in v] for k, v in out.items()}


class _PerUser:
    """`garmin.<method>` acts on the current user's Garmin account (see app/tenancy.py).
    User 1 keeps the original token folder, so single-user installs keep their login."""

    def __init__(self) -> None:
        self._services: dict[int, GarminService] = {}
        self._lock = RLock()

    def for_user(self, uid: int) -> GarminService:
        with self._lock:
            if uid not in self._services:
                self._services[uid] = GarminService(TOKEN_DIR if uid == 1 else TOKEN_DIR / "users" / str(uid))
            return self._services[uid]

    def forget(self, uid: int) -> None:
        svc = self.for_user(uid)
        svc._client = None
        import shutil
        if uid != 1:
            shutil.rmtree(svc.token_dir, ignore_errors=True)
        self._services.pop(uid, None)

    def __getattr__(self, name):
        from ..tenancy import current_user_id
        return getattr(self.for_user(current_user_id()), name)


garmin = _PerUser()
