"""Workout model + evidence-based session library.

A workout is a tree of steps. Each step has a duration (distance in m, time in s,
or open/lap-button) and an optional target (pace range from VDOT zones, or HR range).
The same structure is used by the UI, the AI coach and the Garmin exporter.

Session design follows Daniels' Running Formula volume limits per session:
- Threshold (T): <= 10% of weekly volume in one session; cruise reps of 5-15 min, ~1 min rest per 5 min.
- Interval (I, ~vVO2max): work bouts 3-5 min, <= min(10 km, 8% weekly), jog recovery ~ equal time.
- Repetition (R): 200-400 m, <= min(8 km, 5% weekly), full recovery (equal distance jog).
"""

from __future__ import annotations

import copy
from dataclasses import asdict, dataclass, field
from typing import Literal

from ..i18n import N_, _, all_langs, translate_saved_message
from ..units import METRIC_POLICY, DistancePolicy, distance, duration, elevation, pace, pace_range, time_symbols
from .vdot import TrainingPaces

StepKind = Literal["warmup", "run", "recovery", "rest", "cooldown", "repeat"]
DurationType = Literal["distance", "time", "open"]

# Low intensity zones count toward the "80" of 80/20 (Seiler 2010; Stöggl & Sperlich 2014).
LOW_ZONES = {"recovery", "easy", "long", None}


@dataclass
class Step:
    kind: StepKind
    duration_type: DurationType = "open"
    duration_value: float = 0.0  # meters or seconds
    zone: str | None = None  # VDOT zone name, e.g. "threshold"
    pace_slow: float | None = None  # s/km
    pace_fast: float | None = None
    hr_low: int | None = None
    hr_high: int | None = None
    repeat: int = 1
    steps: list[Step] = field(default_factory=list)
    note: str = ""
    estimated_duration_s: float = 0.0  # planning estimate for an open step, never a prescription

    def to_dict(self) -> dict:
        d = asdict(self)
        if not self.estimated_duration_s:
            d.pop("estimated_duration_s")
        if self.kind != "repeat":
            d.pop("steps")
            d.pop("repeat")
        else:
            d["steps"] = [s.to_dict() for s in self.steps]
        return d

    @staticmethod
    def from_dict(d: dict) -> Step:
        d = dict(d)
        children = [Step.from_dict(s) for s in d.pop("steps", [])]
        known = {k: v for k, v in d.items() if k in Step.__dataclass_fields__}
        return Step(**known, steps=children)


@dataclass
class Workout:
    type: str
    title: str
    description: str
    steps: list[Step]
    intensity: Literal["rest", "low", "moderate", "high"] = "low"
    phase: str = ""
    date: str | None = None
    distance_km: float = 0.0
    duration_min: float = 0.0
    low_intensity_min: float = 0.0
    sport: Literal["running", "strength"] = "running"
    exercises: list[dict] | None = None  # strength sessions: [{name, sets, reps, rest_s, cue, load}]
    family: str = ""  # stimulus family and format, so a session can be swapped for an equivalent one
    variant: str = ""
    prescription_policy: str = METRIC_POLICY
    title_measurements: dict | None = None

    def to_dict(self) -> dict:
        extra = {"exercises": self.exercises} if self.exercises else {}
        extra["prescription_policy"] = self.prescription_policy
        if self.title_measurements:
            extra["title_measurements"] = self.title_measurements
        if self.family:
            extra |= {"family": self.family, "variant": self.variant}
        return {**extra,
            "type": self.type,
            "title": self.title,
            "description": self.description,
            "steps": [s.to_dict() for s in self.steps],
            "intensity": self.intensity,
            "phase": self.phase,
            "date": self.date,
            "distance_km": self.distance_km,
            "duration_min": self.duration_min,
            "low_intensity_min": self.low_intensity_min,
            "sport": self.sport,
        }

    @staticmethod
    def from_dict(d: dict) -> Workout:
        w = Workout(
            type=d["type"],
            title=d["title"],
            description=d.get("description", ""),
            steps=[Step.from_dict(s) for s in d.get("steps", [])],
            intensity=d.get("intensity", "low"),
            phase=d.get("phase", ""),
            date=d.get("date"),
            sport=d.get("sport", "running"),
            exercises=d.get("exercises"),
            family=d.get("family", ""),
            variant=d.get("variant", ""),
            prescription_policy=d.get("prescription_policy", METRIC_POLICY),
            title_measurements=d.get("title_measurements"),
        )
        recompute(w)
        return w


