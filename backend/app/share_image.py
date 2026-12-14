"""Render the same local workout card for downloads and Garmin photos."""
from io import BytesIO
from itertools import islice

from PIL import Image, ImageDraw, ImageFont

from .i18n import N_, _
from .training.vdot import fmt_time
from .training.workouts import present_workout
from .units import distance, pace

STAGES = {
    "warmup": ("#ffc570", N_("share.warmup")),
    "run": ("#baff65", N_("share.run")),
    "recovery": ("#60e3da", N_("share.recovery")),
    "rest": ("#abb3c6", N_("share.rest")),
    "cooldown": ("#89baff", N_("share.cooldown")),
}
LEVELS = {"recovery": 1, "easy": 2, "long": 2, "marathon": 3, "half": 3, "threshold": 4,
          "ten_k": 4, "five_k": 5, "interval": 5, "repetition": 6}


def _segments(steps):
    for step in steps:
        kind = step.get("kind")
        if kind == "repeat":
            for _rep in range(step.get("repeat") or 1):
                yield from _segments(step.get("steps") or [])
            continue
        if kind not in STAGES:
            continue
        seconds = step.get("duration_value") or 0
        if step.get("duration_type") == "distance":
            target = ((step.get("pace_fast") or 360) + (step.get("pace_slow") or 360)) / 2
            seconds *= target / 1000
        elif step.get("duration_type") == "open":
            seconds = step.get("estimated_duration_s") or 0
        zone = step.get("zone")
        level = 0 if kind == "rest" else LEVELS.get(zone, 1 if kind == "recovery" and not zone else 2)
        yield kind, max(1, seconds), level


def _font(size):
    try:
        return ImageFont.truetype("DejaVuSans-Bold.ttf", size)
    except OSError:  # Local installations without system fonts
        return ImageFont.load_default(size)


def render(activity: dict, workout: dict, units: str) -> bytes:
    image = Image.new("RGB", (1080, 900), "#101c20")
    draw = ImageDraw.Draw(image)
    mint, muted = "#baff65", "#adbfbe"

    def text(x, y, value, size, color="#f7faf5", width=968):
        value = " ".join(value.split())[:160]
        font = _font(size)
        if font.getlength(value) > width:
            font = _font(max(28, int(size * width / font.getlength(value))))
            if font.getlength(value) > width:
                while font.getlength(value + "…") > width:
                    value = value[:-1]
                value += "…"
        draw.text((x, y), value, fill=color, font=font, anchor="lm")

    # Track mark from frontend/public/icon.svg, without the app icon background.
    mark = Image.new("L", (324, 244))
    track = ImageDraw.Draw(mark)
    track.rounded_rectangle((0, 0, 323, 243), 122, outline=255, width=36)
    track.ellipse((228, 28, 296, 96), fill=255)
    image.paste(mint, (56, 47, 98, 79), mark.resize((42, 32), Image.Resampling.LANCZOS))
    text(110, 62, "OpenRun", 36, mint)
    text(824, 62, activity["date"], 30, muted, 200)
    title = present_workout(workout, units).get("title") or _("service.run")
    text(56, 170, title, 70)

    meters, seconds = activity.get("distance_m"), activity.get("duration_s")
    hr = activity.get("avg_hr")
    stats = [(_("share.distance"), distance(meters, units) if meters else "—"),
             (_("share.time"), fmt_time(seconds) if seconds else "—"),
             (_("share.pace"), pace(seconds * 1000 / meters, units) if seconds and meters else "—"),
             (_("share.heart"), f"{round(hr)} bpm" if hr else "—")]
    for i, (label, value) in enumerate(stats):
        x = 56 + i * 248
        text(x, 284, label.upper(), 24, muted, 224)
        text(x, 345, value, 46, width=224)

    draw.line((56, 425, 1024, 425), "#395054", 2)
    text(56, 485, _("share.profile").upper(), 27, muted)
    segments = list(islice(_segments(workout.get("steps") or []), 968))
    if not segments:
        text(56, 650, _("share.noStages"), 40, muted)
    else:
        for y in range(550, 776, 45):
            draw.line((56, y, 1024, y), "#233539", 2)
        # Reserve a visible sliver for short strides and open-ended recoveries.
        minimum = min(20, 968 / len(segments))
        scale = (968 - minimum * len(segments)) / sum(s for _, s, _ in segments)
        left = 56
        for kind, duration, level in segments:
            width = minimum + duration * scale
            gap = min(6, int(width / 3))
            right = max(round(left), round(left + width) - gap - 1)
            draw.rounded_rectangle((round(left), 733 - 31 * level, right, 775), min(9, int(width / 4)), STAGES[kind][0])
            left += width
        kinds = list(dict.fromkeys(k for k, _, _ in segments))
        for i, kind in enumerate(kinds):
            color, label = STAGES[kind]
            width = 968 // len(kinds)
            x = 56 + i * width
            draw.ellipse((x, 829, x + 18, 847), color)
            text(x + 28, 837, _(label), 25, width=width - 34)

    output = BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()
