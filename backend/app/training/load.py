"""Training load, readiness and fitness estimation.

- TRIMP (Banister 1991): duration * HRr * 0.64 * e^(1.92 HRr) (men) / 0.86 * e^(1.67 HRr) (women).
- Fitness/fatigue (Banister impulse-response, as CTL/ATL): EWMA 42 d / 7 d; form = CTL - ATL.
- ACWR 7d:28d (Gabbett 2016). Flag > 1.5 as spike. Note: its predictive value is debated
  (Impellizzeri et al. 2020) — we use it only as a soft guard rail.
- HRV-guided readiness (Kiviniemi 2007; Plews et al. 2013; Javaloyes 2019): 7-day rolling
  mean of ln(RMSSD) compared to the 60-day baseline +/- 0.5 SD (smallest worthwhile change).
- Composite readiness score 0-100: HRV (ln RMSSD z-score), resting HR vs baseline, last night's
  sleep, training load (TSB/ACWR) and a 2-question subjective check-in. Subjective wellness reacts
  to load at least as well as objective markers (Saw, Main & Gastin 2016, systematic review), so it
  is weighted next to the physiological ones; missing parts are skipped and weights renormalized.
- VO2max/VDOT estimate from steady runs with HR (Swain 1997: %HRR ~= %VO2R).
"""

from __future__ import annotations

import datetime as dt
import math
import statistics
from dataclasses import dataclass

from ..i18n import _
from .vdot import vo2_cost


def trimp(duration_min: float, avg_hr: float, rest_hr: float, max_hr: float, sex: str = "male") -> float:
    if not (duration_min and avg_hr and max_hr and max_hr > rest_hr):
        return 0.0
    hrr = max(0.0, min(1.0, (avg_hr - rest_hr) / (max_hr - rest_hr)))
    k, b = (0.86, 1.67) if sex == "female" else (0.64, 1.92)
    return duration_min * hrr * k * math.exp(b * hrr)


def load_series(daily_load: dict[str, float], days: int = 120, end: dt.date | None = None) -> list[dict]:
    """CTL/ATL/TSB + ACWR per day for the last `days` days."""
    end = end or dt.date.today()
    start = end - dt.timedelta(days=days + 42)
    ctl = atl = 0.0
    out, window = [], []
    d = start
    while d <= end:
        load = daily_load.get(d.isoformat(), 0.0)
        ctl += (load - ctl) / 42
        atl += (load - atl) / 7
        window.append(load)
        acute = sum(window[-7:]) / 7
        chronic = sum(window[-28:]) / min(28, len(window))
        if d > end - dt.timedelta(days=days):
            out.append({"date": d.isoformat(), "load": round(load, 1), "ctl": round(ctl, 1), "atl": round(atl, 1),
                        "tsb": round(ctl - atl, 1), "acwr": round(acute / chronic, 2) if chronic > 0 else None})
        d += dt.timedelta(days=1)
    return out


@dataclass
class Readiness:
    status: str  # green | amber | red | unknown
    reasons: list[str]
    hrv_7d: float | None = None
    hrv_baseline: float | None = None
    swc_low: float | None = None
    swc_high: float | None = None
    score: int | None = None
    components: list[dict] | None = None
    confidence: str = "limited"
    as_of: str | None = None
    missing_inputs: list[str] | None = None
    illness: bool = False

    def to_dict(self) -> dict:
        return self.__dict__


WEIGHTS = {"hrv": 0.35, "sleep": 0.2, "rhr": 0.15, "load": 0.15, "feel": 0.15}
GARMIN_HRV = {"BALANCED": 75, "UNBALANCED": 50, "LOW": 35, "POOR": 25}
RANK = {"unknown": 0, "green": 1, "amber": 2, "red": 3}


def _clip(x: float) -> int:
    return int(round(max(0.0, min(100.0, x))))


def score_status(score: int) -> str:
    return "green" if score >= 65 else "amber" if score >= 45 else "red"


