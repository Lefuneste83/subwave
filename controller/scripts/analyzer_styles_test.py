#!/usr/bin/env python3
# The audio styles facet (analyze_worker.facet_styles, MAEST).
# Run: `npm test -- analyzer-python` (one of the shim's SUITES), or
# `python3 scripts/analyzer_styles_test.py` (exit 0 = pass). numpy only: the
# model is a stub, so nothing is downloaded. With transformers installed (the
# heavy analyzer image) the real feature extractor's frame count is checked
# too; with ffmpeg on PATH, a six-channel file is decoded for real.
#
# Why this is pinned:
#
#   * The windows: three 30 s windows centred at 25/50/75 % of the track, kept
#     inside it, or the whole track when it is at most 36 s, the reading the
#     154-track measurement was made with (maest-run.py).
#   * The preprocessing is a port of the model repo's feature extractor (never
#     trust_remote_code): 1876 frames x 96 mel bands, log10(1 + 10000 x), the
#     model's mean and twice its std.
#   * The probabilities are the mean of each window's sigmoid.
#   * Labels are "Genre---Style"; the controller keeps the style.
#   * Without torch/transformers (the lean image) the facet answers
#     unavailable, never failed, and a failed model load is latched and rides
#     back as capability_loss()["audio_styles"].
#   * A styles-only request never opens the capped download: it reads the
#     whole-file input like the beat grid.

import math
import os
import shutil
import subprocess
import sys
import tempfile
import types
import wave

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

try:
    import numpy as np
except ImportError:  # pragma: no cover — the shim installs numpy
    print("skip: numpy not installed")
    sys.exit(0)

import analyze_worker as aw  # noqa: E402

FAILED = []


def check(name, cond, detail: object = ""):
    if cond:
        print(f"  ✓ {name}")
    else:
        print(f"  ✗ {name} {detail}")
        FAILED.append(name)


class Patched:
    """Set attributes for the duration of a with-block, restored after."""

    def __init__(self, target, **attrs):
        self.target, self.attrs, self.saved = target, attrs, {}

    def __enter__(self):
        for k, v in self.attrs.items():
            self.saved[k] = getattr(self.target, k)
            setattr(self.target, k, v)
        return self

    def __exit__(self, *exc):
        for k, v in self.saved.items():
            setattr(self.target, k, v)


LABELS = [f"Genre{i % 7}---Style {i}" for i in range(400)]
LABELS[3] = "Electronic---Tech House"
LABELS[5] = "Rock---Punk"
LABELS[9] = "Non-Music---Parody"
LABELS[10] = "Rock---Parody"


print("parse_style_label")
check("genre and style", aw.parse_style_label("Electronic---Tech House") == ("Electronic", "Tech House"))
check("style holding a hyphen", aw.parse_style_label("Electronic---Drum n Bass") == ("Electronic", "Drum n Bass"))
check("no separator: a style of no known genre", aw.parse_style_label("Ambient") == (None, "Ambient"))
check("blank and padded", aw.parse_style_label("  Rock---  Punk ") == ("Rock", "Punk"))
check("None", aw.parse_style_label(None) == (None, ""))

print("styles_window_offsets")
check("20 s: the whole track", aw.styles_window_offsets(20.0) == [0.0])
check("36 s: still the whole track", aw.styles_window_offsets(36.0) == [0.0])
offs = aw.styles_window_offsets(200.0)
check("200 s: centred at 25/50/75 %", offs == [35.0, 85.0, 135.0], offs)
offs = aw.styles_window_offsets(40.0)
check("40 s: kept inside the track", offs == [0.0, 5.0, 10.0], offs)
offs = aw.styles_window_offsets(6 * 3600.0)
check("a 6 h mix: three windows, the last inside", len(offs) == 3 and offs[-1] + 30 <= 6 * 3600, offs)

print("styles_normalise")
short = aw.styles_normalise(np.zeros((100, 96)))
check("short: padded to 1876 x 96", short.shape == (1876, 96) and short.dtype == np.float32, short.shape)
z = (0.0 - aw.STYLES_MEAN) / (2 * aw.STYLES_STD)
check("silence and padding read the normalised zero", np.allclose(short, z), (short.min(), short.max(), z))
long = aw.styles_normalise(np.full((3000, 96), 1.0))
check("long: cut to 1876 x 96", long.shape == (1876, 96), long.shape)
want = (math.log10(1 + 10000.0) - aw.STYLES_MEAN) / (2 * aw.STYLES_STD)
check("log10(1 + 10000 x), then (x - mean) / (2 std)", np.allclose(long, want, atol=1e-5), (long[0, 0], want))

