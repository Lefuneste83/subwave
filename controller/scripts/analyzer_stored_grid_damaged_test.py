#!/usr/bin/env python3
"""A damaged MP3 whose grid came from the tolerant decode (B47) gets its drop,
its kicks and its bar structure through the same decode: the figures of the
undamaged file, on the grid's own times. A decode on another timeline than the
grid's (its `decodeRepair`) is refused, never measured. Real MP3s built with
ffmpeg, a few frame headers overwritten; skipped without
scipy or libmp3lame.

Run: npm test -- analyzer-python (from controller/), or python3 this file.
"""

import os
import subprocess
import sys
import tempfile
from unittest.mock import patch

try:
    import numpy as np
    import scipy.signal  # noqa: F401 — the drop and the bars filter with it
except ImportError:
    print("skip: numpy/scipy not installed")
    sys.exit(0)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import analyze_worker as aw  # noqa: E402

FAILED = []


def check(name, ok, got=None):
    print(f"  {'✓' if ok else '✗'} {name}" + ("" if ok else f"\n      got {str(got)[:400]}"))
    if not ok:
        FAILED.append(name)


def have_mp3():
    try:
        r = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return False
    return r.returncode == 0 and "libmp3lame" in r.stdout


SR, PER, BEATS = 44100, 0.5, 240       # 120 BPM, 60 bars, 2 minutes
DROP_BEAT = 114                        # the drop lands two beats off a bar line counted from beat 0


def track():
    """A quiet intro without a kick, then a full section from DROP_BEAT. The
    kicks are short: 78 ms off the grid, the measurement no longer sees them."""
    t = np.arange(int(BEATS * PER * SR)) / SR
    y = 0.01 * np.sin(2 * np.pi * 1000 * t)
    rng = np.random.default_rng(7)
    for k in range(DROP_BEAT, BEATS):
        i = int(k * PER * SR)
        n = np.arange(int(0.2 * SR)) / SR
        y[i:i + len(n)] += 0.7 * np.sin(2 * np.pi * 60 * n) * np.exp(-n * 60)
    a = int(DROP_BEAT * PER * SR)
    y[a:] += 0.05 * np.sin(2 * np.pi * 440 * t[a:]) + 0.01 * rng.standard_normal(len(t) - a)
    return np.clip(y, -1, 1)


def facet(name, path, **req):
    return aw.analyze_facet_request(None, {
        "facets": [name], "whole_beat_grid_opt_in": True, "path": path, "complete": True, **req})["facets"][name]


def corrupt(src, dst, frames):
    data = bytearray(open(src, "rb").read())
    plan = aw.mp3_fill_plan(bytes(data))
    for k in frames:
        at = plan["frames"][k][0]
        data[at:at + 4] = b"\0\0\0\0"
    with open(dst, "wb") as f:
        f.write(data)


def drop_req(source, **over):
    return {"half_bar_drop_line": {"source": source, "anchorS": 0.0, "periodS": PER, "lastK": BEATS - 1, **over},
            "half_bar_drop_kicks": True}


def bars_req(source, **over):
    return {"bar_structure_grid": {"source": source, "beats_per_bar": 4, "decoded_ms": int(BEATS * PER * 1000), "segments": [
        {"anchorMs": 0, "periodUs": int(PER * 1e6), "beats": BEATS, "downbeatMs": int(DROP_BEAT % 4 * PER * 1000)}], **over}}


def run(tmp):
    raw, clean, bad = (os.path.join(tmp, n) for n in ("t.f32", "clean.mp3", "bad.mp3"))
    track().astype("<f4").tofile(raw)
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", raw,
                    "-ac", "2", "-c:a", "libmp3lame", "-b:a", "192k", clean], check=True)
    # Three frames in the intro: a lenient decode has the whole full section 78 ms early.
    corrupt(clean, bad, [700, 900, 1100])
    note = {}
    aw.whole_grid_pcm(bad, aw.probe_audio_format(bad).duration_ms, note)
    repair = aw.whole_grid_repair_stamp(note)
    check("the damaged file is one the tolerant decode keeps", note.get("tolerated") is True and repair["frames"] == 3, note)
    src, bad_src = aw.source_fingerprint(clean, True), aw.source_fingerprint(bad, True)

    want = facet("half_bar_drop", clean, **drop_req(src, decodeRepair=None))
    got = facet("half_bar_drop", bad, **drop_req(bad_src, decodeRepair=repair))
    check("the drop is measured", got["status"] == "ok", got)
    if got["status"] == "ok":
        a, b = want["data"]["half_bar_drop"], got["data"]["half_bar_drop"]
        check("on the undamaged file's beat", a["beatMs"] == b["beatMs"] and abs(b["beatMs"] / 1000 - DROP_BEAT * PER) <= PER, (a["beatMs"], b["beatMs"]))
        check("with its jump", abs(a["jumpDb"] - b["jumpDb"]) < 0.5, (a["jumpDb"], b["jumpDb"]))
        full = slice(DROP_BEAT + 1, BEATS - 1)
        check("and its kicks", a["kicks"][full] == b["kicks"][full] and "0" not in b["kicks"][full], b["kicks"])

    want = facet("bar_structure", clean, **bars_req(src, decodeRepair=None))
    got = facet("bar_structure", bad, **bars_req(bad_src, decodeRepair=repair))
    check("the bar structure is measured", got["status"] == "ok", got)
    if got["status"] == "ok":
        a, b = want["data"]["bar_structure"], got["data"]["bar_structure"]
        check("on the same bars", a["runs"] == b["runs"] and a["kicks"] == b["kicks"], (a["runs"], b["runs"]))
        first = DROP_BEAT // 4 + 1
        check("with the undamaged levels", max(abs(x - y) for x, y in zip(a["kick"][first:], b["kick"][first:])) <= 0.5)

    for name, request in (("half_bar_drop", drop_req), ("bar_structure", bars_req)):
        for what, stored in (("no repair", None), ("another repair", {**repair, "positionsMs": [1, 2, 3]})):
            r = facet(name, bad, **request(bad_src, decodeRepair=stored))
            check(f"{name}: a grid with {what} is refused", r["status"] == "failed" and "another timeline" in r["reason"], r)
        r = facet(name, clean, **request(src, decodeRepair=repair))
        check(f"{name}: a repaired grid on audio that needs none is refused", r["status"] == "failed" and "another timeline" in r["reason"], r)
        r = facet(name, bad, **request(src, decodeRepair=repair))
        check(f"{name}: another recording is refused by its fingerprint", r["status"] == "failed" and "source-matched" in r["reason"], r)
        r = facet(name, bad, **request(bad_src))
        check(f"{name}: a controller from before the check is answered", r["status"] == "ok", r)


print("stored-grid measurements on a damaged MP3")
if have_mp3():
    with tempfile.TemporaryDirectory(prefix="sw-damaged-") as tmp, \
            patch.object(aw, "get_downbeat_tracker", side_effect=AssertionError("unexpected inference")):
        run(tmp)
else:
    print("  (skipped: ffmpeg with libmp3lame unavailable)")

if FAILED:
    print(f"\n✗ {len(FAILED)} failed: {', '.join(FAILED)}")
    sys.exit(1)
print("\n✓ analyzer_stored_grid_damaged_test.py passed")