# ---------------------------------------------------------------- helpers


def _pace_step(kind: StepKind, paces: TrainingPaces, zone: str, *, meters: float | None = None, seconds: float | None = None, note: str = "") -> Step:
    pr = paces.get(zone)
    if meters is not None:
        s = Step(kind, "distance", meters, zone, pr.slow, pr.fast, note=note)
        s._policy = paces.distance_policy.version
        return s
    s = Step(kind, "time", seconds or 0, zone, pr.slow, pr.fast, note=note)
    s._policy = paces.distance_policy.version
    return s


def _iter_leaf(steps: list[Step], mult: int = 1):
    for s in steps:
        if s.kind == "repeat":
            yield from _iter_leaf(s.steps, mult * s.repeat)
        else:
            yield s, mult


def recompute(w: Workout) -> Workout:
    """Estimate distance/duration and low-intensity minutes from steps."""
    dist = dur = low = 0.0
    for s, mult in _iter_leaf(w.steps):
        pace = (s.pace_slow + s.pace_fast) / 2 if s.pace_slow and s.pace_fast else 390.0
        if s.duration_type == "distance":
            d_m, t_s = s.duration_value, s.duration_value / 1000 * pace
        else:
            t_s = s.estimated_duration_s if s.duration_type == "open" else s.duration_value
            d_m = 0.0 if s.kind == "rest" else t_s / pace * 1000
        dist += d_m * mult
        dur += t_s * mult
        if s.zone in LOW_ZONES or s.kind in ("rest", "recovery", "warmup", "cooldown"):
            low += t_s * mult
    w.distance_km, w.duration_min, w.low_intensity_min = dist / 1000, dur / 60, low / 60
    return w


def _wu(paces, km=2.0):
    return _pace_step("warmup", paces, "easy", meters=_round_km(paces, km) * 1000, note=_("workout.easyWarmUpDynamic"))


def _cd(paces, km=1.5):
    return _pace_step("cooldown", paces, "easy", meters=_round_km(paces, km) * 1000, note=_("workout.easyCoolDown"))


class _MeasurementTitle(str):
    def __new__(cls, message_id: str, values: dict, meters: dict):
        text = _(message_id, **values, **{k: distance(v) for k, v in meters.items()})
        obj = super().__new__(cls, text)
        obj.measurements = {"message_id": message_id, "values": values, "meters": meters}
        return obj


def measurement_title(message_id: str, meters: dict, **values) -> str:
    """Structured template: never parse/replace legacy or custom stored text."""
    return _MeasurementTitle(message_id, values, meters)


_RACE_NAMES = {
    "5k": N_("race.distance.fiveK"),
    "10k": N_("race.distance.tenK"),
    "half": N_("race.distance.halfMarathon"),
    "marathon": N_("race.distance.marathon"),
}
_RACE_TITLE = N_("workout.title.race")


def present_workout(data: dict, units: str = "metric") -> dict:
    out = dict(data)
    for part in ("title", "description", "swapped_from"):
        meta = data.get(part + "_measurements")
        if meta:
            values = dict(meta.get("values", {}))
            values.update({k: translate_saved_message(v) for k, v in meta.get("translated_values", {}).items()})
            for category, formatter in (("meters", distance), ("paces", pace), ("elevations", elevation)):
                values.update({k: formatter(v, units) for k, v in meta.get(category, {}).items()})
            if message_id := meta.get("message_id"):
                out[part] = _(message_id, **values)
            else:
                out[part] = translate_saved_message(meta["template"], **values)
            if suffix_id := meta.get("suffix_id"):
                out[part] += " " + _(suffix_id)
            elif meta.get("suffix"):
                out[part] += " " + meta["suffix"]
    if data.get("type") == "race" and not data.get("race_id") and not data.get("title_measurements"):
        for name in _RACE_NAMES.values():
            legacy = {f"🏁 {title}" for label in all_langs(name) for title in all_langs("workout.title.legacyRace", name=label)}
            if data.get("title") in legacy:
                out["title"] = _(_RACE_TITLE, name=_(name))
                break
    # Structured titles/family identify library-generated text, not custom prose.
    for part in ("title", "description", "swapped_from"):
        if data.get(part + "_measurements") or (part != "swapped_from" and (data.get("title_measurements") or data.get("family"))):
            out[part] = time_symbols(out.get(part, ""), units)
    return out


