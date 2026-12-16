"""Account-scoped measurement vocabulary at the model boundary."""
from __future__ import annotations

import hashlib
import re
import sqlite3
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from threading import RLock

from sqlalchemy import create_engine, text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.pool import NullPool
from sqlmodel import Session, select

from ..db import Meta
from ..tenancy import current_user_id
from ..units import FOOT_M, LB_KG, MILE_M, pace, pace_range

CONTRACT_VERSION = 1
INSTRUCTIONS = ("Use the supplied measurement labels and values exactly; label paces, fastest first in ranges. "
                "If a measurement is ambiguous, ask for clarification in the configured units.")


class ToolInputError(ValueError):
    """A controlled message safe to return across model-facing transports."""


class ContextChanged(ToolInputError):
    pass


def tool_error(error: Exception) -> str:
    if isinstance(error, ToolInputError):
        return str(error)
    return "The tool could not complete the request."


# Match explicit measurement tokens, not ordinary words such as English 'in' or Spanish 'mi'.
_WORD_QUANTITY = (r"\b(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|"
                  r"thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|"
                  r"sixty|seventy|eighty|ninety|hundred|thousand|half|quarter|zero|un|una|uno|dos|tres|"
                  r"cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|veinti\w*|"
                  r"veinte|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento|mil|medio|media|cero)"
                  r"(?:\s+(?:an?|of|de))?[\s-]+")
_METRIC_WORDS = (r"km|cm|mm|kg|kph|kilometers?|kilometres?|kil[oó]metros?|meters?|metres?|metros?|centimeters?|"
                 r"centimetres?|cent[ií]metros?|kilograms?|kilogramos?|kilos?|"
                 r"(?:degrees?\s+|grados?\s+)(?:c|celsius)|celsius")
_IMPERIAL_WORDS = (r"mph|lbs?|ft|yd|miles?|millas?|yards?|yardas?|feet|foot(?!\s+(?:injury|pain|issue|problem)\b)|"
                   r"pies|inches?|pulgadas?|pounds?|libras?|"
                   r"(?:degrees?\s+|grados?\s+)(?:f|fahrenheit)|fahrenheit")
_METRIC = (r"(?:/\s*|(?:per|por|in|en)\s+)(?:kms?|kil[oó]metr\w*)\b|"
           r"\d[\s-]*(?:km(?:\s*/\s*h)?|kms|kilometers?|kilometres?|kil[oó]metros?|kph|"
           r"m|meters?|metres?|metros?|cm|cent[ií]metros?|mm|kg|kilos?|kilograms?|kilogramos?|"
           r"°\s*c|(?:degrees?\s+|grados?\s+)c|(?:degrees?\s+|grados?\s+)?celsius)\b")
_IMPERIAL = (r"(?:/\s*|(?:per|por|in|en)\s+)(?:miles?|millas?)\b|/\s*mi\b|"
             r"\d[\s-]*(?:mi|miles?|millas?|yd|yards?|yardas?|ft|feet|foot|pies|inches?|pulgadas?|"
             r"lbs?|pounds?|libras?|mph|°\s*f|(?:degrees?\s+|grados?\s+)f|(?:degrees?\s+|grados?\s+)?fahrenheit)\b|"
             r"\d(?:\s*in\.(?!\w)|\s*″)")
_METRIC += rf"|{_WORD_QUANTITY}(?:{_METRIC_WORDS})\b"
_IMPERIAL += rf"|{_WORD_QUANTITY}(?:{_IMPERIAL_WORDS})\b"
_FOREIGN_MEASUREMENTS = {"metric": re.compile(_IMPERIAL, re.I), "imperial": re.compile(_METRIC, re.I)}
_ANY_MEASUREMENT = re.compile(f"{_METRIC}|{_IMPERIAL}", re.I)
_PACE_UNIT = r"(?:\s*min)?(?:\s*/\s*|\s+(?:per|por)\s+)(?:km|mi|kilometers?|kilometres?|kil[oó]metros?|miles?|millas?)\b"
_PACE_RANGE = re.compile(rf"\b(\d+):([0-5]\d)(?:{_PACE_UNIT})?\s*(?:[–—-]|\b(?:to|a)\b)\s*"
                         rf"(\d+):([0-5]\d){_PACE_UNIT}", re.I)

_MEMORY_SETTINGS_LOCK = RLock()
_SETTINGS_LOCK_NAMESPACE = 0x4F52554E  # "ORUN", reserved for unit settings


