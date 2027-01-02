#!/usr/bin/env python3
"""A skip on a track planned into a Hot Mix seam ends that track.

Usage: python3 scripts/liquidsoap-skip-hotmix.py IMAGE [--case mix ...] [--radio-liq PATH]

Runs radio.liq with the Hot Mix mixer built, against disposable tones in
throwaway containers, never live state (the Station rig of
scripts/liquidsoap-mic-hold.py). The track on air is a low tone carrying the
stamps of a planned seam, so the mixer holds its whole overlap ahead. The next
one was sent cued in for that seam; as the controller does before a skip, it is
taken back and sent again with no way in. It opens on TOP_SECONDS of a pitch it
never plays again, so hearing all of that pitch proves it started at its top. The MP3 mount is recorded and both pitches measured.

  mix    a beat-matched seam, ended as queue.skipOnAir ends it (`fade_out`).
  safe   a safe transition, ended the same way.
  seam   ended the same way while the overlap into it is still playing: both
         tracks of that seam stop.
  plain  case `mix` ended by `skip`, for comparison: reported, never failed. The
         mixer plays the old track out over its overlap.

Every other case requires the next track from its top, the old one gone within
PLAYED_ON_SECONDS of the press, and no gap longer than GAP_SECONDS.

Exit 0 when every case run passes. Requires Docker and ffmpeg.
"""
import argparse
import array
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import math
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import wave

_spec = importlib.util.spec_from_file_location("mic_hold_rig", Path(__file__).with_name("liquidsoap-mic-hold.py"))
rig = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rig)

CASES = ("mix", "safe", "seam", "plain")
BEFORE_HZ, OLD_HZ, TOP_HZ, REST_HZ = 900, 1300, 2000, 2900   # clear of the coast tones
OLD_SECONDS, TOP_SECONDS, REST_SECONDS = 90, 6, 40
LEAD = 16            # the planned overlap
CUT_SECONDS = 0.5    # skip-policy.ts HOT_MIX_CUT_SEC
SKIP_AFTER = 12
SKIP_AFTER_SEAM = 5    # inside the overlap into the track on air
GAP_SECONDS = 0.3
PLAYED_ON_SECONDS = 1.5
WINDOW = 400         # 50 ms at 8 kHz


def song(path, parts, rate=44100):
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        for hz, seconds in parts:
            pcm = array.array("h", (int(5000 * math.sin(2 * math.pi * hz * i / rate)) for i in range(rate * seconds)))
            if sys.byteorder != "little":
                pcm.byteswap()
            out.writeframes(pcm.tobytes())