def refresh_repeat_title(w: Workout) -> None:
    """Refresh structured dose labels after fitting or readiness changes, never parse prose."""
    if not w.title_measurements:
        return
    repeats = [step for step in w.steps if step.kind == "repeat"]
    if not repeats:
        return
    meta = w.title_measurements
    values = dict(meta["values"])
    for key in ("reps", "n"):
        if key in values:
            values[key] = repeats[0].repeat
    if meta.get("repeat_minutes"):
        seconds = sum(step.duration_value * mult * group.repeat
                      for group in repeats for step, mult in _iter_leaf(group.steps))
        values["min"] = f"{seconds / 60:g}"
    w.title_measurements = {**meta, "values": values}
    w.title = present_workout(w.to_dict())["title"]


def _mk(type_, title, desc, steps, intensity, paces=None) -> Workout:
    w = Workout(type_, str(title), desc, steps, intensity)
    w.title_measurements = getattr(title, "measurements", None)
    # All constructors pass policy-bearing paces through their steps.
    w.prescription_policy = next((getattr(s, "_policy", METRIC_POLICY) for s, _n in _iter_leaf(steps)), METRIC_POLICY)
    return recompute(w)


def _fmt_min(seconds: int) -> str:
    m, sec = divmod(int(seconds), 60)
    return f"{m}′{sec:02d}″" if sec else f"{m}′"


def _round_km(paces: TrainingPaces, x: float, step: float = 0.5) -> float:
    if paces.distance_policy.imperial:
        return paces.distance_policy.floor_km(x, step)
    return max(step, round(x / step) * step)


# ---------------------------------------------------------------- library


def easy_run(paces: TrainingPaces, km: float, flavor: str = "easy") -> Workout:
    km = _round_km(paces, km)
    base = _("workout.aerobicBaseMitochondrialDensity")
    if flavor == "feel":
        title = measurement_title("workout.title.easyRunByFeel", {"km": km * 1000})
        base = _("workout.easyRunFeelDon")
    elif flavor == "soft":
        title = measurement_title("workout.title.easyRunOnSoftGround", {"km": km * 1000})
        base = _("workout.easyRunTrailsGrass")
    elif flavor == "medium":
        title = measurement_title("workout.mediumLongRun", {"km": km * 1000})
        base = _("workout.secondLongestRunWeek")
    else:
        title = measurement_title("workout.title.easyRun", {"km": km * 1000})
    return _mk("easy", title, base, [_pace_step("run", paces, "easy", meters=km * 1000)], "low")


def recovery_run(paces: TrainingPaces, km: float) -> Workout:
    km = _round_km(paces, km)
    return _mk("recovery", measurement_title("workout.recoveryRun", {'km': (km) * 1000}),
               _("workout.veryEasyAddVolume"),
               [_pace_step("run", paces, "recovery", meters=km * 1000)], "low")


def easy_with_strides(paces: TrainingPaces, km: float, n: int = 6) -> Workout:
    km = _round_km(paces, max(km - 0.8, 2))
    return _mk("strides", measurement_title("workout.easyStrides", {'km': (km) * 1000}, n=n),
               _("workout.stridesTwentySR"),
               [_pace_step("run", paces, "easy", meters=km * 1000),
                Step("repeat", repeat=n, steps=[_pace_step("run", paces, "repetition", seconds=20, note=_("workout.relaxedFastNotSprint")),
                                                Step("recovery", "time", 60, note=_("workout.walkVeryEasyJog"))])], "low")


