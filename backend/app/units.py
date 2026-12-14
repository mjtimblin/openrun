"""Presentation and versioned prescription units. All numbers crossing APIs stay metric."""
from __future__ import annotations

import math
import re
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal

from .i18n import _

MILE_M = 1609.344
LB_KG = 0.45359237
FOOT_M = 0.3048
METRIC_POLICY = "metric-v1"
IMPERIAL_POLICY = "imperial-v1"


def validate_unit_system(value: str) -> str:
    if value not in ("metric", "imperial"):
        raise ValueError(_("settings.invalidUnitSystem"))
    return value


def distance(meters: float, units: str = "metric") -> str:
    """Round presentation only; prescriptions and stored values stay exact."""
    value, unit = (meters / MILE_M, "mi") if units == "imperial" else (
        (meters / 1000, "km") if abs(meters) >= 1000 else (meters, "m")
    )
    label = format(Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP), "f")
    return label.rstrip("0").rstrip(".") + " " + unit


def pace(seconds_per_km: float, units: str = "metric") -> str:
    s = round(seconds_per_km * (MILE_M / 1000 if units == "imperial" else 1))
    return f"{s // 60}:{s % 60:02d}/{'mi' if units == 'imperial' else 'km'}"


def pace_range(a: float, b: float, units: str = "metric") -> str:
    """Human-facing range, fastest first; numeric slow/fast fields stay unchanged."""
    return f"{pace(min(a, b), units)}–{pace(max(a, b), units)}"


PACE_RANGE_INSTRUCTION = (
    "Always write pace ranges fastest first (lower seconds per distance first). "
    "For imperial, write 10:12–11:40 min/mi, never 11:40–10:12 min/mi. "
    "For metric, write 6:20–7:15 min/km, never 7:15–6:20 min/km. "
    "Keep named numeric slow/fast fields unchanged."
)


def elevation(meters: float, units: str = "metric") -> str:
    return f"{round(meters / FOOT_M)} ft" if units == "imperial" else f"{meters:g} m"


def time_symbols(text: str, units: str = "metric") -> str:
    """Render trusted generated text only; never rewrite user-authored prose."""
    if units != "imperial":
        return text
    return re.sub(r"min(?=\d)", "min ", text.replace("′", " min").replace("″", " s"))


def duration(seconds: float) -> str:
    h, remaining = divmod(seconds, 3600)
    m, s = divmod(remaining, 60)
    parts = [f"{h:g} h" if h else "", f"{m:g} min" if m else "",
             f"{s:g} s" if s or not (h or m) else ""]
    return " ".join(part for part in parts if part)


@dataclass(frozen=True)
class DistancePolicy:
    version: str = METRIC_POLICY

    def __post_init__(self):
        if self.version not in (METRIC_POLICY, IMPERIAL_POLICY):
            raise ValueError(f"Unknown prescription policy: {self.version}")

    @property
    def imperial(self) -> bool:
        return self.version == IMPERIAL_POLICY

    @property
    def units(self) -> str:
        return "imperial" if self.imperial else "metric"

    def rep(self, meters: float) -> float:
        """Select native reps BEFORE dose/budget calculations, never measured/race distances.

        Implementation decisions: 300/600/1000/1200 m -> 0.1875/0.375/0.625/0.75 mi;
        longer reps use quarter-mile increments. Equal-distance recoveries use the same catalog.
        """
        if not self.imperial:
            return meters
        catalog = {100: .06, 200: .125, 300: .1875, 400: .25, 600: .375,
                   800: .5, 1000: .625, 1200: .75, 1600: 1}
        miles = catalog.get(meters)
        if miles is None:
            miles = max(.0625, math.floor(meters / MILE_M * 4 + 1e-9) / 4)
        return miles * MILE_M

    def floor_km(self, km: float, step_km: float = .5) -> float:
        """Native easy/long/block increments: quarter miles, always DOWN to respect caps.

        Warmups/cooldowns use half/quarter miles via this same rule. Tiny padding uses
        sixteenth miles; no upward minimum is imposed on an exhausted budget.
        """
        step = (.25 if step_km >= .25 else .0625) * MILE_M / 1000 if self.imperial else step_km
        return max(0, math.floor(km / step + 1e-9) * step)


def policy_for(units: str) -> str:
    return IMPERIAL_POLICY if validate_unit_system(units) == "imperial" else METRIC_POLICY