@contextmanager
def unit_settings_guard(s: Session):
    """Serialize unit changes against tool writes, including across service commits."""
    engine = s.get_bind().engine
    if engine.dialect.name == "postgresql":
        keys = {"namespace": _SETTINGS_LOCK_NAMESPACE, "uid": current_user_id()}
        # Hold the lock on a fresh connection across commits without occupying a
        # second slot in the application pool. Closing it also releases the lock.
        lock_engine = create_engine(engine.url, poolclass=NullPool, isolation_level="AUTOCOMMIT")
        with lock_engine.connect() as conn:
            conn.execute(text("SELECT pg_advisory_lock(:namespace, :uid)"), keys)
            try:
                yield
            finally:
                conn.execute(text("SELECT pg_advisory_unlock(:namespace, :uid)"), keys)
        return

    database = engine.url.database
    if not database or database == ":memory:" or engine.url.query.get("mode") == "memory":
        with _MEMORY_SETTINGS_LOCK:
            yield
        return

    # SQLite has no connection-scoped advisory locks. Lock a sidecar shared by
    # every process using this database without holding SQLite's writer lock.
    path = Path(database.removeprefix("file:")).resolve()
    with closing(sqlite3.connect(path.with_name(f"{path.name}.units-lock"), timeout=120)) as lock:
        lock.execute("BEGIN EXCLUSIVE")
        yield


@dataclass(frozen=True)
class Measurements:
    units: str
    revision: str

    @classmethod
    def resolve(cls, s: Session) -> Measurements:
        # Select the value, rather than a cached ORM instance, when rechecking a turn.
        stored = s.exec(select(Meta.value).where(Meta.user_id == current_user_id(), Meta.key == "settings")).first() or {}
        units = "imperial" if stored.get("unit_system") == "imperial" else "metric"
        generation = stored.get("_unit_generation", 0)
        fingerprint = f"{CONTRACT_VERSION}:{current_user_id()}:{generation}:{units}"
        return cls(units, hashlib.sha256(fingerprint.encode()).hexdigest())

    def check(self, s: Session, *, write: bool = False) -> None:
        if write:
            # Match settings updates' lock order, including accounts without a row yet.
            uid = current_user_id()
            insert = sqlite_insert if s.get_bind().dialect.name == "sqlite" else pg_insert
            s.execute(insert(Meta).values(user_id=uid, key="settings", value={}).on_conflict_do_nothing())
            s.exec(select(Meta.key).where(Meta.user_id == uid, Meta.key == "settings").with_for_update()).one()
        if self != self.resolve(s):
            if write:
                s.rollback()
            raise ContextChanged("Units have changed. Read the latest profile and reconfirm distances before continuing.")

    @property
    def imperial(self) -> bool:
        return self.units == "imperial"

    @property
    def scale(self) -> float:
        return MILE_M if self.imperial else 1000

    @property
    def legend(self) -> dict:
        return {"distance": "mi" if self.imperial else "km", "pace": "min/mi" if self.imperial else "min/km",
                "elevation": "ft" if self.imperial else "m", "weight": "lb" if self.imperial else "kg",
                "speed": "mph" if self.imperial else "km/h", "small_length": "in" if self.imperial else "cm",
                "temperature": "°F" if self.imperial else "°C", "duration": "s", "heart_rate": "bpm"}

    def metadata(self) -> dict:
        return {"units": self.legend, "contract_revision": self.revision}

    def distance(self, meters: float | None) -> float | None:
        return None if meters is None else meters / self.scale

    def from_km(self, km: float | None) -> float | None:
        return km if km is None or not self.imperial else km * 1000 / self.scale

    def pace(self, value: float | None) -> str | None:
        return None if value is None else pace(value, self.units)

    def pace_range(self, a: float | None, b: float | None) -> str | None:
        return None if a is None or b is None else pace_range(a, b, self.units)

    def elevation(self, meters: float | None) -> float | None:
        return meters / FOOT_M if self.imperial and meters is not None else meters

    def weight(self, kg: float | None) -> float | None:
        return kg / LB_KG if self.imperial and kg is not None else kg

    def speed(self, kmh: float | None) -> float | None:
        return kmh * 1000 / self.scale if self.imperial and kmh is not None else kmh

    def temperature(self, celsius: float | None) -> float | None:
        return celsius * 9 / 5 + 32 if self.imperial and celsius is not None else celsius

    def accepts(self, text: str) -> bool:
        return _FOREIGN_MEASUREMENTS[self.units].search(text) is None

    def accepts_reply(self, text: str) -> bool:
        return self.accepts(text) and all(
            (int(first_min), int(first_sec)) <= (int(last_min), int(last_sec))
            for first_min, first_sec, last_min, last_sec in _PACE_RANGE.findall(text)
        )

    def clarification(self) -> str:
        from ..i18n import lang

        unit = self.legend["distance"]
        if lang() == "es":
            return f"¿Puedes confirmar la distancia en {unit} y usar las unidades de tu perfil para las demás medidas?"
        return f"Please confirm the distance in {unit} and use your profile units for other measurements."

    def context_text(self, text: str | None, *, generated: bool = False) -> str | None:
        if not isinstance(text, str) or not text:
            return None
        # Legacy/imported prose with measurements has no trustworthy mapping back to values.
        return text if self.accepts(text) and (generated or not _ANY_MEASUREMENT.search(text)) else None