def easy_with_pickups(paces: TrainingPaces, km: float, n: int = 6) -> Workout:
    km = _round_km(paces, max(km, 4))
    seg = (_round_km(paces, (km - 2 * paces.distance_policy.rep(1000) / 1000) / n - 30 / paces.five_k.mid(), .05) if paces.distance_policy.imperial else round(((km - 2) / n - 30 / paces.five_k.mid()) * 20) / 20)  # the title's km is the whole run
    return _mk("strides", measurement_title("workout.easyPickups", {'km': (km) * 1000}, n=n),
               _("workout.easyRunShortThirty"),
               [_pace_step("run", paces, "easy", meters=paces.distance_policy.rep(1000)),
                Step("repeat", repeat=n, steps=[_pace_step("run", paces, "five_k", seconds=30, note=_("workout.quickRelaxed")),
                                                _pace_step("run", paces, "easy", meters=(seg if paces.distance_policy.imperial else max(seg, .3)) * 1000)]),
                _pace_step("run", paces, "easy", meters=paces.distance_policy.rep(1000))], "low")


def pad(w: Workout, extra_km: float) -> Workout:
    """Lengthen the easy running around a session (its warm-up and cool-down)."""
    policy = DistancePolicy(w.prescription_policy)
    extra_m = (policy.floor_km(extra_km, .125) if policy.imperial else round(extra_km * 2) / 2) * 1000
    if extra_m <= 0:
        return w
    # only warm-ups and cool-downs: sessions whose title carries their distance stay as titled
    easy = [s for s in w.steps if s.kind in ("warmup", "cooldown") and s.duration_type == "distance"]
    if not easy:
        return w
    if len(easy) >= 2 and extra_m >= 1000:
        easy[0].duration_value += (policy.floor_km(extra_m / 2000, .125) * 1000 if policy.imperial else extra_m / 2)
        easy[-1].duration_value += (policy.floor_km(extra_m / 2000, .125) * 1000 if policy.imperial else extra_m / 2)
    else:
        easy[0].duration_value += extra_m
    return recompute(w)


def _hill_repeat_steps(paces: TrainingPaces, reps: int, uphill: Step, recovery_estimate_s: float) -> list[Step]:
    return [
        _wu(paces, 2.5),
        Step("warmup", note=_("workout.runBaseHill")),
        Step("repeat", repeat=reps, steps=[
            uphill,
            Step("recovery", estimated_duration_s=recovery_estimate_s,
                 note=_("workout.walkBrieflyIfNeeded")),
        ]),
        _cd(paces, 2),
    ]


def hills(paces: TrainingPaces, reps: int = 8, seconds: int = 60) -> Workout:
    return _mk("hills", measurement_title("workout.hillsS", {}, reps=reps, sec=seconds),
               _("workout.shortHillsFiveK"),
               _hill_repeat_steps(paces, reps, Step("run", "time", seconds, "interval", note=_("workout.fourEightHillHard")),
                                  recovery_estimate_s=round(seconds * 1.5)),
               "moderate")


def hill_sprints(paces: TrainingPaces, km: float, reps: int = 8) -> Workout:
    km = _round_km(paces, max(km - 1, 3))
    return _mk("hills", measurement_title("workout.easyHillSprints", {'km': (km) * 1000}, n=reps),
               _("workout.maximalEightTenS"),
               [_pace_step("run", paces, "easy", meters=km * 1000),
                Step("repeat", repeat=reps, steps=[Step("run", "time", 10, "repetition", note=_("workout.steepHillSixTen")),
                                                   Step("recovery", "time", 120, note=_("workout.walkDownFullRecovery"))])], "low")


def long_hills(paces: TrainingPaces, reps: int = 5, seconds: int = 150) -> Workout:
    return _mk("hills", measurement_title("workout.longHills", {}, reps=reps, min=_fmt_min(seconds)),
               _("workout.longerClimbsTenK"),
               _hill_repeat_steps(paces, reps, Step("run", "time", seconds, "threshold", note=_("workout.gentleHillThreeSix")),
                                  recovery_estimate_s=seconds),
               "moderate")


