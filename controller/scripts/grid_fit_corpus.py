#!/usr/bin/env python3
# Parity corpus for the controller's port of the grid fit
# (controller/src/music/grid-fit.ts, fork plan I45 step 1).
#
# Generates beat/downbeat lists the way Beat This! hands them over (50 fps
# frames, a few ms of jitter, missed and extra detections, breakdowns with no
# beat, tempo changes, a hair-off intro, double-time hats, 4/4 and 3/4
# downbeats with stray phases), runs the analyzer's own fit on each
# (analyze_worker.fit_grid + grid_answer, before place_half_bar, which needs
# the audio and is not ported), and writes them with the answers as JSON.
#
#   python3 scripts/grid_fit_corpus.py --cases 40 --seed 1 > fixtures/grid-fit-parity.json
#   python3 scripts/grid_fit_corpus.py --cases 20000 --seed 7 > /tmp/corpus.json   # a fuzz run
#   python3 scripts/grid_fit_corpus.py --beats-file real.json                      # real beat lists
#
# `npm test -- grid-fit` checks the committed fixture; `npx tsx
# scripts/grid-fit-parity.ts <corpus.json>` checks any corpus.

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np  # noqa: E402

import analyze_worker as aw  # noqa: E402


def frames(t, fps=50):
    return np.round(np.asarray(t) * fps) / fps


def scenario(rng, i):
    bpm = float(rng.uniform(60, 180))
    p = 60.0 / bpm
    count = int(rng.integers(40, 1000))
    start = float(rng.uniform(0.0, 2.0))
    t = start + p * np.arange(count)
    kind = i % 9
    if kind == 1:  # a breakdown with no beat
        a, b = sorted(rng.integers(10, count, size=2))
        t = np.concatenate([t[:a], t[b:]])
    elif kind == 2:  # a real tempo change
        cut = int(rng.integers(20, max(21, count - 20)))
        p2 = p * float(rng.uniform(0.9, 1.1))
        t = np.concatenate([t[:cut], t[cut - 1] + p2 * np.arange(1, count - cut + 1)])
    elif kind == 3:  # a hair-off intro, then the body (the merge case)
        cut = int(rng.integers(30, 120))
        p0 = p * (1 + float(rng.uniform(-0.0015, 0.0015)))
        intro = start + p0 * np.arange(cut)
        body = intro[-1] + p + p * np.arange(max(0, count - cut))
        wobble = rng.uniform(-0.02, 0.02, size=6)
        body[:6] = body[:6] + wobble[: len(body[:6])]
        t = np.concatenate([intro, body])
    elif kind == 4:  # offbeat detections in a stretch (tracker on the hats)
        a = int(rng.integers(0, max(1, count - 30)))
        extra = t[a:a + 24] + p / 2
        t = np.sort(np.concatenate([t, extra]))
    elif kind == 5:  # double-time intro detections
        n = int(rng.integers(8, 40))
        extra = t[:n] + p / 2
        t = np.sort(np.concatenate([t, extra]))
    elif kind == 6:  # missed beats
        keep = rng.uniform(size=len(t)) > float(rng.uniform(0.02, 0.2))
        t = t[keep]
    elif kind == 7:  # drift: a slowly changing tempo
        t = start + np.cumsum(p * (1 + np.linspace(0, float(rng.uniform(-0.01, 0.01)), count)))
    jitter = float(rng.uniform(0, 12)) / 1000
    t = t + rng.uniform(-jitter, jitter, size=len(t))
    t = t[t >= 0]
    if rng.uniform() < 0.8:
        t = frames(t)
    t = np.unique(t)
    bpb = 3 if rng.uniform() < 0.1 else 4
    phase = int(rng.integers(0, bpb))
    db = [x for j, x in enumerate(t) if j % bpb == phase]
    if rng.uniform() < 0.3:  # stray phases
        flip = rng.uniform(size=len(db)) < float(rng.uniform(0.05, 0.4))
        db = [x + (p * 2 if f else 0) for x, f in zip(db, flip)]
        db = sorted(set(frames(db).tolist()))
    downbeats = None if rng.uniform() < 0.05 else [float(x) for x in db]
    duration = float(t[-1] + rng.uniform(0.5, 10)) if len(t) else 10.0
    return f"synthetic-{i}-k{kind}", [float(x) for x in t], downbeats, duration


def answer(beats, downbeats, duration):
    fit = aw.fit_grid(np.asarray(beats, dtype=float), downbeats)
    return None if fit is None else aw.grid_answer(fit, len(beats), duration, "parity")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cases", type=int, default=40)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--beats-file", help="JSON list of {name, beats, downbeats, durationS} (seconds)")
    args = ap.parse_args()
    out = []
    if args.beats_file:
        for c in json.load(open(args.beats_file)):
            out.append({**c, "expected": answer(c["beats"], c["downbeats"], c["durationS"])})
    else:
        rng = np.random.default_rng(args.seed)
        for i in range(args.cases):
            name, beats, downbeats, duration = scenario(rng, i)
            out.append({"name": name, "beats": beats, "downbeats": downbeats, "durationS": duration,
                        "expected": answer(beats, downbeats, duration)})
    json.dump({"cases": out}, sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