def readiness(wellness: list[dict], today: dt.date | None = None, load_today: dict | None = None) -> Readiness:
    """wellness rows: {date, hrv_rmssd, rest_hr, sleep_score, sleep_hours, hrv_status, feel, legs};
    load_today: {tsb, acwr} of today (optional)."""
    today = today or dt.date.today()
    d0 = today.isoformat()
    rows = sorted((w for w in wellness if w.get("date") and w["date"] <= d0), key=lambda w: w["date"])
    hrv = [(w["date"], math.log(w["hrv_rmssd"])) for w in rows if w.get("hrv_rmssd")]
    reasons: list[str] = []
    status = "unknown"
    out = Readiness(status, reasons, as_of=d0)
    cutoff60 = (today - dt.timedelta(days=60)).isoformat()
    cutoff7 = (today - dt.timedelta(days=7)).isoformat()
    base = [v for d, v in hrv if d >= cutoff60]
    recent = [v for d, v in hrv if d > cutoff7]
    if len(base) >= 14 and len(recent) >= 3:
        mu, sd = statistics.mean(base), statistics.pstdev(base)
        r7 = statistics.mean(recent)
        lo, hi = mu - 0.5 * sd, mu + 0.5 * sd
        out.hrv_7d, out.hrv_baseline = round(math.exp(r7), 1), round(math.exp(mu), 1)
        out.swc_low, out.swc_high = round(math.exp(lo), 1), round(math.exp(hi), 1)
        if r7 < lo and hrv[-1][0] == d0:
            status = "amber"
            reasons.append(_("training.load.sevenDayHrvAverage"))
            if recent[-1] < mu - 1.0 * sd:
                status = "red"
                reasons.append(_("training.load.todaySHrvVery"))
        elif hrv[-1][0] == d0:
            status = "green"
            reasons.append(_("training.load.hrvWithinAboveNormal"))
    else:
        reasons.append(_("training.load.notEnoughHrvData"))

    rhr = [(w["date"], w["rest_hr"]) for w in rows if w.get("rest_hr")]
    base_rhr = [v for d, v in rhr if d >= cutoff60]
    if len(base_rhr) >= 14 and rhr[-1][0] == d0:
        if rhr[-1][1] >= statistics.mean(base_rhr) + 5:
            reasons.append(_("training.load.restingHrFiveBpm"))
            status = "amber" if status in ("green", "unknown") else status
    sleep = [w for w in rows if w.get("sleep_score") is not None and w["date"] == d0]
    if sleep and sleep[-1]["sleep_score"] < 50:
        reasons.append(_("training.load.poorSleepLastNight"))
        status = "amber" if status in ("green", "unknown") else status
    out.status = status
    _score(out, rows, today, load_today, base, recent)
    return out


def _score(out: Readiness, rows: list[dict], today: dt.date, load_today: dict | None,
           base: list[float], recent: list[float]) -> None:
    """Fill out.score/components and tighten out.status with the composite (never loosens an HRV red)."""
    comps: list[dict] = []
    d0, d1 = today.isoformat(), (today - dt.timedelta(days=1)).isoformat()
    fresh = [w for w in rows if w["date"] in (d0, d1)]
    def observation(*keys):
        return next(((w, k) for w in reversed(fresh) for k in keys if w.get(k) is not None), ({}, keys[0]))

    def add(key, label, score, value, row, field, baseline=None):
        comps.append({"key": key, "label": label, "score": score, "value": value,
                      "date": row.get("date"), "source": row.get(f"{field}_source"), "baseline_days": baseline})

    row, field = observation("hrv_rmssd")
    if len(base) >= 14 and recent and row.get(field):
        mu, sd = statistics.mean(base), max(statistics.pstdev(base), 0.03)
        z = 0.5 * (statistics.mean(recent) - mu) / sd + 0.5 * (recent[-1] - mu) / sd
        where = _("training.load.belowNormal") if z < -0.5 else _("training.load.aboveNormal") if z > 0.5 else _("training.load.normal")
        add("hrv", "HRV", _clip(70 + 20 * z), f"{math.exp(recent[-1]):.0f} ms · {where}", row, field, len(base))
    else:
        row, field = observation("hrv_status")
        if row.get(field) in GARMIN_HRV:
            add("hrv", "HRV", GARMIN_HRV[row[field]], str(row[field]).lower(), row, field, len(base))
    row, field = observation("sleep_score", "sleep_hours")
    if field == "sleep_score" and row.get(field) is not None:
        add("sleep", _("training.load.sleep"), _clip(row[field]), f"{row[field]:.0f}/100", row, field)
    elif row.get(field):
        add("sleep", _("training.load.sleep"), _clip(25 * (row[field] - 4)), f"{row[field]:.1f} h", row, field)
    rhr_base = [w["rest_hr"] for w in rows if w.get("rest_hr") and w["date"] >= (today - dt.timedelta(days=60)).isoformat()]
    row, field = observation("rest_hr")
    if row.get(field) and len(rhr_base) >= 7:
        delta = row[field] - statistics.mean(rhr_base)
        where = (_("training.load.aboveUsual", n=round(delta)) if round(delta) > 0
                 else _("training.load.belowUsual", n=-round(delta)) if round(delta) < 0 else _("training.load.normal"))
        add("rhr", _("training.load.restingHr"), _clip(75 - 8 * delta),
            f"{row[field]:.0f} { _('training.load.bpm')} · {where}", row, field, len(rhr_base))
    if load_today and load_today.get("tsb") is not None and load_today.get("date", d0) == d0:
        tsb, acwr = load_today["tsb"], load_today.get("acwr")
        sc = 80 if tsb >= -5 else 75 + 2 * (tsb + 5)
        if acwr and acwr > 1.5:
            sc -= 15
        # plain words instead of TSB/ACWR: how hard the last days were compared with what you're used to
        word = (_("training.load.risingFast") if acwr and acwr > 1.5 else _("training.load.fresh") if tsb >= -5 else _("training.load.normal") if tsb >= -20 else _("training.load.heavy"))
        add("load", _("training.load.recentTraining"), _clip(sc), word, {"date": d0, "load_source": "activities"}, "load")
    feel = [w for w in rows if w["date"] == d0 and (w.get("feel") or w.get("legs") or w.get("sick"))]
    if feel:
        f = feel[-1]
        scale = {1: 15, 2: 35, 3: 60, 4: 80, 5: 95}
        vals = [scale[int(f[k])] for k in ("feel", "legs") if f.get(k) and int(f[k]) in scale]
        if vals:
            add("feel", _("training.load.feel"), _clip(sum(vals) / len(vals)), _("training.load.todaySCheck"), f, "feel")
        if f.get("sick"):
            out.reasons.append(_("training.load.markedReIllRest"))
            out.status = "red"
            out.illness = True
    out.components = comps
    present = {c["key"] for c in comps}
    out.missing_inputs = [key for key in WEIGHTS if key not in present and not (key == "feel" and out.illness)]
    physiological = [c for c in comps if c["key"] in ("hrv", "sleep", "rhr")]
    current = [c for c in physiological if c["date"] == d0 and
               (c["key"] == "sleep" or (c["baseline_days"] or 0) >= 14)]
    signals = physiological + [c for c in comps if c["key"] == "feel"]
    if len(current) >= 2 and "load" in present:
        out.confidence = "high"
    elif len(signals) >= 2 and any(c["date"] == d0 for c in signals):
        out.confidence = "moderate"
    if not comps or (len(comps) == 1 and comps[0]["key"] == "load"):
        return
    wsum = sum(WEIGHTS[c["key"]] for c in comps)
    out.score = _clip(sum(WEIGHTS[c["key"]] * c["score"] for c in comps) / wsum)
    st = score_status(out.score)
    if RANK[st] > RANK[out.status] or out.status == "unknown":
        if out.status != "unknown" and st != out.status:
            weak = min(comps, key=lambda c: c["score"])
            out.reasons.append(_("training.load.overallScore100Lowest", score=out.score, what=weak["label"].lower(), value=weak["value"]))
        out.status = st