def fartlek(paces: TrainingPaces, style: str = "classic", reps: int = 8) -> Workout:
    """Unstructured-feeling speed play; no track or hills needed (Swedish fartlek)."""
    if style == "pyramid":
        mins = [1, 2, 3, 2, 1]
        body = [Step("repeat", repeat=1, steps=[x for m in mins for x in (
            _pace_step("run", paces, "ten_k", seconds=m * 60), Step("recovery", "time", m * 30, note=_("workout.floatEasyJog")))])]
        title = measurement_title("workout.pyramidFartlekOneTwo", {})
        if reps > 1:
            body[0].repeat = 2
            title = measurement_title("workout.pyramidFartlekOneTwoThree", {}, n=2)
    elif style == "mona":
        body = [Step("repeat", repeat=n, steps=[_pace_step("run", paces, "ten_k" if sec >= 60 else "five_k", seconds=sec),
                                                 _pace_step("recovery", paces, "marathon", seconds=sec, note=_("workout.steadyFloatDonTStop"))])
                for n, sec in ((2, 90), (4, 60), (4, 30), (4, 15))]
        title = measurement_title("workout.monaFartlek", {}, min=20)
        title.measurements["repeat_minutes"] = True
    else:
        body = [Step("repeat", repeat=reps, steps=[_pace_step("run", paces, "ten_k", seconds=60),
                                                    Step("recovery", "time", 60, note=_("workout.floatEasyJog"))])]
        title = measurement_title("workout.fartlekOneFastOne", {}, n=reps)
    return _mk("fartlek", title,
               _("workout.speedPlayFeelChanges"),
               [_wu(paces), *body, _cd(paces)], "moderate")


def progression_run(paces: TrainingPaces, km: float) -> Workout:
    km = _round_km(paces, km, 1)
    a, b = _round_km(paces, km * 0.6), _round_km(paces, km * 0.25)
    c = max(0, km - a - b) if paces.distance_policy.imperial else max(_round_km(paces, km - a - b), 1)
    return _mk("progression", measurement_title("workout.progressionRun", {'km': (km) * 1000}),
               _("workout.finishesThresholdPaceGentle"),
               [_pace_step("run", paces, "easy", meters=a * 1000),
                _pace_step("run", paces, "marathon", meters=b * 1000),
                _pace_step("run", paces, "threshold", meters=c * 1000)], "moderate")


def tempo(paces: TrainingPaces, minutes: int) -> Workout:
    return _mk("tempo", measurement_title("workout.tempoThreshold", {}, min=minutes),
               _("workout.continuousRunTPace"),
               [_wu(paces), _pace_step("run", paces, "threshold", seconds=minutes * 60), _cd(paces)], "moderate")


def split_tempo(paces: TrainingPaces, reps: int, minutes: int) -> Workout:
    return _mk("threshold", measurement_title("workout.threshold", {}, reps=reps, min=minutes),
               _("workout.longThresholdBlocksTwo"),
               [_wu(paces), Step("repeat", repeat=reps, steps=[_pace_step("run", paces, "threshold", seconds=minutes * 60),
                                                             Step("recovery", "time", 120 if minutes < 12 else 180, note=_("workout.easyJog"))]),
                _cd(paces)], "moderate")


