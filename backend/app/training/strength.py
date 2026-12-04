"""Strength & mobility for runners: structured sessions instead of a text blob.

Evidence:
- Heavy (≥80 % 1RM) and explosive/plyometric training improves running economy 2-8 % and
  time-trial performance without hurting VO2max (Blagrove et al. 2018; Balsalobre-Fernández
  et al. 2016 meta-analysis; Støren et al. 2008).
- Calf-soleus capacity: the soleus takes ~6-8× body weight per stride; loaded calf raises with
  bent knee target it (Dorn et al. 2012; Achilles/calf injury prevention).
- Hip abductor / glute strength and single-leg control relate to running-injury risk (Willy &
  Davis 2011; patellofemoral pain). Copenhagen adduction lowers groin injuries (Harøy 2019).
- Same day as quality runs, after them (hard days hard), ≥6 h apart if possible; drop to
  maintenance volume in the peak and none in race week (Beattie 2014; periodisation).
- Static stretching before running does not prevent injury and can blunt power; a dynamic
  warm-up does help (Behm 2016). Post-run mobility is for comfort/range, short and gentle.
"""

from __future__ import annotations

import copy

from ..i18n import N_, _, translate_deferred


def ex(name: str, sets: int, reps: str, rest_s: int, cue: str, load: str = "") -> dict:
    return {"name": name, "sets": sets, "reps": reps, "rest_s": rest_s, "cue": cue, "load": load}


# Store message IDs until a session is rendered for the current user.
SESSIONS: dict[str, dict] = {
    "base": {
        "title": N_("strength.session.base"),
        "goal": N_("strength.baseStrengthSingleLeg"),
        "minutes": 35,
        "exercises": [
            ex(N_("strength.gobletSquat"), 3, "10-12", 75, N_("strength.chestUpKneesTrack"), N_("strength.rpeSevenThreeReps")),
            ex(N_("strength.romanianDeadlift"), 3, "10", 75, N_("strength.hipsBackNeutralSpine")),
            ex(N_("strength.reverseLunge"), 3, N_("strength.eightPerLeg"), 60, N_("strength.longStepBackFront")),
            ex(N_("strength.singleLegGluteBridge"), 3, N_("strength.twelvePerLeg"), 45, N_("strength.pushThroughHeelPelvis")),
            ex(N_("strength.standingCalfRaiseStraight"), 3, "15", 45, N_("strength.upOneSDown")),
            ex(N_("strength.seatedCalfRaiseBent"), 3, "15", 45, N_("strength.soleusWeightKneesSlow")),
            ex(N_("strength.sidePlank"), 3, N_("strength.thirtySPerSide"), 30, N_("strength.bodyLineHipsHigh")),
        ],
    },
    "build": {
        "title": N_("strength.session.build"),
        "goal": N_("strength.heavyStrengthTendonStiffness"),
        "minutes": 40,
        "exercises": [
            ex(N_("strength.boxJumps"), 3, "5", 90, N_("strength.maximumIntentLandSoftly"), N_("strength.firstWhileFresh")),
            ex(N_("strength.pogosAnkleHops"), 3, "20", 60, N_("strength.kneesAlmostStraightQuick")),
            ex(N_("strength.squatTrapBarDeadlift"), 4, "5", 150, N_("strength.heavyButCleanPerfect"), N_("strength.rpeEightTwoReserve")),
            ex(N_("strength.loadedStepUp"), 3, N_("strength.sixPerLeg"), 90, N_("strength.kneeHeightBoxDrive")),
            ex(N_("strength.loadedSoleusRaiseSeated"), 3, "10-12", 60, N_("strength.heavyLoadThreeS")),
            ex(N_("strength.copenhagenPlankAdductors"), 2, N_("strength.sixEightPerSide"), 45, N_("strength.shortVersionKneeSupported")),
        ],
    },
    "maintenance": {
        "title": N_("strength.session.maintenance"),
        "goal": N_("strength.keepWhatGainedLittle"),
        "minutes": 25,
        "exercises": [
            ex(N_("strength.pogos"), 2, "15", 60, N_("strength.quickSpringyBounce")),
            ex(N_("strength.heavyTrapBarGoblet"), 2, "5", 120, N_("strength.heavyFewRepsFar"), "RPE 7-8"),
            ex(N_("strength.romanianDeadlift"), 2, "6", 90, N_("strength.controlled")),
            ex(N_("strength.loadedSoleusRaise"), 2, "12", 45, N_("strength.slowWayDown")),
            ex(N_("strength.frontPlank"), 2, "40 s", 30, N_("strength.glutesDonTArch")),
        ],
    },
}

MOBILITY = {
    "title": N_("strength.postRunMobility"),
    "goal": N_("strength.tenEasyMinutesAfter"),
    "minutes": 10,
    "exercises": [
        ex(N_("strength.hipFlexorStretchKneeling"), 1, N_("strength.fortyFiveSPerSide"), 0, N_("strength.tuckPelvisPushHip")),
        ex(N_("strength.calfSoleusAgainstWall"), 1, N_("strength.thirtySThirtyS"), 0, N_("strength.firstKneeStraightThen")),
        ex(N_("strength.hamstringStretchLegRaised"), 1, N_("strength.fortyFiveSPerLeg"), 0, N_("strength.straightBackLeanHips")),
        ex(N_("strength.figureFourGlutePiriformis"), 1, N_("strength.fortyFiveSPerSide"), 0, N_("strength.lyingDownAnkleOver")),
        ex(N_("strength.quadrupedThoracicRotation"), 1, N_("strength.eightPerSide"), 0, N_("strength.handBehindHeadOpen")),
        ex(N_("strength.diaphragmaticBreathingLyingDown"), 1, "1 min", 0, N_("strength.breatheFourSOut")),
    ],
}

WARMUP = {
    "title": N_("strength.dynamicWarmUp"),
    "goal": N_("strength.fiveEightMinutesBefore"),
    "minutes": 7,
    "exercises": [
        ex(N_("strength.frontBackLegSwings"), 1, N_("strength.tenPerLeg"), 0, N_("strength.holdWallGraduallyBigger")),
        ex(N_("strength.sideLegSwings"), 1, N_("strength.tenPerLeg"), 0, N_("strength.looseHips")),
        ex(N_("strength.lungeRotation"), 1, N_("strength.fivePerSide"), 0, N_("strength.turnTorsoTowardsFront")),
        ex(N_("strength.lowSkips"), 2, "20 m", 0, N_("strength.quickCadenceShortContact")),
        ex(N_("strength.buttKicks"), 2, "20 m", 0, N_("strength.relaxed")),
        ex(N_("strength.strides"), 3, "80 m", 45, N_("strength.easyFastNotSprint")),
    ],
}


def localized(block: dict) -> dict:
    """Copy of a session/routine with its texts in the current user's language."""
    out = copy.deepcopy(block)
    out["title"], out["goal"] = _(out["title"]), _(out["goal"])
    for e in out["exercises"]:
        for k in ("name", "reps", "cue", "load"):
            e[k] = translate_deferred(e[k])
    return out


def session(focus: str) -> dict:
    return localized(SESSIONS.get(focus) or SESSIONS["base"])


def focus_for_title(title: str) -> str:
    """Stored strength workouts only keep their title (in the language they were created in)."""
    t = (title or "").lower()
    if "máxima" in t or "pliometr" in t or "max strength" in t or "plyometric" in t:
        return "build"
    return "maintenance" if "manten" in t or "maintenance" in t else "base"


def describe(sess: dict) -> str:
    return " · ".join(f"{e['name']} {e['sets']}×{e['reps']}" for e in sess["exercises"])