def estimate_vdot_from_run(distance_m: float, duration_s: float, avg_hr: float, rest_hr: float, max_hr: float) -> float | None:
    """VO2max estimate from a steady run. Only meaningful for continuous efforts
    at 60-90% HRR, > 20 min (HR drift and terrain add noise)."""
    if not (distance_m and duration_s and avg_hr and max_hr) or duration_s < 20 * 60:
        return None
    hrr = (avg_hr - rest_hr) / (max_hr - rest_hr)
    if not 0.6 <= hrr <= 0.9:
        return None
    v = distance_m / (duration_s / 60)
    vo2 = vo2_cost(v)
    return (vo2 - 3.5) / hrr + 3.5


def estimate_vdot(activities: list[dict], rest_hr: float, max_hr: float, days: int = 42, *, today: dt.date | None = None) -> dict | None:
    """Median VDOT estimate over recent qualifying runs (robust to outliers)."""
    end = today or dt.date.today()
    cutoff = (end - dt.timedelta(days=days)).isoformat()
    vals = []
    for a in activities:
        if not cutoff <= a.get("date", "") <= end.isoformat() or a.get("sport") != "running":
            continue
        v = estimate_vdot_from_run(a.get("distance_m"), a.get("duration_s"), a.get("avg_hr"), rest_hr, max_hr)
        if v and 20 < v < 85:
            vals.append(v)
    if len(vals) < 3:
        return None
    return {"vdot": round(statistics.median(vals), 1), "n_runs": len(vals)}


def hr_zones(max_hr: int, rest_hr: int, lthr: int | None = None) -> list[dict]:
    """5 zones. If LTHR known use Friel %LTHR; otherwise Karvonen %HRR."""
    if lthr:
        bounds = [(0, .85), (.85, .89), (.90, .94), (.95, .99), (1.0, 1.06)]
        return [{"zone": i + 1, "low": round(lthr * a), "high": round(lthr * b)} for i, (a, b) in enumerate(bounds)]
    bounds = [(.50, .60), (.60, .70), (.70, .80), (.80, .90), (.90, 1.0)]
    r = max_hr - rest_hr
    return [{"zone": i + 1, "low": round(rest_hr + r * a), "high": round(rest_hr + r * b)} for i, (a, b) in enumerate(bounds)]


def rmssd(rr_ms: list[float]) -> float | None:
    """RMSSD from RR intervals (ms) with simple artefact filter (>20% change from previous)."""
    clean = [rr_ms[0]] if rr_ms else []
    for rr in rr_ms[1:]:
        if 300 < rr < 2000 and abs(rr - clean[-1]) / clean[-1] < 0.2:
            clean.append(rr)
    if len(clean) < 30:
        return None
    diffs = [(b - a) ** 2 for a, b in zip(clean, clean[1:])]
    return math.sqrt(sum(diffs) / len(diffs))