def heard(station, hz):
    """Whether each 50 ms window of the recording carries the pitch."""
    raw = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(station.state / "rec.mp3"), "-ac", "1",
                          "-ar", "8000", "-f", "s16le", "-"], capture_output=True).stdout
    pcm = array.array("h", raw[:len(raw) // 2 * 2])
    k = 2 * math.cos(2 * math.pi * hz / 8000)
    out = []
    for i in range(0, len(pcm) - WINDOW, WINDOW):
        s1 = s2 = 0.0
        for x in pcm[i:i + WINDOW]:
            s1, s2 = x + k * s1 - s2, s1
        out.append(2 * math.sqrt(max(0.0, s1 * s1 + s2 * s2 - k * s1 * s2)) / WINDOW > 250)
    # A pitch is a run: one or two windows are a click, or the recording's cut end.
    i = 0
    while i < len(out):
        j = i
        while j < len(out) and out[j]:
            j += 1
        if 0 < j - i < 3:
            out[i:j] = [False] * (j - i)
        i = max(j, i + 1)
    return out


def check(station, case):
    subprocess.run(["docker", "exec", "-d", station.name, "sh", "-c",
                    "until curl -sf -o /var/sub-wave/rec.mp3 localhost:7702/stream.mp3; do sleep 0.3; done"], check=True)
    safe = 'liq_safe_out="2.000",liq_safe_lead="2.000"'
    planned = safe if case == "safe" else f'liq_mix_out="p1",liq_mix_lead="{LEAD}",{safe}'
    song(station.state / "old.wav", [(OLD_HZ, OLD_SECONDS)])
    song(station.state / "new.wav", [(TOP_HZ, TOP_SECONDS), (REST_HZ, REST_SECONDS)])
    if case == "seam":
        song(station.state / "before.wav", [(BEFORE_HZ, LEAD + 14)])
        station.push(f'annotate:title="before",artist="test",subsonic_id="before",liq_cross_duration="{LEAD}",'
                     f'liq_mix_out="p0",liq_mix_lead="{LEAD}",{safe}:/var/sub-wave/before.wav')
        planned = f'liq_mix_in="p0",{planned}'
    station.push(f'annotate:title="old",artist="test",subsonic_id="old",liq_cross_duration="{LEAD}",{planned}:/var/sub-wave/old.wav')
    entry = 'liq_cue_in="3.000"' + ("" if case == "safe" else ',liq_mix_in="p1"')
    station.push(f'annotate:title="new",artist="test",subsonic_id="new",{entry}:/var/sub-wave/new.wav')
    station.wait(lambda _: any(n == "old" for _, n in station.songs_since(0)), "the old track", timeout=90)
    started = time.monotonic()
    time.sleep(SKIP_AFTER_SEAM if case == "seam" else SKIP_AFTER)
    rid = station.telnet("dj_queue.queue").split()[-1]
    assert 'subsonic_id="new"' in station.telnet(f"request.metadata {rid}"), "the next track is not the last one queued"
    assert station.telnet(f"dj_queue_remove {rid}") == "OK", "the mixer kept the next track"
    station.push('annotate:title="new",artist="test",subsonic_id="new":/var/sub-wave/new.wav')
    time.sleep(1)
    answer = station.telnet("skip" if case == "plain" else f"fade_out {CUT_SECONDS}")
    assert answer == "OK", f"the mixer answered {answer!r}"
    pressed = time.monotonic()
    station.wait(lambda _: any(n == "new" for _, n in station.songs_since(0)), "the new track", timeout=30)
    took = time.monotonic() - pressed
    station.watch(LEAD + TOP_SECONDS + 6)
    old, top = heard(station, OLD_HZ), heard(station, TOP_HZ)
    if case == "seam":
        old = [a or b for a, b in zip(old, heard(station, BEFORE_HZ))]
    assert any(top), "the new track's top was never heard"
    start = top.index(True)
    step = WINDOW / 8000
    # Up to the end of the overlap: past it the mixer is on to other songs.
    last_old = max(i for i, on in enumerate(old[:start + int((LEAD + 4) / step)]) if on)
    under = max(0, last_old - start) * step
    gap = max(0, start - last_old - 1) * step
    full = sum(top) * step
    # The start reached the recording as it was reported, give or take the encoder.
    first_old = old.index(True) if case != "seam" else heard(station, OLD_HZ).index(True)
    played_on = (last_old - first_old) * step - (pressed - started)
    result = (f"old track heard {played_on:.1f}s past the press, {under:.1f}s of it under the new one; "
              f"new track reported after {took:.1f}s, its top heard {full:.1f} of {TOP_SECONDS}s; gap {gap:.2f}s")
    if case != "plain":
        assert full >= TOP_SECONDS - 0.3, f"not from its top: {result}"
        assert played_on <= PLAYED_ON_SECONDS and under <= 0.15, f"the old track played on: {result}"
        assert gap <= GAP_SECONDS, f"a gap: {result}"
    return result


class HotMixStation(rig.Station):
    """The mixer reads liquidsoap_hotmix.txt once, as it starts."""

    def __init__(self, image, radio_liq=None):
        self.flag = Path(tempfile.mkdtemp(prefix="subwave-skip-hotmix-")) / "hotmix.txt"
        self.flag.write_text("true")
        super().__init__(image, radio_liq, extra_mounts=["-v", f"{self.flag}:/var/sub-wave/liquidsoap_hotmix.txt:ro"])

    def close(self):
        super().close()
        shutil.rmtree(self.flag.parent, ignore_errors=True)


def run(image, case, radio_liq):
    station = HotMixStation(image, radio_liq)
    try:
        station.wait(lambda _: station.songs_since(0), "the first song", timeout=90)
        assert station.telnet("hotmix_safe") == "true", "the mixer has not built Hot Mix"
        before = len(station.guard_switches())
        result = check(station, case)
        switches = station.guard_switches()[before:]
        return ("FAIL", f"{result}; dead-air guard switched: {switches}") if switches else ("PASS", result)
    except AssertionError as err:
        return "FAIL", str(err)
    finally:
        station.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("image")
    parser.add_argument("--case", action="append", choices=CASES, help="run only this case (repeatable); every case by default")
    parser.add_argument("--radio-liq", help="mount this radio.liq over the image's own")
    args = parser.parse_args()
    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg is required to hear the mount")
    cases = args.case or list(CASES)
    with ThreadPoolExecutor(len(cases)) as pool:
        results = list(pool.map(lambda case: run(args.image, case, args.radio_liq), cases))
    for case, (verdict, detail) in zip(cases, results):
        print(f"{verdict} {case}: {detail}")
    sys.exit(any(verdict == "FAIL" for verdict, _ in results))


if __name__ == "__main__":
    main()