print("styles_mean_probs")
logits = np.zeros((3, 400))
logits[0, 3] = 10.0
logits[1, 3] = -10.0
logits[2, 3] = 0.0
p = aw.styles_mean_probs(logits)
sig = lambda v: 1 / (1 + math.exp(-v))  # noqa: E731
check("the mean of each window's sigmoid", abs(p[3] - (sig(10) + sig(-10) + sig(0)) / 3) < 1e-12, p[3])
check("an untouched label is 0.5", abs(p[0] - 0.5) < 1e-12, p[0])
check("one window (1-D logits) is its own sigmoid", abs(aw.styles_mean_probs(np.full(400, 2.0))[7] - sig(2.0)) < 1e-12)

print("styles_top")
probs = np.full(400, 0.01)
probs[3], probs[5], probs[9], probs[10] = 0.61237, 0.4, 0.3, 0.2
top = aw.styles_top(probs, LABELS)
check("ten rows, most probable first", len(top) == 10 and [r["label"] for r in top[:4]] ==
      ["Electronic---Tech House", "Rock---Punk", "Non-Music---Parody", "Rock---Parody"], [r["label"] for r in top[:4]])
check("each row parsed, p to 4 places", top[0] == {"label": "Electronic---Tech House", "genre": "Electronic",
                                                   "style": "Tech House", "p": 0.6124}, top[0])
check("the same style under two genres stays two rows (the controller folds them)",
      [r["style"] for r in top[2:4]] == ["Parody", "Parody"], top[2:4])

print("StyleFeatures (stubbed audio_utils)")
calls = {}


def fake_spectrogram(y, **kw):
    calls.update(kw)
    frames = 1 + len(y) // kw["hop_length"]
    return np.full((96, frames), 1e-4)


fake_au = types.SimpleNamespace(
    window_function=lambda n, name: ("win", n, name),
    mel_filter_bank=lambda **kw: ("mel", kw),
    spectrogram=fake_spectrogram,
)
real_transformers = sys.modules.get("transformers")
real_au = sys.modules.get("transformers.audio_utils")
sys.modules["transformers"] = types.SimpleNamespace(audio_utils=fake_au)
sys.modules["transformers.audio_utils"] = fake_au
try:
    feats = aw.StyleFeatures()
    out = feats(np.zeros(30 * 16000, dtype=np.float32))
    check("a 30 s window gives 1876 x 96 frames", out.shape == (1876, 96), out.shape)
    check("the extractor's own settings", calls.get("frame_length") == 512 and calls.get("hop_length") == 256 and
          calls.get("power") == 2 and calls.get("pad_mode") == "constant" and calls.get("mel_floor") == 1e-30, calls)
    check("hann window of 512", feats.window == ("win", 512, "hann"), feats.window)
    mel = feats.mel[1]
    check("96 Slaney mel bands over 257 bins, 0-8 kHz",
          (mel["num_frequency_bins"], mel["num_mel_filters"], mel["min_frequency"], mel["max_frequency"],
           mel["sampling_rate"], mel["norm"], mel["mel_scale"]) == (257, 96, 0, 8000.0, 16000, "slaney", "slaney"), mel)
finally:
    for name, mod in (("transformers", real_transformers), ("transformers.audio_utils", real_au)):
        if mod is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = mod

try:
    import transformers.audio_utils  # noqa: F401
    have_transformers = True
except Exception:  # noqa: BLE001 — absent on the host's python
    have_transformers = False
if have_transformers:
    real = aw.StyleFeatures()(np.random.default_rng(0).uniform(-0.1, 0.1, 30 * 16000).astype(np.float32))
    check("real extractor: a 30 s window fills the 1876 frames", real.shape == (1876, 96) and np.isfinite(real).all())
else:
    print("  - skipped: transformers not installed (the real extractor runs in the heavy image)")

print("StyleTagger.__call__ (stub model)")
seen = {}


def fake_logits(model, x, device):
    seen["x"] = x.shape
    seen["device"] = device
    z = np.zeros((x.shape[0], 400))
    z[:, 3] = [2.0, 0.0, -2.0][: x.shape[0]]
    return z


t = aw.StyleTagger()
t.device, t.name, t.labels, t.model = "cpu", "stub/maest", LABELS, object()
t.features = lambda w: np.zeros((1876, 96), dtype=np.float32)
with Patched(aw.StyleTagger, _logits=staticmethod(fake_logits)):
    probs = t([np.zeros(10), np.zeros(10), np.zeros(10)])
check("three windows stacked into one batch", seen.get("x") == (3, 1876, 96), seen)
check("on the resolved device", seen.get("device") == "cpu", seen)
check("the window sigmoids averaged", abs(probs[3] - (sig(2) + sig(0) + sig(-2)) / 3) < 1e-12, probs[3])

print("styles_windows (stub decode)")
asked = {}


