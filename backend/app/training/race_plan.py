"""Race-day strategy: per-km target paces on the real course profile, heat, fuelling.

Pacing by even effort, not even pace. On hilly courses the fastest finish comes from keeping metabolic
power roughly constant: slower on the climbs, faster on the descents (Minetti et al. 2002 energy
cost of running vs gradient; even-effort pacing beats even pace on undulating courses, Townshend
et al. 2010). Minetti's lab costs overstate the effect at race speed (HR-based grade-adjusted
pace models such as Strava's 2017 GAP show a smaller uphill penalty), and the downhill saving is
not fully usable (eccentric load, foot speed): we take 80 % of the uphill cost and 50 % of the
downhill saving; grades are clipped to ±12-15 %.

Start: the first 1-2 km a little conservative (crowded start, lactate build-up of a fast start
costs more later; Abbiss & Laursen 2008). The total stays on target: the rest is a hair faster.
Heat: Hadley rule (see heat.py). Fuelling: 30-60 g CHO/h for 1-2.5 h efforts and mouth rinse/gel
before 75 min (Jeukendrup 2014, ACSM 2016); carb loading 7-10 g/kg/day 24-36 h before races
> 90 min (Burke 2011).
"""

from __future__ import annotations

import math
import xml.etree.ElementTree as ET

from ..i18n import N_, _, translate_saved_message
from ..units import MILE_M

# ---------------------------------------------------------------- course profiles


def _haversine(a: tuple[float, float], b: tuple[float, float]) -> float:
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * 6371000 * math.asin(math.sqrt(h))


def parse_track(filename: str, content: bytes) -> list[tuple[float, float, float | None]]:
    """(lat, lon, ele) points from GPX (trk/rte), TCX or KML LineString."""
    root = ET.fromstring(content)
    pts: list[tuple[float, float, float | None]] = []
    for el in root.iter():
        tag = el.tag.rsplit("}", 1)[-1]
        if tag in ("trkpt", "rtept") and el.get("lat"):
            ele = next((c.text for c in el if c.tag.rsplit("}", 1)[-1] == "ele"), None)
            pts.append((float(el.get("lat")), float(el.get("lon")), float(ele) if ele else None))
        elif tag == "Trackpoint":
            lat = lon = ele = None
            for c in el.iter():
                t = c.tag.rsplit("}", 1)[-1]
                if t == "LatitudeDegrees":
                    lat = float(c.text)
                elif t == "LongitudeDegrees":
                    lon = float(c.text)
                elif t == "AltitudeMeters":
                    ele = float(c.text)
            if lat is not None and lon is not None:
                pts.append((lat, lon, ele))
        elif tag == "coordinates" and el.text and not pts:
            for tok in el.text.split():
                parts = tok.split(",")
                if len(parts) >= 2:
                    pts.append((float(parts[1]), float(parts[0]), float(parts[2]) if len(parts) > 2 and float(parts[2]) != 0 else None))
    if len(pts) < 2:
        raise ValueError(_("race.strategy.noCourseFoundTrk", file=filename))
    return pts


def fill_elevation(pts: list[tuple[float, float, float | None]]) -> list[tuple[float, float, float | None]]:
    """Tracks without altitude (KML, drawn routes): look it up in Open-Meteo's free elevation API
    (Copernicus DEM 90 m), sampling every ~50 m."""
    if sum(1 for p in pts if p[2] is not None) > len(pts) * 0.8:
        return pts
    import httpx

    keep = [0]
    acc = 0.0
    for i in range(1, len(pts)):
        acc += _haversine(pts[i - 1][:2], pts[i][:2])
        if acc >= 50 or i == len(pts) - 1:
            keep.append(i)
            acc = 0.0
    sample = [pts[i] for i in keep]
    eles: list[float] = []
    for j in range(0, len(sample), 100):
        chunk = sample[j:j + 100]
        r = httpx.get("https://api.open-meteo.com/v1/elevation", timeout=20, params={
            "latitude": ",".join(f"{p[0]:.5f}" for p in chunk), "longitude": ",".join(f"{p[1]:.5f}" for p in chunk)})
        r.raise_for_status()
        eles += r.json()["elevation"]
    return [(p[0], p[1], e) for p, e in zip(sample, eles)]


