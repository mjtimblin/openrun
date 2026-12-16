"""Shared decision vocabulary for training rules and their consumers."""

from typing import Literal


def decision(status: Literal["applied", "proposed", "deferred", "no_action"], reason: str,
             evidence_dates: list[str] | None = None, retry_at: str | None = None) -> dict:
    return {"status": status, "reason": reason, "evidence_dates": sorted(set(evidence_dates or [])), "retry_at": retry_at}