def fake_decode(src, rate, spans, channels=2, timeout_s=None):
    asked["rate"], asked["spans"], asked["channels"] = rate, spans, channels
    return [np.ones(b - a, dtype=np.float32) for a, b in spans], spans[-1][1]


rs = lambda y, rate: y[:: max(1, int(round(rate / 16000)))]  # noqa: E731
with Patched(aw, decode_spans=fake_decode):
    ws, dur = aw.styles_windows("x.flac", aw.AudioProbe(44100, 2, 200_000), rs)
    check("200 s at 44.1 kHz: three windows on the header's duration", len(ws) == 3 and dur == 200.0, (len(ws), dur))
    check("spans by sample count at the file's rate and channel count",
          asked["rate"] == 44100 and asked["spans"][0] == (35 * 44100, 65 * 44100) and asked["channels"] == 2, asked)
    aw.styles_windows("x.flac", aw.AudioProbe(48000, 6, 200_000), rs)
    check("a 5.1 master is read on its six channels", asked["channels"] == 6, asked["channels"])
    aw.styles_windows("x.dsf", aw.AudioProbe(352800, 2, 200_000), rs)
    check("a DSD rate is capped at 48 kHz", asked["rate"] == 48000, asked["rate"])
    ws, dur = aw.styles_windows("x.mp3", aw.AudioProbe(44100, 2, 20_000), rs)
    check("20 s: one window, read past the header's end", len(ws) == 1 and asked["spans"] == [(0, 38 * 44100)],
          asked["spans"])
    ws, dur = aw.styles_windows("x.mp3", aw.AudioProbe(None, None, None), rs)
    check("no duration: decoded at 16 kHz up to the cap, two channels", asked["rate"] == 16000 and asked["channels"] == 2 and
          asked["spans"] == [(0, int(aw.STYLES_UNKNOWN_MAX_S * 16000))], asked)
    check("...and placed on what came back", dur == aw.STYLES_UNKNOWN_MAX_S and len(ws) == 3 and
          all(len(w) == 30 * 16000 for w in ws), (dur, [len(w) for w in ws]))

print("facet_styles (stub model)")


class StubTagger:
    name = "stub/maest"
    labels = LABELS

    def __call__(self, windows):
        p = np.full(400, 0.01)
        p[3] = 0.7
        return p


with Patched(aw, get_style_tagger=lambda: StubTagger(),
             styles_windows=lambda src: ([np.zeros(30 * 16000)] * 3, 200.0)):
    got = aw.facet_styles("http://music/stream?u=a&t=secret")
    d = got.get("data") or {}
    check("ok with version, model, windows, length", got["status"] == "ok" and d.get("styles_version") == 1 and
          d.get("model") == "stub/maest" and d.get("windows") == 3 and d.get("decoded_s") == 200.0, got)
    check("the top styles, most probable first", d.get("styles", [{}])[0].get("style") == "Tech House" and
          len(d.get("styles", [])) == 10, d.get("styles", [])[:2])
with Patched(aw, get_style_tagger=lambda: StubTagger(), styles_windows=lambda src: ([np.zeros(16000)], 1.0)):
    got = aw.facet_styles("x")
    check("a second of audio: unmeasurable too-short", got == {"status": "unmeasurable", "reason": "too-short"}, got)
with Patched(aw, get_style_tagger=lambda: StubTagger(), styles_windows=lambda src: ([], 200.0)):
    got = aw.facet_styles("x")
    check("nothing decoded: unmeasurable too-short", got.get("reason") == "too-short", got)


def boom(src):
    raise RuntimeError("ffmpeg could not open http://music/rest/stream?u=admin&t=secret")


with Patched(aw, get_style_tagger=lambda: StubTagger(), styles_windows=boom):
    got = aw.facet_styles("x")
    check("a decode failure is failed, the URL reduced to its host",
          got["status"] == "failed" and "secret" not in got["reason"] and "music" in got["reason"], got)
check("no whole-file input: unmeasurable", aw.facet_styles(None) == {"status": "unmeasurable",
                                                                      "reason": "no-whole-file-source"})

print("unavailable (lean image) and a failed load")
with Patched(aw, _module_installed=lambda name: name not in ("torch", "transformers"),
             _style_tagger=None, _style_tagger_failed=False, _style_tagger_error=None):
    check("no torch/transformers: not capable", aw.styles_capable() is False)
    check("...no load is attempted", aw.get_style_tagger() is None and aw._style_tagger_failed is False)
    got = aw.facet_styles("http://x/y")
    check("...and the facet answers unavailable, naming the heavy analyzer",
          got["status"] == "unavailable" and "heavy" in got["reason"], got)
    check("...no capability loss: it was never claimed", "audio_styles" not in aw.capability_loss())

loads = []