def profile_from_track(pts: list[tuple[float, float, float | None]]) -> list[list[float]]:
    """[[distance_m, elevation_m], ...] every ~100 m, elevation smoothed (GPS altitude is noisy)."""
    d = 0.0
    raw: list[tuple[float, float]] = []
    last_ele = next((p[2] for p in pts if p[2] is not None), 0.0)
    for i, p in enumerate(pts):
        if i:
            d += _haversine(pts[i - 1][:2], p[:2])
        last_ele = p[2] if p[2] is not None else last_ele
        raw.append((d, last_ele))
    out: list[list[float]] = []
    j = 0
    x = 0.0
    while x <= d:
        while j < len(raw) - 2 and raw[j + 1][0] < x:
            j += 1
        (d0, e0), (d1, e1) = raw[j], raw[min(j + 1, len(raw) - 1)]
        e = e0 if d1 <= d0 else e0 + (e1 - e0) * (x - d0) / (d1 - d0)
        out.append([round(x, 1), e])
        x += 100.0
    if out[-1][0] < d:
        out.append([round(d, 1), raw[-1][1]])
    sm = [p[1] for p in out]  # 300 m centred moving average
    for i in range(len(out)):
        win = sm[max(0, i - 1):i + 2]
        out[i][1] = round(sum(win) / len(win), 1)
    return out


