"""Conservative, deterministic activity matching. Scores are heuristics, not probabilities."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, replace
from itertools import count

from .analysis import step_index_map
from .workouts import Step, Workout, _iter_leaf, recompute

LATE_DAYS = 2
MIN_WINNING_MARGIN = 0.12
BETTER_RECORDING_MARGIN = 0.05
STRONG_ERROR = 0.12
PLAUSIBLE_ERROR = 0.35
LATE_DAY_PENALTY = 0.06


@dataclass(frozen=True)
class Candidate:
    activity_id: int
    workout_id: int
    score: float
    confidence: str
    reason: str
    evidence: dict


def _error(actual: float | None, expected: float) -> float | None:
    return abs(actual / expected - 1) if actual and actual > 0 and expected > 0 else None


def prescription(workout: dict) -> tuple[float, float, str]:
    steps = [Step.from_dict(st) for st in workout.get("steps") or []]
    if not steps:
        return (workout.get("distance_km") or 0) * 1000, (workout.get("duration_min") or 0) * 60, "mixed"
    total = recompute(Workout("", "", "", steps))
    # The work bouts decide the primary dimension; warm-up and recovery still count in totals.
    kinds = {st.duration_type for st, _ in _iter_leaf(steps) if st.kind == "run" and st.duration_value}
    dimension = next(iter(kinds)) if len(kinds) == 1 else "mixed"
    return total.distance_km * 1000, total.duration_min * 60, dimension


def _structure(laps: list[dict], workout: dict) -> bool:
    steps = workout.get("steps") or []
    indexed = step_index_map(steps)
    leaves = list(_iter_leaf([Step.from_dict(st) for st in steps]))
    if not any(st.kind == "run" and repeats > 1 for st, repeats in leaves):
        return False
    # Require recorded workout-step indices (ordinary auto-laps are not evidence of repeats).
    def sequence(items: list[dict]) -> list[int]:
        out = []
        for st in items:
            index = next(indices)
            if st.get("kind") == "repeat":
                out.extend(sequence(st.get("steps") or []) * st.get("repeat", 1))
            else:
                out.append(index)
        return out

    indices = count()
    expected = sequence(steps)
    if not laps or [lap.get("step") for lap in laps] != expected:
        return False
    errors = []
    for lap, idx in zip(laps, expected, strict=True):
        step = indexed[idx]
        if step.get("kind") == "run":
            key = "distance_m" if step.get("duration_type") == "distance" else "duration_s"
            errors.append(_error(lap.get(key), step.get("duration_value") or 0))
    return bool(errors) and all(error is not None and error <= PLAUSIBLE_ERROR for error in errors)


def compare(activity_id: int, workout_id: int, activity: dict, workout: dict,
            days_late: int, *, verified_identity: bool = False) -> Candidate:
    meters, seconds, dimension = prescription(workout)
    distance_error = _error(activity.get("distance_m"), meters)
    duration_error = _error(activity.get("duration_s"), seconds)
    errors = [e for e in (distance_error, duration_error) if e is not None]
    primary = {"distance": distance_error, "time": duration_error}.get(dimension)
    agreement = primary if primary is not None else (sum(errors) / len(errors) if errors else None)
    laps = (activity.get("analysis") or {}).get("laps") or []
    structure = _structure(laps, workout)
    evidence = {"days_late": days_late, "distance_error": distance_error, "duration_error": duration_error,
                "dimension": dimension, "structure": structure, "verified_identity": verified_identity}
    score = (1 - agreement if agreement is not None else 0) - days_late * LATE_DAY_PENALTY
    if structure:
        score += 0.18
    if verified_identity:
        return Candidate(activity_id, workout_id, 2, "high", "identity", evidence)
    if agreement is None or agreement > PLAUSIBLE_ERROR:
        return Candidate(activity_id, workout_id, score, "low", "insufficient" if not errors else "mismatch", evidence)
    complete = primary is not None or (dimension == "mixed" and len(errors) == 2)
    strong = agreement <= STRONG_ERROR and complete
    if days_late:
        strong = strong and structure
    reason = "structure" if structure else "late" if days_late else "agreement" if complete else "incomplete"
    return Candidate(activity_id, workout_id, score, "high" if strong else "medium", reason, evidence)


def rank(candidates: list[Candidate]) -> dict[int, list[Candidate]]:
    by_activity, by_workout = defaultdict(list), defaultdict(list)
    for candidate in sorted(candidates, key=lambda c: (-c.score, c.activity_id, c.workout_id)):
        by_activity[candidate.activity_id].append(candidate)
        if candidate.confidence != "low":
            by_workout[candidate.workout_id].append(candidate)

    def wins(candidate: Candidate, alternatives: list[Candidate]) -> bool:
        return alternatives[0] == candidate and (
            len(alternatives) == 1 or round(candidate.score - alternatives[1].score, 8) >= MIN_WINNING_MARGIN)

    return {
        aid: [replace(c, confidence="medium", reason="competing")
              if c.confidence != "low" and (not wins(c, plausible) or not wins(c, by_workout[c.workout_id])) else c
              for c in items]
        for aid, items in by_activity.items()
        for plausible in [[c for c in items if c.confidence != "low"]]
    }