def failing_load():
    loads.append(1)
    raise OSError("We couldn't connect to 'https://huggingface.co' to load the files")


with Patched(aw, _module_installed=lambda name: True, _style_tagger=None, _style_tagger_failed=False,
             _style_tagger_error=None, _load_style_tagger=failing_load, _maybe_start_idle_release=lambda: None):
    old_which = shutil.which
    shutil.which = lambda name: "/usr/bin/" + name
    try:
        check("capable when the libraries and ffmpeg are there", aw.styles_capable() is True)
        check("a failed load gives no model", aw.get_style_tagger() is None)
        check("...is latched: the next track does not retry the download", aw.get_style_tagger() is None and len(loads) == 1,
              len(loads))
        lost = aw.capability_loss().get("audio_styles", "")
        check("...and rides back as capability_loss audio_styles, naming the download", "downloaded" in lost, lost)
        got = aw.facet_styles("http://x/y")
        check("...the facet answers unavailable with that reason", got["status"] == "unavailable" and got["reason"] == lost, got)
    finally:
        shutil.which = old_which

print("idle release and the request path")
with Patched(aw, _style_tagger=object(), _gridder=None, _embedder=None, _vocal_detector=None):
    aw._release_models()
    check("the idle release drops MAEST", aw._style_tagger is None)
check("styles is a facet name", "styles" in aw.FACET_NAMES)
opened = []
with Patched(aw, facet_styles=lambda src: {"status": "ok", "data": {"src": src}},
             open_source=lambda *a, **k: opened.append(1)):
    res = aw.analyze_facet_request(None, {"facets": ["styles"], "url": "http://music/stream"})
    check("a styles-only request reads the stream URL", res["facets"]["styles"]["data"]["src"] == "http://music/stream", res)
    check("...and never opens the capped download", not opened, opened)
    res = aw.analyze_facet_request(None, {"facets": ["styles"], "path": "/tmp/x.flac", "complete": True,
                                          "stream_url": "http://music/stream"})
    check("a complete staged copy is read in place", res["facets"]["styles"]["data"]["src"] == "/tmp/x.flac", res)

print("decode_spans (real ffmpeg)")
if not shutil.which("ffmpeg"):
    print("  - skipped: ffmpeg not on PATH")
else:
    d = tempfile.mkdtemp(prefix="styles-test-")

    def write_wav(path, chans, sr=16000, secs=12):
        frames = np.stack([np.asarray(c, dtype=np.float64)[: sr * secs] for c in chans], axis=1)
        with wave.open(path, "wb") as w:
            w.setnchannels(len(chans))
            w.setsampwidth(2)
            w.setframerate(sr)
            w.writeframes((frames * 32767).astype("<i2").tobytes())

    try:
        sr, secs = 16000, 12
        tt = np.arange(sr * secs) / sr
        tone = 0.4 * np.sin(2 * np.pi * 440 * tt)
        # Left only: the mean of the channels (librosa's mono) is half of it.
        # ffmpeg's -ac 1 would give 0.707 of it, 3 dB louder.
        st = os.path.join(d, "left.wav")
        write_wav(st, [tone, np.zeros_like(tone)])
        got, n = aw.decode_spans(st, sr, [(sr, 3 * sr)], channels=2)
        peak = float(np.max(np.abs(got[0])))
        check("stereo folds to the mean of its channels (librosa's mono)", abs(peak - 0.2) < 0.005, peak)
        six = os.path.join(d, "six.wav")
        write_wav(six, [tone] * 6)
        spans = [(1 * sr, 3 * sr), (5 * sr, 7 * sr), (11 * sr, 15 * sr)]
        got, n = aw.decode_spans(six, sr, spans, channels=6)
        check("a 5.1 file decodes to mono windows", [len(x) for x in got] == [32000, 32000, 16000], [len(x) for x in got])
        check("...at the level of its channels", abs(float(np.max(np.abs(got[0]))) - 0.4) < 0.005, float(np.max(np.abs(got[0]))))
        check("the decoded length is counted", n == 12 * sr, n)
        got, n = aw.decode_spans(six, sr, [(0, sr)], channels=6)
        check("stops once the last window is in hand", len(got[0]) == sr and n < 12 * sr, n)
        try:
            aw.decode_spans("http://user:pw@127.0.0.1:9/none.mp3?t=secret", sr, [(0, sr)], timeout_s=20)
            check("an unreadable source raises", False)
        except RuntimeError as e:
            check("an unreadable source raises, the URL reduced to its host", "secret" not in str(e), str(e))
    finally:
        subprocess.run(["rm", "-rf", d], check=False)

if FAILED:
    print(f"\n{len(FAILED)} check(s) failed")
    sys.exit(1)
print("\n✓ analyzer_styles_test.py passed")
