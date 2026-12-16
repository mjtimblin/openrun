"""Calendar rules use athlete-local dates; elapsed time uses UTC instants."""

import datetime as dt
from zoneinfo import ZoneInfo


def now() -> dt.datetime:
    return dt.datetime.now(dt.UTC)


def local_time(timezone: str | None, instant: dt.datetime | None = None) -> dt.datetime:
    return (instant or now()).astimezone(ZoneInfo(timezone) if timezone else None)


def local_date(timezone: str | None, instant: dt.datetime | None = None) -> dt.date:
    return local_time(timezone, instant).date()


def day_bounds(day: dt.date, timezone: str | None) -> tuple[dt.datetime, dt.datetime]:
    zone = ZoneInfo(timezone) if timezone else None
    start = dt.datetime.combine(day, dt.time(), zone)
    end = dt.datetime.combine(day + dt.timedelta(days=1), dt.time(), zone)
    return start.astimezone(dt.UTC), end.astimezone(dt.UTC)