def course_coords(pts: list[tuple[float, float, float | None]], max_n: int = 400) -> list[list[float]]:
    step = max(1, len(pts) // max_n)
    out = [[round(p[0], 5), round(p[1], 5)] for p in pts[::step]]
    if out[-1] != [round(pts[-1][0], 5), round(pts[-1][1], 5)]:
        out.append([round(pts[-1][0], 5), round(pts[-1][1], 5)])
    return out


# Approximate Behobia-San Sebastián profile from the organiser's km-by-km description (192 m D+;
# Irun / Arretxe, Gaintxurizketa 2 km at ~3 %, Capuchinos 450 m at 5 %, Miracruz 1.5 km at 3 %).
# Upload the official GPX for the exact profile.
_BEHOBIA = [(0, 5), (1000, 8), (2000, 25), (3000, 45), (3400, 55), (4000, 45), (5000, 30), (5600, 36), (6000, 42),
            (7000, 70), (8000, 98), (9000, 70), (10000, 42), (11000, 16), (12000, 12), (12600, 14), (13050, 36),
            (13600, 30), (14000, 18), (15000, 12), (16000, 15), (17000, 55), (18000, 24), (18800, 8), (19200, 12),
            (20000, 6)]
_BEHOBIA_NOTES = {
    2: N_("race.strategy.irunGentleClimbThrough"),
    3: N_("race.strategy.steepClimbOutIrun"),
    5: N_("race.strategy.downhillRecoverLoosenUp"),
    7: N_("race.strategy.gaintxurizketaTwoKmThree"),
    8: N_("race.strategy.topGaintxurizketa200M"),
    9: N_("race.strategy.longDescentErrenteriaUse"),
    12: N_("race.strategy.flatThroughErrenteriaGood"),
    13: N_("race.strategy.capuchinos450MFive"),
    16: N_("race.strategy.trintxerpeHerreraGetReady"),
    17: N_("race.strategy.altoDeMiracruzOne"),
    18: N_("race.strategy.downhillThroughAtegorrietaNow"),
    20: N_("race.strategy.zurriolaBoulevardEmptyTank"),
}


def _interp(points: list[tuple[float, float]], total: float) -> list[list[float]]:
    out = []
    x = 0.0
    j = 0
    while x <= total + 1e-6:
        while j < len(points) - 2 and points[j + 1][0] < x:
            j += 1
        (d0, e0), (d1, e1) = points[j], points[j + 1]
        out.append([x, round(e0 + (e1 - e0) * (x - d0) / (d1 - d0), 1)])
        x += 100.0
    return out


BUILTIN = {
    "behobia": {"name": "Behobia-San Sebastián", "distance_m": 20000, "approx": True,
                "profile": _interp(_BEHOBIA, 20000), "notes": _BEHOBIA_NOTES, "start": [43.3373, -1.7581],
                "start_time": "10:30"},
}


def builtin_for(name: str) -> dict | None:
    n = (name or "").lower()
    return BUILTIN["behobia"] if "behobia" in n else None


def flat_profile(distance_m: float) -> list[list[float]]:
    return [[min(x * 100.0, distance_m), 0.0] for x in range(int(distance_m // 100) + 1)] + \
        ([[distance_m, 0.0]] if distance_m % 100 else [])


# ---------------------------------------------------------------- pacing


def minetti_cost(g: float) -> float:
    """Energy cost of running (J/kg/m) at gradient g (fraction), Minetti et al. 2002."""
    return 155.4 * g**5 - 30.4 * g**4 - 43.3 * g**3 + 46.3 * g**2 + 19.5 * g + 3.6


def effort_factor(g: float) -> float:
    """Time multiplier vs flat for equal effort: 80 % of the uphill cost, half the downhill saving."""
    g = max(-0.12, min(0.15, g))
    f = minetti_cost(g) / minetti_cost(0.0)
    return 1 + 0.8 * (f - 1) if g >= 0 else 1 - 0.5 * (1 - f)


def course_factor(profile: list[list[float]]) -> float:
    """Course time / flat time at equal effort (1.03 = this course costs ~3 % vs flat)."""
    tot = num = 0.0
    for (d0, e0), (d1, e1) in zip(profile, profile[1:]):
        L = d1 - d0
        if L <= 0:
            continue
        tot += L
        num += L * effort_factor((e1 - e0) / L)
    return num / tot if tot else 1.0


def gain_loss(profile: list[list[float]]) -> tuple[float, float]:
    up = sum(max(0.0, b[1] - a[1]) for a, b in zip(profile, profile[1:]))
    down = sum(max(0.0, a[1] - b[1]) for a, b in zip(profile, profile[1:]))
    return round(up), round(down)


START_EASE = {0: 0.02, 1: 0.008}  # km index -> extra % slower (crowded start, avoid the fast-start penalty)


def pace_plan(profile: list[list[float]], target_s: float, notes: dict | None = None, *, segment_m: float = 1000.) -> dict:
    """Same exact course/effort model, reaggregated at real kilometre AND native boundaries."""
    distance = profile[-1][0]
    pieces = []
    for (a, ea), (b, eb) in zip(profile, profile[1:]):
        if b <= a:
            continue
        grade = (eb - ea) / (b - a)
        cuts = sorted({a, b, *(x * 1000. for x in range(int(a // 1000) + 1, math.ceil(b / 1000)))})
        for left, right in zip(cuts, cuts[1:]):
            weight = effort_factor(grade) * (1 + START_EASE.get(int((left + 1e-6) // 1000), 0.))
            pieces.append((left, right, grade, weight))
    k = target_s / sum((b - a) * weight for a, b, _, weight in pieces)

    def aggregate(size):
        rows = {}
        for a, b, grade, weight in pieces:
            cuts = [a]
            boundary = (math.floor(a / size + 1e-9) + 1) * size
            while boundary < b - 1e-9:
                cuts.append(boundary)
                boundary += size
            cuts.append(b)
            for left, right in zip(cuts, cuts[1:]):
                idx = int(math.floor(left / size + 1e-9))
                r = rows.setdefault(idx, {"segment": idx + 1, "from_m": idx * size, "to_m": min((idx + 1) * size, distance),
                                          "time": 0., "up": 0., "down": 0., "max_grade": 0.})
                length = right - left
                r["time"] += length * weight * k
                r["up"] += max(0., grade * length)
                r["down"] += max(0., -grade * length)
                r["max_grade"] = max(r["max_grade"], grade * 100, key=abs)
        out, cum = [], 0.
        for r in rows.values():
            length = r["to_m"] - r["from_m"]
            cum += r["time"]
            net = r["up"] - r["down"]
            # Landmark locations stay canonical, even when aggregated into mile rows.
            landmarks = [{"at_m": (int(n) - 1) * 1000, "note": _n(text)} for n, text in (notes or {}).items()
                         if r["from_m"] <= (int(n) - 1) * 1000 < r["to_m"]]
            out.append({"segment": r["segment"], "from_m": r["from_m"], "to_m": r["to_m"], "distance_m": length,
                        "pace_s": r["time"] / length * 1000, "split_s": r["time"], "cum_s": cum,
                        "gain_m": r["up"], "loss_m": r["down"], "grade_pct": round(net / length * 100, 1),
                        "max_grade_pct": round(r["max_grade"], 1), "landmarks": landmarks,
                        "terrain": "subida" if net / length > .012 else "bajada" if net / length < -.012 else "llano",
                        "note": " · ".join(x["note"] for x in landmarks) or None})
        return out

    kms = [{**row, "km": row["segment"]} for row in aggregate(1000.)]
    segments = aggregate(segment_m)
    half_s = sum(max(0., min(b, distance / 2) - a) * weight * k for a, b, _, weight in pieces if a < distance / 2)
    return {"kms": kms, "segments": segments, "segment_unit": "imperial" if segment_m == MILE_M else "metric",
            "total_s": round(target_s), "avg_pace_s": target_s / distance * 1000, "flat_pace_s": k * 1000,
            "half_s": half_s, "course_factor": round(course_factor(profile), 4)}


TERRAIN = {"subida": N_("race.strategy.uphill"), "bajada": N_("race.strategy.downhill"), "llano": N_("race.strategy.flat")}  # ids stay Spanish (API data)


def _n(note: str | None) -> str | None:
    return translate_saved_message(note) if note else note


def fuel_quantities(total_s: float, weight_kg: float | None, distance_m: float) -> dict:
    h = total_s / 3600
    fractions = (0.33, 0.66) if h >= 1.4 else (0.45,) if h >= 1 else ()
    return {"carb_loading_g": round(weight_kg * 8) if weight_kg and h >= 1.5 else None,
            "breakfast_carbs_g": [round(weight_kg), round(weight_kg * 2)] if weight_kg else None,
            "breakfast_before_s": [9000, 10800], "gels": len(fractions), "during_carbs_g": 25 * len(fractions),
            "gel_distances_m": [distance_m * fraction for fraction in fractions]}


def fuelling(total_s: float, weight_kg: float | None, distance_m: float) -> list[str]:
    h = total_s / 3600
    quantities = fuel_quantities(total_s, weight_kg, distance_m)
    tips = []
    if h >= 1.5:
        grams = quantities["carb_loading_g"]
        tips.append(_("race.strategy.carbLoadingSevenTen", grams=f" (≈{grams} g)" if grams is not None else ""))
    else:
        tips.append(_("race.strategy.normalCarbRichDinner"))
    tips.append(_("race.strategy.breakfastTwoFiveThree"))
    if h >= 1.0:
        at = [round(m / 1000) for m in quantities["gel_distances_m"]]
        tips.append(_("race.strategy.duringGelSG",
                       n=quantities["gels"], g=quantities["during_carbs_g"], kms=f" {_("race.strategy.and")} ".join(map(str, at))))
    else:
        tips.append(_("race.strategy.duringUnderHourRinsing"))
    tips.append(_("race.strategy.sipAidStationsAccording"))
    return tips


def strategy_tips(total_s: float, cf: float, heat_pct: float) -> list[str]:
    tips = [
        _("race.strategy.runHillsEffortPace"),
        _("race.strategy.firstKmBitSlower"),
        _("race.strategy.watchAveragePerSection"),
    ]
    if cf > 1.01:
        tips.append(_("race.strategy.courseCostsMoreThan", pct=f"{(cf - 1) * 100:.1f}"))
    if heat_pct > 0:
        tips.append(_("race.strategy.heatForecastTargetSlowed", pct=f"{heat_pct:.1f}"))
    return tips


def watch_steps(kms: list[dict], tolerance_s: float = 6.0, unit_system: str = "metric") -> list[dict]:
    """Garmin steps: one distance step per km (pace window ±tolerance) — the watch alerts per km."""
    steps = []
    for x in kms:
        steps.append({"kind": "run", "duration_type": "distance", "duration_value": x["distance_m"],
                      "pace_slow": round(x["pace_s"] + tolerance_s, 1), "pace_fast": round(x["pace_s"] - tolerance_s, 1),
                      "zone": None, "note": f"{'Mi' if unit_system == 'imperial' else 'Km'} {x.get('segment', x.get('km'))}: {x['note'] or _(TERRAIN[x['terrain']])}"[:120]})
    return steps