def progressive_tempo(paces: TrainingPaces, minutes: int) -> Workout:
    half = max(6, minutes // 2)
    return _mk("tempo", measurement_title("workout.progressiveTempo", {}, min=half * 2),
               _("workout.startsMarathonPaceFinishes"),
               [_wu(paces), _pace_step("run", paces, "marathon", seconds=half * 60),
                _pace_step("run", paces, "threshold", seconds=half * 60), _cd(paces)], "moderate")


def alternations(paces: TrainingPaces, reps: int = 3) -> Workout:
    return _mk("threshold", measurement_title("workout.alternationsTenKPace", {'block': paces.distance_policy.rep(1000)}, reps=reps),
               _("workout.continuousRunAlternatesEqual"),
               [_wu(paces), Step("repeat", repeat=reps, steps=[_pace_step("run", paces, "ten_k", meters=paces.distance_policy.rep(1000)),
                                                             _pace_step("run", paces, "marathon", meters=paces.distance_policy.rep(1000), note=_("workout.steadyFloatDonT"))]),
                _cd(paces)], "high")


def tempo_plus_reps(paces: TrainingPaces, minutes: int = 15, reps: int = 4) -> Workout:
    return _mk("tempo", measurement_title("workout.tempoFast", {'short': paces.distance_policy.rep(200)}, min=minutes, reps=reps),
               _("workout.thresholdBlockFollowedShort"),
               [_wu(paces), _pace_step("run", paces, "threshold", seconds=minutes * 60),
                Step("recovery", "time", 180, note=_("workout.easyJog")),
                Step("repeat", repeat=reps, steps=[_pace_step("run", paces, "repetition", meters=paces.distance_policy.rep(200), note=_("workout.relaxedFastNotSprint")),
                                                   Step("recovery", "time", 75, note=_("workout.jog"))]),
                _cd(paces)], "moderate")


def floating_400s(paces: TrainingPaces, reps: int = 8) -> Workout:
    return _mk("intervals", measurement_title("workout.float", {'short': paces.distance_policy.rep(200), 'quarter': paces.distance_policy.rep(400)}, reps=reps),
               _("workout.fastRepetitionsFiveK"),
               [_wu(paces, 2.5), Step("repeat", repeat=reps, steps=[_pace_step("run", paces, "five_k", meters=paces.distance_policy.rep(400)),
                                                                  _pace_step("recovery", paces, "marathon", meters=paces.distance_policy.rep(200), note=_("workout.steadyFloatDonTStop"))]),
                _cd(paces, 2)], "high")


def cruise_intervals(paces: TrainingPaces, reps: int, rep_m: int) -> Workout:
    rep_m = paces.distance_policy.rep(rep_m)
    rest = max(60, round(rep_m / 1000 * paces.threshold.mid() / 5 / 60) * 60)  # ~1' per 5' of work
    return _mk("threshold", measurement_title("workout.thresholdLabel", {'km': (rep_m / 1000) * 1000}, reps=reps),
               _("workout.cruiseIntervalsTPace"),
               [_wu(paces), Step("repeat", repeat=reps, steps=[_pace_step("run", paces, "threshold", meters=rep_m),
                                                             Step("recovery", "time", rest, note=_("workout.easyJog"))]),
                _cd(paces)], "moderate")


def vo2_intervals(paces: TrainingPaces, reps: int, rep_m: int) -> Workout:
    rep_m = paces.distance_policy.rep(rep_m)
    work_s = rep_m / 1000 * paces.interval.mid()
    return _mk("intervals", measurement_title("workout.vo2Max", {"rep": rep_m}, reps=reps),
               _("workout.intervalsIPaceVvo2"),
               [_wu(paces, 2.5), Step("repeat", repeat=reps, steps=[_pace_step("run", paces, "interval", meters=rep_m),
                                                                  Step("recovery", "time", round(work_s * 0.8 / 10) * 10, note=_("workout.jog"))]),
                _cd(paces, 2)], "high")


def vo2_time(paces: TrainingPaces, reps: int, minutes: int = 3) -> Workout:
    return _mk("intervals", measurement_title("workout.vo2MaxLabel", {}, reps=reps, min=minutes),
               _("workout.timeBasedIntervalsI"),
               [_wu(paces, 2.5), Step("repeat", repeat=reps, steps=[_pace_step("run", paces, "interval", seconds=minutes * 60),
                                                                  Step("recovery", "time", round(minutes * 60 * 0.66 / 10) * 10, note=_("workout.jog"))]),
                _cd(paces, 2)], "high")


def norwegian_4x4(paces: TrainingPaces, reps: int = 4) -> Workout:
    return _mk("intervals", measurement_title("workout.norwegianFour", {}, reps=reps),
               _("workout.norwegian44HelgerudEt"),
               [_wu(paces, 2.5), Step("repeat", repeat=reps, steps=[
                   _pace_step("run", paces, "interval", seconds=240, note=_("workout.ninety95MaxHr")),
                   _pace_step("recovery", paces, "easy", seconds=180, note=_("workout.activeRecovery70Max"))]),
                _cd(paces, 2)], "high")


def vo2_pyramid(paces: TrainingPaces, top_m: int = 1200) -> Workout:
    legs = [paces.distance_policy.rep(m) for m in (400, 800, top_m, 800, 400)]
    steps = []
    for m in legs:
        steps += [_pace_step("run", paces, "interval", meters=m),
                  Step("recovery", "time", round(m / 1000 * paces.interval.mid() * 0.7 / 10) * 10, note=_("workout.jog"))]
    return _mk("intervals", measurement_title("workout.vo2MaxPyramid", {"a": legs[0], "b": legs[1], "top": legs[2]}),
               _("workout.pyramidIPaceVaried"),
               [_wu(paces, 2.5), *steps[:-1], _cd(paces, 2)], "high")


def short_intervals(paces: TrainingPaces, sets: int = 2, reps: int = 8) -> Workout:
    return _mk("intervals", measurement_title("workout.shortIntervalsThirtyThirty", {}, sets=sets, reps=reps),
               _("workout.thirtySFastThirty"),
               [_wu(paces, 2.5)] + [x for i in range(sets) for x in (
                   Step("repeat", repeat=reps, steps=[_pace_step("run", paces, "interval", seconds=30, note=_("workout.fastBitQuickerThan")),
                                                      Step("recovery", "time", 30, note=_("workout.easyJog"))]),
                   *([Step("recovery", "time", 180, note=_("workout.easyJogBetweenSets"))] if i < sets - 1 else []))] + [_cd(paces, 2)], "high")


def repetitions(paces: TrainingPaces, reps: int, rep_m: int) -> Workout:
    rep_m = paces.distance_policy.rep(rep_m)
    return _mk("reps", measurement_title("workout.rReps", {'m': (rep_m) * 1}, reps=reps),
               _("workout.fastRepetitionsRPace"),
               [_wu(paces, 2.5), Step("repeat", repeat=reps, steps=[_pace_step("run", paces, "repetition", meters=rep_m),
                                                                  Step("recovery", "distance", rep_m, "recovery", paces.recovery.slow, paces.recovery.fast, note=_("workout.jog"))]),
                _cd(paces, 2)], "high")


def race_pace_intervals(paces: TrainingPaces, zone: str, reps: int, rep_m: int, rest_s: int, label: str) -> Workout:
    rep_m = paces.distance_policy.rep(rep_m)
    return _mk("race_pace", measurement_title("workout.pace", {'km': (rep_m / 1000) * 1000}, reps=reps, label=label),
               _("workout.specificWorkGoalPace", label=label),
               [_wu(paces), Step("repeat", repeat=reps, steps=[_pace_step("run", paces, zone, meters=rep_m),
                                                             Step("recovery", "time", rest_s, note=_("workout.easyJog"))]),
                _cd(paces)], "high" if zone in ("five_k", "ten_k") else "moderate")


def long_run(paces: TrainingPaces, km: float, fast_finish_km: float = 0, fast_zone: str = "marathon", style: str = "easy") -> Workout:
    km = _round_km(paces, km)
    if style == "progressive":
        a, b = _round_km(paces, km * 0.6), _round_km(paces, km * 0.25)
        c = max(0, km - a - b) if paces.distance_policy.imperial else max(_round_km(paces, km - a - b), 0.5)
        return _mk("long", measurement_title("workout.progressiveLongRun", {'km': (km) * 1000}),
                   _("workout.longRunSpeedsUp"),
                   [_pace_step("run", paces, "long", meters=a * 1000), _pace_step("run", paces, "easy", meters=b * 1000),
                    _pace_step("run", paces, "marathon", meters=c * 1000)], "moderate")
    if style == "surges":
        n = max(3, min(8, int(km / 2.5)))
        seg = _round_km(paces, km / (n + 1), .05)  # 50 m steps; 1' surge replaces part of each block
        return _mk("long", measurement_title("workout.longRunSurges", {'km': (km) * 1000}, n=n),
                   _("workout.easyLongRunOne"),
                   [_pace_step("run", paces, "long", meters=seg * 1000),
                    Step("repeat", repeat=n, steps=[_pace_step("run", paces, "half", seconds=60),
                                                    _pace_step("run", paces, "long", meters=_round_km(paces, max(seg - 60 / paces.half.mid(), 0.5), .05) * 1000)])], "low")
    if style == "strides":
        return _mk("long", measurement_title("workout.longRunStrides", {'km': (km) * 1000}, n=4),
                   _("workout.aerobicEnduranceRelaxedStrides"),
                   [_pace_step("run", paces, "long", meters=_round_km(paces, km - 0.8) * 1000),
                    Step("repeat", repeat=4, steps=[_pace_step("run", paces, "repetition", seconds=20), Step("recovery", "time", 60)])], "low")
    if paces.distance_policy.imperial and fast_finish_km > 0:
        fast_finish_km = _round_km(paces, fast_finish_km)
    if fast_finish_km <= 0:
        return _mk("long", measurement_title("workout.title.longRun", {'km': (km) * 1000}),
                   _("workout.aerobicEnduranceFatUse"),
                   [_pace_step("run", paces, "long", meters=km * 1000)], "low")
    base = _round_km(paces, km - fast_finish_km)
    label = _("common.marathon") if fast_zone == "marathon" else _("common.halfMarathon")
    return _mk("long", measurement_title("workout.longPace", {'km': (km) * 1000, 'fast': (fast_finish_km) * 1000}, label=label),
               _("workout.longRunFinalBlock"),
               [_pace_step("run", paces, "long", meters=base * 1000),
                _pace_step("run", paces, fast_zone, meters=fast_finish_km * 1000)], "moderate")


def shakeout(paces: TrainingPaces) -> Workout:
    return _mk("shakeout", measurement_title("workout.preRaceShakeout", {}),
               _("workout.twentyVeryEasyFour"),
               [_pace_step("run", paces, "easy", seconds=20 * 60),
                Step("repeat", repeat=4, steps=[_pace_step("run", paces, "repetition", seconds=15), Step("recovery", "time", 60)])], "low")


def race(paces: TrainingPaces, goal: str, distance_m: float, zone: str) -> Workout:
    name_id = _RACE_NAMES.get(goal)
    w = _mk("race", _(_RACE_TITLE, name=_(name_id) if name_id else goal),
               _("workout.raceDayStartControlled"),
               [_pace_step("run", paces, zone, meters=distance_m)], "high")
    if name_id:
        w.title_measurements = {"message_id": _RACE_TITLE, "translated_values": {"name": name_id}}
    return w


def strength_session(focus: Literal["base", "build", "maintenance"]) -> Workout:
    """Strength for runners (structured exercises: see training/strength.py for the evidence)."""
    from .strength import SESSIONS, describe, session

    sess = session(focus)
    w = Workout("strength", sess["title"], sess["goal"] + " " + _("workout.doSameDayQuality") + f" {describe(sess)}.",
                [Step("run", "time", sess["minutes"] * 60, None, note=_("workout.strengthSession"))], "moderate", sport="strength",
                 exercises=sess["exercises"], title_measurements={"message_id": SESSIONS[focus]["title"]})
    w.duration_min, w.distance_km, w.low_intensity_min = sess["minutes"], 0, 0
    return w


def describe_steps(steps: list[Step], indent: str = "", unit_system: str = "metric") -> str:
    """Human-readable step list (used by AI coach + UI fallback)."""
    lines = []
    for s in steps:
        if s.kind == "repeat":
            lines.append(f"{indent}{s.repeat}× (")
            lines.append(describe_steps(s.steps, indent + "  ", unit_system))
            lines.append(f"{indent})")
            continue
        if s.duration_type == "distance":
            dur = distance(s.duration_value, unit_system)
        elif s.duration_type == "time":
            dur = duration(s.duration_value) if unit_system == "imperial" else f"{s.duration_value / 60:g} min"
        else:
            dur = "open"
        tgt = f" @ {pace_range(s.pace_slow, s.pace_fast, unit_system)} ({s.zone})" if s.pace_slow and s.pace_fast else ""
        if s.hr_low and s.hr_high:
            tgt += f" HR {s.hr_low}-{s.hr_high}"
        lines.append(f"{indent}- {s.kind}: {dur}{tgt}{' — ' + s.note if s.note else ''}")
    return "\n".join(lines)


def clone(w: Workout) -> Workout:
    return copy.deepcopy(w)
