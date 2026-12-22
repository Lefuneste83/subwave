#!/usr/bin/env python3
"""
Acoustic-analysis worker — line-protocol child process.

The Node side (controller/src/music/analyzer.ts) spawns this once and keeps it
alive, because importing librosa takes a couple of seconds and we don't want to
eat that per track in a bulk pass. Protocol is one JSON object per line over
stdin/stdout, same shape as the Kokoro/PocketTTS workers.

Request:  {"id": "<song id>", "url": "<http stream url>"}   (worker downloads)
       |  {"id": "<song id>", "path": "<local file path>"}  (caller owns it)
Response: {"id": "<echoed>", "ok": true, "bpm": 122.0, "key": "8A",
           "intro_ms": 8200, "confidence": 0.71,
           "audio_embedding": [/* 512 floats, OPTIONAL */]}
       |  {"id": "<echoed>", "ok": false, "error": "..."}

`audio_embedding` is present ONLY when ANALYZE_AUDIO_EMBEDDING is enabled AND a
CLAP model loaded — a 512-d, L2-normalised vector of how the track SOUNDS
(timbre / instrumentation / production), derived from the waveform itself. When
disabled or the model is absent the field is omitted entirely and the worker
behaves exactly as it did before (bpm/key/intro only) — never a hard failure.

This deliberately lives OUTSIDE the controller image — librosa pulls in
numba/scipy/soundfile, which the controller must stay lean of. It runs in the
analyzer sidecar (and the AIO's in-process venv), or in a standalone offline
venv on the operator's machine. Audio is fetched from the Subsonic stream URL (auth baked
into the query string) to a temp file, then only the first ANALYZE_SECONDS are
decoded — enough for tempo/key and the intro estimate, a fraction of the bytes.
(The CLAP embedding additionally decodes a mid-song and a late window from the
same file — see embed_windows — so the vector reflects the whole track, not
just its intro.)

The embedder also answers text requests ({"texts": [...]}) with CLAP
text-tower embeddings in the SAME 512-d space, which is what makes
natural-language "sounds like ..." search and zero-shot mood scoring against
the stored audio vectors possible.
"""

import array
import collections
import contextlib
import ctypes
import hashlib
import importlib.util
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import warnings

from beat_this_grid import (
    BT_SR, DownbeatTracker, PREPROCESSING_VERSION, grid_evidence, model_name_for_sha256,
)

# 40s is enough for stable BPM (beat_track) / key (chroma); intro detection
# only needs the first ~20-30s. Env-overridable; the window is shared by
# bpm/key, CLAP and Demucs, and Demucs cost scales linearly with it (60→40
# measured ~1.5x faster) — keep the three defaults (here, config.ts,
# docker/analyzer/server.py) in sync.
#
# Every env read here treats an EMPTY value as unset (`.strip() or default`,
# like the CLAP_MODEL reads below): compose passes these through as
# `VAR=${VAR:-}`, which injects empty strings for anything the operator didn't
# set — a plain get(name, default) then returns "" and float("")/get_model("")
# crash or corrupt the download path (the '' checkpoint hit Errno 21).
ANALYZE_SECONDS = float(os.environ.get("ANALYZE_SECONDS", "").strip() or "40")
ANALYZE_SR = int(os.environ.get("ANALYZE_SR", "").strip() or "22050")
FETCH_TIMEOUT_S = float(os.environ.get("ANALYZE_FETCH_TIMEOUT_S", "").strip() or "60")
# Ceiling for the one-shot ffmpeg pre-decode (ensure_fast_decode) — the input
# is a byte-capped download, seconds of decode work even on a weak NAS CPU.
FFMPEG_DECODE_TIMEOUT_S = float(
    os.environ.get("ANALYZE_FFMPEG_TIMEOUT_S", "").strip() or "120"
)
# A compressed source can expand far past its on-disk size, and a capped FLAC
# prefix can still represent hours of audio. Keep every one-shot PCM predecode
# bounded independently of the compressed input cap;
# `-fs` limits bytes while ffmpeg is writing and the post-check below is the
# hard acceptance boundary. 64 MiB retains several 40s analysis windows for
# common stereo files without letting sparse audio expand until it fills the
# analyzer's writable layer. There is deliberately no duration cap on FLAC
# recovery: CLAP can still spread its windows across all recovered audio that
# fits under the byte ceiling, while head analysis remains limited by
# ANALYZE_SECONDS downstream.
PREDECODE_MAX_BYTES = 64 * 1024 * 1024
# ffmpeg documents that `-fs` may overshoot slightly because it stops at a mux
# packet boundary. Leave bounded headroom, then enforce the exact ceiling above
# before accepting the WAV.
PREDECODE_FFMPEG_MAX_BYTES = PREDECODE_MAX_BYTES - 1024 * 1024

# --- CLAP audio embedding (optional, opt-in) -------------------------------
# Off unless ANALYZE_AUDIO_EMBEDDING is truthy. CLAP wants 48 kHz mono; the
# embedding dim is fixed by the model (LAION-CLAP audio projection = 512).
EMBED_ENABLED = os.environ.get("ANALYZE_AUDIO_EMBEDDING", "").strip().lower() in (
    "1", "true", "yes",
)
CLAP_SR = 48000
CLAP_EMBED_DIM = 512
# How many windows the CLAP embed averages over (clamped 1..3): 3 = start/mid/
# late (default), 2 = start/mid, 1 = the pre-multi-window leading-window-only
# behaviour. CLAP cost per track scales linearly — this is the speed lever for
# the embedding pass (ANALYZE_SECONDS scales everything else too).
CLAP_WINDOWS = int(os.environ.get("ANALYZE_CLAP_WINDOWS", "").strip() or "3")

# --- Outro analysis ---------------------------------------------------------
# Tail window (seconds) decoded from the END of the file for the outro
# features (wind-down start, fade-vs-cold ending, tail loudness/tempo/bars).
# Only runs when the local file is COMPLETE — a byte-capped download's tail is
# the middle of the song, so the caller passes a completeness flag and an
# unknown/short tail simply omits the field (consumers treat absence as "no
# outro signal, behave as today").
OUTRO_SECONDS = float(os.environ.get("ANALYZE_OUTRO_SECONDS", "").strip() or "20")

# --- Silence trim (dead-air gaps at the file's edges) -----------------------
# Absolute peak floor (dBFS) below which a frame counts as SILENCE. This is
# deliberately NOT the relative gate estimate_intro_ms / analyze_outro use:
# those ask "where does the music come in / start winding down" against the
# track's OWN loud level, so a quiet piano intro or a long ring-out trips them.
# A dead-air gap is an absolute property of the file — near-digital silence, a
# bad rip's leading blank, mastering slack at the end — and measuring it
# against a relative reference eats real music. Emitted as lead_silence_ms /
# tail_silence_ms; the controller decides whether a gap is worth cutting.
SILENCE_DBFS = float(os.environ.get("ANALYZE_SILENCE_DBFS", "").strip() or "-50")
# When the last OUTRO_SECONDS read silent (below SILENCE_DBFS throughout), the
# tail is searched again over these wider windows, in order, until one holds
# audible sound: that is where the music stops, and the gap after it can be
# measured instead of reported as "silent-tail-window" (56 production tracks,
# 5 Oct 2026: hidden tracks, long fades, DJ sets). Seconds, comma-separated.
TAIL_SEARCH_SECONDS = tuple(
    float(x) for x in (os.environ.get("ANALYZE_TAIL_SEARCH_SECONDS", "").strip() or "60,180,600").split(",")
    if x.strip()
)

# --- Vocal-activity ranges (optional, opt-in) ------------------------------
# Off unless ANALYZE_VOCAL_ACTIVITY is truthy. Runs Demucs source separation to
# isolate the vocal stem, then thresholds its energy envelope into present/
# absent ranges. Heavy (a real torch model) — gated like CLAP. Demucs wants
# 44.1 kHz stereo.
VOCAL_ENABLED = os.environ.get("ANALYZE_VOCAL_ACTIVITY", "").strip().lower() in (
    "1", "true", "yes",
)
DEMUCS_SR = 44100
DEFAULT_DEMUCS_MODEL = "htdemucs"


def _env_float(name, default, minimum=None, maximum=None):
    """Decimal env var, warn-and-fall-back. With no bounds it reads exactly as it
    always has (anything float() takes, nan and inf included). A bound makes it
    the Python half of the controller's bounded `envFloat` (controller/src/util/
    env.ts): NaN, inf or a value outside [minimum, maximum] warns and returns the
    default. Never clamp instead — a clamp turned a percent-minded
    DEMUCS_OVERLAP=25 into the slowest legal setting with nothing logged."""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        # Runs at module load, before log() is defined — write stderr directly.
        sys.stderr.write(
            f"[analyze-worker] {name}={raw!r} is not a number; using default {default}\n"
        )
        return default
    if minimum is None and maximum is None:
        return value
    if not math.isfinite(value):
        problem = "is not a finite number"
    elif minimum is not None and value < minimum:
        problem = f"must be at least {minimum}"
    elif maximum is not None and value > maximum:
        problem = f"must be at most {maximum}"
    else:
        return value
    sys.stderr.write(f"[analyze-worker] {name}={raw!r} {problem}; using default {default}\n")
    return default


def demucs_overlap():
    """Share of each Demucs chunk that overlaps the next. The default is demucs'
    own apply_model default, so an unset var changes nothing. 1.0 gives stride 0
    and demucs raises, hence the 0.9 ceiling."""
    return _env_float("DEMUCS_OVERLAP", 0.25, minimum=0.0, maximum=0.9)


DEMUCS_OVERLAP = demucs_overlap()
# apply_model's random time shift, off: see separate() (#2237).
DEMUCS_SHIFTS = 0


def demucs_model(have_diffq=None):
    """The Demucs checkpoint to load. Demucs names its quantised checkpoints
    `*_q` (mdx_q, mdx_extra_q), and only diffq can unpack them. The heavy images
    don't ship diffq (non-commercial licence, sdist-only build), so a `_q` name
    would make demucs fatal() at load and switch vocal activity off for the run.
    Swap it for the default instead, with one line saying so: the station keeps
    its vocal ranges and stems. Legacy stems are filed by source name and
    both models write the same four instruments. Retained pick-time windows
    include the resolved model in their lookup key.
    Only when diffq is missing, though: a worker run outside the images with
    diffq installed keeps the model it asked for. `have_diffq` is the test seam;
    None probes with find_spec, which imports nothing."""
    raw = os.environ.get("DEMUCS_MODEL", "").strip()
    if not raw:
        return DEFAULT_DEMUCS_MODEL
    if raw.endswith("_q"):
        if have_diffq is None:
            have_diffq = importlib.util.find_spec("diffq") is not None
        if not have_diffq:
            # Runs at module load, before log() is defined — write stderr directly.
            sys.stderr.write(
                f"[analyze-worker] DEMUCS_MODEL={raw!r} is a quantised checkpoint, which needs "
                f"diffq, and diffq is not installed; using {DEFAULT_DEMUCS_MODEL} instead\n"
            )
            return DEFAULT_DEMUCS_MODEL
    return raw


DEMUCS_MODEL = demucs_model()


def _env_int(name, default, minimum=1):
    """Whole-number env var, warn-and-fall-back — the Python half of the
    controller's `envInt` (controller/src/util/env.ts). A bare `int(raw)`
    RAISED on a typo, which for ANALYZE_MAX_BYTES took the whole download with
    it while the TS side quietly produced NaN: the same bad value put the two
    fetch paths on two different envelopes (#1549). Floats are rejected rather
    than truncated, same as envInt."""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    # Matched against the same shape envInt accepts rather than handed straight
    # to int(), which is looser than the TS side: it takes "1_000" and non-ASCII
    # digits, both of which would land the two fetch paths on different caps.
    if not re.fullmatch(r"[-+]?[0-9]+", raw):
        # Runs at module load, before log() is defined — write stderr directly.
        sys.stderr.write(
            f"[analyze-worker] {name}={raw!r} is not a whole number; using default {default}\n"
        )
        return default
    value = int(raw)
    if value < minimum:
        sys.stderr.write(
            f"[analyze-worker] {name}={raw!r} must be at least {minimum}; using default {default}\n"
        )
        return default
    return value


# Cap the download so we don't pull whole albums of bytes for a short analysis
# window — ~3 MB covers 2 min of most codecs. Mirrors ANALYZE_MAX_BYTES in
# controller/src/music/analyzer.ts so both fetch paths read the same envelope,
# which is why it is parsed with the same posture (fall back to the default on
# anything malformed, never raise and never NaN).
ANALYZE_MAX_BYTES = _env_int("ANALYZE_MAX_BYTES", 12 * 1024 * 1024)


# --- Downbeat tracker (optional, opt-in) -----------------------------------
# Off unless ANALYZE_DOWNBEATS=beat-this. librosa's beat_track finds beats but
# no downbeat, so today's bar grid is every 4th beat from the first one: a 4/4
# guess whose phase is arbitrary, and render_transition cues the incoming
# track on that grid. With the flag on, the beat and bar grid of BOTH windows
# (head and tail) comes from Beat This! (CPJKU, ISMIR 2024) instead: a small
# ONNX export run by onnxruntime on a numpy front end, no torch involved
# (tools/beat-this/ has the export and the evaluation). The same opt-in
# enables explicit whole-track preparation on CPU. BPM and key stay
# librosa's either way. Unset,
# empty and unrecognised values all mean today's grid, byte for byte; an
# unrecognised one also says so once here.
DOWNBEAT_TRACKERS = ("beat-this",)
_DOWNBEATS_OFF = ("off", "librosa", "0", "false", "no", "none")


def downbeats_mode():
    """The configured downbeat tracker, or None for today's librosa grid."""
    raw = os.environ.get("ANALYZE_DOWNBEATS", "").strip().lower()
    if not raw or raw in _DOWNBEATS_OFF:
        return None
    if raw in DOWNBEAT_TRACKERS:
        return raw
    # Runs at module load, before log() is defined — write stderr directly.
    sys.stderr.write(
        f"[analyze-worker] ANALYZE_DOWNBEATS={raw!r} not recognised "
        f"(known: {', '.join(DOWNBEAT_TRACKERS)}); using librosa's bar grid\n"
    )
    return None


DOWNBEATS = downbeats_mode()
# Included in docker/Dockerfile.analyzer and docker/Dockerfile.aio.
# A local offline venv points this at its own copy.
# Fork (I45): the station's own final0 export (beat_this_grid.py
# FINAL0_FORK_SHA256) lives in the analyzer's persistent cache volume, so no
# build downloads it; when present it is the default, else the shipped small0.
FORK_FINAL0_MODEL = "/opt/analyzer/hf-cache/beat-this/beat_this-final0.onnx"
BEAT_THIS_MODEL = (
    os.environ.get("BEAT_THIS_MODEL", "").strip()
    or (FORK_FINAL0_MODEL if os.path.isfile(FORK_FINAL0_MODEL) else "/opt/analyzer/models/beat_this-small0.onnx")
)
# onnxruntime's intra-op threads per worker. 2 keeps a 40 s window near 2 s on
# a modest CPU (tools/beat-this/README.md has the measurements) without
# letting one analysis take every core of a small host away from the mixer.
# Each ANALYZE_CONCURRENCY worker holds its own session, so N workers use 2N.
DOWNBEAT_THREADS = _env_int("ANALYZE_DOWNBEAT_THREADS", 2)


# Vocal-stem gate thresholds (issue #1125). The stem is thresholded against BOTH
# its own loud level (self-relative, catches quiet-but-present vocals) AND a
# fraction of the FULL-MIX loud level (an absolute-ish floor). Demucs never
# separates cleanly: an instrumental's vocal stem carries residual bleed (pad
# swells, cymbals, guitar harmonics). A purely self-relative gate scales down to
# that bleed and mass-flags instrumentals as vocal. Anchoring the floor to the
# whole song's loudness fixes it — bleed sits far below the mix, real vocals
# don't. Both tunable so operators can adapt to their masters' compression.
VOCAL_STEM_REL = _env_float("VOCAL_STEM_REL", 0.15)  # x 90th-pct of vocal-stem RMS
# The mix floor is two values, one per window (#2237), each x 90th-pct of the
# window's full-mix RMS.
#
# TAIL (the last OUTRO_SECONDS): 0.06, about -24 dB under the mix, read from
# VOCAL_MIX_FLOOR as it always was. The tail also has TAIL_VOCAL_MIN_LOUD below.
# It stays at 0.06 because at 0.15 one sung control's ending fell from 8.7 s
# to 1.5 s, under the 5 s instrumental line, and no tail threshold has been
# validated on real audio.
#
# HEAD (the first ANALYZE_SECONDS): 0.15, about -16.5 dB under the mix. At
# 0.06 Demucs bleed on loud electronic and instrumental hip-hop masters, which
# sits 8-14 dB under the mix, read as 13-27 s of singing on tracks labelled
# instrumental. 0.15 comes from one 18-track sample (11 of those instrumentals,
# 7 vocal controls) that NOBODY HAS LISTENED TO: unshifted, it brought the head
# under 5 s on 4 of the 11 and kept the 6 controls that sing in their opening
# sung, the quietest a rap vocal at 10.8 s (the 7th has no singing in its
# first 40 s and reads instrumental before and after). Two of the 11 still sit just over the line (5.4, 5.7 s),
# and a sung tail keeps one of the 4 vocal. A lead instrument
# Demucs files as vocals at full level (a sax, a reed) sits where real voices
# do, and no mix floor can tell the two apart.
#
# VOCAL_HEAD_MIX_FLOOR sets the head value. An operator who set VOCAL_MIX_FLOOR
# before the split keeps that value on both windows unless they also set
# VOCAL_HEAD_MIX_FLOOR, because it was their explicit choice for both.
TAIL_VOCAL_MIX_FLOOR = _env_float("VOCAL_MIX_FLOOR", 0.06)
HEAD_VOCAL_MIX_FLOOR = _env_float(
    "VOCAL_HEAD_MIX_FLOOR",
    TAIL_VOCAL_MIX_FLOOR if (os.environ.get("VOCAL_MIX_FLOOR") or "").strip() else 0.15,
)
# Absolute RMS floor for the TAIL detect() pass (feature: vocal-aware
# transitions): a fading outro's separation bleed otherwise reads as artefact
# "vocals". ~-40 dBFS — genuine sung tails sit well above it, bleed well
# below. Tunable like the pair above and for the same reason.
TAIL_VOCAL_MIN_LOUD = _env_float("TAIL_VOCAL_MIN_LOUD", 0.01)

# Krumhansl-Kessler key profiles (major/minor), indexed from the tonic.
MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]

# Camelot code per pitch class (C=0 … B=11), one table per mode.
MAJOR_CAMELOT = ["8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B"]
MINOR_CAMELOT = ["5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A"]


def emit(obj):
    # Ride any LOST capability out on every message (see capability_loss). It
    # goes here, in the one serializer, rather than at the handful of response
    # sites, because the whole point is that no path can forget to report it —
    # a graceful degrade answers ok=true with the field simply absent, which is
    # exactly the shape that made the failure invisible in the first place.
    # Absent when nothing has failed, so the common wire is byte-identical.
    lost = capability_loss()
    if lost:
        obj = {**obj, "capability_loss": lost}
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def log(msg):
    sys.stderr.write(f"[analyze-worker] {msg}\n")
    sys.stderr.flush()


# --- Decoder log noise (issue #1300, bug 16a) -------------------------------
# Normal-operation output from the decode stack reads like corruption and is
# the single largest source of "is my library broken?" reports:
#
#   [src/libmpg123/parse.c:wetwork():1349] error: Giving up resync after 1024 bytes
#   Note: Illegal Audio-MPEG-Header 0x00000000 at offset 12345
#   Warning: Xing stream size off by more than 1%
#   UserWarning: PySoundFile failed. Trying audioread instead.
#
# None of it affects the result — libmpg123 (inside libsndfile) narrates its
# resync over ID3 padding on perfectly good MP3s, and librosa narrates its own
# fallback. Two different channels, so two different mechanisms:
#
#   * The librosa/soundfile ones are Python `warnings` → filtered at source.
#   * The libmpg123 ones are written to fd 2 by C code, which never passes
#     through sys.stderr. Those need the fd captured across the decode and
#     replayed minus the known-benign lines (see quiet_decoder_noise) — the
#     filtering is deliberately a REPLAY, not a discard, so an unrecognised
#     line still reaches the log rather than being silently eaten.
#
# ANALYZE_VERBOSE_DECODER=1 turns both off and restores the raw firehose.
VERBOSE_DECODER = os.environ.get("ANALYZE_VERBOSE_DECODER", "").strip().lower() in (
    "1", "true", "yes",
)

# libmpg123 prefixes its lines with the C source position that emitted them:
#
#   [src/libmpg123/parse.c:wetwork():1349] error: Giving up resync after 1024 bytes
#
# That header says WHO is talking, never WHAT about — so it is stripped, not
# matched. Keying on the header alone would drop every libmpg123 line including
# the ones nobody has seen yet, which is precisely the discard this filter is
# built to avoid: the point of replaying is that an unrecognised line survives.
_LIBMPG123_HEADER_RE = re.compile(
    r"^\[src/libmpg123/[^\]]*\]\s*(?:error|warning|note|debug)\s*:\s*", re.IGNORECASE
)

# Benign decoder chatter, matched against the MESSAGE (header already stripped)
# and anchored tightly enough that a real decode error still gets through:
# "giving up resync" mid-file is narration, "cannot open" / "invalid data" is
# not. Matched case-insensitively against one whole line. The `note:`/`warning:`
# prefixes are optional because libsndfile emits some of these bare.
_LEVEL = r"(?:note|warning|error)\s*:\s*"
_DECODER_NOISE_PATTERNS = [
    rf"^(?:{_LEVEL})?giving up resync",        # resync over ID3 padding
    rf"^(?:{_LEVEL})?no comment text",         # empty ID3 comment frame
    rf"^(?:{_LEVEL})?illegal audio-mpeg-header",  # junk bytes before frame one
    rf"^(?:{_LEVEL})?xing stream size off",    # VBR header vs actual size
    rf"^(?:{_LEVEL})?skipped \d+ bytes",       # ID3 / padding skip
    rf"^(?:{_LEVEL})?junk at the beginning",   # ditto, older libmpg123 wording
    r"pysoundfile failed\. trying audioread",
    r"deprecated as of librosa version",
    r"librosa will remove support for .*audioread",
    # A Python warning header from the decode stack. Deliberately requires the
    # MESSAGE to name the fallback too, not just the module: `librosa/....py:N:
    # SomeWarning` on its own also carries things worth reading (an n_fft wider
    # than the signal is how a truncated file announces itself), and swallowing
    # those is the over-match that costs an operator their only evidence.
    # warnings.filterwarnings below normally stops these at source; this catches
    # the ones raised before the filters are installed, or by a child that
    # doesn't inherit them.
    r"^\S*(?:librosa|soundfile|audioread)\S*\.py:\d+:\s+\w*warning:.*"
    r"(?:audioread|pysoundfile|soundfile)",
]
_DECODER_NOISE_RE = re.compile("|".join(_DECODER_NOISE_PATTERNS), re.IGNORECASE)


def is_decoder_noise(line):
    """Whether one stderr line is known-benign decode narration.

    Pure and unit-pinned (scripts/analyzer_noise_test.py) because the cost of
    getting it wrong is asymmetric: a missed pattern is cosmetic, a pattern that
    over-matches swallows the decode error an operator needs to see. So the
    match is always against the MESSAGE — a libmpg123 line whose text we don't
    recognise is kept, header and all.
    """
    text = (line or "").strip()
    if not text:
        return True
    text = _LIBMPG123_HEADER_RE.sub("", text, count=1)
    return _DECODER_NOISE_RE.search(text) is not None


@contextlib.contextmanager
def quiet_decoder_noise():
    """Capture fd 2 for the duration of a decode, then replay it minus the noise.

    Scoped as tightly as possible — around the decode call itself, never around
    a whole request — so the worker's own progress logging is not held back
    behind a multi-minute Demucs pass. A log line from the idle-release thread
    landing inside the window is replayed on the way out (order shifts by the
    length of one decode; nothing is lost).

    Degrades to a plain pass-through if fd 2 can't be duplicated — some hosts
    run the worker with stderr closed, and a decode is not worth failing over.
    """
    if VERBOSE_DECODER:
        yield
        return
    try:
        saved = os.dup(2)
    except OSError:
        yield
        return
    try:
        sink = tempfile.TemporaryFile()
    except OSError:
        # No writable temp — nothing to capture into. Give fd 2 straight back
        # rather than leaking the dup, and let the noise through.
        os.close(saved)
        yield
        return
    try:
        sys.stderr.flush()
        os.dup2(sink.fileno(), 2)
        yield
    finally:
        try:
            sys.stderr.flush()
        except Exception:  # noqa: BLE001 — restoring fd 2 matters more
            pass
        os.dup2(saved, 2)
        os.close(saved)
        try:
            sink.seek(0)
            captured = sink.read().decode("utf-8", "replace")
        except Exception:  # noqa: BLE001 — never fail a decode over its log
            captured = ""
        sink.close()
        kept = [ln for ln in captured.splitlines() if not is_decoder_noise(ln)]
        if kept:
            sys.stderr.write("\n".join(kept) + "\n")
            sys.stderr.flush()


def load_audio(librosa, *args, **kwargs):
    """librosa.load with the decode stack's benign chatter filtered out."""
    with quiet_decoder_noise():
        return librosa.load(*args, **kwargs)


if not VERBOSE_DECODER:
    # The Python-warning half. librosa raises both of these on files that
    # analyse perfectly well — the soundfile→audioread fallback notice and the
    # deprecation that rides with it — once per load, i.e. up to six times per
    # track. ensure_fast_decode already removes the CAUSE where ffmpeg exists;
    # this quiets the narration where it doesn't.
    warnings.filterwarnings("ignore", message=r".*PySoundFile failed.*")
    warnings.filterwarnings("ignore", message=r".*audioread.*", category=FutureWarning)
    warnings.filterwarnings("ignore", category=FutureWarning, module="librosa")


# Model weights the heavy tier fetches on first use. Named here so a failed
# load can say WHICH download died rather than echoing a bare urllib traceback.
_WEIGHT_HOST_HINTS = ("huggingface.co", "hf.co", "hf-mirror", "cdn-lfs", "cloud.cp.jku.at")


def summarize_load_error(ex):
    """One short, actionable line for a CLAP/Demucs load failure.

    This is the text an operator eventually reads in the admin panel, so the
    common cause gets named outright: the heavy images do NOT bake the weights
    (docker/Dockerfile.analyzer), they download them into HF_HOME on first use,
    and a box with no outbound reach fails there forever. Anything else is
    passed through truncated — a wrong-but-specific reason beats a generic one.
    """
    text = f"{ex}".strip() or type(ex).__name__
    lowered = text.lower()
    offline = any(h in lowered for h in _WEIGHT_HOST_HINTS) or any(
        s in lowered
        for s in ("connection refused", "temporary failure in name resolution",
                  "max retries exceeded", "offlinemodeisenabled", "couldn't connect")
    )
    if offline:
        return (
            "model weights could not be downloaded (the heavy analyzer fetches them "
            f"from huggingface.co on first use and this host has no reach): {text[:200]}"
        )
    return text[:240]


def capability_loss():
    """Capabilities this worker advertised at ready but has since LOST.

    The ready line's probe is `find_spec`, i.e. "are the libraries installed" —
    it runs before any model has been asked to load, so a heavy image whose
    weight download fails reports capable=true forever. Riding the real reason
    back on every response is what lets the caller correct that, and the caller
    (docker/analyzer/server.py) is what makes it survive a worker respawn:
    _embed_failed lives in THIS process, and the sidecar's idle recycle starts a
    new one. Empty dict = nothing lost, the overwhelmingly common case.
    """
    lost = {}
    if _embed_failed:
        lost["audio_embedding"] = _embed_error or "CLAP load failed"
    if _vocal_failed:
        lost["vocal_activity"] = _vocal_error or "Demucs load failed"
    if _gridder_failed:
        lost["beat_grid"] = _gridder_error or "Beat This! load failed"
    return lost


# --- Torch device for the heavy models (CLAP / Demucs) ----------------------
# ANALYZE_DEVICE ∈ auto (default) | cpu | cuda. `auto` picks cuda when torch
# sees a GPU AND can run a kernel on it (the subwave-analyzer-cuda flavour on
# an NVIDIA host), and cpu everywhere else — on the cpu-wheel images
# torch.cuda.is_available() is always False, so existing installs behave
# exactly as before. Device selection must never fail an analysis pass, so
# both `auto` and an explicit `cuda` warn and fall back to cpu when the GPU is
# not visible OR fails the self-test below.
#
# The self-test is the half `is_available()` cannot answer (#2280): it is True
# for a card the wheel has no kernels for (a Pascal GTX 1060 under the cu128
# build, which starts at sm_75), and loading CLAP or Demucs onto that card
# succeeds too, because moving weights runs no kernel. The first real op then
# fails with "no kernel image is available", once per track, inside handlers
# that log and carry on — so a tag run reported ok while every embedding and
# vocal pass failed. One tiny op, synchronised, finds it here instead, where
# falling back costs nothing. The torch import stays lazy — only the heavy
# code paths call this, so the librosa-only venv never needs torch.
#
# The card is tested once per process, and whatever that decides stays until
# the worker exits. A failure that can clear (the card out of memory while a
# co-resident TTS or LLM holds it) is not tested again mid-process: a tiny op
# can pass while the real model still does not fit, and a model that fails to
# load is lost for the run, which is worse than cpu. Out of memory at that one
# test is waited out for a bounded time first (retry_on_cuda_oom, the same
# schedule as a model load), because a co-resident process may be giving the
# card back at that very moment; no other failure waits. The warning says why
# the test failed and, for out of memory, that restarting the analyzer once
# memory is free puts it back on the GPU.
_DEVICE = None

# Compute capability → the CUDA image's architecture tag for that card. The
# tag table in docs/internals/infrastructure.md (#aio-cuda-tags) is the one
# place that maps a tag to a build; this only names the card's row in it.
# scripts/check-publish-matrix.test.ts pins these names to the publish
# matrix's arch_tags, so the warning never names an unpublished tag.
_ARCH_TAGS = (
    ((5, 0), "maxwell"),
    ((6, 0), "pascal"),
    ((7, 0), "volta"),
    ((7, 5), "turing"),
    ((8, 0), "ampere"),
    ((8, 9), "ada"),
    ((9, 0), "hopper"),
    ((10, 0), "blackwell"),
)


def cuda_arch_tag(capability):
    """The architecture tag for a (major, minor) compute capability, or None
    for a card older than any build supports."""
    tag = None
    for floor, name in _ARCH_TAGS:
        if tuple(capability) >= floor:
            tag = name
    return tag


def cuda_arch_covered(capability, arch_list):
    """Whether the wheel's arch list can run on this card: SASS for the same
    major at or below its minor (sm_60 runs on sm_61), or PTX at or below its
    capability, which the driver compiles. Advisory only: the self-test
    decides cuda or cpu, and this names a failure torch's message didn't
    (cuda_failure_kind), which picks the warning's advice."""
    major, minor = capability
    for arch in arch_list or ():
        m = re.fullmatch(r"(sm|compute)_(\d+)(\d)[a-z]?", arch)
        if not m:
            continue
        a_major, a_minor = int(m.group(2)), int(m.group(3))
        if m.group(1) == "sm" and a_major == major and a_minor <= minor:
            return True
        if m.group(1) == "compute" and (a_major, a_minor) <= (major, minor):
            return True
    return False


def cuda_self_test(torch):
    """Run one tiny real op on the card. Returns None when it works, else the
    exception. `is_available()` only says a device is visible; this says the
    wheel has a kernel image the card can execute."""
    x = None
    try:
        x = torch.ones(8, device="cuda")
        x.mul_(2)
        torch.cuda.synchronize()
        if float(x.sum().item()) != 16.0:
            raise RuntimeError("CUDA self-test returned a wrong result")
        return None
    except Exception as ex:  # noqa: BLE001 — any failure means "not usable"
        # Drop the tensor, hand its cached block back to the driver, and
        # return the exception without its traceback, whose frames would
        # keep the tensor alive. Only str(ex) is ever logged. The CUDA context
        # itself stays until the process exits: torch cannot release it.
        x = None
        try:
            torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001 — freeing is best-effort
            pass
        return ex.with_traceback(None)


def _cuda_probe(torch):
    """(name, capability, arch_list) for card 0. Every probe is guarded: a
    broken CUDA stack must not turn the fallback into the failure. An arch
    list torch could not report is None (unknown), never an empty list."""
    try:
        name = torch.cuda.get_device_name(0)
    except Exception:  # noqa: BLE001
        name = "unknown GPU"
    try:
        cap = tuple(torch.cuda.get_device_capability(0))
    except Exception:  # noqa: BLE001
        cap = None
    try:
        arch_list = list(torch.cuda.get_arch_list())
    except Exception:  # noqa: BLE001
        arch_list = None
    return name, cap, arch_list


def cuda_failure_kind(error, cap, arch_list):
    """Why a self-test failed: "no_kernel" (the wheel has no kernel image for
    this card), "oom", "driver" or "other". torch's own message decides first;
    the arch list only names a card the message didn't, and an unknown one
    (None) names nothing."""
    msg = str(error).lower()
    if "no kernel image" in msg:
        return "no_kernel"
    if "out of memory" in msg or type(error).__name__ == "OutOfMemoryError":
        return "oom"
    if cap and arch_list is not None and not cuda_arch_covered(cap, arch_list):
        return "no_kernel"
    if "driver" in msg:
        return "driver"
    return "other"


# --- A bounded wait on CUDA out of memory at load --------------------------
# The card is often shared with another process (e.g. an LLM server or a local
# TTS) that gives its memory back on demand, a second or two after it sees an
# analyzer worker on the card. A worker that starts loading in that window
# gets "CUDA out of memory" with the card about to be free, and a load failure
# is latched for the worker's life (get_embedder & co., and the sidecar keeps
# the reason across a respawn) so a pass never re-tries per track: one bad
# second would cost every model facet until the analyzer restarts. So an OOM
# at load, and at the device self-test, is waited out a little first.
#
# The schedule is short and bounded on purpose. It must stay well inside the
# request that triggered the load: the controller waits
# ANALYZE_REQUEST_TIMEOUT_MS (120 s default) for an analyze answer and the
# sidecar adds no deadline of its own, and one request can stack the
# self-test's wait and one model's wait (resolve_device() runs inside the
# first model load), 2 x 30 s, leaving most of the budget for the load and the
# analysis. A card still full after 30 s is not a transient handover, and the
# old latch (and its message) is the right answer. Each pool worker waits on
# its own: several waiting at once is fine, since none of them holds the card
# while it sleeps.
CUDA_OOM_RETRY_DELAYS_S = (2.0, 4.0, 8.0, 8.0, 8.0)


def _sleep(seconds):
    """time.sleep, named so the tests can inject a recorder."""
    time.sleep(seconds)


def is_cuda_oom(error):
    """Out of GPU memory, by torch's message or its own exception type: the
    one failure that can clear on its own while the worker waits."""
    return cuda_failure_kind(error, None, None) == "oom"


def _free_cuda_cache():
    """Hand back what a failed attempt left: collect its tensors, then empty
    torch's cache. Torch only when something already imported it, so the
    librosa-only venv never imports it here."""
    import gc

    gc.collect()
    torch = sys.modules.get("torch")
    if torch is None:
        return
    try:
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:  # noqa: BLE001 — freeing is best-effort
        pass


def retry_on_cuda_oom(load, what, delays=None):
    """Run `load()` (`what` names it in the log, e.g. "CLAP load"); on a CUDA out-of-memory, free the cache, wait the next
    delay and run it again, up to len(delays) retries. Any other exception,
    and the last attempt's OOM, propagate as raised, so a caller's latch and
    its message are what they were without the retry. BaseException
    (demucs' fatal() SystemExit) is never caught here."""
    delays = CUDA_OOM_RETRY_DELAYS_S if delays is None else tuple(delays)
    total = len(delays) + 1
    waited = 0.0
    for attempt in range(1, total + 1):
        try:
            result = load()
        except Exception as ex:  # noqa: BLE001 — classified, re-raised below
            if attempt == total or not is_cuda_oom(ex):
                raise
            delay = delays[attempt - 1]
        else:
            if attempt > 1:
                log(f"{what}: succeeded on attempt {attempt}/{total} "
                    f"after waiting {waited:g}s for GPU memory")
            return result
        # Outside the except block, so the exception and the traceback frames
        # holding the failed attempt's tensors are gone before the collect.
        _free_cuda_cache()
        log(f"{what}: CUDA out of memory, retrying in {delay:g}s (attempt {attempt + 1}/{total})")
        _sleep(delay)
        waited += delay


def _cuda_fallback_warning(probe, error, kind):
    """One warning naming the card, what the wheel was built for, the error,
    and what to do about it."""
    name, cap, arch_list = probe
    sm = f"sm_{cap[0]}{cap[1]}" if cap else "sm_unknown"
    detail = f"{name}, capability {sm}; this torch is built for {arch_list or 'an unknown arch list'}"
    if kind == "no_kernel":
        tag = cuda_arch_tag(cap) if cap else None
        if tag:
            advice = (
                f"this image has no kernels for {sm}: use the CUDA image's :{tag} tag "
                f"(ANALYZER_CUDA_TAG={tag} in .env on the split stack; "
                "docs/internals/infrastructure.md#aio-cuda-tags)"
            )
        elif cap:
            advice = f"no published CUDA build supports {sm}"
        else:
            advice = (
                "this image has no kernels for this card: "
                "docs/internals/infrastructure.md#aio-cuda-tags names the build for each card"
            )
    elif kind == "oom":
        advice = (
            "the card had no free memory when the analyzer started, and none came "
            f"free within {sum(CUDA_OOM_RETRY_DELAYS_S):g}s, most likely "
            "held by another process on it (a local TTS or LLM); analysis runs on "
            "cpu for now, and restarting the analyzer once that memory is free "
            "puts it back on the GPU"
        )
    elif kind == "driver":
        advice = "check the NVIDIA driver supports this image's CUDA runtime"
    else:
        advice = "the card could not run a CUDA op"
    return (
        f"CUDA self-test failed on {detail}: {type(error).__name__}: {error}. "
        f"{advice}. Falling back to cpu; CLAP and Demucs still run, but Demucs on cpu is slow "
        "(tens of seconds a track). Set ANALYZE_DEVICE=cpu to skip this check."
    )


def _cuda_self_test_waiting_out_oom(torch):
    """cuda_self_test, with an out-of-memory answer waited out on the model
    load's bounded schedule; None when the card works, else the last error
    (traceback dropped, as cuda_self_test returns it)."""

    def attempt():
        err = cuda_self_test(torch)
        if err is not None:
            raise err

    try:
        retry_on_cuda_oom(attempt, "CUDA self-test")
        return None
    except Exception as ex:  # noqa: BLE001 — any failure means "not usable"
        return ex.with_traceback(None)


def resolve_device():
    global _DEVICE
    if _DEVICE is not None:
        return _DEVICE
    import torch

    want = os.environ.get("ANALYZE_DEVICE", "").strip().lower() or "auto"
    if want not in ("auto", "cpu", "cuda"):
        log(f"ANALYZE_DEVICE={want} not recognised (auto|cpu|cuda); using auto")
        want = "auto"
    failed = None
    if want != "cpu" and torch.cuda.is_available():
        failed = _cuda_self_test_waiting_out_oom(torch)
        if failed is None:
            _DEVICE = "cuda"
            log(f"analysis device: cuda ({torch.cuda.get_device_name(0)})")
            return _DEVICE
    if failed is not None:
        probe = _cuda_probe(torch)
        kind = cuda_failure_kind(failed, probe[1], probe[2])
        log(_cuda_fallback_warning(probe, failed, kind))
    elif want == "cuda":
        log(
            "ANALYZE_DEVICE=cuda but torch sees no CUDA device "
            "(cpu-only wheels, no GPU exposed to the container, or missing "
            "nvidia-container-toolkit); falling back to cpu"
        )
    _DEVICE = "cpu"
    log("analysis device: cpu")
    return _DEVICE


# --- Idle model release (#1099 follow-up; CPU arming per #1204) -------------
# The resident CLAP + Demucs models hold multiple GB even when no analysis is
# running. A daemon thread drops the model singletons after the idle window
# passes with no HEAVY use (0 disables); the next request lazy-reloads from the
# on-disk HF / torch-hub cache.
#
# On cuda that starves co-resident GPU work (a local TTS/LLM on the same card
# OOMed hours after a pass finished). On cpu it looked free — "system RAM is
# cheap" — but #1204 showed otherwise: one admin backfill (or a stem-cache
# pass, or a single sound search) force-loads both models into the long-lived
# worker regardless of this process's env defaults, nothing ever releases them,
# and on a small host the kernel eventually parks ~1.5GB of cold weights in
# swap indefinitely. So the thread arms on both devices now.
#
# The window is device-aware: cuda keeps 300s (VRAM contention is urgent and a
# GPU reload is fast), cpu defaults longer because a cold CPU reload is seconds
# of latency that lands on interactive callers (analyzer.embedTexts gives sound
# search a 20s deadline), and swap pressure is not urgent the way a starved GPU
# is. ANALYZE_IDLE_UNLOAD_S overrides both. NOTE: torch's imported modules (and
# on cuda its context) survive until the process exits — a few hundred MB stays
# resident either way; stopping the analyzer container is the full release.
IDLE_UNLOAD_CUDA_S = 300.0
IDLE_UNLOAD_CPU_S = 1800.0
_IDLE_UNLOAD_ENV = os.environ.get("ANALYZE_IDLE_UNLOAD_S", "").strip()

# Heavy-model clock, deliberately NOT a general request clock. A lean
# bpm/key/loudness request touches no model, so letting it refresh this would
# pin CLAP + Demucs in memory forever on any station with steady analysis
# traffic — the release would only ever fire on an idle box (#1204). Only an
# actual embedder / detector use moves it. `_model_lock` (held across request
# handling AND unload) is what keeps a release from racing a request in flight.
_heavy_last_used = time.time()
_model_lock = threading.Lock()  # held during request handling AND unload
_idle_thread_started = False


def _touch_heavy():
    """Mark CLAP/Demucs as just used — resets the idle-release countdown."""
    global _heavy_last_used
    _heavy_last_used = time.time()


def _idle_unload_seconds():
    """Resolve the idle window. Called only from the arming path, never at
    import: the default depends on the device, and resolve_device() imports
    torch — which the lean librosa-only venv doesn't have."""
    if _IDLE_UNLOAD_ENV:
        try:
            return float(_IDLE_UNLOAD_ENV)
        except ValueError:
            log(
                f"ANALYZE_IDLE_UNLOAD_S={_IDLE_UNLOAD_ENV!r} is not a number; "
                "using the per-device default"
            )
    return IDLE_UNLOAD_CUDA_S if resolve_device() == "cuda" else IDLE_UNLOAD_CPU_S


def _release_models(idle_s=None):
    """Drop the loaded model singletons and hand their memory back. Leaves the
    *_failed flags alone, so the next request reloads instead of no-opping."""
    global _embedder, _vocal_detector, _gridder
    import gc

    freed = []
    if _gridder is not None:
        _gridder = None
        freed.append("Beat This!")
    if _embedder is not None:
        _embedder = None
        freed.append("CLAP")
    if _vocal_detector is not None:
        _vocal_detector = None
        freed.append("Demucs")
    if not freed:
        return
    gc.collect()
    where = "system memory"
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            # A card that failed its self-test is visible too, but the models
            # were on cpu: name where they actually were.
            if _DEVICE == "cuda":
                where = "GPU memory"
    except Exception:  # noqa: BLE001 — freeing is best-effort
        pass
    # Hand the freed tensor heap back to the OS. gc.collect() returns it to
    # glibc's arenas, which keeps it as cold anonymous pages the kernel then
    # swaps out — exactly the 1.5GB #1204 measured. malloc_trim releases the
    # trimmable top of those arenas instead. No-op (and harmless) off glibc.
    try:
        ctypes.CDLL(None).malloc_trim(0)
    except Exception:  # noqa: BLE001 — best-effort, absent on musl/macOS
        pass
    idle_note = f"idle {int(idle_s)}s — " if idle_s else ""
    # The sidecar's /health residency tracking matches this line on the
    # worker's stderr ("released" + "reloads on next use" — see
    # docker/analyzer/server.py _pump_stderr); keep the wording in sync.
    log(
        f"{idle_note}released {' + '.join(freed)} from {where} "
        "(reloads on next use)"
    )


def _idle_release_loop(idle_s):
    while True:
        time.sleep(30)
        if time.time() - _heavy_last_used < idle_s:
            continue
        with _model_lock:
            # Re-check under the lock: a request may have landed while we
            # waited to acquire it (a slow track holds the lock for minutes).
            if time.time() - _heavy_last_used >= idle_s:
                _release_models(idle_s)


def _maybe_start_idle_release():
    """Arm the idle-release thread — once, on either device (unload enabled).
    Called after a heavy model actually loads."""
    global _idle_thread_started
    if _idle_thread_started:
        return
    idle_s = _idle_unload_seconds()
    if idle_s <= 0:
        return
    _idle_thread_started = True
    threading.Thread(
        target=_idle_release_loop, args=(idle_s,), daemon=True, name="idle-release"
    ).start()
    log(f"idle model release armed — models unload after {int(idle_s)}s without heavy use")


def _pearson(a, b):
    n = len(a)
    ma = sum(a) / n
    mb = sum(b) / n
    num = sum((a[i] - ma) * (b[i] - mb) for i in range(n))
    da = sum((a[i] - ma) ** 2 for i in range(n)) ** 0.5
    db = sum((b[i] - mb) ** 2 for i in range(n)) ** 0.5
    if da == 0 or db == 0:
        return 0.0
    return num / (da * db)


# Enharmonic-preserving spelling isn't recoverable from chroma; use sharps.
PITCH_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def _score_key(chroma_vec):
    """Krumhansl-Schmuckler over all 24 keys for one chroma vector. Returns
    (camelot_code, separation, tonic_pc, mode) — separation (best - 2nd best
    correlation, 0..1-ish) is a rough confidence; mode is 'major'/'minor'."""
    scores = []  # (corr, camelot, tonic_pc, mode)
    for tonic in range(12):
        rotated = [chroma_vec[(tonic + i) % 12] for i in range(12)]
        scores.append((_pearson(MAJOR_PROFILE, rotated), MAJOR_CAMELOT[tonic], tonic, "major"))
        scores.append((_pearson(MINOR_PROFILE, rotated), MINOR_CAMELOT[tonic], tonic, "minor"))
    scores.sort(reverse=True, key=lambda s: s[0])
    best_corr, best_code, tonic_pc, mode = scores[0]
    separation = max(0.0, min(1.0, best_corr - scores[1][0]))
    return best_code, separation, tonic_pc, mode


def estimate_key(chroma_mean):
    """Whole-window key as (camelot_code, separation), for the scalar field."""
    code, separation, _tonic, _mode = _score_key(chroma_mean)
    return code, separation


def estimate_key_ranges(chroma, sr, librosa, window_s=10.0):
    """Per-region key (tonic + mode) over time. Windows the already-computed
    chroma (~window_s each), scores
    each, and merges adjacent windows sharing a key. Returns
    [{startMs,endMs,tonic,mode}] or None. Best-effort: any failure → None."""
    import numpy as np

    try:
        hop = 512
        n_frames = chroma.shape[1]
        if n_frames < 8:
            return None
        frames_per_win = max(1, int(round(window_s * sr / hop)))
        ranges = []
        for start in range(0, n_frames, frames_per_win):
            chunk = chroma[:, start : start + frames_per_win]
            if chunk.shape[1] == 0:
                continue
            vec = [float(x) for x in np.mean(chunk, axis=1)]
            _code, _sep, tonic_pc, mode = _score_key(vec)
            tonic = PITCH_NAMES[tonic_pc]
            start_ms = int(round(start * hop / sr * 1000.0))
            end_ms = int(round(min(start + frames_per_win, n_frames) * hop / sr * 1000.0))
            if end_ms <= start_ms:
                continue
            if ranges and ranges[-1]["tonic"] == tonic and ranges[-1]["mode"] == mode:
                ranges[-1]["endMs"] = end_ms  # merge a run of the same key
            else:
                ranges.append({"startMs": start_ms, "endMs": end_ms, "tonic": tonic, "mode": mode})
        return ranges or None
    except Exception as e:  # noqa: BLE001 — key ranges are best-effort
        log(f"key-range estimation failed: {e}")
        return None


def silence_edges_ms(y, sr):
    """(lead_ms, tail_ms, tail_start_ms) of near-silence at the edges of the
    decoded buffer `y`, measured against the ABSOLUTE SILENCE_DBFS floor.

    `tail_start_ms` is where the trailing gap OPENS, as an offset into this
    buffer — the caller adds the buffer's own position in the file to make it
    absolute. It exists because the gap LENGTH alone can only become a cue
    point by subtracting from a duration, and the only duration the controller
    has is the container tag, which disagrees with the decoded file often
    enough (VBR headers) to move the cut by that difference.

    Returns (None, None, None) when NO frame in the buffer clears the floor: a
    window with nothing audible in it cannot say where the gap ends, only that
    it outlasts the window, and a guess there would cut real audio. Callers
    treat None as "no signal, behave as today"."""
    import numpy as np

    if y is None or np.size(y) == 0 or not sr:
        return (None, None, None)
    y = np.asarray(y)
    if y.ndim > 1:
        y = np.max(np.abs(y), axis=0)
    n = int(y.size)
    frame, hop = 2048, 512
    # Frame-wise PEAK, not RMS: a 2048-sample RMS window straddling the first
    # transient averages it away and reads the attack as still-silent, which
    # would trim the head of the note we are trying to preserve.
    #
    # The stride runs to `n`, not to the last WHOLE frame: numpy clamps the
    # short final slices. Stopping at `n - frame + 1` leaves up to hop-1
    # samples at the very end unexamined (~23ms at 22.05 kHz) — small, but it
    # is signal read as gap, i.e. an error in the one direction that CUTS
    # audio, and the tail is the edge where a wrong cue point costs a song's
    # ending rather than its first note.
    starts = np.arange(0, max(1, n), hop)
    peaks = np.array([float(np.max(np.abs(y[s : s + frame]))) for s in starts])
    thr = 10.0 ** (SILENCE_DBFS / 20.0)
    loud = np.nonzero(peaks >= thr)[0]
    if loud.size == 0:
        return (None, None, None)
    lead_ms = float(starts[int(loud[0])]) / float(sr) * 1000.0
    # The tail gap opens at the END of the last audible frame, not its start.
    last_end = min(n, int(starts[int(loud[-1])]) + frame)
    tail_ms = float(n - last_end) / float(sr) * 1000.0
    tail_start_ms = float(last_end) / float(sr) * 1000.0
    return (max(0.0, lead_ms), max(0.0, tail_ms), max(0.0, tail_start_ms))


def estimate_intro_ms(y, sr, librosa):
    """Rough intro length: the first time the short-term energy rises and stays
    above a fraction of the track's typical loud level — i.e. where the track
    'comes in' after any quiet count-in. This is an energy heuristic, NOT true
    vocal-onset detection, so callers treat it as a soft budget, never a gate."""
    import numpy as np

    rms = librosa.feature.rms(y=y, frame_length=2048, hop_length=512)[0]
    if rms.size == 0:
        return None
    loud = float(np.percentile(rms, 80))
    if loud <= 0:
        return None
    threshold = 0.30 * loud
    times = librosa.frames_to_time(np.arange(rms.size), sr=sr, hop_length=512)
    # First frame that crosses the threshold and stays above it for ~0.5s.
    sustain_frames = max(1, int(0.5 * sr / 512))
    for i in range(rms.size):
        if rms[i] >= threshold:
            window = rms[i : i + sustain_frames]
            if window.size and float(np.mean(window)) >= threshold:
                return max(0.0, float(times[i]) * 1000.0)
    return 0.0


def estimate_sections(y, sr, librosa, chroma=None):
    """Coarse structural segmentation over the DECODED window (the first
    ANALYZE_SECONDS only — so this is reliable for the intro / leading sections,
    not a full-song outro). librosa agglomerative clustering on a chroma+MFCC
    feature stack → a handful of contiguous {startMs,endMs} spans. Best-effort:
    any failure returns None and the field is omitted, so a
    consumer treats absence as 'no structure, behave as today'. `chroma` may be
    passed in to avoid recomputing the (expensive) CQT done in analyze()."""
    import numpy as np

    try:
        hop = 512  # librosa default for chroma_cqt / mfcc; ties frames→time
        if chroma is None:
            chroma = librosa.feature.chroma_cqt(y=y, sr=sr, hop_length=hop)
        mfcc = librosa.feature.mfcc(y=y, sr=sr, n_mfcc=13, hop_length=hop)
        # Trim to a common frame count (CQT vs mel framing can differ by one).
        n_frames = min(chroma.shape[1], mfcc.shape[1])
        if n_frames < 8:
            return None
        feat = np.vstack([
            librosa.util.normalize(chroma[:, :n_frames], axis=0),
            librosa.util.normalize(mfcc[:, :n_frames], axis=0),
        ])
        dur_s = n_frames * hop / sr
        # ~1 section per 15s of decoded audio, clamped to a sane 2..8.
        k = int(max(2, min(8, round(dur_s / 15.0))))
        if k >= n_frames:
            return None
        # Left-boundary frames of each segment; always includes 0.
        bounds = librosa.segment.agglomerative(feat, k)
        times = librosa.frames_to_time(bounds, sr=sr, hop_length=hop)
        edges = [float(t) for t in times] + [dur_s]
        sections = []
        for i in range(len(edges) - 1):
            start_ms = int(round(edges[i] * 1000.0))
            end_ms = int(round(edges[i + 1] * 1000.0))
            if end_ms > start_ms:
                sections.append({"startMs": start_ms, "endMs": end_ms})
        return sections or None
    except Exception as e:  # noqa: BLE001 — structure is best-effort
        log(f"structure segmentation failed: {e}")
        return None


# ---------------------------------------------------------------------------
# CLAP embedder — two backends, decided at load time:
#   * ONNX (lean): CLAP_MODEL_PATH points at an exported audio-encoder .onnx;
#     run via onnxruntime. Feature extraction still goes through transformers'
#     ClapProcessor so the mel preprocessing is exactly what CLAP expects (the
#     genuinely fiddly part), regardless of how the encoder runs.
#   * transformers (fallback): no .onnx → load the full ClapModel from a HF id
#     (CLAP_MODEL, default laion/clap-htsat-unfused) and call get_audio_features.
# Both produce the same 512-d L2-normalised vector. All heavy imports are lazy
# so a worker with embeddings DISABLED never needs torch/transformers/onnx and
# the librosa-only venv keeps working.
# ---------------------------------------------------------------------------
def clap_batch_enabled(mode, device):
    """Only the published CUDA transformers path benefits from window batching.

    CPU torch keeps the old one-window memory envelope, and arbitrary ONNX
    exports may not have a dynamic batch axis.
    """
    return mode == "transformers" and device == "cuda"


class ClapEmbedder:
    def __init__(self):
        self.mode = None
        self.processor = None
        self.session = None   # onnx
        self.input_name = None
        self.model = None     # transformers
        self.text_model = None  # lazy text tower for onnx mode

    def load(self):
        from transformers import ClapProcessor

        # Empty strings count as unset — the compose files pass these through
        # as `${CLAP_MODEL:-}` etc., which exports "" when the operator hasn't
        # set them in the root .env.
        onnx_path = os.environ.get("CLAP_MODEL_PATH", "").strip()
        hf_id = os.environ.get("CLAP_MODEL", "").strip() or "laion/clap-htsat-unfused"
        # The processor (feature extraction) is keyed to a HF model; default to
        # the same id as the encoder, override with CLAP_FEATURE_MODEL when the
        # .onnx was exported from a differently-named checkpoint.
        feat_id = os.environ.get("CLAP_FEATURE_MODEL", "").strip() or hf_id

        if onnx_path and os.path.exists(onnx_path):
            import onnxruntime as ort

            self.processor = ClapProcessor.from_pretrained(feat_id)
            self.session = ort.InferenceSession(
                onnx_path, providers=["CPUExecutionProvider"]
            )
            self.input_name = self.session.get_inputs()[0].name
            self.mode = "onnx"
            log(f"CLAP onnx encoder loaded: {onnx_path} (features: {feat_id})")
        else:
            if onnx_path:
                log(f"CLAP_MODEL_PATH set but missing ({onnx_path}); using transformers")
            from transformers import ClapModel

            self.model = ClapModel.from_pretrained(hf_id)
            self.model.eval()
            self.model.to(resolve_device())
            self.processor = ClapProcessor.from_pretrained(hf_id)
            self.mode = "transformers"
            log(f"CLAP transformers model loaded: {hf_id}")

    def _embed_onnx(self, y48, sr):
        import numpy as np

        # transformers renamed the ClapProcessor audio kwarg `audios` → `audio`
        # and turned the old name into a hard error (not just a warning) in
        # recent releases. Try the new name, fall back to the old one so this
        # works against whatever transformers the analyzer venv resolved.
        try:
            inputs = self.processor(
                audio=y48, sampling_rate=sr, return_tensors="np"
            )
        except (TypeError, ValueError):
            inputs = self.processor(
                audios=y48, sampling_rate=sr, return_tensors="np"
            )
        feats = inputs["input_features"]
        feats_np = np.asarray(feats, dtype=np.float32)
        out = self.session.run(None, {self.input_name: feats_np})
        return np.asarray(out[0]).reshape(-1)

    @staticmethod
    def _normalise(vec):
        import numpy as np

        if vec.shape[0] != CLAP_EMBED_DIM:
            raise RuntimeError(
                f"unexpected CLAP embedding dim {vec.shape[0]} (want {CLAP_EMBED_DIM})"
            )
        # L2-normalise so the vec0 table's cosine distance is well-conditioned.
        norm = float(np.linalg.norm(vec))
        if norm > 0:
            vec = vec / norm
        return [float(x) for x in vec]

    def _embed_transformers(self, windows, sr):
        import numpy as np
        import torch

        audio = list(windows)
        try:
            inputs = self.processor(
                audio=audio, sampling_rate=sr, return_tensors="pt"
            )
        except (TypeError, ValueError):
            inputs = self.processor(
                audios=audio, sampling_rate=sr, return_tensors="pt"
            )
        feats = inputs["input_features"].to(resolve_device())
        with torch.no_grad():
            emb = self.model.get_audio_features(input_features=feats)
        # transformers ≤4.x returns the projected tensor directly; 5.x wraps
        # it in BaseModelOutputWithPooling.
        if hasattr(emb, "pooler_output"):
            emb = emb.pooler_output
        rows = np.asarray(emb.cpu().numpy())
        if rows.ndim == 1:
            rows = rows.reshape(1, -1)
        if rows.shape[0] != len(audio):
            raise RuntimeError(
                f"unexpected CLAP embedding batch {rows.shape[0]} (want {len(audio)})"
            )
        return [self._normalise(row) for row in rows]

    def embed_many(self, windows, sr):
        """Embed one track's windows, batching only the CUDA model forward."""
        if not windows:
            return []
        if self.mode == "onnx":
            return [self._normalise(self._embed_onnx(window, sr)) for window in windows]
        if not self.batches_windows():
            return [self._embed_transformers([window], sr)[0] for window in windows]
        try:
            return self._embed_transformers(windows, sr)
        except Exception as ex:  # noqa: BLE001 - preserve the old memory envelope
            log(f"CLAP window batch failed ({ex}); retrying sequentially")
            try:
                import torch

                torch.cuda.empty_cache()
            except Exception:  # noqa: BLE001 - cache release is best-effort
                pass
            return [self._embed_transformers([window], sr)[0] for window in windows]

    def batches_windows(self):
        """Whether decoded windows should be retained for one model batch."""
        return self.mode == "transformers" and clap_batch_enabled(
            self.mode, resolve_device()
        )

    def embed(self, y48, sr):
        """Compatibility surface for callers that genuinely have one window."""
        return self.embed_many([y48], sr)[0]

    def _resolve_text_model(self):
        """The CLAP text tower. In transformers mode it's the loaded ClapModel;
        in onnx mode the on-disk export is the AUDIO encoder only, so the text
        tower is lazily loaded via ClapTextModelWithProjection (torch required
        — a lean venv without torch raises here and the caller degrades)."""
        if self.mode == "transformers":
            return self.model
        if self.text_model is None:
            from transformers import ClapTextModelWithProjection

            hf_id = os.environ.get("CLAP_MODEL", "").strip() or "laion/clap-htsat-unfused"
            feat_id = os.environ.get("CLAP_FEATURE_MODEL", "").strip() or hf_id
            m = ClapTextModelWithProjection.from_pretrained(feat_id)
            m.eval()
            m.to(resolve_device())
            self.text_model = m
            log(f"CLAP text tower loaded: {feat_id}")
        return self.text_model

    def embed_texts(self, texts):
        """CLAP text-tower embeddings — 512-d, L2-normalised, in the SAME space
        as the audio vectors (CLAP is trained contrastively on audio–text
        pairs), so cosine against stored audio vectors is meaningful. Powers
        natural-language "sounds like ..." search and zero-shot mood scoring."""
        import numpy as np
        import torch

        model = self._resolve_text_model()
        inputs = self.processor(text=list(texts), return_tensors="pt", padding=True)
        inputs = inputs.to(resolve_device())
        with torch.no_grad():
            emb = model.get_text_features(**inputs) if hasattr(model, "get_text_features") \
                else model(**inputs)
        # transformers ≤4.x returns the projected tensor directly; 5.x wraps it
        # (text_embeds on the projection model, pooler_output on ClapModel).
        if hasattr(emb, "text_embeds"):
            emb = emb.text_embeds
        elif hasattr(emb, "pooler_output"):
            emb = emb.pooler_output
        arr = np.asarray(emb.cpu().numpy(), dtype=np.float64)
        if arr.ndim == 1:
            arr = arr.reshape(1, -1)
        if arr.shape[1] != CLAP_EMBED_DIM:
            raise RuntimeError(
                f"unexpected CLAP text embedding dim {arr.shape[1]} (want {CLAP_EMBED_DIM})"
            )
        out = []
        for row in arr:
            n = float(np.linalg.norm(row))
            out.append([float(x) for x in (row / n if n > 0 else row)])
        return out


def clap_window_offsets(duration_s, window_s, max_windows=None):
    """Start offsets (seconds) of the CLAP embed windows. Short tracks keep the
    single leading window; longer tracks add a mid-song window, and genuinely
    long ones a late (~80%) window, so the vector reflects the whole track.
    `max_windows` (default CLAP_WINDOWS / ANALYZE_CLAP_WINDOWS, clamped 1..3)
    caps the count — 1 restores the old leading-window-only behaviour."""
    n = CLAP_WINDOWS if max_windows is None else max_windows
    n = max(1, min(3, n))
    if n == 1 or not duration_s or duration_s <= window_s * 1.5:
        return [0.0]
    span = duration_s - window_s
    offsets = [0.0, span * 0.5]
    if n >= 3 and duration_s >= window_s * 3.0:
        offsets.append(span * 0.8)
    return offsets


def iter_clap_windows(path, librosa, duration_s):
    """Decode the CLAP windows (48 kHz mono, ANALYZE_SECONDS each) at the
    offsets clap_window_offsets picks, yielding `(offset_s, samples)` one at a
    time. A generator on purpose: the CPU/ONNX path embeds and releases each
    window before the next is decoded (see facet_clap). The local file may be
    byte-capped, so its decodable length can be shorter than the header
    duration — a non-leading window that decodes to under ~5s is skipped, and a
    window whose decode fails is logged and skipped."""
    for offset in clap_window_offsets(duration_s, ANALYZE_SECONDS):
        try:
            y48, _sr48 = load_audio(
                librosa, path, sr=CLAP_SR, mono=True, offset=offset, duration=ANALYZE_SECONDS
            )
        except Exception as e:  # noqa: BLE001 — a bad window never kills the embed
            log(f"CLAP window decode at {offset:.0f}s failed: {e}")
            continue
        if y48 is None or len(y48) == 0:
            continue
        if offset > 0 and len(y48) < CLAP_SR * 5:
            continue  # truncated tail of a byte-capped download
        yield offset, y48


def facet_clap(embedder, windows):
    """Facet `clap`: one CLAP vector from already-decoded 48 kHz mono windows
    (any iterable of samples), mean + L2-renormalised. No file access — the
    caller decides where the windows come from. Returns None when no window
    produced a vector."""
    import numpy as np

    batch_windows = embedder.batches_windows()
    pending = []
    vecs = []
    for y48 in windows:
        if batch_windows:
            pending.append(y48)
        else:
            # Preserve the CPU/ONNX one-window memory envelope: embed and
            # release each window before the next one is pulled (decoded).
            vecs.append(np.asarray(embedder.embed(y48, CLAP_SR), dtype=np.float64))
    if batch_windows:
        vecs = [
            np.asarray(vec, dtype=np.float64)
            for vec in embedder.embed_many(pending, CLAP_SR)
        ]
    if not vecs:
        return None
    mean = np.mean(vecs, axis=0)
    norm = float(np.linalg.norm(mean))
    if norm > 0:
        mean = mean / norm
    return [float(x) for x in mean]


def embed_windows(embedder, path, librosa, duration_s):
    """CLAP embedding averaged over up to three windows spread across the track
    (start / middle / late). A single leading window misrepresents any track
    whose intro doesn't sound like the song (a quiet build-up embeds as
    ambient); averaging windows fixes that with the same model, dim and storage
    schema. `duration_s` is the caller's header-duration probe (0.0 = unknown →
    leading window only). Path-based wrapper: iter_clap_windows decodes,
    facet_clap embeds."""
    return facet_clap(
        embedder, (y48 for _offset, y48 in iter_clap_windows(path, librosa, duration_s))
    )


def decode_tail(path, librosa, duration_s, complete=None, seconds=None):
    """Decode the tail window that facet_tail measures, or return None when the
    file cannot prove it reaches its end. Returns `(y_src, sr, offset_s)`:
    channel-preserving samples starting at ABSOLUTE `offset_s` and running to
    the end of the decodable file.

    A track too short for a distinct outro is decoded from zero, and only when
    `complete` is True — see the gate below. `seconds` widens the window
    (search_music_end); it must stay short of the duration so the seek still
    proves the file reaches its end."""
    import numpy as np

    if not duration_s:
        return None
    distinct_outro = duration_s > OUTRO_SECONDS + 1.0
    # The short-track path reads the tail off a decode that starts at ZERO, so
    # the short-decode backstop below cannot prove completeness the way it does
    # for a real tail window: there, the seek to duration-20s is itself the
    # proof (a truncated file cannot reach it), while from offset 0 a file
    # truncated to 70% decodes 70% and passes. Nothing but the caller's own
    # completeness flag can settle it, so a short track with an UNKNOWN
    # completeness is skipped rather than measured mid-song — and skipped
    # BEFORE the decode, which is also the full-file decode this path would
    # otherwise pay for on every short track that previously returned here.
    if not distinct_outro and complete is not True:
        return None
    window_s = OUTRO_SECONDS if seconds is None else float(seconds)
    offset = max(0.0, duration_s - window_s) if distinct_outro else 0.0
    # Channel-preserving decode for the loudness meter (the tail LUFS must be
    # comparable to the body's stereo loudness_lufs — issue #998); RMS shape
    # and the beat grid work off the mono downmix (facet_tail).
    y_src, sr = load_audio(librosa, path, sr=ANALYZE_SR, mono=False, offset=offset)
    # Validation backstop for an unknown completeness: a truncated file either
    # errors here or decodes well short of the requested tail — skip it. The
    # last axis is the sample axis for mono (n,) and multichannel (c, n) alike.
    expected_s = min(window_s, duration_s)
    if y_src is None or np.shape(y_src)[-1] < ANALYZE_SR * expected_s * 0.6:
        return None
    return y_src, sr, offset


def facet_tail(y_src, sr, offset, duration_s, librosa):
    """Facet `tail`: features of the crossfade seam from an already-decoded
    window that is PROVEN to run to the end of the file (decode_tail, or later
    a ranged read). `offset` is the window's absolute start in seconds and
    `duration_s` the file's duration. Returns
      {startMs, ending: 'fade'|'cold', lufs?, bpm?, beats?, bars?,
       loudnessCurve?, tail_curve_unavailable?, tail_silence_ms?, tail_start_ms?}
    with all timestamps ABSOLUTE, or None when nothing is measurable.
    `loudnessCurve` (loudness_curve) is the window's short-term loudness, for
    the controller's audible-end cut of a fade; omitted without pyloudnorm.

    A track too short for a distinct outro returns only the edge-silence
    fields. Pure librosa (+ optional pyloudnorm), so this runs on the LEAN tier
    too."""
    import numpy as np

    if y_src is None:
        return None
    distinct_outro = duration_s > OUTRO_SECONDS + 1.0
    y = librosa.to_mono(y_src)
    if y is None or len(y) == 0:
        return None

    # A short track has no distinct musical outro to characterize, but a
    # COMPLETE file still exposes its real tail. Return only that independent
    # edge measurement; analyze() lifts it to the top-level result and then
    # discards the empty outro shell.
    if not distinct_outro:
        _lead_t, tail_silence_ms, tail_start_ms = silence_edges_ms(y, sr)
        if tail_silence_ms is None:
            return None
        return {
            "tail_silence_ms": int(round(tail_silence_ms)),
            # offset is 0.0 here, so the buffer offset IS the file offset.
            "tail_start_ms": int(round(offset * 1000.0 + tail_start_ms)),
        }

    hop = 512
    rms = librosa.feature.rms(y=y, frame_length=2048, hop_length=hop)[0]
    if rms.size == 0:
        return None
    loud = float(np.percentile(rms, 95))
    if loud <= 0:
        return None
    times = librosa.frames_to_time(np.arange(rms.size), sr=sr, hop_length=hop)

    # Wind-down start: the LAST time the tail sits at full level (≥60% of its
    # own loud reference) — everything after it is the ending. A tail that
    # holds level to the end winds down at the very end (cold).
    thr_hi = 0.6 * loud
    last_loud = None
    for i in range(rms.size - 1, -1, -1):
        if rms[i] >= thr_hi:
            last_loud = i
            break
    wind_start_s = offset if last_loud is None else offset + float(times[last_loud])
    wind_span_s = max(0.0, duration_s - wind_start_s)

    # Ending type: a fade lands near-silent (final ~1.5s well below the tail's
    # loud level) after a real decline (≥3s wind-down); everything else — a hit,
    # a ring-out, a hard stop — reads as cold for transition purposes.
    tail_frames = max(1, int(1.5 * sr / hop))
    end_level = float(np.mean(rms[-tail_frames:]))
    ending = "fade" if (end_level < 0.15 * loud and wind_span_s >= 3.0) else "cold"

    # Tail loudness — comparable to the track's loudness_lufs, so consumers can
    # judge how hot the material under the next intro will actually be.
    lufs, _peak = measure_loudness(y_src, sr)
    # Short-term loudness over the same window (tail v3), so the controller can
    # cut a fade where it stops being audible. Omitted without pyloudnorm.
    curve = loudness_curve(y_src, sr, offset)

    # Tail tempo + grid (absolute ms) — the truer anchor for bar-aligning the
    # exit than the leading window's tempo (outros drift/ritard). The grid's
    # source is bar_grid's call, the same one the head window makes.
    bpm_t = None
    beats_ms = []
    bars_ms = []
    beat_frames = []
    provenance = None
    try:
        tempo, tracked_frames = librosa.beat.beat_track(y=y, sr=sr)
        t = float(np.atleast_1d(tempo)[0])
        bpm_t = round(t, 1) if 30 <= t <= 300 else None
        beat_frames = tracked_frames
    except Exception as e:  # noqa: BLE001 — tempo does not gate the learned grid
        log(f"outro tempo tracking failed: {e}")
    try:
        beats_ms, bars_ms, provenance = measure_bar_grid(y, sr, librosa, beat_frames, offset_s=offset)
    except Exception as e:  # noqa: BLE001 — the grid is garnish, never a gate
        log(f"outro beat grid failed: {e}")

    out = {"startMs": int(round(wind_start_s * 1000.0)), "ending": ending}
    # Trailing dead air (absolute floor — see SILENCE_DBFS). Rides this decode
    # because the tail window is already in memory AND because this function is
    # the one place a COMPLETE file is proven: a byte-capped download's "tail"
    # is mid-song, and a cue_out measured off it would cut the song in half.
    # Lifted to a top-level result field by analyze(), so outro_json never
    # carries it. A fully-silent tail window reads None and is omitted — the
    # gap outlasts OUTRO_SECONDS and we cannot see where it begins.
    _lead_t, tail_silence_ms, tail_start_ms = silence_edges_ms(y, sr)
    if tail_silence_ms is not None:
        out["tail_silence_ms"] = int(round(tail_silence_ms))
        # ABSOLUTE offset of the gap's start, so the controller never has to
        # reconstruct it as (tagged duration - gap): the tag and the decoded
        # file disagree often enough to move the cut by the difference.
        out["tail_start_ms"] = int(round(offset * 1000.0 + tail_start_ms))
    if lufs is not None:
        out["lufs"] = lufs
    if bpm_t is not None:
        out["bpm"] = bpm_t
    if beats_ms:
        out["beats"] = beats_ms
    if bars_ms:
        out["bars"] = bars_ms
    if curve is not None:
        out["loudnessCurve"] = curve
    elif tail_loudness_curve_capable():
        # Said, not left out (like loudness_curve_unavailable): an analyzer
        # that cannot make the curve leaves it out, and the controller re-plans
        # the tail when one can. This one could and its meter failed on this
        # file, so asking again would only re-read it on every `--facets tail`
        # pass. Lifted out of the outro below.
        out["tail_curve_unavailable"] = "meter-failed"
    if provenance is not None:
        out["gridProvenance"] = provenance
    return out


def search_music_end(window_fn, duration_s, librosa):
    """Where the music stops when the last OUTRO_SECONDS read silent.

    `window_fn(seconds)` returns `(y_src, sr, offset)` for a window proven to
    reach the end of the file, or None / a reason string. Each width in
    TAIL_SEARCH_SECONDS is tried in turn; the first window holding audible
    sound gives the gap's start (end of the last frame above SILENCE_DBFS)
    and its length. The outro features are then measured on the
    OUTRO_SECONDS of music before the gap, as if the track ended there,
    which is where the silence trim makes it end.

    Returns an outro dict with tail_silence_ms / tail_start_ms (absolute) and
    `_searched: True` (internal: the tail vocal / tail stem pass reads the
    file's last OUTRO_SECONDS, which here are silence, so it is skipped), or
    None when no window up to the widest one holds sound."""
    for width in TAIL_SEARCH_SECONDS:
        width = min(float(width), duration_s - 1.0)
        if width <= OUTRO_SECONDS:
            return None
        window = window_fn(width)
        if window is None or isinstance(window, str):
            return None
        y_src, sr, offset = window
        y = librosa.to_mono(y_src)
        _lead, gap_ms, start_ms = silence_edges_ms(y, sr)
        if start_ms is None:
            if width >= duration_s - 1.0:
                return None
            continue
        end_s = offset + start_ms / 1000.0
        a = max(0, int(round((start_ms / 1000.0 - OUTRO_SECONDS) * sr)))
        b = int(round(start_ms / 1000.0 * sr))
        outro = facet_tail(y_src[..., a:b], sr, offset + a / sr, end_s, librosa) or {}
        outro["tail_silence_ms"] = int(round(gap_ms))
        outro["tail_start_ms"] = int(round(end_s * 1000.0))
        outro["_searched"] = True
        log(f"tail: music ends at {end_s:.1f} s, then {gap_ms / 1000.0:.1f} s of silence "
            f"(found in the last {width:.0f} s)")
        return outro
    return None


def _needs_search(outro):
    """The last OUTRO_SECONDS held nothing above SILENCE_DBFS: facet_tail
    found no tail (digital silence) or found no gap edge (all below floor)."""
    return outro is None or "tail_silence_ms" not in outro


def analyze_outro(path, librosa, duration_s, complete=None):
    """Tail features for the crossfade seam — the outgoing track's ending is
    what actually decides whether a transition lands. Path-based wrapper:
    decode_tail proves and decodes the last OUTRO_SECONDS, facet_tail measures
    them. None when the tail cannot be proven (a truncated file's "tail" is
    mid-song audio — never emit features measured off the wrong region)."""
    window = decode_tail(path, librosa, duration_s, complete)
    if window is None:
        return None
    y_src, sr, offset = window
    outro = facet_tail(y_src, sr, offset, duration_s, librosa)
    if _needs_search(outro):
        found = search_music_end(
            lambda w: decode_tail(path, librosa, duration_s, complete, seconds=w), duration_s, librosa
        )
        if found is not None:
            outro = found
    return outro


# ── tail placed from the stored edges (tail v2) ─────────────────────────────
# The end-of-file window above is partly or wholly SILENT on a track that ends
# in dead air: the ending reads as a fade (the silence is the decline), the
# tail grid and tail vocals are measured on nothing, and an all-silent window
# leaves the tail unmeasurable. The controller sends where the music stops
# (`tail_window`: end_ms = decoded duration - trailing silence, both from the
# whole-file `edges` facet) and the window ENDS there instead.

def place_tail_window(end_ms):
    """(offset_s, length_s) of the tail window that ends where the music
    stops: the last OUTRO_SECONDS of music, or all of it on a shorter track."""
    end_s = max(0.0, float(end_ms) / 1000.0)
    offset = max(0.0, end_s - OUTRO_SECONDS)
    return offset, end_s - offset


def parse_tail_window(value):
    """A request's `tail_window`, or None when it cannot be honoured (then the
    tail falls back to the end-of-file window and is not marked placed)."""
    if not isinstance(value, dict):
        return None
    end_ms, dur_ms = value.get("end_ms"), value.get("duration_ms")
    if any(isinstance(v, bool) or not isinstance(v, int) for v in (end_ms, dur_ms)):
        return None
    if end_ms <= 0 or dur_ms < end_ms:
        return None
    return {"end_ms": end_ms, "duration_ms": dur_ms}


def tail_window_from_edges(edges):
    """The placement an `edges` facet answer gives, or None."""
    if not isinstance(edges, dict) or edges.get("status") != "ok":
        return None
    data = edges.get("data") or {}
    dur, tail = data.get("decoded_duration_ms"), data.get("edge_tail_ms")
    if not isinstance(dur, (int, float)) or not isinstance(tail, (int, float)):
        return None
    return parse_tail_window({"end_ms": int(round(dur - tail)), "duration_ms": int(round(dur))})


def placed_outro(window, placement, librosa):
    """(outro, (offset_s, length_s)) for a window placed from the edges:
    measured as if the file ended where the music does, with the trailing
    silence taken from the edges. outro is None when the window reads silent."""
    t_src, t_sr, t_off = window
    end_s = placement["end_ms"] / 1000.0
    outro = facet_tail(t_src, t_sr, t_off, end_s, librosa)
    if outro is not None:
        outro["tail_silence_ms"] = placement["duration_ms"] - placement["end_ms"]
        outro["tail_start_ms"] = placement["end_ms"]
    return outro, (t_off, end_s - t_off)


def input_seek_is_exact(path):
    """True when ffmpeg's INPUT seek lands on the exact sample for this file's
    container: FLAC (frames carry sample numbers), Ogg (granule positions), WAV
    and MP4/M4A (sample tables). MP3 and anything unrecognised are False:
    ffmpeg's MP3 demuxer seeks through a 100-point Xing TOC or the average
    bitrate, which is not guaranteed to land on the sample in a VBR file, and
    every absolute timestamp the tail reports would move with it. The output
    seek those get costs a decode from the start, on the few tracks that need
    the stream at all."""
    if not path:
        return False
    try:
        with open(path, "rb") as f:
            head = f.read(12)
    except OSError:
        return False
    return (head[:4] in (b"fLaC", b"OggS")
            or (head[:4] == b"RIFF" and head[8:12] == b"WAVE")
            or head[4:8] == b"ftyp")


def window_ffmpeg_args(src, offset_s, length_s, dest, input_seek=False):
    """ffmpeg command decoding [offset, offset+length) of `src` to a stereo WAV
    at DEMUCS_SR (the rate Demucs needs; the tail features resample from it).
    An input seek skips straight to the window; an output seek decodes from
    the start and discards up to it, which is exact for every format."""
    seek = ["-ss", f"{offset_s:.3f}"]
    return (["ffmpeg", "-hide_banner", "-nostdin", "-nostats", "-loglevel", "error", "-threads", "1"]
            + (seek if input_seek else []) + ["-i", src] + ([] if input_seek else seek)
            + ["-t", f"{length_s:.3f}", "-vn", "-ac", "2", "-ar", str(DEMUCS_SR), "-f", "wav", "-y", dest])


def extract_tail_window(src, offset_s, length_s, input_seek=False):
    """Decode just the tail window of `src` (the stream URL) into a temp WAV;
    returns its path. Raises on failure, with any URL reduced to its host."""
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg not found")
    fd, dest = tempfile.mkstemp(prefix="subwave-tail-", suffix=".wav")
    os.close(fd)
    try:
        p = subprocess.run(window_ffmpeg_args(src, offset_s, length_s, dest, input_seek),
                           stdin=subprocess.DEVNULL, capture_output=True, timeout=WHOLE_FILE_TIMEOUT_S)
        if p.returncode != 0:
            raise RuntimeError(f"tail window decode failed: {ffmpeg_failure_reason(p.stderr.decode('utf-8', 'replace'))}")
        return dest
    except BaseException:
        try:
            os.remove(dest)
        except OSError:
            pass
        raise


def extract_window_by_count(src, offset_s, length_s):
    """Decode the whole of `src` from its start and keep the samples that
    fall in [offset, offset+length), counted as decoded (the edges scan's
    clock), into a temp WAV; returns its path. For a corrupt file whose
    timestamps stop short of where its samples run, where every seek misses.
    A window past the end of what decodes comes back short, not as an error."""
    import wave

    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg not found")
    frame = 4  # stereo s16le
    first = int(round(offset_s * DEMUCS_SR)) * frame
    stop = first + int(round(length_s * DEMUCS_SR)) * frame
    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-nostats", "-loglevel", "error", "-threads", "1",
           "-i", src, "-map", "0:a:0", "-vn", "-ac", "2", "-ar", str(DEMUCS_SR), "-f", "s16le", "pipe:1"]
    fd, dest = tempfile.mkstemp(prefix="subwave-tail-", suffix=".wav")
    os.close(fd)
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    timer = threading.Timer(WHOLE_FILE_TIMEOUT_S, proc.kill)
    timer.start()
    try:
        pos, kept = 0, []
        while pos < stop:
            data = proc.stdout.read(_WHOLE_FILE_CHUNK)
            if not data:
                break
            lo, hi = max(first - pos, 0), min(stop - pos, len(data))
            if hi > lo:
                kept.append(data[lo:hi])
            pos += len(data)
        # The window is in hand: the rest of the file is not needed.
        with wave.open(dest, "wb") as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(DEMUCS_SR)
            w.writeframes(b"".join(kept))
        return dest
    except BaseException:
        try:
            os.remove(dest)
        except OSError:
            pass
        raise
    finally:
        timer.cancel()
        try:
            proc.kill()
        except OSError:
            pass
        proc.stdout.close()
        proc.wait()


# Lazily loaded, at most once. None means "no embeddings this run" — either
# disabled or a load failure (which we log once and then never retry, so one bad
# model can't make every track fail).
_embedder = None
_embed_failed = False
# Why the load failed, in one short line. Reported back on every response (see
# capability_loss) so the caller can tell "this image has no CLAP" from "CLAP is
# here but couldn't load", which are the same `capable: false` today and need
# very different advice.
_embed_error = None


def _load_clap():
    e = ClapEmbedder()
    e.load()
    return e


def get_embedder(force=False):
    global _embedder, _embed_failed, _embed_error
    # `force` is the per-request opt-in (the controller's admin toggle sends
    # "embed": true) — it lazy-loads CLAP even when ANALYZE_AUDIO_EMBEDDING
    # isn't in this process's env. A previous load failure still wins: one bad
    # model can't make every subsequent track retry the load.
    if _embed_failed or not (EMBED_ENABLED or force):
        return None
    if _embedder is None:
        try:
            _embedder = retry_on_cuda_oom(_load_clap, "CLAP load")
            _maybe_start_idle_release()
        except Exception as ex:  # noqa: BLE001 — degrade, never crash the worker
            log(f"CLAP load failed ({ex}); audio embeddings disabled for this run")
            _embed_failed = True
            _embed_error = summarize_load_error(ex)
            return None
    # On the fresh load AND on every cache hit: continued use keeps the model
    # warm, so a long backfill never releases mid-pass (#1204).
    _touch_heavy()
    return _embedder


# --- Whole-track beat grid (the `grid` facet) --------------------------------
# Beat This! (CPJKU, ISMIR 2024; MIT code and weights) finds every beat and
# downbeat over the WHOLE track, where librosa's beat_track is kept to the
# analysis window: its tempo is quantised, so over a whole track its beats walk
# off the grid. Measured against Traktor grids on 150 library tracks: tempo
# right on 99 % (librosa 65 %), whole-track beat F-measure 0.99 (librosa 0.60),
# downbeats on the bar line 82 % (librosa's every-4th-beat guess 0-28 %).
#
# The answer is stored as a FITTED grid, the way DJ software keeps one: an
# anchor and a beat period per segment, a new segment only where the tempo
# moves past GRID_TOLERANCE_S (a drummer drifting, a tempo change, a DJ mix),
# and the downbeat as a phase on that grid. A few numbers per track instead of
# one per beat, and the beat tracker's per-beat jitter is gone.
#
# Heavy images only (torch). `final0` on a GPU, `small0` (8 MB, same accuracy
# within noise on the benchmark, ~60 % of the CPU time) on CPU; ANALYZE_GRID_MODEL
# overrides. Without the package the facet answers unavailable and nothing
# else changes.
GRID_VERSION = 1
GRID_TOLERANCE_S = 0.025
# Consecutive off-grid beats that close a segment: one or two stray detections
# (a fill, a break) never split the grid.
GRID_BREAK_AFTER = 4
GRID_MIN_SEGMENT_BEATS = 8
GRID_MIN_BEATS = 16
# Share of the detected beats the segments must hold for the track to have a
# grid at all. Below it a short run of detections landing on a line may be
# chance: no grid, and no tempo, rather than a made-up one. Two kinds of track
# land here, and facet_grid names them apart: too few detections to fit at
# all (`no-beat`: ambient, a field recording, speech), and plenty of beats
# that no run of constant tempo holds (`no-steady-grid`). The second is mostly
# played music whose tempo drifts (live drums wander a few BPM, and beats keep
# leaving a line held to GRID_TOLERANCE_S), rarely music with no pulse.
GRID_MIN_COVERAGE = 0.5
GRID_MIN_SECONDS = 10.0
# The half-bar rescue (controller/src/music/grid-policy.ts decides whether to
# trust the bars; these two thresholds mirror its GRID_WRITE_GATE.minDownbeat
# Agreement / minHalfbar). Beat This! often cannot tell beat 1 from beat 3 in
# the body of a 4/4 track: its downbeats land on phase p and p+2 alternately,
# so the single-phase agreement fails although the tempo grid is excellent.
# On the main segment the answer reports the share of downbeats on that
# half-bar pair (`downbeat_halfbar`). In that case (agreement under the gate,
# half-bar at or over GRID_MIN_HALFBAR, 4/4) the worker chooses which half is
# the bar line (place_half_bar): the model's majority phase, unless the
# track's biggest low-end change (the drop, drop_beat) lands one or two beats
# after it, which says the bar line is the other half. Checked by blind
# listening tests: the majority was right on 20 of 24 half-bar tracks, the
# drop rule on 23 of 24. A grid that passes the agreement gate is never
# touched. Not a GRID_VERSION bump: the affected band is re-measured
# explicitly.
GRID_MIN_DOWNBEAT_AGREEMENT = 0.75
GRID_MIN_HALFBAR = 0.9
# The drop detector (drop_beat): a 4th-order Butterworth low-pass, the RMS per
# beat in dB, the jump between the medians of the GRID_DROP_WINDOW_BEATS beats
# after and before each beat at least GRID_DROP_EDGE_S from both ends of the
# track, the biggest one refined to the steepest one-beat rise within
# GRID_DROP_REFINE_BEATS of it. A jump under GRID_DROP_MIN_DB is no clear
# drop: the half-bar grid keeps the majority phase and the controller holds its
# bars (grid-policy.ts), because weak drops were where the blind listening
# tests found the wrong bar lines. Filtered in GRID_DROP_BLOCK_S blocks with GRID_DROP_MARGIN_S of
# context each side (the filter's transient is a few ms), so a long mix never
# holds a whole-track float64 copy.
GRID_DROP_LOWPASS_HZ = 150.0
GRID_DROP_WINDOW_BEATS = 16
GRID_DROP_EDGE_S = 45.0
GRID_DROP_REFINE_BEATS = 8
GRID_DROP_MIN_DB = 15.0
GRID_DROP_BLOCK_S = 60.0
GRID_DROP_MARGIN_S = 2.0
GRID_MAX_SECONDS = float(os.environ.get("ANALYZE_GRID_MAX_SECONDS", "").strip() or "7200")

_gridder = None
_gridder_failed = False
_gridder_error = None


def grid_model_name(device):
    name = os.environ.get("ANALYZE_GRID_MODEL", "").strip()
    return name or ("final0" if device == "cuda" else "small0")


def grid_checkpoint(name):
    """The baked checkpoint for a model name (docker/Dockerfile.analyzer bakes
    final0 and small0 into ANALYZE_GRID_WEIGHTS_DIR), else the name itself,
    which Beat This! resolves by downloading from its authors' host. A path
    or URL passes through."""
    base = os.environ.get("ANALYZE_GRID_WEIGHTS_DIR", "").strip()
    if base and "/" not in name:
        baked = os.path.join(base, f"{name}.ckpt")
        if os.path.isfile(baked):
            return baked
    return name


class BeatGridder:
    """Beat This! on a mono signal: (beats, downbeats) in seconds.

    The model runs over the spectrogram in fixed 1500-frame chunks, so its
    GPU memory does not grow with the track; the spectrogram does. Beat
    This!'s own Audio2Beats computes the STFT of the WHOLE signal on its
    device: a 60-minute mix asked for ~4 GB at once on an 8 GB card shared by
    four workers, and failed with CUDA out of memory. So on a GPU the
    spectrogram is made on the CPU (the same LogMelSpect, a few seconds even
    for a long mix) and only the mel frames (~3 MB a minute) and the model go
    to the GPU: the same chain as Audio2Frames.signal2spect, only the STFT's
    device moved.
    Two more rules, for whatever still runs out:
      - the cached memory goes back after every track (empty_cache), or one
        track's leftovers starve the other workers until their idle release;
      - a CUDA out-of-memory answer reruns that track on the CPU with the same
        checkpoint (slow, so it must stay rare), so every grid in a library
        comes from one model."""

    def __init__(self):
        self.model = None
        self.device = None
        self.a2b = None
        self._cpu = None
        self._spect_cpu = None

    def load(self):
        from beat_this.inference import Audio2Beats

        self.device = resolve_device()
        self.model = grid_model_name(self.device)
        self.a2b = Audio2Beats(checkpoint_path=grid_checkpoint(self.model), device=self.device, float16=False, dbn=False)
        if self.device == "cuda":
            from beat_this.preprocessing import LogMelSpect

            self._spect_cpu = LogMelSpect(device="cpu")
        log(f"Beat This! loaded ({self.model}, {self.device})")

    def _cpu_a2b(self):
        if self._cpu is None:
            from beat_this.inference import Audio2Beats

            self._cpu = Audio2Beats(checkpoint_path=grid_checkpoint(self.model), device="cpu", float16=False, dbn=False)
        return self._cpu

    def _run_gpu(self, y, sr):
        """Audio2Beats' own chain with the spectrogram made on the CPU."""
        import numpy as np
        import soxr
        import torch

        signal = np.asarray(y)
        if signal.ndim == 2:
            signal = signal.mean(1)
        if sr != 22050:
            signal = soxr.resample(signal, in_rate=sr, out_rate=22050)
        with torch.inference_mode():
            spect = self._spect_cpu(torch.tensor(signal, dtype=torch.float32))
        beat_logits, downbeat_logits = self.a2b.spect2frames(spect.to(self.device))
        return self.a2b.frames2beats(beat_logits, downbeat_logits)

    def __call__(self, y, sr):
        import numpy as np

        if self.device != "cuda":
            beats, downbeats = self.a2b(y, sr)
        else:
            import torch

            try:
                beats, downbeats = self._run_gpu(y, sr)
            except torch.cuda.OutOfMemoryError:
                torch.cuda.empty_cache()
                log(f"Beat This!: out of GPU memory on a {len(y) / sr / 60:.0f} min track; this one runs on the CPU")
                beats, downbeats = self._cpu_a2b()(y, sr)
            finally:
                torch.cuda.empty_cache()
        return np.asarray(beats, dtype=float), np.asarray(downbeats, dtype=float)


def grid_capable():
    import importlib.util as u

    return u.find_spec("beat_this") is not None and u.find_spec("torch") is not None


def _load_gridder():
    g = BeatGridder()
    g.load()
    return g


def get_gridder():
    """The loaded Beat This! engine, or None (not installed, or its load failed
    once: one bad model never retries on every track)."""
    global _gridder, _gridder_failed, _gridder_error
    if _gridder_failed:
        return None
    if _gridder is None:
        if not grid_capable():
            return None
        try:
            _gridder = retry_on_cuda_oom(_load_gridder, "Beat This! load")
            _maybe_start_idle_release()
        except Exception as ex:  # noqa: BLE001 — degrade, never crash the worker
            log(f"Beat This! load failed ({ex}); the grid facet is disabled for this run")
            _gridder_failed = True
            _gridder_error = summarize_load_error(ex)
            return None
    _touch_heavy()
    return _gridder


def _fit_line(ks, ts):
    """Least squares t = a + p*k over (k, t); (a, p)."""
    import numpy as np

    k = np.asarray(ks, dtype=float)
    tt = np.asarray(ts, dtype=float)
    if len(k) < 2:
        return float(tt[0]), None
    p, a = np.polyfit(k, tt, 1)
    return float(a), float(p)


# Same tempo within this ratio: a later segment that also lands on an earlier
# one's grid continues it (the beat came back after a breakdown).
GRID_SAME_TEMPO = 0.002

# Every tolerance test is widened by this, so a distance that lands exactly on
# the tolerance (beats on 20 ms frames against a 25 ms tolerance do) reads the
# same whatever the floating-point noise of the line fit: the controller's port
# (src/music/grid-fit.ts) fits the line another way, and the two must agree.
GRID_TIE_EPS_S = 1e-6


# A segment whose hits mostly skip the same number of grid lines was fitted at
# a divisor of the beat: dense detections where it started (hi-hats in an
# intro) set the period, and the real beats then sit on every other line and
# count as hits, so the grid never breaks. Measured on library techno: a 124
# BPM track read 248, with 99 % of the beats "on the grid". When at least
# GRID_FOLD_SHARE of the steps between hits are the same multiple m (2..4),
# the period is m times longer: refit on the hits that sit on the new lines,
# the ones between them dropped. Octave-safe: a fold on evidence, never a
# clamp into a tempo range.
GRID_FOLD_SHARE = 0.6


def _fold_sparse_grid(a, p, ks, ts, tol_s):
    import numpy as np

    if len(ks) < 3:
        return a, p, ks, ts
    steps = np.diff(np.asarray(ks))
    vals, counts = np.unique(steps, return_counts=True)
    m = int(vals[int(np.argmax(counts))])
    if m < 2 or m > 4 or counts.max() / len(steps) < GRID_FOLD_SHARE:
        return a, p, ks, ts
    # The phase the most hits share on the m-times-longer grid.
    phases, pc = np.unique(np.asarray(ks) % m, return_counts=True)
    phase = int(phases[int(np.argmax(pc))])
    keep = [(k, t_) for k, t_ in zip(ks, ts) if k % m == phase]
    if len(keep) < 2:
        return a, p, ks, ts
    k0 = keep[0][0]
    nks = [(k - k0) // m for k, _ in keep]
    nts = [t_ for _, t_ in keep]
    na, np_ = _fit_line(nks, nts)
    if not np_ or np_ <= 0:
        return a, p, ks, ts
    good = [(k, t_) for k, t_ in zip(nks, nts) if abs(t_ - (na + k * np_)) <= tol_s + GRID_TIE_EPS_S]
    if len(good) < 2:
        return a, p, ks, ts
    na, np_ = _fit_line([k for k, _ in good], [t_ for _, t_ in good])
    return na, np_, [k for k, _ in good], [t_ for _, t_ in good]


def _merge_resumed_grids(segs, tol_s):
    """Join a segment to an earlier one when the beat came back on the same
    grid: the same tempo (GRID_SAME_TEMPO) and its first beat on the earlier
    grid extended (within tol_s). What lay between them is the tracker losing
    the beat (a breakdown with no kick, where it follows the offbeat for a
    while): dropped, its beats left off the grid. Measured on real club
    tracks: the pass after a breakdown sat within 4-6 ms of the first part's
    grid, the 13-25 beats inside the breakdown half a beat off. A real tempo
    change, or a beat that comes back off the old grid, stays its own segment.
    Each merge refits the line over both parts.

    Each part keeps its OWN beat indices (`ks`); only the later part's offset
    is read off the earlier grid, at its first beat, where the anchor check
    just placed it. Re-indexing every beat by rounding against the earlier
    part's period slipped by a beat wherever that period's small error added
    up past half a beat over a long later part: a 72-beat intro at 124.89 BPM
    joined to 826 beats at 125.00 put the line at 124.83, beats up to 120 ms
    off it (median residual 115 ms), and Hot Mix seams drifted ~40 ms across
    a blend. A merged line whose median residual is over `tol_s` is refused,
    so a join never makes the fit worse than its parts.

    A join drops fewer beats than the two parts it joins hold. What lay
    between was meant to be a breakdown, short next to the music around it;
    a join that drops more is throwing away the music itself (the beat with
    its line moved), not the lost beat. Without that, a short later part
    landing on an early line threw away the body of the track: on a 125 BPM
    club track, a 36-beat segment joined back to the 53-beat intro dropped
    the 459 beats between, an 18-beat tail then dropped 246 more, and 820 of
    838 beats on a grid became 115 (14 %, no grid). Every tempo counts: a
    1,021-beat body 0.3 % off an 8-beat return was dropped the same way. A
    refused join keeps looking further back, and a further one drops more,
    so the count runs over everything between."""
    import numpy as np

    out = []
    for s in segs:
        joined = False
        between = 0
        for gi in range(len(out) - 1, -1, -1):
            g = out[gi]
            if gi < len(out) - 1:
                between += out[gi + 1]["hits"]
            if between >= g["hits"] + s["hits"]:
                continue
            if abs(s["period_s"] / g["period_s"] - 1) > GRID_SAME_TEMPO:
                continue
            k = (s["anchor_s"] - g["anchor_s"]) / g["period_s"]
            if abs(s["anchor_s"] - (g["anchor_s"] + round(k) * g["period_s"])) > tol_s + GRID_TIE_EPS_S:
                continue
            ts = g["ts"] + s["ts"]
            ks = list(g["ks"]) + [int(round(k)) + int(sk) for sk in s["ks"]]
            a, pp = _fit_line(ks, ts)
            if not pp or pp <= 0:
                continue
            res = np.abs(np.asarray(ts) - (a + np.asarray(ks) * pp))
            if float(np.median(res)) > tol_s + GRID_TIE_EPS_S:
                continue
            merged = {"anchor_s": a, "period_s": pp, "first_k": 0, "last_k": max(ks),
                      "hits": g["hits"] + s["hits"], "ts": ts, "ks": ks}
            # Everything after g inside the merged span was the lost beat.
            out = out[:gi] + [merged]
            joined = True
            break
        if not joined:
            out.append(s)
    return out


def _downbeat_halfbar(ks, bpb):
    """The share of one segment's placed downbeat indices on the dominant
    phase (the most common index modulo bpb, the lower one on a tie, as
    fit_grid's own) or two beats away. None unless bpb is 4."""
    if bpb != 4 or not ks:
        return None
    c = [0] * bpb
    for k in ks:
        c[k % bpb] += 1
    phi = max(range(bpb), key=lambda q: (c[q], -q))
    return (c[phi] + c[(phi + 2) % bpb]) / len(ks)


def fit_grid(beats, downbeats, tol_s=GRID_TOLERANCE_S, break_after=GRID_BREAK_AFTER,
             min_segment_beats=GRID_MIN_SEGMENT_BEATS):
    """Fit beat times (s) to piecewise-constant grids. Pure: numpy only.

    Each segment starts at a detected beat, predicts the next from its own
    least-squares line (anchor + period, refit on every hit), and takes a beat
    whose distance to the nearest grid line is within `tol_s`; a missed or
    extra detection is skipped by index. `break_after` consecutive beats off
    the grid close the segment at its last hit, and the next one starts at
    the first beat after it. A segment with fewer than `min_segment_beats`
    hits is dropped (noise between two grids), its beats left off the grid.

    Downbeats are placed on the segment's grid by index: `beats_per_bar` is
    the most common spacing between consecutive downbeats (2..7), and the
    phase the most common index modulo it. `downbeat_halfbar` is
    _downbeat_halfbar's share on the main segment (`main_segment`, the most
    beats); which half is the bar line is place_half_bar's call, not this
    pure fit's.

    Returns None with too few beats, or when the segments hold under
    GRID_MIN_COVERAGE of them (no pulse), else {segments: [{anchor_s, period_s,
    first_k, last_k, hits, downbeat_s}], beats_per_bar, coverage, residual_s,
    downbeat_agreement, downbeat_halfbar, main_segment}; `anchor_s` is the
    time of index 0, the segment's first beat."""
    import numpy as np

    b = np.sort(np.asarray(beats, dtype=float))
    n = len(b)
    if n < GRID_MIN_BEATS:
        return None
    segs = []
    residuals = []
    i = 0
    while i < n - 1:
        start = i
        head = np.diff(b[i:i + 9])
        head = head[head > 0]
        if len(head) == 0:
            i += 1
            continue
        a, p = float(b[i]), float(np.median(head))
        ks, ts = [0], [float(b[i])]
        last_k, last_hit, misses = 0, i, 0
        j = i + 1
        while j < n:
            tj = float(b[j])
            k = int(round((tj - a) / p))
            if k > last_k and abs(tj - (a + k * p)) <= tol_s + GRID_TIE_EPS_S:
                ks.append(k)
                ts.append(tj)
                last_k, last_hit, misses = k, j, 0
                if len(ks) >= 4:
                    a_fit, p_fit = _fit_line(ks, ts)
                    if p_fit and p_fit > 0:
                        a, p = a_fit, p_fit
            else:
                misses += 1
                if misses >= break_after:
                    break
            j += 1
        if len(ks) >= min_segment_beats:
            a_fit, p_fit = _fit_line(ks, ts)
            if p_fit and p_fit > 0:
                a, p = a_fit, p_fit
            a, p, ks, ts = _fold_sparse_grid(a, p, ks, ts, tol_s)
            last_k = ks[-1]
            segs.append({"anchor_s": a, "period_s": p, "first_k": 0, "last_k": last_k,
                         "hits": len(ks), "ts": ts, "ks": [int(k_) for k_ in ks]})
        i = last_hit + 1 if last_hit > start else start + 1
    segs = _merge_resumed_grids(segs, tol_s)
    for s in segs:
        residuals.extend(abs(t_ - (s["anchor_s"] + round((t_ - s["anchor_s"]) / s["period_s"]) * s["period_s"]))
                         for t_ in s["ts"])
    if not segs or sum(s["hits"] for s in segs) / n < GRID_MIN_COVERAGE:
        return None

    # Downbeats on each segment's grid.
    db = np.sort(np.asarray(downbeats if downbeats is not None else [], dtype=float))
    placed = []  # (segment index, k)
    for si, s in enumerate(segs):
        lo = s["anchor_s"] - tol_s - GRID_TIE_EPS_S
        hi = s["anchor_s"] + s["last_k"] * s["period_s"] + tol_s + GRID_TIE_EPS_S
        for d in db[(db >= lo) & (db <= hi)]:
            k = int(round((float(d) - s["anchor_s"]) / s["period_s"]))
            if abs(float(d) - (s["anchor_s"] + k * s["period_s"])) <= tol_s + GRID_TIE_EPS_S:
                placed.append((si, k))
    bpb = None
    agreement = None
    if len(placed) >= 2:
        spacings = [k2 - k1 for (s1, k1), (s2, k2) in zip(placed, placed[1:]) if s1 == s2 and 2 <= k2 - k1 <= 7]
        if spacings:
            vals, counts = np.unique(spacings, return_counts=True)
            bpb = int(vals[int(np.argmax(counts))])
    if bpb:
        hit_total = 0
        for si, s in enumerate(segs):
            mods = [k % bpb for (sj, k) in placed if sj == si]
            if not mods:
                s["downbeat_s"] = None
                continue
            vals, counts = np.unique(mods, return_counts=True)
            phase = int(vals[int(np.argmax(counts))])
            hit_total += int(counts.max())
            s["downbeat_s"] = s["anchor_s"] + phase * s["period_s"]
        agreement = hit_total / len(placed)
    else:
        for s in segs:
            s["downbeat_s"] = None
    main_si = max(range(len(segs)), key=lambda i: (segs[i]["last_k"], -i))
    halfbar = _downbeat_halfbar([k for (sj, k) in placed if sj == main_si], bpb) if bpb else None
    hits = sum(s["hits"] for s in segs)
    return {
        "segments": [{k: v for k, v in s.items() if k not in ("ts", "ks")} for s in segs],
        "beats_per_bar": bpb,
        "coverage": hits / n,
        "residual_s": float(np.median(residuals)) if residuals else None,
        "downbeat_agreement": agreement,
        "downbeat_halfbar": halfbar,
        "main_segment": main_si,
    }


def grid_answer(fit, beats_detected, decoded_s, model):
    """The `grid` facet's data from fit_grid's result: integers in ms (the
    period to the microsecond), the main tempo from the segment spanning the
    most time. Octave-safe by construction: the period is the measured beat
    spacing, never clamped into a BPM range."""
    segs = []
    for s in fit["segments"]:
        segs.append({
            "anchorMs": int(round(s["anchor_s"] * 1000)),
            "periodUs": int(round(s["period_s"] * 1_000_000)),
            "beats": int(s["last_k"]) + 1,
            "downbeatMs": None if s.get("downbeat_s") is None else int(round(s["downbeat_s"] * 1000)),
        })
    main = max(segs, key=lambda s: (s["beats"] - 1) * s["periodUs"])
    main_span_us = (main["beats"] - 1) * main["periodUs"]
    return {
        "grid_version": GRID_VERSION,
        "engine": "beat_this",
        "model": model,
        "bpm": round(60_000_000 / main["periodUs"], 2),
        "beats_per_bar": fit["beats_per_bar"],
        "segments": segs,
        "coverage": round(fit["coverage"], 3),
        "residual_ms": None if fit["residual_s"] is None else round(fit["residual_s"] * 1000, 1),
        "downbeat_agreement": None if fit["downbeat_agreement"] is None else round(fit["downbeat_agreement"], 3),
        "downbeat_halfbar": None if fit.get("downbeat_halfbar") is None else round(fit["downbeat_halfbar"], 3),
        "downbeat_drop_db": None if fit.get("downbeat_drop_db") is None else round(fit["downbeat_drop_db"], 1),
        "downbeat_phase": fit.get("downbeat_phase"),
        "main_share": round(main_span_us / 1_000_000 / decoded_s, 3) if decoded_s > 0 else None,
        "beats_detected": int(beats_detected),
        "decoded_ms": int(round(decoded_s * 1000)),
    }


def beat_low_db(y, sr, beat_times, block_s=GRID_DROP_BLOCK_S):
    """The level in dB of `y` low-passed at GRID_DROP_LOWPASS_HZ (4th-order
    Butterworth, zero-phase) over each beat window [t_i, t_i+1), the last one
    a median period long. An empty window (past the audio) reads -120 dB.
    Filtered in blocks of about `block_s` seconds with GRID_DROP_MARGIN_S of
    context each side. Pure: numpy + scipy."""
    import numpy as np
    import scipy.signal as ss

    t = np.asarray(beat_times, dtype=float)
    n = len(t)
    out = np.full(n, -120.0)
    if n == 0:
        return out
    period = float(np.median(np.diff(t))) if n > 1 else 0.0
    ends = np.append(t[1:], t[-1] + period)
    a_idx = np.clip(np.round(t * sr).astype(np.int64), 0, len(y))
    z_idx = np.clip(np.round(ends * sr).astype(np.int64), 0, len(y))
    sos = ss.butter(4, GRID_DROP_LOWPASS_HZ, "lowpass", fs=sr, output="sos")
    margin = int(GRID_DROP_MARGIN_S * sr)
    i = 0
    while i < n:
        j = i + 1
        while j < n and z_idx[j] - a_idx[i] <= block_s * sr:
            j += 1
        lo = max(0, int(a_idx[i]) - margin)
        hi = min(len(y), int(z_idx[j - 1]) + margin)
        seg = np.asarray(y[lo:hi], dtype=np.float64)
        if len(seg) > 3 * (2 * len(sos) + 1):
            x = ss.sosfiltfilt(sos, seg)
            cs = np.concatenate([[0.0], np.cumsum(x * x)])
            for q in range(i, j):
                a, z = int(a_idx[q]) - lo, int(z_idx[q]) - lo
                if z > a:
                    out[q] = 10.0 * np.log10((cs[z] - cs[a]) / (z - a) + 1e-12)
        i = j
    return out


def drop_beat(y, sr, beat_times):
    """The beat where the track's biggest low-end change lands: (beat index,
    jump in dB), or (None, None) when no beat has GRID_DROP_WINDOW_BEATS
    beats each side and sits more than GRID_DROP_EDGE_S from both ends.
    jump(i) = median(dB[i:i+W]) - median(dB[i-W:i]) over beat_low_db; the
    best i is refined, within GRID_DROP_REFINE_BEATS, to the beat maximising
    dB[i] - dB[i-1] (the earliest on a tie). Pure: numpy + scipy."""
    import numpy as np

    t = np.asarray(beat_times, dtype=float)
    n = len(t)
    w = GRID_DROP_WINDOW_BEATS
    if n < 2 * w:
        return None, None
    dur = len(y) / sr
    db = beat_low_db(y, sr, t)
    best, best_jump = None, None
    for i in range(w, n - w + 1):
        if t[i] <= GRID_DROP_EDGE_S or t[i] >= dur - GRID_DROP_EDGE_S:
            continue
        jump = float(np.median(db[i:i + w]) - np.median(db[i - w:i]))
        if best_jump is None or jump > best_jump:
            best, best_jump = i, jump
    if best is None:
        return None, None
    lo = max(1, best - GRID_DROP_REFINE_BEATS)
    hi = min(n - 1, best + GRID_DROP_REFINE_BEATS)
    refined = max(range(lo, hi + 1), key=lambda i: (db[i] - db[i - 1], -i))
    return int(refined), best_jump


def choose_phase(majority_k, drop_k, jump_db, bpb):
    """Which half of a half-bar split is the bar line: (phase, source).
    With a clear drop (jump_db >= GRID_DROP_MIN_DB) at beat index drop_k,
    d = (drop_k - majority_k) mod 4: the majority stands on d 0 or 3 (the
    detector sometimes lands a beat early), the other half (majority + 2) on
    d 1 or 2; source 'drop' either way. No drop, or a weak one: the majority,
    source 'majority'. Outside 4/4: the majority, no source."""
    if bpb != 4:
        return majority_k % bpb, None
    if drop_k is None or jump_db is None or jump_db < GRID_DROP_MIN_DB:
        return majority_k % 4, "majority"
    d = (drop_k - majority_k) % 4
    return ((majority_k + 2) % 4 if d in (1, 2) else majority_k % 4), "drop"


def place_half_bar(fit, y, sr):
    """The half-bar case's bar line on fit_grid's result, in place: only in
    4/4 when the downbeat agreement is under GRID_MIN_DOWNBEAT_AGREEMENT and
    the main segment's half-bar share at or over GRID_MIN_HALFBAR (both on
    the 3-place values the controller sees). Then the drop over the main
    segment's grid beats picks the half (choose_phase); the segment's
    downbeat moves two beats when it says so, kept at the earliest beat at or
    after its anchor. Sets `downbeat_drop_db` (the jump, None when not
    computed) and `downbeat_phase` ('drop' / 'majority', None outside the
    case). Any other grid is left exactly as fitted."""
    import numpy as np

    fit["downbeat_drop_db"] = None
    fit["downbeat_phase"] = None
    agreement, halfbar = fit.get("downbeat_agreement"), fit.get("downbeat_halfbar")
    if (fit.get("beats_per_bar") != 4 or agreement is None or halfbar is None
            or round(agreement, 3) >= GRID_MIN_DOWNBEAT_AGREEMENT or round(halfbar, 3) < GRID_MIN_HALFBAR):
        return fit
    m = fit["segments"][fit["main_segment"]]
    if m.get("downbeat_s") is None:
        return fit
    majority = int(round((m["downbeat_s"] - m["anchor_s"]) / m["period_s"])) % 4
    beats = m["anchor_s"] + m["period_s"] * np.arange(int(m["last_k"]) + 1)
    try:
        drop_k, jump = drop_beat(y, sr, beats)
    except Exception as ex:  # noqa: BLE001 — the majority stands, the grid still ships
        log(f"grid: drop detection failed ({ex}); the majority bar line stands")
        drop_k, jump = None, None
    phase, source = choose_phase(majority, drop_k, jump, 4)
    if phase != majority:
        m["downbeat_s"] = m["anchor_s"] + phase * m["period_s"]
    fit["downbeat_drop_db"] = jump
    fit["downbeat_phase"] = source
    return fit


def whole_grid_half_bar_drop(audio, sr, beats_ms, downbeats_ms):
    """Fork: the half-bar case's drop for a whole-track grid (#2496's
    timestamps), which the controller's fit (src/music/grid-fit.ts) cannot
    measure without the audio. Fits the stored timestamps exactly as the
    controller does (ms / 1000), and only in place_half_bar's case (4/4,
    agreement under GRID_MIN_DOWNBEAT_AGREEMENT, half-bar at or over
    GRID_MIN_HALFBAR, on the 3-place values) runs drop_beat over the main
    segment's grid beats. Returns {"beatMs": the drop beat's time or None,
    "jumpDb": the jump or None}, or None outside the case, so the controller
    places the bar line with the same choose_phase rule."""
    import numpy as np

    fit = fit_grid([ms / 1000 for ms in beats_ms], [ms / 1000 for ms in downbeats_ms])
    if fit is None:
        return None
    agreement, halfbar = fit.get("downbeat_agreement"), fit.get("downbeat_halfbar")
    if (fit.get("beats_per_bar") != 4 or agreement is None or halfbar is None
            or round(agreement, 3) >= GRID_MIN_DOWNBEAT_AGREEMENT or round(halfbar, 3) < GRID_MIN_HALFBAR):
        return None
    m = fit["segments"][fit["main_segment"]]
    if m.get("downbeat_s") is None:
        return None
    beats = m["anchor_s"] + m["period_s"] * np.arange(int(m["last_k"]) + 1)
    drop_k, jump = drop_beat(audio, sr, beats)
    return {
        "beatMs": None if drop_k is None else round(float(beats[drop_k]) * 1000),
        "jumpDb": None if jump is None else round(float(jump), 2),
    }


def decode_mono(src, sr=22050, max_s=GRID_MAX_SECONDS, timeout_s=None):
    """The whole of `src` (URL or complete local path) as mono float32 at `sr`,
    capped at `max_s` seconds. Raises on an ffmpeg failure."""
    import numpy as np

    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg not found")
    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-nostats", "-loglevel", "error", "-threads", "1",
           "-i", src, "-map", "0:a:0", "-vn", "-ac", "1", "-ar", str(sr), "-t", str(max_s),
           "-f", "f32le", "pipe:1"]
    proc = subprocess.run(cmd, capture_output=True, timeout=timeout_s or WHOLE_FILE_TIMEOUT_S)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {proc.stderr.decode('utf-8', 'replace').strip()[-300:]}")
    return np.frombuffer(proc.stdout, dtype=np.float32), sr


def grid_miss_reason(beats):
    """Why fit_grid found no grid for these detections: too few to fit
    (`no-beat`, fit_grid's own GRID_MIN_BEATS test), else no constant tempo
    held enough of them (`no-steady-grid`, under GRID_MIN_COVERAGE)."""
    return "no-beat" if len(beats) < GRID_MIN_BEATS else "no-steady-grid"


def facet_grid(src, raw_beats=False):
    """The `grid` facet over the whole track: ok + fitted grid, unmeasurable
    (`too-short`; `no-beat`, too few beats detected to fit; `no-steady-grid`,
    beats detected but no constant tempo holds enough of them, see
    GRID_MIN_COVERAGE), or unavailable (no Beat This! in this image). With
    `raw_beats` the answer also carries the beat and downbeat times the fit
    read (`raw_beats_s`, `raw_downbeats_s`, 4 decimals): the controller fit's
    parity check against real tracks (src/music/grid-fit.ts, fork plan I45)."""
    if not src:
        return _unmeasurable("no-whole-file-source")
    gridder = get_gridder()
    if gridder is None:
        return _unavailable(_gridder_error or "Beat This! not installed (heavy analyzer only)")
    try:
        y, sr = decode_mono(src)
        decoded_s = len(y) / sr
        if decoded_s < GRID_MIN_SECONDS:
            return _unmeasurable("too-short")
        beats, downbeats = gridder(y, sr)
        fit = fit_grid(beats, downbeats)
        if fit is None:
            return _unmeasurable(grid_miss_reason(beats))
        if raw_beats:
            # The fit before the audio-only half-bar step, as the port has it.
            plain = grid_answer(fit, len(beats), decoded_s, gridder.model)
        place_half_bar(fit, y, sr)
        ans = grid_answer(fit, len(beats), decoded_s, gridder.model)
        if raw_beats:
            ans["raw_beats_s"] = [round(float(t), 4) for t in beats]
            ans["raw_downbeats_s"] = [round(float(t), 4) for t in (downbeats if downbeats is not None else [])]
            ans["fit_before_half_bar"] = plain
        return _ok(ans)
    except Exception as e:  # noqa: BLE001
        return _failed(e)


# --- Per-bar structure (the `structure` facet) --------------------------------
# What a DJ hears bar by bar, on the track's OWN beat grid (the `grid` facet's,
# which the controller sends in the request as `structure_grid`: this worker
# never reads the library). The controller's rules
# (controller/src/music/structure-policy.ts) find the first and last hard kick
# from these arrays, for the operator's transition recipe: the outgoing track
# leaves after its last hard kick + N bars, the incoming one enters N bars
# before its first hard kick, its bass punched in on that kick.
#
# Ported from the offline prototype the operator validated by ear on real
# tracks (scratch/onair/trim/barmeasure.py + kickstrength.py). Per bar, levels
# in dB against the track's own loud bars (the STRUCTURE_REF_PERCENTILE of the
# bar values), so the thresholds read the same on any master:
#   kick    the < 100 Hz zero-phase low-passed RMS envelope (30 ms window): its
#           peak in [beat - 20 ms, beat + 60 ms], the median over the bar's beats;
#   kicks   beats whose < 150 Hz envelope rise within ±50 ms of the grid beat
#           reaches STRUCTURE_KICK_HIT_SHARE of the track's loud hits;
#   beatKicks  which of those beats, as a mask (beat j of the bar = bit j):
#           the controller's bar-phase check (music/bar-phase-policy.ts)
#           regroups the beats to score every bar phase from one measurement
#           (bars study P2/P4); `kicks` is its popcount. Optional for the
#           controller (a structure measured before has none), so no
#           STRUCTURE_VERSION bump;
#   bass    40-120 Hz mean power between the kicks (beat fraction 0.35-0.85);
#   mid     250 Hz-4 kHz mean power;  high  > 4 kHz mean power;
#   level   the whole band's mean power (the prototype's silence test: a bar
#           under -35 dB is silent);
#   melody  how tonal the mids are: the bar's mean, over 4096-sample Hann
#           frames (hop 2048) centred in it, of -10*log10(spectral flatness) of
#           the 250 Hz-4 kHz magnitude spectrum (geometric over arithmetic
#           mean). 0 dB = noise-like (or silence), higher = clearer pitched
#           lines; an absolute figure, not against the loud bars.
# Stored as the 0.5 dB step AT OR BELOW the measurement (floor, never round to
# nearest: a kick at -4.2 dB rounded to -4.0 would pass the -4 dB hard-kick
# test; measured on the 98 prototype tracks, nearest rounding moved the first
# hard kick on 18 of them), levels floored at STRUCTURE_FLOOR_DB. Bars run from each
# grid segment's downbeat phase (as the controller's gridBarsWithin), and a bar
# the decoded audio does not hold whole is left out; `runs` ([startMs, barUs,
# count]) map them to seconds.
#
# The whole-file lane (no librosa, no model): one ffmpeg decode of the whole
# file to mono f32 at 22,050 Hz, then scipy Butterworth filters (scipy ships
# with numpy in every analyzer image; it is imported here only, so no other
# request of the one-shot lane pays for it). Files over STRUCTURE_MAX_SECONDS
# (DJ sets, live recordings: no transition material) are `too-long`, from the
# grid's decoded length without a decode, or from the decode itself (it reads
# at most one second past the bound). Memory: the decode (~5 MB a minute of
# audio) plus one block of filtering (STRUCTURE_BLOCK_S).

STRUCTURE_VERSION = 1
STRUCTURE_SR = 22050
STRUCTURE_MAX_SECONDS = 1800.0
STRUCTURE_FLOOR_DB = -99.0
STRUCTURE_REF_PERCENTILE = 90
STRUCTURE_KICK_HIT_SHARE = 0.3
STRUCTURE_FRAME = 4096
# The rules read DJ bars of four beats (8-bar phrases, a kick on 3 of the 4
# beats). Beat This! reads a 4/4 house track as 2 beats per bar on ~10 % of the
# library (production, 18 Nov: 4,794 of 50,163 grids with trusted bars): its
# downbeats are then every other one of ours, so such a grid is measured in
# four-beat bars from its own downbeat. Any other meter (3, 5, 6, 7) has no
# four-beat bar to measure: unmeasurable / odd-meter, today's transition.
STRUCTURE_BEATS_PER_BAR = 4
STRUCTURE_METERS = (2, 4)
# A segment whose tempo is off the track's main tempo by more than this is a
# misreading (a double-time stretch, a chance segment in a breakdown), not a
# place to count bars: the same band as grid-policy.ts STEADY_TEMPO_BAND.
STRUCTURE_TEMPO_BAND = 0.04
STRUCTURE_HOP = 2048


def _module_installed(name):
    """find_spec without its raise: a module already in sys.modules with no
    __spec__ (a test's stand-in, a half-imported package) raises ValueError,
    and a capability probe on the ready line must never raise."""
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def structure_capable():
    """numpy + scipy for the filters, ffmpeg for the decode."""
    return _module_installed("numpy") and _module_installed("scipy") and shutil.which("ffmpeg") is not None


def _finite_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def parse_structure_grid(raw):
    """The request's `structure_grid` ({beats_per_bar, decoded_ms, segments:
    [{anchorMs, periodUs, beats, downbeatMs}]}, the stored grid's own shape),
    in seconds; None when malformed."""
    if not isinstance(raw, dict):
        return None
    bpb = raw.get("beats_per_bar")
    if not isinstance(bpb, int) or isinstance(bpb, bool) or not 2 <= bpb <= 7:
        return None
    segs_in = raw.get("segments")
    if not isinstance(segs_in, list) or not segs_in:
        return None
    segs = []
    for s in segs_in:
        if not isinstance(s, dict):
            return None
        a, p, n, d = s.get("anchorMs"), s.get("periodUs"), s.get("beats"), s.get("downbeatMs")
        if not (_finite_number(a) and _finite_number(p) and _finite_number(n)) or p <= 0 or n < 2:
            return None
        if d is not None and not _finite_number(d):
            return None
        segs.append({"anchor_s": a / 1000.0, "period_s": p / 1e6, "beats": int(n),
                     "downbeat_s": None if d is None else d / 1000.0})
    dec = raw.get("decoded_ms")
    return {"beats_per_bar": bpb, "segments": segs, "decoded_s": dec / 1000.0 if _finite_number(dec) and dec > 0 else None}


def structure_measure_grid(grid):
    """The grid the structure is measured on: four-beat bars, and only the
    segments whose tempo agrees with the track's main tempo (the period
    covering the most TIME: a double-time misreading holds twice the beats in
    the same span, so a beat count would elect it) to within
    STRUCTURE_TEMPO_BAND. None for a meter other than STRUCTURE_METERS."""
    if grid["beats_per_bar"] not in STRUCTURE_METERS:
        return None
    by_period = {}
    for s in grid["segments"]:
        by_period[s["period_s"]] = by_period.get(s["period_s"], 0.0) + s["beats"] * s["period_s"]
    main = max(by_period.items(), key=lambda kv: kv[1])[0]
    segs = [s for s in grid["segments"] if abs(s["period_s"] - main) <= STRUCTURE_TEMPO_BAND * main]
    return {**grid, "beats_per_bar": STRUCTURE_BEATS_PER_BAR, "segments": segs}


def structure_bars(grid, duration_s):
    """[(start_s, period_s)] of every bar on the grid the audio holds whole:
    each segment's downbeat phase, one bar every beats_per_bar beats across the
    segment (half a beat either side, as gridBarsWithin), sorted; a bar that
    starts inside the previous one (two segments overlapping) is dropped."""
    bpb = grid["beats_per_bar"]
    out = []
    for s in grid["segments"]:
        if s["downbeat_s"] is None:
            continue
        per = s["period_s"]
        bar = per * bpb
        lo = s["anchor_s"] - per / 2
        hi = s["anchor_s"] + (s["beats"] - 1) * per + per / 2
        j = math.ceil((lo - s["downbeat_s"]) / bar - 1e-9)
        while True:
            t = s["downbeat_s"] + j * bar
            if t > hi:
                break
            if t >= 0 and t + bar <= duration_s + 1e-9:
                out.append((t, per))
            j += 1
    out.sort()
    kept = []
    for t, per in out:
        if kept and t < kept[-1][0] + kept[-1][1] * bpb - per / 2:
            continue
        kept.append((t, per))
    return kept


def _structure_runs(bars, bpb):
    runs = []
    for t, per in bars:
        bar_us = int(round(per * bpb * 1e6))
        if runs and runs[-1][1] == bar_us and abs(runs[-1][0] / 1000.0 + runs[-1][2] * bar_us / 1e6 - t) < 0.002:
            runs[-1][2] += 1
        else:
            runs.append([int(round(t * 1000)), bar_us, 1])
    return runs


def _half_db(v):
    return max(STRUCTURE_FLOOR_DB, math.floor(float(v) * 2 + 1e-9) / 2)


def _structure_block(ss, np, seg, sr, a, bars, bpb):
    """The per-bar sums of one block of bars, from `seg` = the samples from
    index `a` (the block's bars plus STRUCTURE_MARGIN_S either side). Returns
    (hits rows, bass, mid, high, level, kick) for `bars`, unreferenced."""
    beat_idx = [[int((t + j * per) * sr) - a for j in range(bpb)] for t, per in bars]
    spans = [(int(t * sr) - a, int((t + bpb * per) * sr) - a) for t, per in bars]

    def butter(kind, f):
        return ss.butter(4, f, kind, fs=sr, output="sos")

    # Kick hits: the rise of the < 150 Hz envelope (2 ms mean of |x|) near
    # each grid beat (barmeasure.py).
    lo = ss.sosfilt(butter("lowpass", 150), seg)
    np.abs(lo, out=lo)
    n2 = max(1, int(round(0.002 * sr)))
    env = ss.oaconvolve(lo, np.ones(n2) / n2, mode="same")
    del lo
    rise = np.diff(env, prepend=env[0])
    del env
    np.maximum(rise, 0, out=rise)
    w = int(0.05 * sr)
    hits = [[float(rise[max(0, c - w):c + w].max()) if c + w < len(rise) else 0.0 for c in row] for row in beat_idx]
    del rise

    # Bass between the kicks, per beat, then the bar's mean.
    ba = ss.sosfilt(butter("bandpass", [40, 120]), seg)
    ba *= ba
    bass = []
    for (t, per), (i0, _) in zip(bars, spans):
        vals = []
        for j in range(bpb):
            s0, s1 = int((t + (j + 0.35) * per) * sr) - a, int((t + (j + 0.85) * per) * sr) - a
            vals.append(float(ba[s0:s1].mean()) if s1 > s0 else 0.0)
        bass.append(float(np.mean(vals)))
    del ba

    def bar_power(x):
        x *= x
        return [float(x[i0:i1].mean()) for i0, i1 in spans]

    mid = bar_power(ss.sosfilt(butter("bandpass", [250, 4000]), seg))
    high = bar_power(ss.sosfilt(butter("highpass", 4000), seg))
    level = bar_power(seg.astype(np.float64))

    # Kick level (kickstrength.py): < 100 Hz zero-phase low-pass, 30 ms RMS
    # envelope, its peak in [beat - 20 ms, beat + 60 ms], the bar's median.
    lo = ss.sosfiltfilt(butter("lowpass", 100), seg)
    lo *= lo
    n30 = int(0.03 * sr)
    env = ss.oaconvolve(lo, np.ones(n30) / n30, mode="same")
    del lo
    np.maximum(env, 0, out=env)
    np.sqrt(env, out=env)
    w = int(0.06 * sr)
    kick = [float(np.median([env[max(0, c - w // 3):c + w].max() if c + w < len(env) else 0.0 for c in row]))
            for row in beat_idx]
    return hits, bass, mid, high, level, kick


# The filters run over blocks of about STRUCTURE_BLOCK_S of bars with
# STRUCTURE_MARGIN_S of audio either side, never over the whole track at once:
# a 30-minute file then needs the decode plus a few blocks' worth of float64,
# not several float64 copies of the whole file (~1.7 GB measured). The margin
# holds every filter's start-up and the zero-phase pass's edge: at 2 s the
# 40-120 Hz band has rung down by far more than the 0.5 dB rounding, so each
# bar reads as it does on the whole-track filter.
STRUCTURE_BLOCK_S = 60.0
STRUCTURE_MARGIN_S = 2.0


def measure_structure(y, sr, grid):
    """The `structure` data of mono samples `y` at `sr` on `grid`
    (parse_structure_grid), or None when the audio holds no bar of it. Pure:
    numpy + scipy only."""
    import numpy as np
    import scipy.signal as ss

    y = np.asarray(y, dtype=np.float32)
    duration_s = len(y) / sr
    bars = structure_bars(grid, duration_s)
    if not bars:
        return None
    bpb = grid["beats_per_bar"]
    nb = len(bars)
    hits, bass, mid, high, level, kick = [], [], [], [], [], []
    i = 0
    while i < nb:
        g0 = bars[i][0]
        j = i + 1
        while j < nb and bars[j][0] + bars[j][1] * bpb - g0 <= STRUCTURE_BLOCK_S:
            j += 1
        g1 = bars[j - 1][0] + bars[j - 1][1] * bpb
        a = max(0, int((g0 - STRUCTURE_MARGIN_S) * sr))
        z = min(len(y), int((g1 + STRUCTURE_MARGIN_S) * sr) + 1)
        parts = _structure_block(ss, np, y[a:z], sr, a, bars[i:j], bpb)
        for acc, part in zip((hits, bass, mid, high, level, kick), parts):
            acc.extend(part)
        i = j
    hits = np.asarray(hits, dtype=np.float64)

    # Melody: -10*log10(spectral flatness) of the 250 Hz-4 kHz magnitudes.
    n = STRUCTURE_FRAME
    hann = np.hanning(n).astype(np.float32)
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    band = (freqs >= 250) & (freqs <= 4000)
    starts = np.arange(0, max(0, len(y) - n + 1), STRUCTURE_HOP)
    tonal = np.zeros(len(starts))
    for k in range(0, len(starts), 256):
        idx = starts[k:k + 256]
        frames = np.stack([y[s:s + n] for s in idx]) * hann
        mag = np.abs(np.fft.rfft(frames, axis=1))[:, band].astype(np.float64) + 1e-10
        flat = np.exp(np.mean(np.log(mag), axis=1)) / np.mean(mag, axis=1)
        tonal[k:k + len(idx)] = -10.0 * np.log10(np.clip(flat, 1e-12, 1.0))
    centres = (starts + n / 2) / sr
    melody = np.zeros(nb)
    for i, (t, per) in enumerate(bars):
        a, z = np.searchsorted(centres, [t, t + bpb * per])
        melody[i] = float(tonal[a:z].mean()) if z > a else 0.0

    def pct(x):
        return float(np.percentile(x, STRUCTURE_REF_PERCENTILE)) if len(x) else 0.0

    def power_db(x):
        ref = max(pct(x), 1e-12)
        return [_half_db(10 * math.log10(max(v, 1e-12) / ref)) for v in x]

    ref_hit = pct(hits.ravel())
    beat_kicks = [int(sum(1 << j for j, h in enumerate(row) if h > 0 and h >= STRUCTURE_KICK_HIT_SHARE * ref_hit))
                  for row in hits]
    kicks = [bin(m).count("1") for m in beat_kicks]
    ref_kick = max(pct(kick), 1e-9)
    return {
        "structure_version": STRUCTURE_VERSION,
        "runs": _structure_runs(bars, bpb),
        "kick": [_half_db(20 * math.log10(max(v, 1e-9) / ref_kick)) for v in kick],
        "kicks": kicks,
        "beatKicks": beat_kicks,
        "bass": power_db(bass),
        "mid": power_db(mid),
        "high": power_db(high),
        "level": power_db(level),
        "melody": [max(0.0, round(float(v) * 2) / 2) for v in melody],
        "decoded_ms": int(round(duration_s * 1000)),
    }


def decode_structure(src):
    """The whole of `src` as mono float32 at STRUCTURE_SR, at most one second
    past STRUCTURE_MAX_SECONDS. Raises with ffmpeg's first real error line,
    every URL cut to scheme + host."""
    import numpy as np

    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg not found")
    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-nostats", "-loglevel", "error", "-threads", "1",
           "-i", src, "-map", "0:a:0", "-vn", "-ac", "1", "-ar", str(STRUCTURE_SR),
           "-t", f"{STRUCTURE_MAX_SECONDS + 1.0:.3f}", "-f", "f32le", "pipe:1"]
    proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, timeout=WHOLE_FILE_TIMEOUT_S)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {ffmpeg_failure_reason(proc.stderr.decode('utf-8', 'replace'))}")
    return np.frombuffer(proc.stdout, dtype=np.float32)


def facet_structure(src, raw_grid):
    """The `structure` facet over the whole track on the request's grid: ok +
    the per-bar arrays, unmeasurable (no source, no grid, too long, no bar in
    the audio), or failed (the decode; its reason names no credentials)."""
    if not src:
        return _unmeasurable("no-whole-file-source")
    grid = parse_structure_grid(raw_grid)
    if grid is None:
        return _unmeasurable("no-grid")
    if grid["decoded_s"] is not None and grid["decoded_s"] > STRUCTURE_MAX_SECONDS:
        return _unmeasurable("too-long")
    grid = structure_measure_grid(grid)
    if grid is None:
        return _unmeasurable("odd-meter")
    try:
        y = decode_structure(src)
        if len(y) / STRUCTURE_SR > STRUCTURE_MAX_SECONDS:
            return _unmeasurable("too-long")
        data = measure_structure(y, STRUCTURE_SR, grid)
        if data is None:
            return _unmeasurable("no-bars")
        return _ok(data)
    except Exception as e:  # noqa: BLE001
        return {"status": "failed", "reason": redact_urls(str(e))[:500]}


# The vocal gate, split out of the detector so it's testable without torch /
# demucs / real audio (scripts/vocal_gate_test.py). Takes the vocal-stem RMS
# envelope and the FULL-MIX RMS envelope (same hop) and returns [{startMs,endMs}]
# where vocals are present. The stem is gated against BOTH its own loud level
# (self-relative, catches quiet-but-present vocals) AND a fraction of the mix
# loud level (issue #1125): Demucs never separates cleanly, so an instrumental's
# vocal stem carries residual bleed (pad swells, cymbals, guitar harmonics); a
# purely self-relative gate scales down to that bleed and mass-flags
# instrumentals as vocal. The mix-anchored floor keeps bleed below the line
# while real vocals — a genuine fraction of the mix — still cross. Frames that
# sustain above threshold merge into ranges (gaps <0.4s bridged so a breath
# doesn't split a phrase); sub-300ms blips are dropped as separation artefacts.
# `mix_floor` is the window's own fraction (HEAD_ or TAIL_VOCAL_MIX_FLOOR):
# required, so no caller can fall back to the other window's value.
def vocal_ranges_from_rms(rms, mix_rms, sr, hop, mix_floor, *, stem_rel=VOCAL_STEM_REL, loud_reference=None):
    import numpy as np

    if rms.size == 0:
        return []
    reference = rms if loud_reference is None else loud_reference
    loud = float(np.percentile(reference, 90)) if reference.size else 0.0
    if loud <= 0:
        return []
    mix_loud = float(np.percentile(mix_rms, 90)) if mix_rms.size else 0.0
    thr = max(stem_rel * loud, mix_floor * mix_loud)
    # frames → seconds; librosa.frames_to_time's default is frames * hop / sr.
    times = np.arange(rms.size) * (hop / float(sr))
    active = rms >= thr
    ranges = []
    merge_gap_ms = 400
    i = 0
    n = rms.size
    while i < n:
        if not active[i]:
            i += 1
            continue
        j = i
        while j + 1 < n and active[j + 1]:
            j += 1
        start_ms = int(round(float(times[i]) * 1000.0))
        end_ms = int(round(float(times[min(j + 1, n - 1)]) * 1000.0))
        if ranges and start_ms - ranges[-1]["endMs"] <= merge_gap_ms:
            ranges[-1]["endMs"] = end_ms
        else:
            ranges.append({"startMs": start_ms, "endMs": end_ms})
        i = j + 1
    # Drop sub-300ms blips (separation artefacts, not sung lines).
    return [r for r in ranges if r["endMs"] - r["startMs"] >= 300]


# ---------------------------------------------------------------------------
# Vocal-activity detector — Demucs source separation → vocal energy envelope →
# present/absent time ranges. All heavy imports (torch, demucs) are lazy so a
# worker with vocal activity DISABLED never needs them and the librosa-only venv
# keeps working. Same degrade-never-crash contract as the CLAP embedder.
# ---------------------------------------------------------------------------
class VocalActivityDetector:
    def __init__(self):
        self.model = None
        self.sources = None  # stem order, e.g. ['drums','bass','other','vocals']

    def load(self):
        from demucs.pretrained import get_model

        self.model = get_model(DEMUCS_MODEL)
        self.model.eval()
        self.sources = list(self.model.sources)
        if "vocals" not in self.sources:
            raise RuntimeError(f"demucs model {DEMUCS_MODEL} has no 'vocals' stem")

    def separate(self, stereo, *, device=None):
        """audio: float32 array shaped (channels, N) at DEMUCS_SR. One apply_model
        pass → {stem_name: float32 ndarray (channels, N)} for all model stems
        (drums/bass/other/vocals for htdemucs). The single separation is
        shared by vocal-activity detection AND the stem cache (feature:
        stem-blend transitions) — never run Demucs twice on one window.

        Demucs itself accepts exactly two channels. Preserve a real stereo mix;
        duplicate mono; and fold wider WAVEX layouts to mono before duplicating
        so every source channel can contribute to vocal detection. This
        conversion is private to Demucs — baseline loudness still sees the
        native layout."""
        import numpy as np
        import torch

        wav = torch.from_numpy(np.ascontiguousarray(stereo, dtype=np.float32))
        if wav.ndim == 1:
            wav = wav.unsqueeze(0).repeat(2, 1)
        elif wav.ndim != 2 or wav.shape[0] < 1:
            raise ValueError(f"Demucs input has invalid shape {tuple(wav.shape)}")
        elif wav.shape[0] == 1:
            wav = wav.repeat(2, 1)
        elif wav.shape[0] > 2:
            wav = wav.mean(dim=0, keepdim=True).repeat(2, 1)
        from demucs.apply import apply_model

        if device == "cpu":
            self.model.cpu()
        extraction_device = device or resolve_device()
        with torch.no_grad():
            # apply_model moves the model + chunks to the device itself (this
            # is how the demucs CLI's -d flag works), so no .to() here.
            # shifts=0 (#2237): demucs defaults to shifts=1, ONE prediction at a
            # random, unseeded offset of up to 0.5 s. It averages nothing, so it
            # buys no quality, but it moves the chunk boundaries on every call:
            # the same file read 2.9 to 7.0 s of singing over five runs, across
            # the 5 s instrumental line. Unshifted, one file gives one answer.
            est = apply_model(
                self.model, wav.unsqueeze(0), device=extraction_device, overlap=DEMUCS_OVERLAP,
                shifts=DEMUCS_SHIFTS,
            )[0]
        log(f"Demucs separation completed on {extraction_device}")
        return {
            name: est[i].cpu().numpy()
            for i, name in enumerate(self.sources)
        }

    def detect(self, stereo, sr, librosa, *, mix_floor, min_loud=0.0, stems=None):
        """audio: float32 array shaped (channels, N) at DEMUCS_SR. Returns a list of
        {startMs,endMs} where the isolated vocal stem is active — possibly empty
        (an instrumental). Raises on failure; the caller degrades to None.
        `min_loud` is an absolute RMS floor on the stem's loud reference, on top
        of the relative + mix-anchored gate in vocal_ranges_from_rms: both of
        those self-scale to the window, so a window that is pure separation
        bleed (a vocal-free fading outro) can still emit artefact ranges — the
        absolute floor turns those into a clean []. 0.0 = off (the head window
        keeps its historical behaviour).
        `mix_floor` is the window's mix floor (HEAD_ or TAIL_VOCAL_MIX_FLOOR,
        see their definition for why they differ), keyword-only and required.
        `stems` (optional): a pre-computed separate() result for this window,
        so a caller that also caches stems pays for one separation, not two."""
        import numpy as np

        if stems is None:
            stems = self.separate(stereo)
        vocals = stems["vocals"].mean(axis=0)
        # Full-mix reference for the mix-anchored floor. separate() returns
        # stems only, so the mix comes from the input window (mono-safe).
        mix = np.asarray(stereo, dtype=np.float32)
        mix = mix.mean(axis=0) if mix.ndim > 1 else mix

        hop = 512
        rms = librosa.feature.rms(y=vocals, frame_length=2048, hop_length=hop)[0]
        if rms.size == 0:
            return []
        if float(np.percentile(rms, 90)) <= min_loud:
            return []
        mix_rms = librosa.feature.rms(y=mix, frame_length=2048, hop_length=hop)[0]
        return vocal_ranges_from_rms(rms, mix_rms, sr, hop, mix_floor)


def estimate_pace(y, sr, librosa, window_s=5.0):
    """Perceptual energy/momentum curve over the decoded window, decoupled from
    BPM (a high-tempo track can read low pace during a sparse breakdown). Mean
    onset-strength (spectral-flux) energy per ~window_s window, normalised 0..1
    by the loudest window. Span shape: [{startMs,endMs,value}]. Best-
    effort: any failure returns None and the field is omitted."""
    import numpy as np

    try:
        hop = 512
        onset_env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=hop)
        if onset_env.size == 0:
            return None
        frames_per_win = max(1, int(round(window_s * sr / hop)))
        peak = float(np.max(onset_env))
        if peak <= 0:
            return None
        curve = []
        for start in range(0, onset_env.size, frames_per_win):
            chunk = onset_env[start : start + frames_per_win]
            if chunk.size == 0:
                continue
            value = round(float(np.mean(chunk)) / peak, 3)
            start_ms = int(round(start * hop / sr * 1000.0))
            end_ms = int(round(min(start + frames_per_win, onset_env.size) * hop / sr * 1000.0))
            if end_ms > start_ms:
                curve.append({"startMs": start_ms, "endMs": end_ms, "value": value})
        return curve or None
    except Exception as e:  # noqa: BLE001 — pace is best-effort
        log(f"pace estimation failed: {e}")
        return None


_vocal_detector = None
_vocal_failed = False
# Twin of _embed_error — see there.
_vocal_error = None


def _load_vocal_detector():
    d = VocalActivityDetector()
    d.load()
    return d


def get_vocal_detector(force=False):
    global _vocal_detector, _vocal_failed, _vocal_error
    if _vocal_failed or not (VOCAL_ENABLED or force):
        return None
    if _vocal_detector is None:
        try:
            # Demucs loads its weights on the cpu today (apply_model moves
            # them per call), so this wait is for parity: a loader that ever
            # puts the model on the card gets it for free.
            _vocal_detector = retry_on_cuda_oom(_load_vocal_detector, "Demucs load")
            _maybe_start_idle_release()
        # BaseException, not Exception: demucs' fatal() raises SystemExit on an
        # unusable model (e.g. a quantised checkpoint named by its signature,
        # which demucs_model() can't recognise, with no diffq installed), which
        # sails past `except Exception` and killed the whole worker — every
        # later request (bpm/key included) then 500'd "worker not ready".
        except BaseException as ex:  # noqa: BLE001 — degrade, never crash the worker
            log(f"Demucs load failed ({ex or type(ex).__name__}); vocal activity disabled for this run")
            _vocal_failed = True
            _vocal_error = summarize_load_error(ex)
            return None
    # Fresh load AND cache hit — see get_embedder (#1204).
    _touch_heavy()
    return _vocal_detector


# ---------------------------------------------------------------------------
# Downbeat tracker — Beat This! without torch (ANALYZE_DOWNBEATS=beat-this).
# Mirrors beat_this v1.1.0's own inference path (tools/beat-this/ pins it):
# preprocessing.LogMelSpect, inference.split_piece / aggregate_prediction and
# model/postprocessor.Postprocessor("minimal"). tools/beat-this/parity.py
# proves this reproduces upstream's File2Beats(dbn=False) times on real audio,
# so a change here is a change against that proof: rerun it.
# Same degrade-never-crash contract as the CLAP embedder: a missing
# onnxruntime, a missing model or a failed inference is today's grid.
# ---------------------------------------------------------------------------
# Lazily loaded, at most once — None means today's grid. A load failure is
# logged once and never retried (one missing model must not cost every track
# a load attempt). Its own clock, NOT the heavy one: this runs on every
# analysis, and stamping _heavy_last_used would keep CLAP/Demucs resident on
# any station with steady analysis traffic, the exact #1204 failure.
_downbeat_tracker = None
_downbeat_gpu_tracker = None
_downbeat_gpu_last_used = 0
_downbeat_failed = False
_downbeat_infer_logged = False
_downbeat_last_used = time.time()
_downbeat_release_started = False


def get_downbeat_tracker(whole_grid_opt_in=False):
    global _downbeat_tracker, _downbeat_failed, _downbeat_last_used
    if (DOWNBEATS is None and not whole_grid_opt_in) or _downbeat_failed:
        return None
    if _downbeat_tracker is None:
        try:
            tracker = DownbeatTracker(BEAT_THIS_MODEL, DOWNBEAT_THREADS)
            tracker.load()
            _downbeat_tracker = tracker
            log(
                f"Beat This downbeat model loaded: {BEAT_THIS_MODEL} "
                f"({DOWNBEAT_THREADS} threads)"
            )
            _maybe_start_downbeat_release()
        except (ImportError, FileNotFoundError) as ex:
            log(
                f"ANALYZE_DOWNBEATS=beat-this needs onnxruntime and the Beat This model "
                f"from a current analyzer image ({ex}); using librosa's bar grid for this run"
            )
            _downbeat_failed = True
            return None
        except Exception as ex:  # noqa: BLE001 — degrade, never crash the worker
            log(f"Beat This load failed ({ex}); using librosa's bar grid for this run")
            _downbeat_failed = True
            return None
    _downbeat_last_used = time.time()
    return _downbeat_tracker


def _downbeat_idle_seconds():
    """The CPU tracker keeps its own idle window without resolving torch."""
    if _IDLE_UNLOAD_ENV:
        try:
            return float(_IDLE_UNLOAD_ENV)
        except ValueError:
            pass  # _idle_unload_seconds() names the bad value if a heavy model loads
    return IDLE_UNLOAD_CPU_S


def _release_downbeat_tracker(idle_s):
    global _downbeat_tracker
    if _downbeat_tracker is None:
        return
    _downbeat_tracker = None
    import gc

    gc.collect()
    try:
        ctypes.CDLL(None).malloc_trim(0)
    except Exception:  # noqa: BLE001 — best-effort, absent on musl/macOS
        pass
    # Worded apart from _release_models' line on purpose: the sidecar reads
    # "released … reloads on next use" as CLAP/Demucs leaving memory
    # (docker/analyzer/server.py _pump_stderr), and they may still be loaded.
    log(f"idle {int(idle_s)}s — unloaded the Beat This downbeat model (loads again when next needed)")


def _downbeat_release_loop(idle_s):
    global _downbeat_gpu_tracker
    gpu_idle_s = idle_s if _IDLE_UNLOAD_ENV else IDLE_UNLOAD_CUDA_S
    while True:
        time.sleep(30)
        with _model_lock:
            if time.time() - _downbeat_gpu_last_used >= gpu_idle_s:
                _downbeat_gpu_tracker = None
            if time.time() - _downbeat_last_used >= idle_s:
                _release_downbeat_tracker(idle_s)


def _maybe_start_downbeat_release():
    global _downbeat_release_started
    if _downbeat_release_started:
        return
    idle_s = _downbeat_idle_seconds()
    if idle_s <= 0:
        return
    _downbeat_release_started = True
    threading.Thread(
        target=_downbeat_release_loop, args=(idle_s,), daemon=True, name="downbeat-release"
    ).start()


def measure_bar_grid(y, sr, librosa, beat_frames, offset_s=0.0):
    """The ONE place the beat and bar grid is chosen, for the head window and
    the tail window alike: `(beats_ms, bars_ms, provenance)`, absolute ms (`offset_s` is
    the window's start in the file).

    With ANALYZE_DOWNBEATS=beat-this and the tracker loaded, both lists come
    from Beat This, so the bars are real downbeats and a subset of the beats.
    Its own beats are used rather than librosa's because its downbeats are
    snapped to them: a librosa beat list beside Beat This bars would carry bars
    that are not beats. Anything else is today's grid exactly: librosa's beat
    frames (`beat_frames`, already tracked for the bpm) and every 4th of them,
    a 4/4 guess with arbitrary phase. A failed inference falls back the same
    way for that window and is logged once per process."""
    global _downbeat_infer_logged
    tracker = get_downbeat_tracker()
    if tracker is not None:
        try:
            beats_s, downs_s = tracker.track(y, sr, librosa)
            beats_ms = [int(round((offset_s + float(t)) * 1000.0)) for t in beats_s]
            bars_ms = [int(round((offset_s + float(t)) * 1000.0)) for t in downs_s]
            provenance = None
            if getattr(tracker, "model_sha256", None):
                try:
                    reference = librosa.frames_to_time(beat_frames, sr=sr)
                except Exception:  # evidence must not veto a successful learned grid
                    reference = []
                provenance = {
                    "version": 1, "backend": "beat-this-onnx",
                    "model": model_name_for_sha256(tracker.model_sha256) or "custom",
                    "modelSha256": tracker.model_sha256,
                    "preprocessingVersion": PREPROCESSING_VERSION,
                    "windowStartMs": int(round(offset_s * 1000)),
                    "windowEndMs": int(round((offset_s + len(y) / sr) * 1000)),
                    "evidence": grid_evidence(beats_s, reference),
                }
            return beats_ms, bars_ms, provenance
        except Exception as e:  # noqa: BLE001 — the grid is garnish, never a gate
            if not _downbeat_infer_logged:
                _downbeat_infer_logged = True
                log(f"Beat This inference failed ({e}); using librosa's bar grid (logged once)")
    bt = librosa.frames_to_time(beat_frames, sr=sr)
    beats_ms = [int(round((offset_s + float(t)) * 1000.0)) for t in bt]
    return beats_ms, beats_ms[::4], None


def bar_grid(y, sr, librosa, beat_frames, offset_s=0.0):
    """Back-compatible array-only API for tools and older callers."""
    beats, bars, _provenance = measure_bar_grid(y, sr, librosa, beat_frames, offset_s)
    return beats, bars


def source_fingerprint(path, complete):
    """Bind learned grids to the staged encoded bytes, not a file path.

    A capped/unknown source remains explicitly so. No proof of the current
    recording, or of full-track stem coverage, follows from this alone.
    """
    if not path:
        return None
    try:
        with open(path, "rb") as source:
            size = os.fstat(source.fileno()).st_size
            digest = hashlib.file_digest(source, "sha256").hexdigest()
        return {"sha256": digest, "bytes": size, "complete": complete}
    except OSError as e:
        log(f"grid source fingerprint unavailable: {e}")
        return None


def _remove_owned_download(owned, path):
    """Remove a file analyze() downloaded itself; a caller's path is theirs."""
    if owned and path is not None:
        try:
            os.remove(path)
        except OSError:
            pass


def bind_grid_source(head, outro, source):
    if source is not None:
        for data, key in ((head, "grid_provenance"), (outro, "gridProvenance")):
            if data and data.get(key):
                data[key]["source"] = source


# Marker file at the stem cache root (controller music/stem-cache.ts). A stems
# share that is not mounted on this machine still leaves its mount point, and
# writing there fills the local disk with stems the controller never sees.
STEMS_MARKER = ".subwave-stems"
_stems_unmarked_logged = False


def stems_root_marked(stems_dir):
    """True when the stem cache root (the parent of the per-track stems_dir)
    carries the marker."""
    root = os.path.dirname(os.path.normpath(stems_dir))
    return os.path.isfile(os.path.join(root, STEMS_MARKER))


def stems_dir_to_write(stems_dir, require_marker):
    """The stems_dir this request may write to, or None. With require_marker,
    a cache root without the marker gets no writes (logged once per process),
    and since stems_cached then stays unset, the controller does not stamp the
    track as attempted."""
    global _stems_unmarked_logged
    if not stems_dir or not require_marker or stems_root_marked(stems_dir):
        return stems_dir
    if not _stems_unmarked_logged:
        _stems_unmarked_logged = True
        log(f"stem cache root {os.path.dirname(os.path.normpath(stems_dir))} has no {STEMS_MARKER} marker "
            "(stems share not mounted here?): stems are not written until it is")
    return None


# The analyzer image runs as an unprivileged user with umask 022, so a plain
# makedirs/open leaves what it shares with the controller at 755/644. Where the
# controller is another user on that share (a remote analyzer, or NFS squashing
# root to nobody), it then cannot delete inside stems/<id>/ when it evicts the
# track. Shared folders get 777, the state bootstrap's rule for its folders
# (docker/broadcast-entrypoint.sh), set explicitly so no umask can narrow them.
# Shared files get 666 to match. That half is this module's choice, not the
# bootstrap's, which sets 666 only on the two playlists: eviction needs just the
# folder, and whoever can write the folder can already replace a file in it.
# A refused chmod never stops a write, on a folder or a file: the entrypoint's
# own rule (state_prepare_file's `chmod ... || true`), because the shares this is
# for (ACL-only NFS, some NAS exports, FUSE) answer a mode change on SETATTR
# with EPERM, ENOTSUP or ENOSYS. The item then keeps the mount's mode, and the
# analyzer says so once per process, naming the path, so a cache that stays
# 755 is explained in its own log. The warning keys on writability, never on
# chmod's exit status (the entrypoint's state_writable_by_others): transitions/
# is created root-owned 777, so it refuses this user on every render and is a
# working config, which must neither warn nor spend the one line a real refusal needs.
SHARED_DIR_MODE = 0o777
SHARED_FILE_MODE = 0o666
_shared_chmod_logged = False


def _writable_by_others(path):
    try:
        return bool(os.stat(path).st_mode & 0o002)
    except OSError:
        return False


def _shared_chmod(path, mode, shown_as=None):
    global _shared_chmod_logged
    try:
        os.chmod(path, mode)
    except OSError as err:
        if _shared_chmod_logged or _writable_by_others(path):
            return
        _shared_chmod_logged = True
        log(f"could not set mode {oct(mode)} on {shown_as or path} ({err.strerror or err}): "
            "it keeps the mount's mode, and the write goes ahead (logged once)")


def make_shared_dir(path):
    """makedirs + an explicit 777 on the leaf. makedirs gives any missing
    parent the umask's mode. For stems, stems_require_marker means the root
    already exists, created 777 by the broadcast entrypoint or the controller's
    marker setup, so only an older controller that sends no marker flag reaches
    here with one missing. render_transition has no marker check: its out_dir
    is transitions/, which the entrypoint creates 777 and which is the leaf
    here anyway, so a parent can only be missing if the state dir itself is."""
    os.makedirs(path, exist_ok=True)
    _shared_chmod(path, SHARED_DIR_MODE)


@contextlib.contextmanager
def shared_output(path):
    """Yields the temp path to write; on success sets 666 and renames it into
    place atomically (the chmod comes first, so the final name never appears
    at the umask's mode). On any failure, the write's or the rename's, the
    temp file is removed, so a failed write costs the cache budget nothing,
    and the error goes up to the caller, which degrades. A killed worker
    cleans up nothing: its partial .tmp stays until the folder is evicted, or
    until the clip sweep ages it out of transitions/.

    The temp name is unique and created O_EXCL, because these folders are open
    to everyone: a link planted at a predictable name would be written through
    and chmodded (write_state_marker's mktemp is there for the same reason).
    Not mkstemp itself: its 600 is what a refused chmod would then publish."""
    tmp = f"{path}.{os.urandom(4).hex()}.tmp"
    try:
        os.close(os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o666))
        yield tmp
        _shared_chmod(tmp, SHARED_FILE_MODE, shown_as=path)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.remove(tmp)
        raise


def write_stems(stems, window, dest_dir):
    """Persist a separate() result as 16-bit FLAC at DEMUCS_SR into dest_dir
    as <window>-<stem>.flac (feature: stem-blend transitions — the cache that
    makes transition renders a fast mix instead of a fresh separation).
    tmp+rename per file so a crashed write never leaves a truncated stem for
    the render op to trust. Raises on failure; callers degrade."""
    import soundfile as sf

    make_shared_dir(dest_dir)
    for name, data in stems.items():
        path = os.path.join(dest_dir, f"{window}-{name}.flac")
        with shared_output(path) as tmp:
            sf.write(tmp, data.T, DEMUCS_SR, subtype="PCM_16", format="FLAC")


def write_tail_meta(dest_dir, tail_start_s, duration_s, file_size=None):
    """Alignment sidecar for the cached tail stems. The tail window was cut at
    DECODED duration - OUTRO_SECONDS; render_transition must slice the bar
    grid against that exact offset. Re-deriving it from the library's tagged
    duration (an integer from Subsonic) disagrees by up to ~1s, which shifts
    the borrowed drum loop off the downbeat — so the true offset rides with
    the stems and a render without it is a clean cache miss.
    It is also the tail window's provenance stamp (#2238, see source_stamp):
    `duration_sec` and, when known, the source's `file_size`."""
    path = os.path.join(dest_dir, TAIL_META)
    with shared_output(path) as tmp, open(tmp, "w") as f:
        json.dump({
            "tail_start_sec": round(float(tail_start_s), 3),
            "duration_sec": round(float(duration_s), 3),
            "file_size": _positive_int(file_size),
        }, f)


# Stem provenance (#2238). A track's stem dir is keyed by its id, and the id
# outlives a change of audio (a file replaced in place, a dir handed back by
# the orphan purge), while the two windows are written at different times: a
# head-only pass, a tail-only pick-time pass, a tail that cannot be proven this
# time. Each window therefore records the recording it was cut from, in its
# own meta file, written LAST, after all of the window's stems:
#   head-meta.json  {"file_size", "duration_sec"}
#   tail-meta.json  {"tail_start_sec", "duration_sec", "file_size"}
# Before a window is rewritten its own meta goes first (a write that dies part
# way leaves no stamp vouching for a mixed set, and a failed write drops the
# window outright), and the other window goes with it when its stamp names a
# different recording. The controller judges with the same rule
# (music/stem-provenance.ts sameRecording), keep the two in step. A dir from
# before the stamps has no head-meta.json and a tail-meta.json without
# file_size: unknown, which matches, so an upgrade changes nothing.
HEAD_META = "head-meta.json"
TAIL_META = "tail-meta.json"
WINDOW_META = {"head": HEAD_META, "tail": TAIL_META}
# Two readings of one file's decoded duration (a header probe, the placed
# tail's whole-file decode) agree well inside this; the orphan purge's
# SAME_AUDIO_TOLERANCE_SEC is the same 2 s.
STAMP_DURATION_TOLERANCE_SEC = 2.0


def _positive_int(v):
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0 else None


def _positive_float(v):
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0 else None


def source_stamp(src_path, complete, duration_s, source_size=None):
    """What a window records of the audio it was cut from: the source file's
    size in bytes and its decoded duration.

    `source_size` is the library's size for the file (the controller's
    tracks.file_size, sent with stems_dir), and it is the stamp's size whenever
    it is known: the raw stream's bytes are the file, so it holds for a capped
    prefix and a tail cut from the stream, and it is the very figure the
    controller checks a window against. Without it only a file proven whole
    says either: a capped download's size is the cap's and its duration the
    prefix's, so it stamps both unknown (None), which matches anything."""
    row_size = _positive_int(source_size)
    if complete is not True:
        return {"file_size": row_size, "duration_sec": None}
    size = row_size
    if size is None:
        try:
            size = _positive_int(os.path.getsize(src_path)) if src_path else None
        except OSError:
            size = None
    dur = _positive_float(duration_s)
    return {"file_size": size, "duration_sec": round(dur, 3) if dur else None}


def same_recording(a, b):
    """Do two stamps name the same recording? Sizes decide when both are known
    (byte-exact); else durations, within the tolerance; else nothing is known
    and they match. Mirrors controller music/stem-provenance.ts sameRecording."""
    sa, sb = _positive_int(a.get("file_size")), _positive_int(b.get("file_size"))
    if sa is not None and sb is not None:
        return sa == sb
    da, db_ = _positive_float(a.get("duration_sec")), _positive_float(b.get("duration_sec"))
    if da is not None and db_ is not None:
        return abs(da - db_) <= STAMP_DURATION_TOLERANCE_SEC
    return True


def read_window_meta(dest_dir, window):
    """A window's stamp: a dict, None when the file is absent, or "unreadable"."""
    try:
        with open(os.path.join(dest_dir, WINDOW_META[window])) as f:
            meta = json.load(f)
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return "unreadable"
    return meta if isinstance(meta, dict) else "unreadable"


def drop_window(dest_dir, window):
    """Best-effort: remove a window's stems (any stem name: a non-default
    DEMUCS_MODEL writes guitar and piano too) and its meta."""
    prefix = f"{window}-"
    try:
        names = os.listdir(dest_dir)
    except OSError:
        return
    for name in names:
        if name == WINDOW_META[window] or (name.startswith(prefix) and name.endswith(".flac")):
            with contextlib.suppress(OSError):
                os.remove(os.path.join(dest_dir, name))


def begin_window(dest_dir, window, stamp):
    """Before `window` is rewritten: its own meta goes first (raises if it
    cannot, so the write does not go ahead under an old stamp), and the other
    window is dropped when its stamp is unreadable or names another recording.
    A dir not made yet has nothing to clear."""
    with contextlib.suppress(FileNotFoundError):
        os.remove(os.path.join(dest_dir, WINDOW_META[window]))
    other = "tail" if window == "head" else "head"
    meta = read_window_meta(dest_dir, other)
    if meta is None:
        return
    if meta == "unreadable" or not same_recording(stamp, meta):
        log(f"stem cache: {other} stems in {os.path.basename(os.path.normpath(dest_dir))} "
            f"were cut from another recording; dropped before the {window} rewrite")
        drop_window(dest_dir, other)


def write_head_meta(dest_dir, stamp):
    """The head window's provenance stamp, written after its stems."""
    path = os.path.join(dest_dir, HEAD_META)
    with shared_output(path) as tmp, open(tmp, "w") as f:
        json.dump({
            "file_size": _positive_int(stamp.get("file_size")),
            "duration_sec": _positive_float(stamp.get("duration_sec")),
        }, f)


def measure_rendered_clip(label, inputs, answer_within_ms, started):
    """The clip verifier (clip_qa.py) over a clip a render has ALREADY
    written: its `qa` dict, or None. Log only (#2636 step 1): nothing here
    changes a byte of the clip or decides anything. `inputs` builds
    measure_clip's arguments on the verifier's thread; `answer_within_ms` is
    the caller's own timeout for this request and `started` when the render
    began (time.monotonic()), so the measurement only spends what is left of
    it (clip_qa.budget_for). A missing module, no deadline, an error or an
    overrun answers None, never a failed or late render."""
    try:
        import clip_qa
    except Exception as e:  # noqa: BLE001 - an image without the verifier still renders
        log(f"{label}: clip verifier unavailable ({e}); the clip is not measured")
        return None
    budget = clip_qa.budget_for(answer_within_ms, started)
    if budget is None and answer_within_ms is None:
        return None  # an older controller: it reads no qa, so nothing is spent
    return clip_qa.measure_clip_guarded(inputs, log=lambda m: log(f"{label}: {m}"), budget_s=budget)


def render_transition(req):
    """Pre-rendered stem-blend transition (feature: stem-blend transitions —
    docs/stem-transitions-research.md Option B). Mixes the OUTGOING track's
    cached tail stems with the INCOMING track's cached head stems into one
    WAV that airs between them: [out cue_out at blend_start] → clip → [in
    cue_in at in_cue]. CACHE-HIT-ONLY by design — this runs inside the drain
    deadline window, so it must be a fast mix, never a fresh separation; any
    missing stem file is a clean {ok:false} and the controller falls back to
    a plain pair-aware crossfade.

    v1 preset — "beat carry": the outgoing track's last full-energy bar of
    drums (chosen from its measured tail bar grid, before the wind-down)
    keeps looping under the incoming track's opening bars, retriggered on
    the INCOMING head grid so the borrowed groove locks to the new tempo.
    Incoming drums drop on the first sustained, audible drum phrase after at
    least four and at most eight carried bars; two full-mix bars later the
    clip hands off to the real track. blend_start lands on the END of the
    loop source bar, so the loop audibly continues the bar the listener
    just heard — the cut reads as a DJ move, not an edit."""
    import numpy as np
    import soundfile as sf

    started = time.monotonic()
    out_spec = req.get("out") or {}
    in_spec = req.get("in") or {}
    out_dir = req.get("out_dir")
    clip_name = req.get("clip_name") or "transition.wav"
    target_lufs = req.get("target_lufs")
    if not out_dir or not out_spec.get("stems_dir") or not in_spec.get("stems_dir"):
        return {"ok": False, "error": "missing out/in stems_dir or out_dir"}

    stem_names = ("drums", "bass", "other", "vocals")

    def load_window(stems_dir, window):
        stems = {}
        for name in stem_names:
            p = os.path.join(stems_dir, f"{window}-{name}.flac")
            if not os.path.exists(p):
                return None
            data, sr_f = sf.read(p, dtype="float32", always_2d=True)  # (N, ch)
            if sr_f != DEMUCS_SR or data.shape[0] == 0:
                return None
            stems[name] = data
        return stems

    tail = load_window(out_spec["stems_dir"], "tail")
    head = load_window(in_spec["stems_dir"], "head")
    if tail is None or head is None:
        return {"ok": False, "error": "stems-missing"}

    sr = DEMUCS_SR
    # Alignment comes from the meta sidecar written WITH the stems (decoded
    # duration + the exact tail offset) — never from out_spec's duration_s,
    # which is the library's tagged integer and can sit ~1s off the decoded
    # timeline the bar grid was measured on. Stems without the sidecar (an
    # older cache) are a clean miss; a re-analysis pass refreshes them.
    try:
        with open(os.path.join(out_spec["stems_dir"], "tail-meta.json")) as f:
            tail_meta = json.load(f)
        tail_start_s = float(tail_meta["tail_start_sec"])
        dur_s = float(tail_meta["duration_sec"])
    except Exception:
        return {"ok": False, "error": "stems-meta-missing"}
    if dur_s <= OUTRO_SECONDS + 1.0 or tail_start_s < 0.0:
        return {"ok": False, "error": "out-track-too-short"}

    def to_stereo(x, n):
        """First n samples as (n, 2) float32, zero-padded if short."""
        a = x[:n]
        if a.shape[1] == 1:
            a = np.repeat(a, 2, axis=1)
        a = a[:, :2]
        if a.shape[0] < n:
            a = np.vstack([a, np.zeros((n - a.shape[0], 2), np.float32)])
        return a

    # --- Outgoing side: the drum-loop source bar + the blend start --------
    outro = out_spec.get("outro") or {}
    out_bars = [b / 1000.0 for b in (outro.get("bars") or [])]
    wind_down_s = float(outro.get("start_ms") or (dur_s - 10.0) * 1000.0) / 1000.0
    usable = [
        (b1, b2)
        for b1, b2 in zip(out_bars, out_bars[1:])
        if b1 >= tail_start_s + 0.05 and b2 <= min(wind_down_s, dur_s) and 0.4 < (b2 - b1) < 4.0
    ]
    if not usable:
        return {"ok": False, "error": "no-usable-out-bar"}
    loop_b1, loop_b2 = usable[-1]  # last full-energy bar before the wind-down
    blend_start_s = loop_b2        # out cue_out lands on this bar boundary
    i1 = int((loop_b1 - tail_start_s) * sr)
    i2 = int((loop_b2 - tail_start_s) * sr)
    drum_loop = to_stereo(tail["drums"], tail["drums"].shape[0])[i1:i2]
    if drum_loop.shape[0] < sr // 8:
        return {"ok": False, "error": "loop-too-short"}

    # --- Incoming side: bar grid, carry region, hand-off point ------------
    CARRY_BARS = 4       # minimum bars of borrowed groove under the new intro
    MAX_CARRY_BARS = 8   # keep a late drum entrance from turning into a rhythm gap
    TAIL_FULL_BARS = 2   # full-mix bars after the drop before the decoder hand-off
    in_bars = [b / 1000.0 for b in (in_spec.get("bars") or []) if 0.0 <= b / 1000.0 <= ANALYZE_SECONDS - 1.0]
    max_drop_bar = min(MAX_CARRY_BARS, len(in_bars) - TAIL_FULL_BARS - 1)
    if max_drop_bar < CARRY_BARS:
        return {"ok": False, "error": "no-in-grid"}

    # The cached intro can have several bars before its drums become audible.
    # Dropping the carried groove at a fixed bar then creates a rhythm gap.
    # Wait for a downbeat whose first beat and following bar both carry
    # meaningful drum energy; otherwise this pair has no safe handoff here.
    drum_rms, downbeat_rms = [], []
    for k in range(max_drop_bar + 2):
        b1 = int(in_bars[k] * sr)
        b2 = min(int(in_bars[k + 1] * sr), head["drums"].shape[0])
        bar = head["drums"][b1:b2]
        drum_rms.append(float(np.sqrt(np.mean(np.square(bar)))) if bar.size else 0.0)
        first_beat = bar[:max(1, bar.shape[0] // 4)]
        downbeat_rms.append(float(np.sqrt(np.mean(np.square(first_beat)))) if first_beat.size else 0.0)
    audible_threshold = max(0.002, max(drum_rms, default=0.0) * 0.12)
    drop_bar = next((k for k in range(CARRY_BARS, max_drop_bar + 1)
        if downbeat_rms[k] >= audible_threshold and drum_rms[k + 1] >= audible_threshold), None)
    if drop_bar is None:
        return {"ok": False, "error": "no-sustained-incoming-drums"}
    CARRY_BARS = drop_bar
    carry_end_s = in_bars[CARRY_BARS]
    in_cue_s = in_bars[CARRY_BARS + TAIL_FULL_BARS]
    head_len_s = min(h.shape[0] for h in head.values()) / sr
    if in_cue_s > head_len_s - 0.25:
        return {"ok": False, "error": "cue-past-window"}

    n = int(in_cue_s * sr)
    if n <= sr:  # a sub-second clip means the grids are degenerate
        return {"ok": False, "error": "clip-too-short"}

    # --- Per-source gains (before summing, so the borrowed loop and the new
    # track each land at their own corrected level; the brick-wall limiter
    # upstream only ever sees sane material) --------------------------------
    #
    # `gain_db` is the station's OWN answer for that track — the same dB the
    # queue stamps as liq_amplify (controller music/loudness.ts), resolved
    # through the operator's loudness.source, boost cap and peak headroom cap.
    # Using it is what keeps a clip at the level of the tracks either side of
    # it (#1240). The lufs fallback below is the pre-#1240 maths, kept for an
    # older controller talking to this worker: it normalises from the leading
    # 40s window alone and ignores ReplayGain tags, so it drifts.
    def gain_for(spec):
        gd = spec.get("gain_db")
        if isinstance(gd, (int, float)):
            return float(10.0 ** (float(gd) / 20.0))
        lufs = spec.get("lufs")
        if target_lufs is None or not isinstance(lufs, (int, float)):
            return 1.0
        g = 10.0 ** ((float(target_lufs) - float(lufs)) / 20.0)
        return float(min(4.0, max(0.25, g)))  # ±12 dB sanity clamp

    g_in = gain_for(in_spec)
    g_out = gain_for(out_spec) * (10.0 ** (-3.0 / 20.0))  # loop sits under the new track

    # --- Mix ---------------------------------------------------------------
    # The incoming track's own content and the BORROWED loop are summed into
    # separate buffers so the peak guard below can duck the thing we added
    # rather than the thing the listener is about to hear at full level.
    mix_buf = np.zeros((n, 2), dtype=np.float32)
    for name in ("bass", "other", "vocals"):
        mix_buf += to_stereo(head[name], n) * g_in
    dstart = int(carry_end_s * sr)
    head_drums = to_stereo(head["drums"], n) * g_in
    mix_buf[dstart:] += head_drums[dstart:]  # incoming beat drops on the downbeat

    loop_buf = np.zeros((n, 2), dtype=np.float32)
    loop_len = drum_loop.shape[0]
    for k in range(CARRY_BARS):
        b1 = int(in_bars[k] * sr)
        b2 = min(int(in_bars[k + 1] * sr), n)
        m = b2 - b1
        if m <= 0:
            continue
        reps = int(np.ceil(m / loop_len))
        piece = np.tile(drum_loop, (reps, 1))[:m] * g_out  # wrap, never a gap
        if k == CARRY_BARS - 1:  # ride out over the last carry bar
            piece = piece * np.linspace(1.0, 0.0, m, dtype=np.float32)[:, None]
        loop_buf[b1:b2] += piece

    # Peak safety toward the bus limiter's comfort zone. The station caps every
    # track's boost at this same -1 dBFS headroom, so scaling the WHOLE clip to
    # fit — what this did before #1240 — silently undid the level match and
    # dropped the clip several dB under its neighbours. The loop is the element
    # we added on top, so the loop is what yields: bisect its gain until the sum
    # fits (exact, on the real sum — not a worst-case bound), floored at -12 dB
    # under its intended level. Only if the incoming content ALONE clips (it
    # shouldn't: its gain is headroom-capped upstream) does the whole clip get
    # scaled, and that is logged rather than silent.
    ceiling = 10.0 ** (-1.0 / 20.0)  # -1 dBFS, the headroom the station's own per-track gain cap leaves
    LOOP_DUCK_FLOOR = 0.25           # -12 dB: duck the groove harder than this and the beat carry is gone
    head_peak = float(np.max(np.abs(mix_buf)))
    limit = 1.0  # the whole-clip scale, for the verifier's limit_db only
    if head_peak > ceiling:
        log(f"render_transition: incoming stems peak {head_peak:.3f} over ceiling; scaling whole clip")
        scale = ceiling / head_peak
        mix_buf *= scale
        loop_buf *= scale
        limit *= scale

    def sum_peak(s):
        return float(np.max(np.abs(mix_buf + loop_buf * s)))

    duck = 1.0
    if sum_peak(1.0) > ceiling:
        if sum_peak(LOOP_DUCK_FLOOR) > ceiling:
            duck = LOOP_DUCK_FLOOR  # can't fit even ducked — the backstop below catches real clipping
        else:
            lo, hi = LOOP_DUCK_FLOOR, 1.0
            for _ in range(12):  # ~0.02% resolution; each step is one array pass
                midpoint = (lo + hi) / 2.0
                if sum_peak(midpoint) > ceiling:
                    hi = midpoint
                else:
                    lo = midpoint
            duck = lo
    mix_buf += loop_buf * duck

    # Backstop: whatever the duck settled on, never hand the encoder a sample
    # that clips in 16-bit. Between the ceiling and here is ~1 dB of real
    # headroom, so this engages only when the duck floor wasn't enough.
    final_peak = float(np.max(np.abs(mix_buf)))
    backstop = 1.0
    if final_peak > 0.995:
        mix_buf *= 0.995 / final_peak
        backstop = 0.995 / final_peak

    # 10ms edge declicks (the clip meets its neighbours through ~0.3s
    # crossfades, but a hard first/last sample still clicks through them).
    e = max(1, int(0.01 * sr))
    ramp = np.linspace(0.0, 1.0, e, dtype=np.float32)[:, None]
    mix_buf[:e] *= ramp
    mix_buf[-e:] *= ramp[::-1]

    make_shared_dir(out_dir)
    out_path = os.path.join(out_dir, os.path.basename(clip_name))
    with shared_output(out_path) as tmp:
        sf.write(tmp, mix_buf, sr, subtype="PCM_16", format="WAV")

    # Clip verifier, log only (#2636 step 1, #2640 step 5): measured on the
    # clip as written, after the write, so it cannot change a byte of it.
    # Every input is a fresh array built on the verifier's thread; mix_buf,
    # loop_buf and the stems are only read.
    def qa_inputs():
        level = limit * backstop  # the loop's own scale is in loop_buf already
        g_out_airs = gain_for(out_spec)  # the outgoing track as it airs, no -3 dB
        mono = lambda x: np.asarray(x, dtype=np.float32).mean(axis=1)  # noqa: E731
        in_placed = {name: mono(to_stereo(head[name], n)) * (g_in * level) for name in ("bass", "vocals")}
        in_drums_ref = mono(to_stereo(head["drums"], n)) * (g_in * level)
        in_drums_placed = in_drums_ref.copy()
        in_drums_placed[:dstart] = 0.0  # the incoming beat drops at carry_end
        in_placed["drums"] = in_drums_placed
        tail_mono = {name: mono(tail[name]) for name in stem_names}
        before = int(round(3.5 * sr))

        def summed(parts):  # stems of one window, trimmed to the shortest
            m = min(p.shape[0] for p in parts)
            return np.sum([p[:m] for p in parts], axis=0)
        return {
            "clip": mix_buf, "sr": sr,
            "out_placed": {"drums": mono(loop_buf) * (duck * backstop)},
            "in_placed": in_placed,
            "in_drums_ref": in_drums_ref,
            "in_bars_sec": in_bars,
            "beats_per_bar": in_spec.get("beats_per_bar"),
            "out_before": summed([tail_mono[name][max(0, i2 - before):i2] for name in stem_names]) * g_out_airs,
            "in_after": summed([mono(head[name][n:n + before]) for name in stem_names]) * g_in,
            "loop_duck": duck,
            "limit_scale": level,
            "out_tail_stems": tail_mono,
            "blend_start_sec": blend_start_s - tail_start_s,
        }
    qa = measure_rendered_clip("render_transition", qa_inputs, req.get("answer_within_ms"), started)
    return {
        **({"qa": qa} if qa is not None else {}),
        "ok": True,
        "path": out_path,
        "blend_start_sec": round(blend_start_s, 3),
        "in_cue_sec": round(in_cue_s, 3),
        "clip_sec": round(n / sr, 3),
        "outgoing_drums_fade_start_sec": round(in_bars[CARRY_BARS - 1], 3),
        "incoming_drums_at_sec": round(carry_end_s, 3),
        "outgoing_drum_loop_start_sec": round(loop_b1 - tail_start_s, 3),
        "outgoing_drum_loop_end_sec": round(loop_b2 - tail_start_s, 3),
        "gains_db": [
            round(float(20 * np.log10(g_out * duck)), 3),
            round(float(20 * np.log10(g_in)), 3),
        ],
    }


def fetch_audio(url, *, whole=False):
    """Download (capped) to a temp file. Returns (path, complete) — `complete`
    is False when the byte cap truncated the download, which vetoes outro
    analysis (the file's "tail" would be mid-song audio). A whole-track grid
    reads the complete raw response and checks its declared length."""
    suffix = ".audio"
    fd, path = tempfile.mkstemp(suffix=suffix, prefix="swanalyze_")
    try:
        with os.fdopen(fd, "wb") as out:
            req = urllib.request.Request(url, headers={"User-Agent": "subwave-analyzer/1"})
            with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT_S) as resp:
                read = 0
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    out.write(chunk)
                    read += len(chunk)
                    if not whole and read >= ANALYZE_MAX_BYTES:
                        break
                if whole:
                    expected = resp.headers.get("Content-Length")
                    if resp.status != 200 or read == 0 or (expected is not None and read != int(expected)):
                        raise ValueError("music source did not return a complete recording")
        return path, whole or read < ANALYZE_MAX_BYTES
    except BaseException:
        try:
            os.remove(path)
        except OSError:
            pass
        raise


def _is_native_flac(path):
    try:
        with open(path, "rb") as source:
            return source.read(4) == b"fLaC"
    except OSError:
        return False


def _has_readable_pcm(sf, path):
    """Validate actual bounded PCM from an ffmpeg-produced WAV."""
    try:
        with quiet_decoder_noise(), sf.SoundFile(path) as decoded:
            if (
                decoded.format not in ("WAV", "WAVEX")
                or decoded.subtype != "PCM_16"
                or decoded.samplerate <= 0
                or decoded.channels <= 0
            ):
                return False
            block = decoded.read(frames=4096, dtype="int16", always_2d=True)
            return (
                len(block.shape) == 2
                and block.shape[0] > 0
                and block.shape[1] == decoded.channels
            )
    except Exception:  # noqa: BLE001 — invalid recovery output is a normal fallback
        return False


def _usable_recovery_wav(sf, path):
    try:
        size = os.path.getsize(path)
        return 1024 < size <= PREDECODE_MAX_BYTES and _has_readable_pcm(sf, path)
    except OSError:
        return False


def ensure_fast_decode(path, complete=None):
    """Give libsndfile a file it can open, or fall back to the original path.

    librosa's fast path is soundfile/libsndfile; when that can't open the
    container (m4a/AAC always; MP3s with junk bytes before the first frame
    header — issue #1073) EVERY librosa.load in the request silently drops to
    the deprecated audioread fallback: a fresh full-file ffmpeg decode per
    load (duration probe + body + up to 3 CLAP windows + outro + vocal), a
    warning per call, and audioread is removed in librosa 1.0. Probe once; if
    libsndfile can't open the file, decode it ONCE to a temp WAV (native
    rate/channels — the stereo BS.1770 loudness sum needs the real channel
    layout) and run the whole request off that. A known-incomplete FLAC is also
    decoded once so its recoverable prefix does not depend on libsndfile
    reaching a byte-cut final frame. Returns (use_path, tmp_wav_or_None); the
    caller removes the tmp. Any failure — soundfile absent, no ffmpeg on PATH
    (bare local venv), decode error — returns the original path, i.e. exactly
    today's behaviour for inputs outside that narrow recovery case."""
    sf = None
    recovery_eligible = False
    try:
        import soundfile as sf

        # Quieted like every other decode: libmpg123 narrates its resync over
        # ID3 padding right here, on the probe of a file it goes on to open
        # perfectly well.
        with quiet_decoder_noise(), sf.SoundFile(path) as source:
            recovery_eligible = complete is False and source.format == "FLAC"
            if not recovery_eligible:
                return path, None
    except Exception:  # noqa: BLE001 — any open failure routes to the pre-decode
        recovery_eligible = complete is False and _is_native_flac(path)
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return path, None
    fd, wav = tempfile.mkstemp(suffix=".wav", prefix="swanalyze_dec_")
    os.close(fd)
    try:
        command = [ffmpeg, "-v", "error", "-y", "-i", path]
        command.extend([
            "-fs", str(PREDECODE_FFMPEG_MAX_BYTES),
        ])
        command.extend([
            "-map", "0:a:0", "-acodec", "pcm_s16le", "-f", "wav", wav,
        ])
        subprocess.run(
            command,
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=FFMPEG_DECODE_TIMEOUT_S,
        )
        wav_size = os.path.getsize(wav)
        if wav_size > PREDECODE_MAX_BYTES:
            log(
                "ffmpeg pre-decode exceeded its decoded-size limit "
                f"({wav_size} > {PREDECODE_MAX_BYTES}); falling back"
            )
        elif not recovery_eligible and wav_size >= PREDECODE_FFMPEG_MAX_BYTES:
            # A complete/unknown legacy input must never masquerade as a short
            # track merely because the temp WAV hit the disk guard. Preserve
            # the old per-load decoder, which can still seek its real windows.
            log("ffmpeg pre-decode reached its decoded-size limit; falling back")
        elif wav_size > 1024:
            if not recovery_eligible or (sf is not None and _usable_recovery_wav(sf, wav)):
                if recovery_eligible:
                    log("incomplete FLAC prefix pre-decoded once via ffmpeg")
                else:
                    log("libsndfile can't open this container; pre-decoded once via ffmpeg")
                return wav, wav
        log("ffmpeg pre-decode produced no audio; falling back to per-load decode")
    except subprocess.CalledProcessError as e:
        err = (e.stderr or b"").decode("utf-8", "replace").strip()[:200]
        if (
            recovery_eligible
            and e.returncode > 0
            and sf is not None
            and _usable_recovery_wav(sf, wav)
        ):
            log(f"incomplete FLAC prefix recovered despite ffmpeg error ({err or e})")
            return wav, wav
        log(f"ffmpeg pre-decode failed ({err or e}); falling back to per-load decode")
    except Exception as e:  # noqa: BLE001 — pre-decode is best-effort
        log(f"ffmpeg pre-decode failed ({e}); falling back to per-load decode")
    except BaseException:
        try:
            os.remove(wav)
        except OSError:
            pass
        raise
    try:
        os.remove(wav)
    except OSError:
        pass
    return path, None


# Stereo downmix of a multichannel decode, as the station airs it: Liquidsoap
# (its ffmpeg decoder's float rematrix) gives fronts 1, centre and surrounds
# 0.707, LFE nothing, unnormalised (a 5.1 test file: -15.5 LUFS through
# Liquidsoap 2.4.6 and through ffmpeg's float `-ac 2`). Rows follow the
# WAV/FLAC default channel order per count (what soundfile/librosa return):
#   3 FL FR FC | 4 FL FR BL BR | 5 FL FR FC BL BR | 6 FL FR FC LFE BL BR
#   7 FL FR FC LFE BC SL SR | 8 FL FR FC LFE BL BR SL SR
# A back centre goes to both sides at 0.5 (0.707 into each back, 0.707 down).
_K = 0.7071067811865476
_DOWNMIX = {
    3: ((1, 0, _K), (0, 1, _K)),
    4: ((1, 0, _K, 0), (0, 1, 0, _K)),
    5: ((1, 0, _K, _K, 0), (0, 1, _K, 0, _K)),
    6: ((1, 0, _K, 0, _K, 0), (0, 1, _K, 0, 0, _K)),
    7: ((1, 0, _K, 0, 0.5, _K, 0), (0, 1, _K, 0, 0.5, 0, _K)),
    8: ((1, 0, _K, 0, _K, 0, _K, 0), (0, 1, _K, 0, 0, _K, 0, _K)),
}


def stereo_downmix(y):
    """(2, n) for a (channels, n) decode of 3 to 8 channels, else `y` as is."""
    import numpy as np

    if getattr(y, "ndim", 1) < 2 or y.shape[0] not in _DOWNMIX:
        return y
    return np.asarray(_DOWNMIX[y.shape[0]], dtype=np.float64) @ np.asarray(y, dtype=np.float64)


def measure_loudness(y, sr):
    """Integrated loudness (LUFS, ITU-R BS.1770 / EBU R128) + true-ish peak in
    dBFS over the decoded window. Accepts mono (n,) or librosa's multichannel
    (channels, n) — pass the STEREO decode when available: BS.1770 sums the
    energy of both channels, so the old mono average under-read center-heavy
    mixes by up to ~3 dB and every gain computed from it aired that much hot
    (issue #998). Best-effort: pyloudnorm is an optional dep, so a missing
    import or any failure returns (None, None) and the caller simply omits the
    fields — every consumer treats NULL as "no loudness, behave as today"
    (same contract as the CLAP embedding). A decode of more than two channels
    is measured as its stereo downmix (stereo_downmix): what airs, and
    pyloudnorm refuses more than five channels ("Audio must have five channels
    or less"), which left every 5.1 track with no loudness at all."""
    import numpy as np

    y = stereo_downmix(y)
    try:
        import pyloudnorm as pyln
    except Exception as e:  # noqa: BLE001 — optional dependency
        log(f"pyloudnorm unavailable, skipping loudness: {e}")
        return None, None

    try:
        meter = pyln.Meter(sr)  # BS.1770 meter at the decode sample rate
        # pyloudnorm wants (samples,) or (samples, channels); librosa decodes
        # multichannel as (channels, samples).
        data = y.T if getattr(y, "ndim", 1) > 1 else y
        lufs = float(meter.integrated_loudness(data))
        peak = float(np.max(np.abs(y))) if np.size(y) else 0.0
        peak_db = 20.0 * float(np.log10(peak)) if peak > 0 else None
        # integrated_loudness returns -inf for digital silence; treat as no signal.
        if not np.isfinite(lufs):
            return None, peak_db
        return round(lufs, 2), (round(peak_db, 2) if peak_db is not None else None)
    except Exception as e:  # noqa: BLE001 — loudness is best-effort
        log(f"loudness measurement failed: {e}")
        return None, None


# Short-term loudness curve of the tail window (tail v3). On a FADE ending the
# silence trim cuts at the ABSOLUTE floor (SILENCE_DBFS), seconds after the
# music stopped being audible; the controller cuts such an ending where the
# curve last reaches a level RELATIVE to the track's own loudness instead
# (music/silence-trim.ts). EBU R128 short-term: K-weighted mean square over a
# 3 s window, channels summed (BS.1770 weights), -0.691 + 10*log10. One point
# every 0.5 s, stamped at the END of the window it measures, absolute ms.
LOUDNESS_CURVE_WINDOW_S = 3.0
LOUDNESS_CURVE_STEP_MS = 500
# Stored in tenths of a dB as ints (a tail of ~35 small ints per track, held
# parsed for the whole library in the controller). Silence has no finite
# loudness; it is stored at this floor (-100 LUFS), far under any audible end.
LOUDNESS_CURVE_FLOOR_TENTHS = -1000


def tail_loudness_curve_capable():
    """Whether this worker can attach the tail's loudness curve (tail v3):
    pyloudnorm present, and its meter exposing the K-weighting stages
    loudness_curve() applies (a private attribute, so probed, never assumed).
    The controller re-plans a placed tail stored without a curve only on
    `True`, so an analyzer that cannot add one never re-reads it for nothing."""
    try:
        import pyloudnorm as pyln

        stages = getattr(pyln.Meter(44100), "_filters", None)
        return bool(stages) and all(hasattr(s, "apply_filter") for s in stages.values())
    except Exception:  # noqa: BLE001 — absent or changed: not capable
        return False


def loudness_curve(y, sr, offset):
    """{startMs, stepMs, lufs: [int tenths]} for a decoded window `y` (mono (n,)
    or librosa's (channels, n)) starting at `offset` seconds into the file, or
    None when pyloudnorm is unavailable or the meter fails (the caller then
    omits it). A window shorter than 3 s gives an empty `lufs`."""
    import numpy as np

    try:
        import pyloudnorm as pyln
    except Exception as e:  # noqa: BLE001 — optional dependency
        log(f"pyloudnorm unavailable, skipping the tail loudness curve: {e}")
        return None
    try:
        data = np.asarray(y, dtype=np.float64)
        data = data.T.copy() if data.ndim > 1 else data.reshape(-1, 1).copy()
        n, channels = data.shape
        # The meter's own K-weighting stages (high shelf + high pass at `sr`),
        # the same filters integrated_loudness() applies.
        meter = pyln.Meter(sr)
        for stage in meter._filters.values():
            for ch in range(channels):
                data[:, ch] = stage.apply_filter(data[:, ch])
        gains = [1.0, 1.0, 1.0, 1.41, 1.41]
        win = int(round(LOUDNESS_CURVE_WINDOW_S * sr))
        energy = np.zeros(n + 1, dtype=np.float64)
        for ch in range(channels):
            g = gains[ch] if ch < len(gains) else 1.0
            energy[1:] += g * np.cumsum(data[:, ch] ** 2)
        start_ms = int(round(offset * 1000.0 + LOUDNESS_CURVE_WINDOW_S * 1000.0))
        lufs = []
        i = 0
        while True:
            end = int(round((LOUDNESS_CURVE_WINDOW_S + i * LOUDNESS_CURVE_STEP_MS / 1000.0) * sr))
            if end > n or end < win:
                break
            z = (energy[end] - energy[end - win]) / win
            if z > 0 and np.isfinite(z):
                v = int(round((-0.691 + 10.0 * float(np.log10(z))) * 10.0))
                lufs.append(max(LOUDNESS_CURVE_FLOOR_TENTHS, v))
            else:
                lufs.append(LOUDNESS_CURVE_FLOOR_TENTHS)
            i += 1
        return {"startMs": start_ms, "stepMs": LOUDNESS_CURVE_STEP_MS, "lufs": lufs}
    except Exception as e:  # noqa: BLE001 — the curve is best-effort
        log(f"tail loudness curve failed: {e}")
        return None


def _path_loader(librosa, path):
    """`load(sr=, mono=, offset=, duration=)` over a local file — the shape the
    Demucs helpers take, so a non-file source can feed them later."""
    def load(sr, mono, offset=0.0, duration=None):
        kw = {"sr": sr, "mono": mono}
        if offset:
            kw["offset"] = offset
        if duration is not None:
            kw["duration"] = duration
        return load_audio(librosa, path, **kw)
    return load


def demucs_head(detector, load, librosa, stems_dir=None, stems_require_marker=False, *, cache_errors=None,
                stamp=None, device=None):
    """Demucs over the head window: vocal ranges (+ head stems when
    `stems_dir`). Returns (vocal_ranges | None, stems_cached | None).
    Best-effort exactly like the code it was lifted from: a failure logs and
    leaves vocal_ranges None; a stem write failure reports stems_cached False.
    With `stems_require_marker` the marker is re-checked right before the
    write (the share can drop out during a long separation): no marker, no
    write and stems_cached stays None, so the track is not stamped.
    Facet callers may collect cache_errors without losing successful vocals
    or changing the flat caller's best-effort return values.
    `stamp` (source_stamp) is the recording's provenance: a tail cut from
    another recording is dropped before the head is written, and head-meta.json
    goes in after the stems. A failed write drops the head window, so no mix of
    two writes is left behind."""
    import numpy as np

    vocal_ranges = None
    stems_cached = None
    try:
        ys, _srs = load(sr=DEMUCS_SR, mono=False, duration=ANALYZE_SECONDS)
        if ys is not None and np.size(ys) > 0:
            head_stems = detector.separate(ys, device=device) if device else detector.separate(ys)
            vocal_ranges = detector.detect(
                ys, DEMUCS_SR, librosa, mix_floor=HEAD_VOCAL_MIX_FLOOR, stems=head_stems
            )
            stems_dir = stems_dir_to_write(stems_dir, stems_require_marker)
            if stems_dir:
                stamp = stamp or source_stamp(None, None, None)
                try:
                    begin_window(stems_dir, "head", stamp)
                    write_stems(head_stems, "head", stems_dir)
                    if stems_dir_to_write(stems_dir, stems_require_marker):
                        write_head_meta(stems_dir, stamp)
                    stems_cached = True
                except Exception as e:  # noqa: BLE001 — cache is best-effort
                    log(f"stem cache write (head) failed: {e}")
                    drop_window(stems_dir, "head")
                    stems_cached = False
                    if cache_errors is not None:
                        cache_errors.append(e)
    except Exception as e:  # noqa: BLE001 — vocal activity is best-effort
        log(f"vocal activity failed: {e}")
        vocal_ranges = None
    return vocal_ranges, stems_cached


def demucs_tail(detector, load, librosa, duration_s, outro, stems_dir=None, stems_require_marker=False, *, cache_errors=None,
                window=None, file_size=None, report=None, device=None):
    """Demucs over the outro window: writes ABSOLUTE `outro["vocalRanges"]`
    ([] = analysed instrumental tail) and the tail stems + tail-meta when
    `stems_dir`. Only call with an outro computed from a proven tail.
    TAIL_VOCAL_MIN_LOUD (see its definition) guards against separation bleed
    on a fading outro. Returns True when the tail vocals were measured.
    With `stems_require_marker` the marker is re-checked before the tail stems
    and again before the tail meta, as in demucs_head. cache_errors collects
    publication failures separately from the successful vocal measurement.
    `window` = (offset_s, length_s) of a tail placed from the edges; absent,
    the window is the file's last OUTRO_SECONDS. `duration_s` is the decoded
    file length either way (the tail meta records it).
    Provenance (#2238, see source_stamp): the old tail-meta.json goes before
    the new tail stems, a head cut from another recording is dropped, and the
    new meta (with `file_size`, when the source is proven whole) goes in last.
    A failed write drops the tail window. With `stems_dir`, `report` (a dict)
    gets "tail_stems_landed": whether the tail stems and their meta landed."""
    import numpy as np

    if report is not None and stems_dir:
        report["tail_stems_landed"] = False
    try:
        tail_offset, tail_len = window if window else (max(0.0, duration_s - OUTRO_SECONDS), OUTRO_SECONDS)
        y_tail, _srt = load(sr=DEMUCS_SR, mono=False, offset=tail_offset, duration=tail_len)
        if y_tail is None or np.size(y_tail) == 0:
            return False
        tail_stems = detector.separate(y_tail, device=device) if device else detector.separate(y_tail)
        tail_vocals = detector.detect(
            y_tail, DEMUCS_SR, librosa, mix_floor=TAIL_VOCAL_MIX_FLOOR,
            min_loud=TAIL_VOCAL_MIN_LOUD, stems=tail_stems
        )
        stems_dir = stems_dir_to_write(stems_dir, stems_require_marker)
        if stems_dir:
            target = stems_dir
            try:
                begin_window(target, "tail", {"file_size": file_size, "duration_sec": duration_s})
                write_stems(tail_stems, "tail", target)
                if stems_dir_to_write(target, stems_require_marker):
                    write_tail_meta(target, tail_offset, duration_s, file_size=file_size)
                    if report is not None:
                        report["tail_stems_landed"] = True
            except Exception as e:  # noqa: BLE001 — cache is best-effort
                log(f"stem cache write (tail) failed: {e}")
                drop_window(target, "tail")
                if cache_errors is not None:
                    cache_errors.append(e)
        shift_ms = tail_offset * 1000.0
        outro["vocalRanges"] = [
            {
                "startMs": int(round(r["startMs"] + shift_ms)),
                "endMs": int(round(r["endMs"] + shift_ms)),
            }
            for r in tail_vocals
        ]
        return True
    except Exception as e:  # noqa: BLE001 — tail vocals are best-effort
        log(f"tail vocal activity failed: {e}")
        return False


def facet_head(y, sr, librosa):
    """Facet `head`: musical features of the leading window (mono downmix of
    the first ANALYZE_SECONDS). Pure — samples in, result fields out:
      bpm, key, intro_ms, confidence (always present, may be None)
      lead_silence_ms, sections, pace_curve, beats, bars, key_ranges
        (omitted when not measured)
    intro_ms is the energy heuristic; analyze() prefers the first vocal range
    when vocal activity was measured."""
    import numpy as np

    bpm = None
    beat_frames = []
    try:
        tempo, tracked_frames = librosa.beat.beat_track(y=y, sr=sr)
        bpm = float(np.atleast_1d(tempo)[0])
        beat_frames = tracked_frames
    except Exception as e:  # noqa: BLE001 — tempo/grid are garnish, never a gate
        log(f"main beat tracking failed: {e}")

    # Per-beat and per-bar timestamps (ms). measure_bar_grid decides where they come
    # from: by default librosa's beats above and every 4th one as a bar (a 4/4
    # guess with arbitrary phase: librosa finds no downbeat), or Beat This's
    # real downbeats with ANALYZE_DOWNBEATS=beat-this. Best-effort: an
    # empty/odd grid simply yields fewer/no bars.
    beats_ms = []
    bars_ms = []
    provenance = None
    try:
        beats_ms, bars_ms, provenance = measure_bar_grid(y, sr, librosa, beat_frames)
    except Exception as e:  # noqa: BLE001 — beat grid is best-effort
        log(f"beat grid failed: {e}")
        beats_ms = []
        bars_ms = []

    chroma = librosa.feature.chroma_cqt(y=y, sr=sr)
    chroma_mean = [float(x) for x in np.mean(chroma, axis=1)]
    key, key_sep = estimate_key(chroma_mean)

    # Per-region key (tonic + mode) over time — reuses the chroma above.
    key_ranges = estimate_key_ranges(chroma, sr, librosa)

    intro_ms = estimate_intro_ms(y, sr, librosa)

    # Leading dead air, off the SAME decoded head window (free). Absolute
    # floor, NOT intro_ms's relative one — see SILENCE_DBFS. None when the
    # whole window reads silent: the gap outlasts ANALYZE_SECONDS and we
    # cannot see where it ends, so the controller trims nothing.
    lead_silence_ms, _tail_head, _tail_start_head = silence_edges_ms(y, sr)

    # Structural sections over the decoded window (intro/leading sections are
    # the reliable part — the outro of a long track is beyond ANALYZE_SECONDS).
    # Reuses the chroma already computed for key estimation.
    sections = estimate_sections(y, sr, librosa, chroma=chroma)

    # Perceptual energy/momentum curve (decoupled from BPM).
    pace = estimate_pace(y, sr, librosa)

    # Overall confidence: dominated by how cleanly the key resolved, nudged by
    # whether we got a plausible tempo. Kept conservative on purpose.
    confidence = round(
        0.5 * key_sep + (0.5 if bpm is not None and 40 <= bpm <= 220 else 0.0),
        3,
    )

    out = {
        "bpm": round(bpm, 1) if bpm is not None else None,
        "key": key,
        "intro_ms": int(intro_ms) if intro_ms is not None else None,
        "confidence": confidence,
    }
    if lead_silence_ms is not None:
        out["lead_silence_ms"] = int(round(lead_silence_ms))
    if sections:
        out["sections"] = sections
    if pace:
        out["pace_curve"] = pace
    if beats_ms:
        out["beats"] = beats_ms
    if bars_ms:
        out["bars"] = bars_ms
    if key_ranges:
        out["key_ranges"] = key_ranges
    if provenance is not None:
        out["grid_provenance"] = provenance
    return out


def facet_loudness(y_src, sr):
    """Facet `loudness`: perceptual loudness (LUFS) and true-ish peak of a
    channel-preserving decode — feeds per-track gain normalisation on the
    playback side. Measured off real channels, not the mono downmix (issue
    #998). Fields are omitted when not measured (pyloudnorm absent or the
    meter failed), so a worker without pyloudnorm is byte-for-byte today."""
    loudness_lufs, peak_db = measure_loudness(y_src, sr)
    out = {}
    if loudness_lufs is not None:
        out["loudness_lufs"] = loudness_lufs
    if peak_db is not None:
        out["peak_db"] = peak_db
    return out


# --- Whole-file facets: `loudness` v2 and `edges` ----------------------------
# facet_loudness above measures the decoded analysis WINDOW: the first
# ANALYZE_SECONDS, resampled to ANALYZE_SR. That is the right input for bpm and
# key and the wrong one for a playback gain: a quiet opening reads the whole
# track as quiet, and the peak that caps the boost never sees the louder
# passages after it, nor the inter-sample peaks the resample filters away. The
# silence edges have the same blind spot: the head window cannot see past
# ANALYZE_SECONDS and the tail window past ANALYZE_OUTRO_SECONDS, and the only
# duration the controller has is the container tag.
#
# Both facets therefore read the WHOLE file at its native rate, in ONE ffmpeg
# run whose memory does not grow with the file's length, apart from the
# loudness curve's frames at two bytes per 100 ms (FrameLog; the log itself is
# parsed a line at a time and dropped) and the fine levels at one byte per
# 25 ms (FineLevels): the ebur128 filter prints integrated loudness, LRA,
# sample and true peak (4x oversampled) on stderr, and the same decoded audio
# leaves on stdout as float PCM, which EdgeScanner reads for the edges and the
# exact decoded length, and FineLevels for the loudness answer's 25 ms level
# series. A request for both pays one decode. CPU only, about
# 2-3 s for a typical track on one thread, linear in duration; the real cost
# is reading the whole file (a FLAC is often 20-40 MB).

# Version stamp the controller stores with whole-file loudness figures; a
# window measurement carries none. Kept equal to the controller's
# FACET_VERSIONS.loudness (library-db/facets.ts), the current version: bump
# both together. Never its MIN_WHOLE_FILE_LOUDNESS_VERSION, the threshold
# that says which stored versions are whole-file at all.
WHOLE_FILE_LOUDNESS_VERSION = 3
WHOLE_FILE_FACETS = ("loudness", "edges")
# What the one-shot --whole-file lane answers: the whole-file facets and the
# per-bar structure (its own decode; numpy/scipy, no librosa, no model).
WHOLE_FILE_LANE_FACETS = WHOLE_FILE_FACETS + ("structure",)
# Below the BS.1770 absolute gate nothing counts: ffmpeg prints -70 LUFS for
# digital silence. Treated as "no loudness", like measure_loudness's -inf.
_WHOLE_LOUDNESS_FLOOR_LUFS = -69.9
# Wall-clock bound for one whole-file run, seconds. 30-7200, warn-and-fall-back
# like the sidecar (docker/analyzer/server.py), which passes its own reading
# down; the controller's ANALYZE_WHOLE_FILE_TIMEOUT_MS waits 60 s past it.
WHOLE_FILE_TIMEOUT_S = _env_float("ANALYZE_WHOLE_FILE_TIMEOUT_S", 900.0, minimum=30.0, maximum=7200.0)
# PCM read size off ffmpeg's stdout (bytes): ~1.5 s of 44.1 kHz stereo float.
_WHOLE_FILE_CHUNK = 1 << 19


def parse_ebur128_summary(text):
    """Integrated loudness, LRA, sample peak and true peak out of ffmpeg's
    ebur128 summary (the block printed at the end of the run). A field is None
    when absent or -inf. Pure, so it is tested without ffmpeg."""
    # Only the final block counts: per-frame lines are kept out of the log
    # (framelog=verbose), but one must never be read as the result.
    summary = text[text.rfind("Summary:"):] if "Summary:" in text else text

    def grab(pattern):
        m = re.search(pattern, summary)
        if not m or m.group(1) in ("-inf", "inf", "nan"):
            return None
        try:
            return float(m.group(1))
        except ValueError:
            return None

    num = r"(-?inf|nan|-?[\d.]+)"
    lufs = grab(r"Integrated loudness:\s*\n\s*I:\s*" + num + r"\s*LUFS")
    lra = grab(r"Loudness range:\s*\n\s*LRA:\s*" + num + r"\s*LU")
    sample_peak = grab(r"Sample peak:\s*\n\s*Peak:\s*" + num + r"\s*dBFS")
    true_peak = grab(r"True peak:\s*\n\s*Peak:\s*" + num + r"\s*dBFS")
    if lufs is not None and lufs <= _WHOLE_LOUDNESS_FLOOR_LUFS:
        lufs = None
    return {"loudness_lufs": lufs, "lra_lu": lra, "sample_peak_db": sample_peak, "true_peak_db": true_peak}


# The loudness curve (loudness v2, `loudness_curve`): the ebur128 filter of the
# same decode prints a short-term loudness S every 100 ms (EBU R128: K-weighted,
# 3 s window, stamped at the END of the window) at the verbose log level; the
# summary above is all the facet kept until now. Stored raw, so every level
# feature (fade or cold ending, outro start, an energy envelope) becomes a
# controller computation on the stored curve, with no re-decode:
#   whole  the whole track, one point a second (coarse shape);
#   head   from 3 s (the first full window) to 30 s after the music starts;
#   tail   from 30 s before the music stops to 5 s after it, both every 0.5 s.
# "Starts"/"stops" = the first/last point above the BS.1770 absolute gate
# (-70 LUFS), so a long silent tail (a hidden track) does not leave the fine
# window on silence. Points are tenths of a dB as ints, silence (S below the
# floor, -inf, nan, or the filter's -120.7 before its window fills) at the floor.
# The whole-file pass measures at most at this rate (measure_whole_file).
MEASURE_MAX_RATE = 48000
_PROBE_TIMEOUT_S = 30


# What an ffprobe of the header says about the first audio stream. Each field
# is None when unknown.
AudioProbe = collections.namedtuple("AudioProbe", "rate channels duration_ms")
_NO_PROBE = AudioProbe(None, None, None)
# ffprobe's warning when it has no length in the header and guesses one from
# the bitrate (a VBR MP3 without a Xing frame): too loose to judge a decode by.
_ESTIMATED_DURATION = "Estimating duration from bitrate"


def parse_probe(stdout, stderr=""):
    """AudioProbe out of `ffprobe -of json` output. The duration is the
    stream's, else the container's, and None when ffprobe only estimated it.
    Pure."""
    try:
        info = json.loads(stdout or "{}")
    except ValueError:
        return _NO_PROBE
    streams = info.get("streams") if isinstance(info, dict) else None
    stream = streams[0] if isinstance(streams, list) and streams and isinstance(streams[0], dict) else {}
    container = info.get("format") if isinstance(info, dict) and isinstance(info.get("format"), dict) else {}

    def whole(v):
        try:
            return int(v)
        except (TypeError, ValueError):
            return None

    def millis(v):
        try:
            f = float(v)
        except (TypeError, ValueError):
            return None
        return int(round(f * 1000.0)) if math.isfinite(f) and f > 0 else None

    duration_ms = None
    if _ESTIMATED_DURATION not in (stderr or ""):
        duration_ms = millis(stream.get("duration"))
        if duration_ms is None:
            duration_ms = millis(container.get("duration"))
    return AudioProbe(whole(stream.get("sample_rate")), whole(stream.get("channels")), duration_ms)


def probe_audio_format(src, limit=None):
    """AudioProbe of the first audio stream (ffprobe, the header only). Every
    field is None on any failure, and the caller then measures the file as it
    is, as it did before. Never logs ffprobe's output (a URL carries
    credentials)."""
    if not shutil.which("ffprobe"):
        return _NO_PROBE
    try:
        r = subprocess.run(
            ["ffprobe", "-v", "warning", "-select_streams", "a:0",
             "-show_entries", "stream=sample_rate,channels,duration:format=duration", "-of", "json", src],
            stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace",
            timeout=min(_PROBE_TIMEOUT_S, limit or _PROBE_TIMEOUT_S))
    except (OSError, subprocess.SubprocessError):
        return _NO_PROBE
    if r.returncode != 0:
        return _NO_PROBE
    return parse_probe(r.stdout, r.stderr)


# On a read of unknown length (measure_whole_file), a decode that ends this
# far short of the length in the header was cut off: encoder delay, padding
# and edit lists account for tens of milliseconds, never seconds.
_SHORTFALL_MIN_MS = 5000
_SHORTFALL_SHARE = 0.02


def decoded_short_of(probed_ms, decoded_ms):
    """True when a decode of `decoded_ms` fell well short of the header's
    `probed_ms`. Unknown either way is not short. Pure."""
    if not probed_ms or decoded_ms is None:
        return False
    return probed_ms - decoded_ms > max(_SHORTFALL_MIN_MS, _SHORTFALL_SHARE * probed_ms)


WHOLE_CURVE_STEP_MS = 1000
END_CURVE_STEP_MS = 500
END_CURVE_SPAN_MS = 30_000
END_CURVE_PAST_END_MS = 5_000
CURVE_WINDOW_MS = 3000
CURVE_FLOOR_TENTHS = -1000
_CURVE_GATE_TENTHS = -700
_EBUR128_FRAME_RE = re.compile(r"\bt:\s*([0-9.]+)\s+TARGET:.*?\bS:\s*(-?inf|nan|-?[0-9.]+)")


def parse_ebur128_frame(line):
    """(index, tenths) of one per-frame line's short-term loudness, index = t
    in 100 ms steps (ffmpeg stamps t just under each tenth); None for any
    other line. Pure."""
    m = _EBUR128_FRAME_RE.search(line or "")
    if not m:
        return None
    try:
        idx = int(round(float(m.group(1)) * 10.0))
        raw = m.group(2)
        v = None if raw in ("-inf", "inf", "nan") else float(raw)
    except ValueError:
        return None
    return idx, CURVE_FLOOR_TENTHS if v is None else max(CURVE_FLOOR_TENTHS, int(round(v * 10.0)))


class FrameLog:
    """The per-frame short-term loudness of one run, two bytes a frame (a
    6 h set is ~430 KB, where a dict of Python ints ran to tens of MB). Reads
    like the {index: tenths} dict loudness_curve_from_frames takes. Frames
    past _MAX_INDEX (48 h) are dropped, so a corrupt timestamp cannot make it
    allocate without bound."""

    _MISSING = -32768
    _MAX_INDEX = 48 * 3600 * 10

    def __init__(self):
        self._v = array.array("h")
        self._count = 0

    def __setitem__(self, idx, tenths):
        if idx < 0 or idx > self._MAX_INDEX:
            return
        if idx >= len(self._v):
            self._v.extend([self._MISSING] * (idx + 1 - len(self._v)))
        if self._v[idx] == self._MISSING:
            self._count += 1
        self._v[idx] = max(-32767, min(32767, tenths))

    def __contains__(self, idx):
        return 0 <= idx < len(self._v) and self._v[idx] != self._MISSING

    def __getitem__(self, idx):
        if idx not in self:
            raise KeyError(idx)
        return self._v[idx]

    def __iter__(self):
        return (i for i, v in enumerate(self._v) if v != self._MISSING)

    def __len__(self):
        return self._count


def loudness_curve_from_frames(frames):
    """{whole, head, tail}: each {startMs, stepMs, lufs: [int tenths]} (head
    and tail absent when nothing rises above the gate), or None without a full
    window. Pure: the whole-file answer's `loudness_curve`."""
    first_idx = CURVE_WINDOW_MS // 100
    if not frames:
        # No per-frame line at all: the log level or the build did not print
        # them. None: the answer says so (`loudness_curve_unavailable`).
        return None
    last = max(frames)
    if last < first_idx:
        # Shorter than one full window: measured, and nothing to plot.
        return {"whole": {"startMs": CURVE_WINDOW_MS, "stepMs": WHOLE_CURVE_STEP_MS, "lufs": []}}

    def at(i):
        if i in frames:
            return frames[i]
        for j in (i - 1, i + 1):  # a frame stamped a hair off its tenth
            if j in frames:
                return frames[j]
        return CURVE_FLOOR_TENTHS

    def series(start_idx, end_idx, step_ms):
        step = step_ms // 100
        start_idx = -(-start_idx // step) * step  # onto the step grid
        start_idx = max(start_idx, -(-first_idx // step) * step)
        pts = [at(i) for i in range(start_idx, end_idx + 1, step)]
        return {"startMs": start_idx * 100, "stepMs": step_ms, "lufs": pts}

    curve = {"whole": series(first_idx, last, WHOLE_CURVE_STEP_MS)}
    loud = [i for i in range(first_idx, last + 1) if at(i) > _CURVE_GATE_TENTHS]
    if loud:
        span, past = END_CURVE_SPAN_MS // 100, END_CURVE_PAST_END_MS // 100
        curve["head"] = series(first_idx, min(last, loud[0] + span), END_CURVE_STEP_MS)
        curve["tail"] = series(max(first_idx, loud[-1] - span), min(last, loud[-1] + past), END_CURVE_STEP_MS)
    return curve


def parse_output_rate(text):
    """Sample rate of the PCM ffmpeg writes (the OUTPUT stream's: the file's
    own rate, or MEASURE_MAX_RATE above it). None when not printed."""
    out = text[text.find("Output #0"):] if "Output #0" in text else ""
    m = re.search(r"Audio: pcm_f32le[^\n]*?,\s*(\d+) Hz", out)
    return int(m.group(1)) if m else None


# ffmpeg ends every failure with the same generic line ("Conversion failed!"),
# the cause is earlier. The first line naming an error is the useful one; the
# last line stays as the fallback.
_FFMPEG_ERROR_HINTS = ("error", "invalid", "unable", "no such", "not found", "failed", "refused", "denied", "server returned")

# A stream URL carries the music server's credentials in its query string
# (Subsonic u/t/s: a token+salt pair is replayable until the password
# changes), or in its userinfo (user:pass@). ffmpeg echoes its input URL in
# errors, and these messages reach run logs and the admin UI, so every URL is
# cut to scheme + host first. The one redaction rule: the sidecar quotes only
# what the worker has already passed through it (RedactingStream).
_URL_RE = re.compile(r"(https?://)(?:[^@/\s?#]*@)?([^/\s?#]+)[^\s]*", re.IGNORECASE)


def redact_urls(text):
    return _URL_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}/…", text or "")


class RedactingStream:
    """A text stream whose every line leaves through redact_urls. The
    one-shot lane's stderr: the sidecar quotes its tail when the worker gives
    no answer, so a traceback that names a stream URL must not carry its
    credentials. Line-buffered, so a URL split across writes is still cut."""

    def __init__(self, stream):
        self._stream = stream
        self._pending = ""

    def write(self, text):
        self._pending += text
        *lines, self._pending = self._pending.split("\n")
        for line in lines:
            self._stream.write(redact_urls(line) + "\n")
        return len(text)

    def flush(self):
        if self._pending:
            self._stream.write(redact_urls(self._pending))
            self._pending = ""
        self._stream.flush()

    def __getattr__(self, name):
        return getattr(self._stream, name)


def ffmpeg_failure_reason(stderr):
    lines = [l.strip() for l in redact_urls(stderr or "").splitlines() if l.strip()]
    if not lines:
        return "no output"
    generic = {"conversion failed!"}
    for l in lines:
        low = l.lower()
        if low not in generic and any(h in low for h in _FFMPEG_ERROR_HINTS):
            return l[:300] if l == lines[-1] else f"{l[:300]} (… {lines[-1][:120]})"
    return lines[-1][:300]


class FfmpegLog:
    """ffmpeg's stderr for one whole-file run, fed a line at a time on the
    drain thread. At the verbose level ebur128 logs ~2 KB a second of audio, so
    the log itself is never kept: only what the pass reads from it. The frames
    (FrameLog), the summary block, the output header and its PCM stream line
    (the rate; a long tag such as lyrics can put many metadata lines between
    them), the first line saying the input ended early (`input_error`), and
    what ffmpeg_failure_reason needs: the first line naming an error, and a
    short tail."""

    _TAIL_LINES = 40
    _SUMMARY_LINES = 40
    _PCM_STREAM_RE = re.compile(r"Audio: pcm_f32le\b")
    # ffmpeg's own messages start with `[component @ 0x…] ` (two of them when
    # the component has a parent). Everything else is the header dump, whose
    # Metadata blocks print the file's tags verbatim, so the read and the
    # summary are judged only on these.
    _COMPONENT_RE = re.compile(r"(?:\[[^\[\]]+ @ 0x[0-9a-fA-F]+\] )+")
    # The summary block: ebur128's own line, never a tag that says "Summary:".
    # The figures follow it unprefixed, printed with it in one message.
    _SUMMARY_RE = re.compile(r"\[Parsed_ebur128_\d+ @ 0x[0-9a-fA-F]+\] Summary:")
    # A read that ended before the input did. ffmpeg logs it and still exits
    # 0 with what it decoded (no -xerror), so the exit code alone would store
    # a cut-off stream as a whole-file measurement.
    _PREMATURE_RE = re.compile(r"stream ends prematurely at \d+, should be (\d+)", re.IGNORECASE)
    _INPUT_ERRORS = ("input/output error", "connection reset by peer", "connection timed out")
    # ...except a server that sent no Content-Length: ffmpeg expects 2^64 - 1
    # bytes, so even a COMPLETE read ends with "Stream ends prematurely ...,
    # should be 18446744073709551615" and the "Input/output error" that
    # follows it. Those say nothing; decoded_short_of judges that read
    # (`length_unknown`).
    _UNKNOWN_LENGTH = str(2 ** 64 - 1)

    def __init__(self, src=None):
        self.frames = FrameLog()
        self.input_error = None
        self.length_unknown = False
        # ffmpeg 5.1 reports a read error on the input as `<input>: <error>`
        # (6.1 on, prefixed like any other message).
        self._input_prefix = f"{src}: " if src else None
        self._summary = []
        self._output = []
        self._in_output = False
        # Set once the output's PCM stream line (its sample rate) is in.
        self.output_known = threading.Event()
        self._first_hint = None
        self._tail = collections.deque(maxlen=self._TAIL_LINES)

    def _message(self, line):
        """The text of one of ffmpeg's own messages, past its prefix; None for
        the header dump (a tag's text included)."""
        m = self._COMPONENT_RE.match(line)
        if m:
            return line[m.end():]
        if self._input_prefix and line.startswith(self._input_prefix):
            return line[len(self._input_prefix):]
        return None

    def feed(self, line):
        line = line.rstrip("\r\n")
        frame = parse_ebur128_frame(line)
        if frame is not None:
            self.frames[frame[0]] = frame[1]
            return
        message = self._message(line)
        if message is not None:
            low = message.lower()
            premature = self._PREMATURE_RE.search(message)
            if premature and premature.group(1) == self._UNKNOWN_LENGTH:
                self.length_unknown = True
            elif self.input_error is None and (premature or (
                    any(h in low for h in self._INPUT_ERRORS) and
                    not (self.length_unknown and "input/output error" in low))):
                self.input_error = redact_urls(line.strip())[:300]
        if self._SUMMARY_RE.match(line):
            self._summary = [line]
        elif self._summary and len(self._summary) < self._SUMMARY_LINES:
            self._summary.append(line)
        if not self._output and "Output #0" in line:
            self._output.append(line)
            self._in_output = True
        elif self._in_output and self._PCM_STREAM_RE.search(line):
            self._output.append(line)
            self._in_output = False
            self.output_known.set()
        low = line.strip().lower()
        if self._first_hint is None and low and low != "conversion failed!" and \
                any(h in low for h in _FFMPEG_ERROR_HINTS):
            self._first_hint = line
        if low:
            self._tail.append(line)

    def summary_text(self):
        return "\n".join(self._summary)

    def output_text(self):
        return "\n".join(self._output)

    def failure_text(self):
        """Enough of the log for ffmpeg_failure_reason: the first line naming
        an error (if it has left the tail), then the tail."""
        head = [self._first_hint] if self._first_hint is not None and self._first_hint not in self._tail else []
        return "\n".join(head + list(self._tail))


class EdgeScanner:
    """Streaming silence edges over interleaved float PCM: the first and last
    sample frame whose peak (over its channels) reaches the ABSOLUTE
    SILENCE_DBFS floor — the same floor silence_edges_ms uses, never a level
    relative to the track — and the number of frames decoded. Constant memory,
    and the answer does not depend on how the stream is chunked."""

    def __init__(self, channels=2, floor_dbfs=None):
        self.channels = int(channels)
        self.thr = 10.0 ** ((SILENCE_DBFS if floor_dbfs is None else floor_dbfs) / 20.0)
        self.frames = 0
        self.first = None
        self.last = None
        self._carry = None

    def feed(self, buf):
        import numpy as np

        buf = np.asarray(buf, dtype=np.float32).reshape(-1)
        if self._carry is not None and self._carry.size:
            buf = np.concatenate([self._carry, buf])
        whole = (buf.size // self.channels) * self.channels
        self._carry = buf[whole:].copy()
        if whole == 0:
            return
        peaks = np.max(np.abs(buf[:whole].reshape(-1, self.channels)), axis=1)
        loud = np.flatnonzero(peaks >= self.thr)
        if loud.size:
            if self.first is None:
                self.first = self.frames + int(loud[0])
            self.last = self.frames + int(loud[-1])
        self.frames += peaks.size

    def result(self, sr):
        """(lead_ms, tail_ms, duration_ms): lead and tail are None when no
        frame reaches the floor (a silent file says nothing about where music
        would start); the duration is always the decoded length."""
        dur_ms = int(round(self.frames * 1000.0 / sr)) if sr else 0
        if self.first is None:
            return (None, None, dur_ms)
        lead_ms = int(round(self.first * 1000.0 / sr))
        tail_ms = int(round((self.frames - (self.last + 1)) * 1000.0 / sr))
        return (max(0, lead_ms), max(0, tail_ms), dur_ms)


# The fine levels (loudness v3, `fine_levels`, #2691): the RMS of every 25 ms of
# the same decode, both channels together, for a waveform that shows its hits.
# The loudness curve cannot: each of its points covers 3 s. RMS and not a peak,
# because a limited master's peak sits at the ceiling from one hit to the next
# (docs/internals/music.md, Track peaks).
FINE_FRAME_MS = 25
# One byte a frame: 1-255 spans FINE_FLOOR_DB to 0 dBFS in equal dB steps
# (0.314 dB), and 0 is silence (under the floor).
FINE_FLOOR_DB = -80
FINE_ENCODING = "rms-u8"
# A day, the longest file the controller keeps a curve for: ~3.5 MB.
_FINE_MAX_FRAMES = 86_400_000 // FINE_FRAME_MS
_OUTPUT_RATE_TIMEOUT_S = 30


class FineLevels:
    """Streaming FINE_FRAME_MS levels over interleaved stereo float PCM. Holds
    one byte a frame plus the samples of the frame still open, and the answer
    does not depend on how the stream is chunked. Frame k starts at sample
    round(k * 25 ms * rate), so a rate 25 ms does not divide (44.1 kHz) never
    drifts from the clock. The last frame is measured over what it holds."""

    def __init__(self, sr):
        self.sr = int(sr)
        self.too_long = False
        self._levels = bytearray()
        self._half = None   # one channel's sample, when a chunk split a pair
        self._open = None   # power per sample frame, from the open frame's start

    def _edge(self, k):
        return (k * self.sr * FINE_FRAME_MS + 500) // 1000

    @staticmethod
    def _encode(power):
        import numpy as np

        with np.errstate(divide="ignore", invalid="ignore"):
            level = 10.0 * np.log10(power)
            q = np.rint((level - FINE_FLOOR_DB) * (255.0 / -FINE_FLOOR_DB))
        return np.clip(np.nan_to_num(q, nan=0.0, posinf=255.0, neginf=0.0), 0, 255).astype(np.uint8).tobytes()

    def feed(self, buf):
        import numpy as np

        if self.too_long:
            return
        buf = np.asarray(buf, dtype=np.float32).reshape(-1)
        if self._half is not None:
            buf = np.concatenate([self._half, buf])
        pairs = buf.size // 2
        self._half = buf[pairs * 2:].copy() if buf.size % 2 else None
        with np.errstate(over="ignore", invalid="ignore"):
            power = np.square(buf[:pairs * 2])
            power = (power[0::2] + power[1::2]) * np.float32(0.5)
        if self._open is not None and self._open.size:
            power = np.concatenate([self._open, power])
        k = len(self._levels)
        base = self._edge(k)
        edges = self._edge(np.arange(k, k + power.size * 1000 // (self.sr * FINE_FRAME_MS) + 3, dtype=np.int64)) - base
        edges = edges[edges <= power.size]
        if edges.size > 1:
            sums = np.add.reduceat(power[:edges[-1]], edges[:-1], dtype=np.float64)
            self._levels += self._encode(sums / np.diff(edges))
        self._open = power[edges[-1]:].copy()
        if len(self._levels) > _FINE_MAX_FRAMES:
            self.too_long = True
            self._levels, self._open = bytearray(), None

    def result(self):
        """The answer's `fine_levels`, or None (nothing decoded, or longer
        than a day)."""
        import base64

        levels = bytes(self._levels)
        if not self.too_long and self._open is not None and self._open.size:
            levels += self._encode(self._open.mean(dtype="float64", keepdims=True))
        if not levels:
            return None
        return {"encoding": FINE_ENCODING, "floorDb": FINE_FLOOR_DB, "frameMs": FINE_FRAME_MS,
                "data": base64.b64encode(levels).decode("ascii")}


def measure_whole_file(src, loudness=True, edges_wanted=True, timeout_s=None):
    """One ffmpeg pass over the whole of `src` (a URL or a local path) at its
    native rate, as it airs: stereo, capped at MEASURE_MAX_RATE (48 kHz). Returns {"loudness": {loudness_lufs, lra_lu, sample_peak_db,
    true_peak_db} | None, "edges": (lead_ms, tail_ms, duration_ms) | None,
    "seconds"}. The four loudness figures are all set or all None (digital
    silence), never some without the others; beside them ride the same pass's
    `loudness_curve` and `fine_levels` (each None when it had none to give, the
    latter with `fine_levels_unavailable` saying why). Raises on any ffmpeg failure, and on
    an input that ended early (ffmpeg logged a premature end or an I/O error,
    or a read of unknown length decoded well short of the header's length:
    decoded_short_of), so the caller records an attempt instead of a
    measurement."""
    import numpy as np

    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg not found")
    limit = timeout_s or WHOLE_FILE_TIMEOUT_S
    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-nostats", "-threads", "1",
           "-i", src, "-map", "0:a:0", "-vn"]
    # Measured as it airs: stereo, at 48 kHz at most. Both come from a probe
    # of the header first, and a file already stereo (or mono) at 48 kHz or
    # below runs exactly the command it always did (a mono file's edges are
    # judged on the upmix it airs as, below); a failed probe measures the file
    # as it is, as before.
    # - More than two channels (a 5.1 FLAC): ebur128 weights all six, while
    #   the station airs Liquidsoap's stereo downmix, so the figure read about
    #   4 dB louder than the air. The downmix runs in float (sample_fmts=dbl):
    #   ffmpeg normalises a downmix only into integer samples, which read 7.6
    #   dB under Liquidsoap's (fronts 1, centre and surrounds 0.707, no LFE,
    #   unnormalised). Mono needs nothing: ebur128 reads it as Liquidsoap's
    #   upmix airs it (within 0.1 dB).
    # - Above 48 kHz: ebur128 takes any rate, so a DSD source decoded at
    #   352.8 kHz had its ultrasonic noise (the DSD noise shaping) K-weighted
    #   into the reading: a fade levelled off near -27 LUFS instead of falling
    #   to silence, and the edges scan found no silence at either end. ffmpeg
    #   5.1 cannot negotiate a LIST of rates (aformat with several
    #   sample_rates fails with "Error reinitializing filters" on a 96 kHz
    #   input), hence the probe and one fixed target.
    filters = []
    probe = probe_audio_format(src, limit)
    rate, channels = probe.rate, probe.channels
    if channels is not None and channels > 2:
        filters.append("aformat=sample_fmts=dbl:channel_layouts=stereo")
    if rate is not None and rate > MEASURE_MAX_RATE:
        filters.append(f"aresample={MEASURE_MAX_RATE}")
    if loudness:
        # framelog=verbose, NOT quiet: `quiet` only exists from ffmpeg 6, and
        # 5.1 (Debian bookworm, the analyzer image) rejects the whole filter.
        # The per-frame lines sit at the verbose level, so the run logs at it:
        # they are the loudness curve (loudness_curve_from_frames). ~150 bytes
        # every 100 ms, parsed a line at a time as they arrive (FfmpegLog),
        # never held whole.
        cmd[1:1] = ["-loglevel", "verbose"]
        filters.append("ebur128=peak=sample+true:framelog=verbose")
    if filters:
        cmd += ["-af", ",".join(filters)]
    # The PCM the edges are judged on: float at the measured rate, stereo as it
    # airs. A surround file is already downmixed above. A mono file is upmixed
    # by `-ac 2` at 0.707 a side (-3.01 dB), which is what Liquidsoap airs it
    # as: on 2.4.6 a mono FLAC, MP3 or WAV peaking at -24.1 dBFS airs at -27.1
    # on each side. So a mono file's edges are judged 3 dB under its own
    # samples, at the level a listener hears. The fine levels are read from the
    # same PCM, so a loudness-only run streams it too.
    cmd += ["-ac", "2", "-f", "f32le", "pipe:1"]

    t0 = time.monotonic()
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    log = FfmpegLog(src)

    # stderr drains on its own thread: a chatty decoder must never block the
    # PCM pipe (or the reverse) and deadlock the pass. Each line is parsed as
    # it arrives and dropped (FfmpegLog), so memory does not grow with the
    # file's length; a line is read at most 64 KB at a time.
    def drain_log():
        for raw in iter(lambda: proc.stderr.readline(1 << 16), b""):
            log.feed(raw.decode("utf-8", errors="replace"))
    drain = threading.Thread(target=drain_log, daemon=True)
    drain.start()
    timed_out = threading.Event()

    def kill():
        timed_out.set()
        try:
            proc.kill()
        except OSError:
            pass
    timer = threading.Timer(limit, kill)
    timer.start()
    scanner = EdgeScanner(channels=2) if edges_wanted else None
    fine = None
    fine_missing = "no-audio"
    try:
        pending = b""
        started = False
        while True:
            data = proc.stdout.read(_WHOLE_FILE_CHUNK)
            if not data:
                break
            if loudness and not started:
                # ffmpeg prints the output's rate before it writes any audio,
                # but on the other pipe, so the drain thread may be a moment
                # behind. Waited for once; without it there are no fine levels.
                log.output_known.wait(min(limit, _OUTPUT_RATE_TIMEOUT_S))
                out_rate = parse_output_rate(log.output_text())
                fine = FineLevels(out_rate) if out_rate else None
                fine_missing = "too-long" if fine is not None else "no-rate"
            started = True
            data = pending + data
            usable = len(data) - (len(data) % 4)
            pending = data[usable:]
            if usable:
                pcm = np.frombuffer(data[:usable], dtype="<f4")
                if scanner is not None:
                    scanner.feed(pcm)
                if fine is not None:
                    fine.feed(pcm)
        code = proc.wait()
    finally:
        timer.cancel()
        drain.join(timeout=5)
    if timed_out.is_set():
        raise RuntimeError(f"whole-file pass timed out after {limit:.0f}s")
    if drain.is_alive():
        # ffmpeg has exited, so its stderr is closed: a reader still going
        # would leave the figures below half read.
        raise RuntimeError("ffmpeg's log was still being read after it exited")
    if code != 0:
        raise RuntimeError(f"ffmpeg exited {code}: {ffmpeg_failure_reason(log.failure_text())}")
    # A cut-off input still exits 0 with what it decoded. Stored, it would be
    # a whole-file figure for part of the file (and a decoded length that
    # ends the track early), which nothing that measures less may replace:
    # fail instead, so the next run reads it again.
    if log.input_error is not None:
        raise RuntimeError(f"the input ended early: {log.input_error}")

    out = {"loudness": None, "edges": None, "seconds": round(time.monotonic() - t0, 2)}
    if loudness:
        summary = log.summary_text()
        if "Summary:" not in summary:
            raise RuntimeError("ffmpeg printed no ebur128 summary")
        fig = parse_ebur128_summary(summary)
        # One measurement: integrated loudness, true peak, sample peak and LRA
        # go together or not at all (a loudness without its peak would let a
        # boost through with no ceiling). Digital silence has neither loudness
        # nor peak, so all four are None; a summary short of a figure for real
        # audio is a failed run, not a silent file.
        if fig["loudness_lufs"] is None or fig["true_peak_db"] is None:
            fig = dict.fromkeys(fig)
        elif fig["sample_peak_db"] is None or fig["lra_lu"] is None:
            raise RuntimeError("ffmpeg's ebur128 summary is missing a figure")
        fig["loudness_curve"] = loudness_curve_from_frames(log.frames)
        fig["fine_levels"] = fine.result() if fine is not None else None
        if fig["fine_levels"] is None:
            fig["fine_levels_unavailable"] = fine_missing
        out["loudness"] = fig
    if scanner is not None:
        sr = parse_output_rate(log.output_text())
        if not sr:
            raise RuntimeError("ffmpeg did not report the output sample rate")
        out["edges"] = scanner.result(sr)
    # The second net, for a read of unknown length (a server that sent no
    # Content-Length), where the first says nothing: the decode against the
    # header's length. Only there. A read whose length was known logs its own
    # cut (the first net), and a local copy is whole, so a decode short of the
    # header there is the file itself (truncated on disk, a stale Xing frame),
    # which is what airs, so it is measured. The edges count the decoded
    # samples; without them the last 100 ms frame does.
    if out["edges"] is not None:
        decoded_ms = out["edges"][2]
    else:
        decoded_ms = max(log.frames) * 100 if len(log.frames) else None
    if log.length_unknown and decoded_short_of(probe.duration_ms, decoded_ms):
        raise RuntimeError(
            f"the input ended early: decoded {decoded_ms / 1000:.1f} s of the {probe.duration_ms / 1000:.1f} s "
            "its header gives")
    return out


def whole_file_input(path, complete, url):
    """What the whole-file facets read: a local copy only when it is known to
    hold the WHOLE file, otherwise the stream URL (ffmpeg reads it start to
    end, never capped). None when there is neither."""
    if path and complete is True:
        return path
    return url or None


def whole_file_facets(src, wanted):
    """Answer the whole-file facets in `wanted` from one decode of `src`."""
    names = [f for f in WHOLE_FILE_FACETS if f in wanted]
    if not names:
        return {}
    if not src:
        return {f: _unmeasurable("no-whole-file-source") for f in names}
    try:
        m = measure_whole_file(src, loudness="loudness" in names, edges_wanted="edges" in names)
    except Exception as e:  # noqa: BLE001 — one decode, so one failure for both
        return {f: _failed(e) for f in names}
    out = {}
    if "loudness" in names:
        fig = m.get("loudness") or {}
        if any(fig.get(k) is None for k in ("loudness_lufs", "true_peak_db", "sample_peak_db", "lra_lu")):
            out["loudness"] = _unmeasurable("silent")
        else:
            data = {"loudness_lufs": fig["loudness_lufs"], "peak_db": fig["true_peak_db"],
                    "sample_peak_db": fig["sample_peak_db"], "lra_lu": fig["lra_lu"]}
            if fig.get("loudness_curve") is not None:
                data["loudness_curve"] = fig["loudness_curve"]
            else:
                # Said, not left out: an analyzer that predates the curve
                # leaves it out, and the controller re-plans that figure for
                # one. This analyzer ran and had none to give (ffmpeg printed
                # no frame line), so asking again would only re-read the file.
                data["loudness_curve_unavailable"] = "no-frames"
            if fig.get("fine_levels") is not None:
                data["fine_levels"] = fig["fine_levels"]
            else:
                # Said, for the same reason: this analyzer ran and had none.
                data["fine_levels_unavailable"] = fig.get("fine_levels_unavailable") or "not-measured"
            data["loudness_version"] = WHOLE_FILE_LOUDNESS_VERSION
            out["loudness"] = _ok(data)
    if "edges" in names:
        lead, tail, dur = m.get("edges") or (None, None, 0)
        if not dur:
            out["edges"] = _failed("decoded empty audio")
        elif lead is None:
            out["edges"] = _unmeasurable("silent-file")
        else:
            out["edges"] = _ok({"edge_lead_ms": lead, "edge_tail_ms": tail, "decoded_duration_ms": dur})
    return out


# Field order of analyze()'s flat response, kept stable across the facet split
# so the emitted JSON is unchanged. Unknown keys (none today) go last.
_RESULT_ORDER = (
    "bpm", "key", "intro_ms", "confidence",
    "lead_silence_ms", "tail_silence_ms", "tail_start_ms",
    "loudness_lufs", "peak_db",
    "sections", "pace_curve", "beats", "bars", "key_ranges",
    "outro", "vocal_ranges", "audio_embedding", "stems_cached", "tail_stems_landed",
)


def analyze(
    librosa, url=None, path=None, embed=None, vocal=None, complete=None,
    stems_dir=None, embedding_only=False, stems_require_marker=False,
    tail_window=None, stream_url=None, source_size=None,
):
    import numpy as np

    # Asked to check the cache root and it has no marker: no stem writes, and
    # no stems_cached field, so the controller does not stamp the track as
    # attempted. The separation itself is then only run if vocal asked for it.
    stems_dir = stems_dir_to_write(stems_dir, stems_require_marker)

    # A controller-provided path is pre-fetched onto the shared volume and
    # owned by the caller; only files fetch_audio downloads here are ours to
    # remove. Keeps the url path behaviour identical for back-compat.
    # `complete` says whether `path` holds the WHOLE file (the controller's
    # downloadCapped knows; our own fetch_audio determines it for url requests).
    # None = unknown (old caller) → outro analysis still runs, relying on its
    # decode-length validation; False = definitively truncated → skipped.
    owned = path is None
    src_path = None
    decoded_tmp = None
    audio_embedding = None
    vocal_ranges = None
    outro = None
    tail_report = {}
    placement = placed_src = tail_span = None
    try:
        if owned:
            path, complete = fetch_audio(url)
        # Pre-decode ONCE when libsndfile can't open the container (m4a, quirky
        # MP3s — issue #1073), so every load below takes the fast soundfile path
        # instead of audioread re-decoding the whole file per call. `src_path`
        # keeps the original download for the ownership cleanup; the WAV is
        # always ours to remove.
        src_path = path
        path, decoded_tmp = ensure_fast_decode(path, complete=complete)
        # One header-duration probe shared by the CLAP windows and the outro
        # tail (both need to know where the file ends). 0.0 = unknown.
        try:
            duration_s = float(librosa.get_duration(path=path))
        except Exception as e:  # noqa: BLE001 — degrade to leading-window/no-outro
            log(f"duration probe failed ({e})")
            duration_s = 0.0

        # CLAP wants 48 kHz mono — decode fresh copies at that rate from the
        # SAME file (still present here, before the finally removes owned
        # temps), windowed across the track (see embed_windows). A model/
        # feature failure on one track never fails the whole analyze: we log
        # and emit bpm/key without the embedding.
        # Per-request `embed` wins over the env default in the ON direction
        # only: True forces a (lazy) CLAP load, None/absent keeps the env-driven
        # behaviour. False is never sent by the controller today.
        embedder = None if embed is False else get_embedder(force=embed is True)
        if embedder is not None:
            try:
                audio_embedding = embed_windows(embedder, path, librosa, duration_s)
            except Exception as e:  # noqa: BLE001 — embedding is best-effort
                log(f"audio embedding failed: {e}")
                audio_embedding = None
        # A sounds-like backfill over an otherwise-current track needs only the
        # CLAP vector. Returning here avoids re-running every CPU acoustic
        # feature (and Demucs via an env default) merely to fill that one column.
        if embedding_only:
            _remove_owned_download(owned, src_path)
            return {"audio_embedding": audio_embedding} if audio_embedding is not None else {}
        # Decode once WITH channels (a mono file still comes back 1-D): the
        # loudness meter needs real stereo for a correct BS.1770 channel sum
        # (issue #998); every other baseline feature works off the mono downmix.
        # This deliberately follows the embedding-only return above: a CLAP
        # backfill must not pay for the baseline window it will not consume.
        y_src, sr = load_audio(
            librosa, path, sr=ANALYZE_SR, mono=False, duration=ANALYZE_SECONDS
        )
        y = librosa.to_mono(y_src)
        # Outro (tail) features — only meaningful off a complete file; a
        # byte-capped download's "tail" is mid-song. Best-effort like the rest.
        # With an UNKNOWN completeness (old caller) the original path's
        # short-decode validation inside analyze_outro catches truncation, but
        # a pre-decoded WAV defeats that check (its duration IS the decodable
        # length, so the tail always decodes full) — skip outro rather than
        # risk measuring mid-song audio as the ending.
        # A placement (where the music stops, from the stored edges) moves the
        # tail window there, exactly as the facet protocol does; the window is
        # read in place from a complete copy, else decoded from the stream.
        placement = None if embedding_only else parse_tail_window(tail_window)
        if placement is not None:
            placed_src = FileSource(src_path, complete=complete, stream_url=stream_url or url)
            placed_src.path, placed_src.decoded_tmp, placed_src.duration_s = path, decoded_tmp, duration_s
            try:
                window = placed_src.tail(librosa, placement)
                if isinstance(window, str):
                    log(f"placed tail not measured: {window}")
                else:
                    outro, tail_span = placed_outro(window, placement, librosa)
            except Exception as e:  # noqa: BLE001 — outro is best-effort
                log(f"outro analysis failed: {e}")
                outro = None
        elif complete is not False and (complete is True or decoded_tmp is None):
            try:
                outro = analyze_outro(path, librosa, duration_s, complete)
            except Exception as e:  # noqa: BLE001 — outro is best-effort
                log(f"outro analysis failed: {e}")
                outro = None
        # Vocal activity — Demucs wants 44.1 kHz stereo; decode a third copy from
        # the same file. Gated like CLAP (per-request `vocal` forces the load).
        # Best-effort: a failure leaves vocal_ranges None (field omitted). A
        # successful run with no detected vocals emits [] — the distinct "empty"
        # value tells the controller this track WAS analysed (an instrumental),
        # so the backfill scope doesn't keep re-targeting it.
        # A stems_dir request implies separation even when vocal detection
        # wasn't asked for — the stem cache and vocal ranges share one
        # apply_model pass per window. Explicit vocal=False still wins.
        detector = None if vocal is False else get_vocal_detector(force=vocal is True or bool(stems_dir))
        stems_cached = None
        load = _path_loader(librosa, path)
        # Provenance of the stems this request writes (#2238): the source as
        # downloaded or handed over, never the fast-decode WAV.
        stamp = source_stamp(src_path, complete, duration_s, source_size) if stems_dir else None
        if detector is not None:
            vocal_ranges, stems_cached = demucs_head(
                detector, load, librosa, stems_dir, stems_require_marker, stamp=stamp
            )
        # Tail vocal activity (feature: vocal-aware transitions) — the outro
        # window gets its own Demucs pass so transitions know whether the
        # ENDING is sung. Gated on the same detector AND a computed outro:
        # outro non-None already proves the file is complete and long enough
        # for a distinct tail (see demucs_tail).
        if detector is not None and outro is not None and "startMs" in outro and tail_span:
            stem_size = stamp["file_size"] if stamp else None
            demucs_tail(detector, lambda **kw: placed_src.load_tail(librosa, **kw), librosa,
                        placement["duration_ms"] / 1000.0, outro, stems_dir, stems_require_marker,
                        window=tail_span, file_size=stem_size, report=tail_report)
        elif detector is not None and outro is not None and "startMs" in outro \
                and not outro.get("_searched"):
            stem_size = stamp["file_size"] if stamp else None
            demucs_tail(detector, load, librosa, duration_s, outro, stems_dir, stems_require_marker,
                        file_size=stem_size, report=tail_report)
            # The share went away during the pass: report no stems_cached so
            # the controller does not stamp a track whose stems are incomplete.
            if stems_dir and stems_dir_to_write(stems_dir, stems_require_marker) is None:
                stems_cached = None
    except BaseException:
        _remove_owned_download(owned, src_path)
        raise
    finally:
        if placed_src is not None:
            placed_src.close_window()
        if decoded_tmp is not None:
            try:
                os.remove(decoded_tmp)
            except OSError:
                pass

    # An owned download outlives the head window only so a learned grid can
    # name its bytes: the source is hashed once a learned grid exists, as
    # analyze_facets does, never on a librosa grid or a failed inference.
    try:
        if y is None or len(y) == 0:
            raise RuntimeError("decoded empty audio")

        result = facet_head(y, sr, librosa)
        if result.get("grid_provenance") or (outro and outro.get("gridProvenance")):
            bind_grid_source(result, outro, source_fingerprint(src_path, complete))
    finally:
        _remove_owned_download(owned, src_path)
    # When vocal activity was measured, the start of the first vocal range is a
    # truer intro than the energy heuristic (an instrumental intro is exactly
    # the vocal-free leading region). Prefer it; fall back to the heuristic for
    # instrumentals ([] → keep the energy estimate) and un-run tracks.
    if vocal_ranges:
        result["intro_ms"] = int(float(vocal_ranges[0]["startMs"]))
    result.update(facet_loudness(y_src, sr))
    # Edge dead air. Head rides facet_head; the tail is measured by facet_tail
    # (only ever fed a window proven to reach the end of the file) and lifted
    # out of the outro dict HERE so outro_json never carries it. Omitted when
    # not measured — absence means "no silence signal, behave as today".
    # "edges" says the placement was used, measured or not: a placed window
    # that reads silent is a settled answer (the tail row stops being due). It
    # is not the v2 stamp: the controller stamps tail_version 2 only with a
    # tail measured on that window (library-db upsertTrackAnalysis).
    if tail_span:
        result["tail_window"] = "edges"
    if outro is not None:
        outro.pop("_searched", None)
    if outro is not None and "tail_curve_unavailable" in outro:
        result["tail_curve_unavailable"] = outro.pop("tail_curve_unavailable")
    if outro is not None and "tail_silence_ms" in outro:
        result["tail_silence_ms"] = outro.pop("tail_silence_ms")
        if "tail_start_ms" in outro:
            result["tail_start_ms"] = outro.pop("tail_start_ms")
        if not outro:
            outro = None
    # Outro (tail) features — omit when not computed (short/truncated file,
    # decode failure), so consumers treat absence as "no outro signal".
    if outro is not None:
        result["outro"] = outro
    # Vocal-activity ranges. Emit even when empty ([] = analysed instrumental);
    # omit only when detection didn't run (None), so the controller can tell
    # "no vocals" from "not computed".
    if vocal_ranges is not None:
        result["vocal_ranges"] = vocal_ranges
    # Only carry the embedding when we actually produced one — its absence is
    # how every downstream consumer knows to behave as today.
    if audio_embedding is not None:
        result["audio_embedding"] = audio_embedding
    # Stem-cache outcome (only when a stems_dir was requested): True = head
    # stems written (tail rides along when the outro was computable).
    if stems_cached is not None:
        result["stems_cached"] = stems_cached
        # Whether the tail stems landed, only when the tail was proven (it was
        # separated): False tells the controller the set is head-only although
        # it could have had a tail, so it may retry (stem-stamp-policy.ts). A
        # key of its own: an older analyzer never sends it, so a controller
        # reading it never mistakes "no tail to cut" for a miss.
        if "tail_stems_landed" in tail_report:
            result["tail_stems_landed"] = tail_report["tail_stems_landed"]
    ordered = {k: result[k] for k in _RESULT_ORDER if k in result}
    ordered.update((k, v) for k, v in result.items() if k not in ordered)
    return ordered



# ---------------------------------------------------------------------------
# Facet protocol: {"facets": [...]} in the request computes ONLY those facets
# and answers {"facets": {name: {status, data|reason}}, "source": {...}}.
# A request without `facets` keeps analyze()'s flat response, byte for byte.
# ---------------------------------------------------------------------------

FACET_NAMES = ("head", "loudness", "tail", "clap", "vocal", "stems", "edges", "grid", "structure")


class FacetRequestError(ValueError):
    """The request itself is malformed (unknown facet, no source)."""


class FileSource:
    """An AudioSource over a local file: the controller's pre-fetched path, or
    our own byte-capped download of a url. Everything the facets read goes
    through `load()`, `duration_s` and `tail()`, so a source that reads byte
    ranges instead of whole files only has to provide those three.

    `complete` follows analyze()'s meaning: True = the file is whole, False =
    the cap truncated it, None = unknown (old caller)."""

    def __init__(self, path, complete=None, owned=False, kind="path", stream_url=None):
        self.src_path = path
        self.path = path
        self.complete = complete
        self.owned = owned
        self.kind = kind
        self.decoded_tmp = None
        self.duration_s = 0.0
        # The music server's stream URL, for a placed tail window this copy
        # cannot prove it reaches (tail()); and the window decoded from it.
        self.stream_url = stream_url
        self.window_tmp = None
        self.window_base_s = 0.0

    @classmethod
    def from_request(cls, url=None, path=None, complete=None, stream_url=None):
        if path:
            return cls(path, complete=complete, owned=False, kind="path", stream_url=stream_url or url)
        if url:
            fetched, complete = fetch_audio(url)
            return cls(fetched, complete=complete, owned=True, kind="capped-download", stream_url=stream_url or url)
        raise FacetRequestError("missing url or path")

    def open(self, librosa):
        # Same preparation as analyze(): one fast-decode copy when libsndfile
        # can't open the container, then one header-duration probe.
        self.path, self.decoded_tmp = ensure_fast_decode(self.src_path, complete=self.complete)
        try:
            self.duration_s = float(librosa.get_duration(path=self.path))
        except Exception as e:  # noqa: BLE001 — degrade to leading-window/no-tail
            log(f"duration probe failed ({e})")
            self.duration_s = 0.0
        return self

    def load(self, librosa, sr, mono, offset=0.0, duration=None):
        return _path_loader(librosa, self.path)(sr=sr, mono=mono, offset=offset, duration=duration)

    def tail(self, librosa, placement=None, seconds=None):
        """(y_src, sr, offset) for a window PROVEN to reach the end of the
        file, or a string reason why the end can't be proven. `seconds`
        widens it past OUTRO_SECONDS (search_music_end).

        With a `placement` (parse_tail_window) the window ends where the music
        stops instead. The end is then proven by the edges that placed it, so
        a copy known to be complete is read in place, and any other copy (the
        byte-capped download, an unprovable pre-decode) has just the window
        decoded from the stream URL; load_tail() reads the same window.
        A placed window needs no search."""
        if placement is not None:
            return self._placed_tail(librosa, placement)
        if self.complete is False:
            return "capped-download"
        # A pre-decoded WAV's length IS the decodable length, so the short-
        # decode backstop can't detect truncation: only a known-complete file
        # may be measured (analyze()'s rule).
        if self.decoded_tmp is not None and self.complete is not True:
            return "unknown-completeness"
        window = decode_tail(self.path, librosa, self.duration_s, self.complete, seconds=seconds)
        return window if window is not None else "tail-not-reached"

    def _placed_tail(self, librosa, placement):
        import numpy as np

        offset, length = place_tail_window(placement["end_ms"])
        in_place = self.complete is True
        if not in_place:
            if not self.stream_url:
                return "capped-download"
            self.window_tmp = extract_tail_window(self.stream_url, offset, length,
                                                  input_seek=input_seek_is_exact(self.src_path))
            self.window_base_s = offset
        def short(y):
            return y is None or np.shape(y)[-1] < ANALYZE_SR * length * 0.6

        y_src, sr = self.load_tail(librosa, sr=ANALYZE_SR, mono=False, offset=offset, duration=length)
        # A damaged file can read short where the edges scan, which placed
        # this window, read it whole. Two ffmpeg fallbacks, from the same
        # copy: a seek (resyncs past bad frame headers), then counting decoded
        # samples (for timestamps that stop short of where the samples run,
        # where every seek misses).
        src = self.src_path if in_place else self.stream_url
        fallbacks = ([lambda: extract_tail_window(src, offset, length, input_seek=input_seek_is_exact(src))]
                     if in_place else [])
        fallbacks.append(lambda: extract_window_by_count(src, offset, length))
        for fallback in fallbacks:
            if not short(y_src):
                break
            self.close_window()
            try:
                self.window_tmp = fallback()
                self.window_base_s = offset
                y_src, sr = self.load_tail(librosa, sr=ANALYZE_SR, mono=False, offset=offset, duration=length)
            except Exception as e:  # noqa: BLE001 — answered as not reached
                self.close_window()
                log(f"placed tail: ffmpeg window failed: {e}")
                y_src = None
        if short(y_src):
            return "tail-not-reached"
        return y_src, sr, offset

    def load_tail(self, librosa, sr, mono, offset=0.0, duration=None):
        """load() for the tail window: the decoded window when one was
        extracted (its time zero is the window's start), else the file."""
        if self.window_tmp is None:
            return self.load(librosa, sr=sr, mono=mono, offset=offset, duration=duration)
        return _path_loader(librosa, self.window_tmp)(
            sr=sr, mono=mono, offset=max(0.0, offset - self.window_base_s), duration=duration)

    def clap_windows(self, librosa):
        return (y48 for _offset, y48 in iter_clap_windows(self.path, librosa, self.duration_s))

    def describe(self):
        return {
            "kind": self.kind,
            "duration_s": round(self.duration_s, 3),
            "complete": self.complete,
            "predecoded": self.decoded_tmp is not None,
        }

    def close_window(self):
        """Remove the tail window decoded from the stream, if any."""
        if self.window_tmp is not None:
            try:
                os.remove(self.window_tmp)
            except OSError:
                pass
            self.window_tmp = None

    def close(self):
        self.close_window()
        if self.decoded_tmp is not None:
            try:
                os.remove(self.decoded_tmp)
            except OSError:
                pass
        if self.owned and self.src_path is not None:
            try:
                os.remove(self.src_path)
            except OSError:
                pass



# ---------------------------------------------------------------------------
# Ranged tail: read only the end of a remote file (HTTP Range) and prove it is
# the end. Lab + production measurements: claude/acoustic-analysis-fetch-and-
# stems.md §3. FLAC: STREAMINFO gives the exact length and the decoder resyncs
# on frame headers, so "header + last N bytes" decodes standalone, sample-exact
# at the end. MP3: the Xing/Info (+LAME) header gives the exact length; the
# last N bytes decode standalone; LAME end padding is trimmed. CBR MP3 without
# a header: length from size / bitrate. Uncompressed PCM (WAV/RF64, AIFF/
# AIFC) and DSD (DSF): the header gives the exact frame count and bytes per
# frame, so the last N seconds are a byte range on the frame grid, decoded
# behind a synthetic header of the same format. Anything else (VBR without a
# header, m4a, Opus, compressed WAV, a server that ignores Range) falls back
# to the capped download — never a guess.
# ---------------------------------------------------------------------------

RANGED_HEAD_BYTES = 128 * 1024
# Audio bytes wanted behind the leading tags before the first MP3 frame is
# looked for: the scan window of _mp3_first_frame plus room for the frames it
# chains. A tag holding cover art often ends just short of the head fetch,
# leaving too little behind it (5 Oct 2026: 63 production MP3s with a ~127 KB
# tag were refused as "not FLAC or MP3").
RANGED_AFTER_TAGS_BYTES = 64 * 1024 + 4096
# Leading ID3v2 tags skipped one after another (some files carry two).
RANGED_MAX_ID3_TAGS = 4
# How far into a file the first MP3 frame may be searched for when something
# other than an ID3 tag sits in front of it (a damaged tag whose header is
# gone: production files start with ~230 KB of UTF-16 text).
RANGED_MAX_LEAD_BYTES = 1024 * 1024
# Bytes per second are estimated from size / duration; fetch this much more
# than OUTRO_SECONDS so a denser-than-average ending still fits.
RANGED_TAIL_MARGIN = 1.35
RANGED_TAIL_MIN_BYTES = 256 * 1024
# PCM / DSD: seconds fetched in front of OUTRO_SECONDS. The byte position is
# exact, so this only keeps a DSD decoder's start-up transient (and the
# frame-grid rounding) out of the analysed window.
RANGED_PCM_LEAD_S = 2.0
# Chunks walked to find a WAV/AIFF/DSF data chunk (LIST, bext, id3, JUNK, …),
# and the most one tail fetch may read (DSD512 stereo is ~124 MB for 22 s; a
# widened silent-tail search stops at this instead of reading a whole file).
RANGED_PCM_MAX_CHUNKS = 64
RANGED_TAIL_MAX_BYTES = 160 * 1024 * 1024
# WAVE format tags read by range: integer PCM and IEEE float (plain or behind
# WAVE_FORMAT_EXTENSIBLE). ADPCM, mu-law, MP3-in-WAV… fall back.
_WAV_PCM_TAGS = (1, 3)
_AIFC_PCM = (b"NONE", b"twos", b"sowt", b"fl32", b"FL32", b"fl64", b"FL64", b"in24", b"in32")


class RangeUnsupported(Exception):
    """The server or the file can't give a provable ranged tail; use the
    capped download instead. The message is the reason, reported back."""


def http_range(url, start=None, end=None, suffix=None):
    """GET a byte range. Returns (bytes, total_size). Raises RangeUnsupported
    unless the server answers 206 with a Content-Range total: a 200 means it
    ignored Range, and seeking on that silently reads the wrong audio."""
    if suffix is not None:
        rng = f"bytes=-{int(suffix)}"
    else:
        rng = f"bytes={int(start)}-{'' if end is None else int(end)}"
    req = urllib.request.Request(url, headers={"User-Agent": "subwave-analyzer/1", "Range": rng})
    with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT_S) as resp:
        if resp.status != 206:
            raise RangeUnsupported(f"server answered {resp.status} to a Range request")
        cr = resp.headers.get("Content-Range") or ""
        m = re.match(r"bytes\s+(\d+)-(\d+)/(\d+)", cr)
        if not m:
            raise RangeUnsupported("no Content-Range total in a 206 answer")
        return resp.read(), int(m.group(3))


def _id3v2_size(head):
    """Bytes taken by a leading ID3v2 tag (0 when none)."""
    if len(head) < 10 or head[:3] != b"ID3":
        return 0
    size = 0
    for b in head[6:10]:
        size = (size << 7) | (b & 0x7F)
    footer = 10 if head[5] & 0x10 else 0
    return 10 + size + footer


def _ieee_extended(b):
    """80-bit IEEE 754 extended (AIFF COMM sample rate) → float."""
    if len(b) < 10:
        return 0.0
    exp = ((b[0] & 0x7F) << 8) | b[1]
    mant = int.from_bytes(b[2:10], "big")
    if exp == 0 and mant == 0:
        return 0.0
    v = mant * 2.0 ** (exp - 16383 - 63)
    return -v if b[0] & 0x80 else v


def parse_flac_streaminfo(data):
    """(streaminfo_block_bytes, sample_rate, total_samples, channels) from
    bytes starting at 'fLaC'. Raises RangeUnsupported when unusable."""
    if data[:4] != b"fLaC" or len(data) < 42:
        raise RangeUnsupported("not a FLAC stream")
    block_type = data[4] & 0x7F
    length = int.from_bytes(data[5:8], "big")
    if block_type != 0 or length != 34:
        raise RangeUnsupported("FLAC without a leading STREAMINFO")
    si = data[8:42]
    sample_rate = (si[10] << 12) | (si[11] << 4) | (si[12] >> 4)
    channels = ((si[12] >> 1) & 0x07) + 1
    total = ((si[13] & 0x0F) << 32) | int.from_bytes(si[14:18], "big")
    if not sample_rate or not total:
        raise RangeUnsupported("FLAC STREAMINFO without a sample count")
    return si, sample_rate, total, channels


_MP3_BITRATES = {
    (1, 3): [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    (2, 3): [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
}
_MP3_RATES = {1: [44100, 48000, 32000], 2: [22050, 24000, 16000], 25: [11025, 12000, 8000]}


def parse_mp3_frame_header(b, pos):
    """Layer III frame header at `pos` → dict or None."""
    if pos + 4 > len(b) or b[pos] != 0xFF or (b[pos + 1] & 0xE0) != 0xE0:
        return None
    ver_bits = (b[pos + 1] >> 3) & 0x03
    layer_bits = (b[pos + 1] >> 1) & 0x03
    if ver_bits == 1 or layer_bits != 1:  # reserved version / not layer III
        return None
    version = {3: 1, 2: 2, 0: 25}[ver_bits]
    br_idx = (b[pos + 2] >> 4) & 0x0F
    sr_idx = (b[pos + 2] >> 2) & 0x03
    if br_idx in (0, 15) or sr_idx == 3:
        return None
    pad = (b[pos + 2] >> 1) & 0x01
    mono = ((b[pos + 3] >> 6) & 0x03) == 3
    bitrate = _MP3_BITRATES[(1 if version == 1 else 2, 3)][br_idx] * 1000
    rate = _MP3_RATES[version][sr_idx]
    spf = 1152 if version == 1 else 576
    size = (spf // 8) * bitrate // rate + pad
    return {"version": version, "bitrate": bitrate, "rate": rate, "spf": spf,
            "size": size, "mono": mono}


def _mp3_first_frame(b, start, limit=64 * 1024):
    """First offset >= start (and < start + limit) where three consecutive
    valid frames chain."""
    for pos in range(start, min(len(b) - 4, start + limit)):
        h = parse_mp3_frame_header(b, pos)
        if not h:
            continue
        nxt = pos + h["size"]
        h2 = parse_mp3_frame_header(b, nxt)
        if h2 and parse_mp3_frame_header(b, nxt + h2["size"]):
            return pos, h
    raise RangeUnsupported("no MP3 frames found")


def parse_mp3_info(b, pos, h):
    """Xing/Info (+LAME) or VBRI at the first frame → (frames, delay, padding)
    or None when the frame carries no such header."""
    if h["version"] == 1:
        side = 17 if h["mono"] else 32
    else:
        side = 9 if h["mono"] else 17
    x = pos + 4 + side
    tag = b[x:x + 4]
    if tag in (b"Xing", b"Info"):
        flags = int.from_bytes(b[x + 4:x + 8], "big")
        off = x + 8
        frames = None
        if flags & 1:
            frames = int.from_bytes(b[off:off + 4], "big")
            off += 4
        if flags & 2:
            off += 4
        if flags & 4:
            off += 100
        if flags & 8:
            off += 4
        delay = padding = None
        lame = b[off:off + 36]
        if len(lame) >= 24 and lame[:4] in (b"LAME", b"Lavf", b"Lavc", b"GOGO"):
            dp = lame[21:24]
            delay = (dp[0] << 4) | (dp[1] >> 4)
            padding = ((dp[1] & 0x0F) << 8) | dp[2]
        return (frames, delay, padding) if frames else None
    v = pos + 4 + 32
    if b[v:v + 4] == b"VBRI":
        frames = int.from_bytes(b[v + 14:v + 18], "big")
        return (frames, None, None) if frames else None
    return None


class RangedTailSource:
    """Tail-only source over HTTP Range (see the block comment above). Serves
    load() for windows inside the fetched tail, and tail() as a window proven
    to end at the file's real end. Everything else raises, so it is only used
    for requests whose facets read nothing but the tail."""

    kind = "ranged"

    def __init__(self, url):
        self.url = url
        self.duration_s = 0.0
        self.complete = True  # the read reaches EOF by construction
        self.decoded_tmp = None
        self.size = 0
        self.container = None
        self.bytes_read = 0
        self._wav = None          # native-rate WAV of the fetched tail
        self._wav_start_s = 0.0   # absolute time of the WAV's first sample
        self._wav_end_s = 0.0     # absolute time of its last real sample
        self._pcm = None          # WAV/AIFF/DSF layout (see _open_wav & co.)
        self._decode_args = []    # extra ffmpeg output args (DSD → 44.1 kHz)

    # -- probing --------------------------------------------------------------
    def open(self, librosa):
        head, self.size = http_range(self.url, 0, RANGED_HEAD_BYTES - 1)
        self.bytes_read += len(head)
        # `head` always starts at file offset `base`, so every position found
        # in it maps back to the file by adding `base` (the CBR length and the
        # VBR sampling below need real offsets, not head-relative ones).
        base = 0
        for _ in range(RANGED_MAX_ID3_TAGS):
            tag = _id3v2_size(head)
            if not tag:
                break
            base += tag
            head = head[tag:]
            if len(head) < RANGED_AFTER_TAGS_BYTES and base + len(head) < self.size:
                head = self._read_at(base, RANGED_HEAD_BYTES)
        magic = head[:4]
        if magic == b"fLaC":
            self._open_flac(head)
        elif magic in (b"RIFF", b"RF64", b"BW64") and head[8:12] == b"WAVE":
            self._open_wav(head, base)
        elif magic == b"FORM" and head[8:12] in (b"AIFF", b"AIFC"):
            self._open_aiff(head, base)
        elif magic == b"DSD ":
            self._open_dsf(head, base)
        else:
            self._open_mp3(head, base)
        if self._pcm:
            self._fetch_pcm_tail()
        else:
            self._fetch_tail()
        return self

    def _read_at(self, start, length):
        data, _ = http_range(self.url, start, min(self.size, start + length) - 1)
        self.bytes_read += len(data)
        return data

    def _open_flac(self, body):
        si, rate, total, _ch = parse_flac_streaminfo(body)
        self.container = "flac"
        self._flac_header = b"fLaC" + bytes([0x80, 0, 0, 34]) + si
        self.native_rate = rate
        self.duration_s = total / rate
        self._trim_end = 0

    def _open_mp3(self, head, base):
        try:
            pos, h = _mp3_first_frame(head, 0)
        except RangeUnsupported:
            # Not an ID3 tag in front of the audio but something else (a
            # damaged tag with no header): keep looking, one head-sized step
            # at a time, up to RANGED_MAX_LEAD_BYTES into the file. Three
            # chained frame headers are still required, so text or art is
            # not mistaken for audio.
            pos = None
            while pos is None:
                scanned = base + len(head)
                if scanned >= min(self.size, RANGED_MAX_LEAD_BYTES):
                    raise RangeUnsupported(
                        "no FLAC, WAV, AIFF or DSF header and no MP3 frames in the first "
                        f"{RANGED_MAX_LEAD_BYTES // (1024 * 1024)} MB (only those formats are read by range)"
                    )
                # Re-read the last 4 KB so a frame straddling the step is seen.
                start = max(base, scanned - 4096)
                head = head[start - base:] + self._read_at(scanned, RANGED_HEAD_BYTES)
                base = start
                try:
                    pos, h = _mp3_first_frame(head, 0, limit=len(head))
                except RangeUnsupported:
                    pos = None
        info = parse_mp3_info(head, pos, h)
        self.container = "mp3"
        self.native_rate = h["rate"]
        if info:
            frames, delay, padding = info
            samples = frames * h["spf"]
            if delay is not None and padding is not None:
                samples -= delay + padding
                # ffmpeg's own gapless end trim (padding minus decoder delay).
                self._trim_end = max(0, padding - 529)
            else:
                self._trim_end = 0
            self.duration_s = samples / h["rate"]
            return
        # No Xing/VBRI: only a constant bitrate makes size → length exact
        # enough. Sample the stream at three more points to check CBR.
        first = base + pos  # file offset of the first frame
        audio_bytes = self.size - first
        for frac in (0.25, 0.5, 0.75):
            at = first + int(audio_bytes * frac)
            chunk, _ = http_range(self.url, at, at + 16 * 1024)
            self.bytes_read += len(chunk)
            try:
                _p, h2 = _mp3_first_frame(chunk, 0)
            except RangeUnsupported:
                raise RangeUnsupported(f"no MP3 frames at {frac:.0%} of the file (CBR length unknown)")
            if h2["bitrate"] != h["bitrate"] or h2["rate"] != h["rate"]:
                raise RangeUnsupported("VBR MP3 without a Xing/VBRI header (length unknown)")
        self.duration_s = audio_bytes * 8 / h["bitrate"]
        self._trim_end = 0

    # -- uncompressed PCM and DSD -------------------------------------------
    def _chunks(self, head, base, start, big_endian, size_bytes=4, limit=None):
        """Walk RIFF/IFF-style chunks from file offset `start`; yields
        (id, body_offset, body_size, body_head). `body_head` holds up to the
        first 64 bytes of the body (all that any parsed header needs), read
        from `head` when it is there and by range otherwise."""
        order = "big" if big_endian else "little"
        at = start
        end = self.size if limit is None else min(self.size, limit)
        for _ in range(RANGED_PCM_MAX_CHUNKS):
            if at + 4 + size_bytes > end:
                return
            hdr_len = 4 + size_bytes
            rel = at - base
            if 0 <= rel and rel + hdr_len + 64 <= len(head):
                blob = head[rel:rel + hdr_len + 64]
            else:
                blob = self._read_at(at, hdr_len + 64)
            if len(blob) < hdr_len:
                return
            cid = blob[:4]
            size = int.from_bytes(blob[4:hdr_len], order)
            yield cid, at + hdr_len, size, blob[hdr_len:]
            at += hdr_len + size + (size & 1 if size_bytes == 4 else 0)
        raise RangeUnsupported("no data chunk within the first chunks")

    def _set_pcm(self, container, data_off, data_bytes, align, rate, frames, header, **extra):
        if not rate or not align or frames <= 0:
            raise RangeUnsupported(f"{container}: empty or unreadable format header")
        avail = max(0, self.size - data_off)
        if data_bytes > avail:  # a truncated file, or a streaming writer's size
            data_bytes = avail
        frames = min(frames, data_bytes // align)
        if frames <= 0:
            raise RangeUnsupported(f"{container}: no audio frames")
        self.container = container
        self.native_rate = rate
        self.duration_s = frames / rate
        self._trim_end = 0
        self._pcm = dict(data_off=data_off, align=align, rate=rate, frames=frames, header=header, **extra)

    def _open_wav(self, head, base):
        """WAV / RF64 / BW64: 'fmt ' gives the frame size, 'data' the audio's
        offset and length (RF64 keeps the real length in 'ds64')."""
        ds64_data = None
        fmt = None
        for cid, off, size, body in self._chunks(head, base, base + 12, big_endian=False):
            if cid == b"ds64" and len(body) >= 16:
                ds64_data = int.from_bytes(body[8:16], "little")
            elif cid == b"fmt ":
                fmt = self._read_at(off, size) if size > len(body) else body[:size]
            elif cid == b"data":
                if fmt is None or len(fmt) < 16:
                    raise RangeUnsupported("WAV data chunk before its fmt chunk")
                tag = int.from_bytes(fmt[0:2], "little")
                if tag == 0xFFFE and len(fmt) >= 26:
                    tag = int.from_bytes(fmt[24:26], "little")  # SubFormat GUID's first two bytes
                if tag not in _WAV_PCM_TAGS:
                    raise RangeUnsupported(f"WAV format tag {tag:#x} is not PCM (read whole)")
                channels = int.from_bytes(fmt[2:4], "little")
                rate = int.from_bytes(fmt[4:8], "little")
                align = int.from_bytes(fmt[12:14], "little")
                if size == 0xFFFFFFFF and ds64_data is not None:
                    size = ds64_data
                elif size in (0, 0xFFFFFFFF):
                    size = self.size - off  # streamed WAV: data runs to EOF
                self._set_pcm("wav", off, size, align, rate, size // max(1, align), fmt,
                              channels=channels)
                return
        raise RangeUnsupported("WAV without a data chunk")

    def _open_aiff(self, head, base):
        """AIFF / AIFC: 'COMM' gives the frame count and size, 'SSND' the
        audio's offset."""
        form = head[8:12]
        comm = None
        for cid, off, size, body in self._chunks(head, base, base + 12, big_endian=True):
            if cid == b"COMM":
                comm = self._read_at(off, size) if size > len(body) else body[:size]
            elif cid == b"SSND":
                if comm is None or len(comm) < 18:
                    raise RangeUnsupported("AIFF SSND chunk before its COMM chunk")
                channels = int.from_bytes(comm[0:2], "big")
                frames = int.from_bytes(comm[2:6], "big")
                bits = int.from_bytes(comm[6:8], "big")
                rate = _ieee_extended(comm[8:18])
                comp = comm[18:22] if form == b"AIFC" else b"NONE"
                if comp not in _AIFC_PCM:
                    raise RangeUnsupported(f"AIFC compression {comp!r} is not PCM (read whole)")
                if comp in (b"fl64", b"FL64"):
                    bits = 64
                elif comp in (b"fl32", b"FL32"):
                    bits = 32
                align = channels * ((bits + 7) // 8)
                body8 = body if len(body) >= 8 else self._read_at(off, 8)
                data_off = off + 8 + int.from_bytes(body8[0:4], "big")
                self._set_pcm("aiff", data_off, size - 8 - int.from_bytes(body8[0:4], "big"),
                              align, int(round(rate)), frames, comm, form=form)
                return
        raise RangeUnsupported("AIFF without an SSND chunk")

    def _open_dsf(self, head, base):
        """DSF: fixed 'DSD ' + 'fmt ' + 'data' chunks (64-bit sizes). The audio
        is block-interleaved, one block per channel in turn, so the frame
        grid is a group of `channels` blocks."""
        if len(head) < 92 or head[28:32] != b"fmt " or head[80:84] != b"data":
            raise RangeUnsupported("DSF without the standard fmt/data layout")
        f = head[40:80]
        fmt_id = int.from_bytes(f[4:8], "little")
        channels = int.from_bytes(f[12:16], "little")
        dsd_rate = int.from_bytes(f[16:20], "little")
        samples = int.from_bytes(f[24:32], "little")       # per channel, in bits
        block = int.from_bytes(f[32:36], "little")
        if fmt_id != 0 or not channels or not dsd_rate or not samples or not block:
            raise RangeUnsupported("DSF fmt chunk is not raw DSD")
        data_size = int.from_bytes(head[84:92], "little") - 12
        group = channels * block
        groups = data_size // group
        bits_per_group = block * 8
        if samples > groups * bits_per_group:
            raise RangeUnsupported("DSF sample count beyond its data chunk")
        # One "frame" = one block group; the rate is groups per second. The
        # tail is cut on that grid and the padding past `samples` in the
        # final block trimmed after the decode.
        self._set_pcm("dsf", base + 92, groups * group, group, dsd_rate, groups, head[:92],
                      channels=channels, block=block, dsd_rate=dsd_rate, samples=samples)
        self.native_rate = 44100
        self.duration_s = samples / dsd_rate
        self._decode_args = ["-ar", str(self.native_rate)]

    def _pcm_header(self, n_bytes, frames):
        """A minimal file header for `frames` frames (n_bytes of audio) in the
        source's own format, so ffmpeg decodes the cut tail exactly as it
        would the file."""
        p = self._pcm
        h = p["header"]
        if self.container == "wav":
            fmt = h + (b"\0" if len(h) & 1 else b"")
            riff = 4 + 8 + len(fmt) + 8 + n_bytes
            return (b"RIFF" + riff.to_bytes(4, "little") + b"WAVE" + b"fmt " + len(h).to_bytes(4, "little")
                    + fmt + b"data" + n_bytes.to_bytes(4, "little"))
        if self.container == "aiff":
            comm = bytearray(h)
            comm[2:6] = frames.to_bytes(4, "big")
            comm = bytes(comm) + (b"\0" if len(comm) & 1 else b"")
            fver = b"FVER" + (4).to_bytes(4, "big") + (0xA2805140).to_bytes(4, "big") if p["form"] == b"AIFC" else b""
            body = fver + b"COMM" + len(h).to_bytes(4, "big") + comm + b"SSND" + (8 + n_bytes).to_bytes(4, "big") + b"\0" * 8
            return b"FORM" + (4 + len(body) + n_bytes).to_bytes(4, "big") + p["form"] + body
        if self.container == "dsf":
            hdr = bytearray(h)
            bits = frames * p["block"] * 8
            pad = p["frames"] * p["block"] * 8 - p["samples"]  # zero bits after the last sample
            hdr[12:20] = (92 + n_bytes).to_bytes(8, "little")
            hdr[20:28] = (0).to_bytes(8, "little")          # no metadata chunk
            hdr[64:72] = (bits - pad).to_bytes(8, "little")
            hdr[84:92] = (12 + n_bytes).to_bytes(8, "little")
            return bytes(hdr)
        raise RangeUnsupported(f"no header builder for {self.container}")

    def _fetch_pcm_tail(self, seconds=OUTRO_SECONDS):
        p = self._pcm
        want = int(math.ceil((seconds + RANGED_PCM_LEAD_S) * p["rate"]))
        if self.container == "dsf":
            want = int(math.ceil((seconds + RANGED_PCM_LEAD_S) * p["dsd_rate"] / (p["block"] * 8)))
        frames = min(p["frames"], want)
        start = p["data_off"] + (p["frames"] - frames) * p["align"]
        n_bytes = frames * p["align"]
        if n_bytes > RANGED_TAIL_MAX_BYTES:
            raise RangeUnsupported(f"{self.container} tail would fetch {n_bytes} bytes")
        data, _ = http_range(self.url, start, start + n_bytes - 1)
        self.bytes_read += len(data)
        if len(data) != n_bytes:
            raise RangeUnsupported(f"{self.container} tail came back short ({len(data)} of {n_bytes} bytes)")
        if self.container == "dsf":
            # Decoded samples the cut holds, at the decode rate: everything
            # past `samples` is block padding.
            real_bits = frames * p["block"] * 8 - (p["frames"] * p["block"] * 8 - p["samples"])
            expect = int(round(real_bits * self.native_rate / p["dsd_rate"]))
        else:
            expect = frames
        self._pcm_hdr = self._pcm_header(n_bytes, frames)
        n = self._decode_tail(data, expect=expect)
        # A PCM decode is sample-exact; DSD resampling may differ by a few.
        if abs(n - expect) > (64 if self.container == "dsf" else 0):
            raise RangeUnsupported(f"{self.container} tail decoded {n} samples, expected {expect}")

    # -- the tail -------------------------------------------------------------
    def _fetch_tail(self, seconds=OUTRO_SECONDS):
        if self.duration_s <= 0:
            raise RangeUnsupported("unknown duration")
        bps = self.size / self.duration_s
        want = max(RANGED_TAIL_MIN_BYTES, int(bps * seconds * RANGED_TAIL_MARGIN))
        for _attempt in range(3):
            want = min(want, self.size)
            if want > RANGED_TAIL_MAX_BYTES:
                raise RangeUnsupported(f"tail would fetch {want} bytes")
            data, _ = http_range(self.url, suffix=want)
            self.bytes_read += len(data)
            n = self._decode_tail(data, whole=len(data) >= self.size)
            have_s = n / self.native_rate
            if want >= self.size:
                # The whole file came back, so the decode must reach its
                # header's length. Short of it the header or the file is off;
                # the capped download measures the real file instead of a
                # window that would start before the decoded audio.
                if have_s < self.duration_s - 1.0:
                    raise RangeUnsupported(
                        f"whole file decodes shorter than its header ({have_s:.1f} s of {self.duration_s:.1f} s)"
                    )
                return
            if have_s >= seconds + 0.5:
                return
            want *= 2
        raise RangeUnsupported("tail window would not decode to OUTRO_SECONDS")

    def _decode_tail(self, data, whole=False, expect=None):
        """Decode the tail bytes standalone to a native-rate WAV; returns the
        number of samples kept (after the MP3 end-padding trim).

        `whole`: the bytes are the entire file (a file smaller than the fetch).
        They are decoded as they are: the synthetic FLAC header is only for a
        tail cut from mid-stream. In front of a whole file it puts the file's
        own metadata, cover art included, where ffmpeg expects frames, and a
        large picture made it decode nothing at all (a 106 s, 245 KB FLAC
        decoded to 0 s)."""
        import soundfile as sf

        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            raise RangeUnsupported("ffmpeg not on PATH")
        if self._pcm:
            blob = self._pcm_hdr + data  # the synthetic PCM/DSD header
        else:
            blob = (self._flac_header + data) if self.container == "flac" and not whole else data
        fd, src = tempfile.mkstemp(prefix="swtail_", suffix=f".{self.container}")
        with os.fdopen(fd, "wb") as out:
            out.write(blob)
        if self._wav:
            try:
                os.remove(self._wav)
            except OSError:
                pass
        fd, wav = tempfile.mkstemp(prefix="swtail_", suffix=".wav")
        os.close(fd)
        try:
            subprocess.run(
                [ffmpeg, "-v", "error", "-y", "-f", self.container, "-i", src,
                 *self._decode_args, "-c:a", "pcm_f32le", "-f", "wav", wav],
                check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=FFMPEG_DECODE_TIMEOUT_S,
            )
        finally:
            try:
                os.remove(src)
            except OSError:
                pass
        try:
            info = sf.info(wav)
        except Exception as e:  # noqa: BLE001
            raise RangeUnsupported(f"tail bytes did not decode: {e}")
        if info.samplerate != self.native_rate:
            raise RangeUnsupported("decoded tail sample rate differs from the header")
        kept = max(0, info.frames - self._trim_end)
        if expect is not None:
            kept = min(kept, expect)  # DSD block padding past the last sample
        self._wav = wav
        self._wav_end_s = self.duration_s
        self._wav_start_s = self.duration_s - kept / self.native_rate
        return kept

    def load(self, librosa, sr, mono, offset=0.0, duration=None):
        if self._wav is None:
            raise RangeUnsupported("tail not fetched")
        if offset < self._wav_start_s - 1e-6:
            raise RangeUnsupported("window starts before the fetched tail")
        rel = max(0.0, offset - self._wav_start_s)
        dur = duration if duration is not None else self._wav_end_s - offset
        dur = min(dur, self._wav_end_s - offset)
        return load_audio(librosa, self._wav, sr=sr, mono=mono, offset=rel, duration=dur)

    def tail(self, librosa, seconds=None):
        import numpy as np

        seconds = OUTRO_SECONDS if seconds is None else float(seconds)
        offset = self.duration_s - seconds
        if offset < self._wav_start_s - 1e-6:
            # A wider window than was fetched (search_music_end): fetch again.
            try:
                if self._pcm:
                    self._fetch_pcm_tail(seconds)
                else:
                    self._fetch_tail(seconds)
            except RangeUnsupported as e:
                log(f"tail search stopped: {e}")
                return "tail-search-unavailable"
            if offset < self._wav_start_s - 1e-6:
                return "tail-search-unavailable"
        y_src, sr = self.load(librosa, sr=ANALYZE_SR, mono=False, offset=offset, duration=seconds)
        if y_src is None or np.shape(y_src)[-1] < ANALYZE_SR * seconds * 0.6:
            return "tail-not-reached"
        return y_src, sr, offset

    def clap_windows(self, librosa):
        raise RangeUnsupported("the ranged source serves the tail only")

    def describe(self):
        return {
            "kind": self.kind,
            "container": self.container,
            "duration_s": round(self.duration_s, 3),
            "complete": True,
            "size": self.size,
            "bytes_read": self.bytes_read,
        }

    def close(self):
        if self._wav:
            try:
                os.remove(self._wav)
            except OSError:
                pass

def parse_facets(value):
    if not isinstance(value, list) or not value:
        raise FacetRequestError("facets must be a non-empty list")
    names = []
    for v in value:
        if v not in FACET_NAMES:
            raise FacetRequestError(f"unknown facet {v!r} (known: {', '.join(FACET_NAMES)})")
        if v not in names:
            names.append(v)
    return names


def _ok(data):
    return {"status": "ok", "data": data}


def _unmeasurable(reason):
    return {"status": "unmeasurable", "reason": reason}


def _unavailable(reason):
    return {"status": "unavailable", "reason": reason}


def _failed(e):
    return {"status": "failed", "reason": str(e)[:500]}


STEM_WINDOWS = ("head", "tail")


def parse_stems_windows(raw):
    """The windows a `stems` facet request asks to separate (`stems_windows`):
    a non-empty list drawn from head and tail. Anything else, absent included,
    is None, which separates both windows as before. Lenient on purpose: a
    malformed value costs the old behaviour (a head separation the cache may
    not need), never a refused request."""
    if not isinstance(raw, list) or not raw or not all(w in STEM_WINDOWS for w in raw):
        return None
    return [w for w in STEM_WINDOWS if w in raw]


def analyze_facets(librosa, source, facets, stems_dir=None, want_tail_vocals=False, stems_require_marker=False,
                   whole_input=None, tail_window=None, stems_windows=None, source_size=None, structure_grid=None,
                   stems_device=None):
    """Compute exactly `facets` from an opened source. Each facet answers on
    its own: ok + data, unmeasurable + reason (this file can't give it at this
    version), unavailable + reason (this engine can't: no CLAP / no Demucs), or
    failed + reason (an exception, contained to that facet). Field names inside
    `data` are analyze()'s flat names, so the controller maps them the same way.

    Asking for a facet means asking for its model: clap force-loads CLAP and
    vocal/stems force-load Demucs, whatever the env defaults say; facets not
    asked for never load a model. `want_tail_vocals` asks a tail measured
    without the vocal or stems facets to carry the outro's vocal ranges too
    (one Demucs pass over the tail window only), as the flat response does
    when Demucs is loaded; it loads Demucs only when the tail was measured.

    With `stems_require_marker` a stems root without the marker (a share not
    mounted here) gets no stem writes, and `stems` answers unavailable rather
    than ok/failed, so the controller leaves the track unstamped; the marker
    is re-checked before each write, as in analyze().

    `whole_input` (a URL or a complete local path, see whole_file_input) is
    what the whole-file facets read: `edges` always, and `loudness`, which is
    then measured over the whole file at its native rate (v2). Without it
    `loudness` keeps the analysis window's figures (an older controller sends
    no stream URL) and `edges` is unmeasurable.

    `tail_window` (parse_tail_window: where the music stops, from the stored
    edges) places the tail window, and the Demucs tail with it, so it ends at
    the music instead of the file; edges measured in this same request place
    it too. A placed tail answers `tail_window: "edges"` and takes its
    trailing-silence fields from the edges.

    `stems_windows` (parse_stems_windows; None = both) names the windows the
    `stems` facet separates. Pick-time stems asks for the tail alone when the
    head is already cached (#2253), which saves a Demucs pass over the head.
    The `vocal` facet still needs the head, so asked for with it the head is
    separated (its stems written only when asked for). A tail-only answer is
    ok once the tail stems are written, and carries no `stems_cached` (that
    key is the head's)."""
    out = {}
    wanted = set(facets)
    whole_wanted = [f for f in WHOLE_FILE_FACETS if f in wanted and (f != "loudness" or whole_input)]
    if whole_wanted:
        out.update(whole_file_facets(whole_input, whole_wanted))
    placement = tail_window_from_edges(out.get("edges")) or parse_tail_window(tail_window)

    # Head window, decoded once with channels: head works off the mono
    # downmix, loudness off the real channels (issue #998).
    y_src = y = sr = None
    window = {"head"} | ({"loudness"} if "loudness" not in out else set())
    if wanted & window:
        try:
            y_src, sr = source.load(librosa, sr=ANALYZE_SR, mono=False, duration=ANALYZE_SECONDS)
            y = librosa.to_mono(y_src) if y_src is not None else None
            if y is None or len(y) == 0:
                raise RuntimeError("decoded empty audio")
        except Exception as e:  # noqa: BLE001 — independent windows may still decode
            for name in ("head", "loudness"):
                if name in wanted and name not in out:
                    out[name] = _failed(e)

    # Tail: needed for the tail facet itself and to gate the Demucs tail pass.
    outro = None
    tail_reason = None
    tail_span = None  # (offset_s, length_s) of a placed window
    if wanted & {"tail", "vocal", "stems"}:
        try:
            window = source.tail(librosa, placement) if placement else source.tail(librosa)
            if isinstance(window, str):
                tail_reason = window
            elif placement:
                outro, tail_span = placed_outro(window, placement, librosa)
                if outro is None:
                    tail_reason = "silent-tail-window"
            else:
                t_src, t_sr, t_off = window
                outro = facet_tail(t_src, t_sr, t_off, source.duration_s, librosa)
                if _needs_search(outro):
                    found = search_music_end(
                        lambda w: source.tail(librosa, seconds=w), source.duration_s, librosa
                    )
                    if found is not None:
                        outro = found
                if outro is None:
                    # The end was reached and decoded, but the whole window
                    # reads silent: the gap outlasts OUTRO_SECONDS, so where
                    # the music stops is outside what we looked at.
                    tail_reason = "silent-tail-window"
        except Exception as e:  # noqa: BLE001 — contained to the tail facet
            log(f"tail facet failed: {e}")
            if "tail" in wanted:
                out["tail"] = _failed(e)

    vocal_ranges = None
    if wanted & {"vocal", "stems"}:
        detector = get_vocal_detector(force=True)
        if detector is None:
            why = _vocal_error or "Demucs not installed (WITH_DEMUCS=0)"
            for f in ("vocal", "stems"):
                if f in wanted:
                    out[f] = _unavailable(why)
        else:
            load = lambda **kw: source.load(librosa, **kw)  # noqa: E731
            tail_load = (lambda **kw: source.load_tail(librosa, **kw)) if tail_span else load  # noqa: E731
            tail_dur = placement["duration_ms"] / 1000.0 if tail_span else source.duration_s
            stem_target = stems_dir if "stems" in wanted else None
            share_ok = stems_dir_to_write(stem_target, stems_require_marker) is not None
            if not share_ok:
                stem_target = None
            windows = STEM_WINDOWS if stems_windows is None else stems_windows
            skip_head_stems = "head" not in windows
            cache_errors = []
            stems_cached = None
            # Provenance of the stems written here (#2238, source_stamp).
            stamp = source_stamp(getattr(source, "src_path", None), getattr(source, "complete", None),
                                 getattr(source, "duration_s", None), source_size)
            tail_report = {}
            if "vocal" in wanted or not skip_head_stems:
                vocal_ranges, stems_cached = demucs_head(
                    detector, load, librosa, None if skip_head_stems else stem_target,
                    stems_require_marker, cache_errors=cache_errors, stamp=stamp, device=stems_device,
                )
            tail_vocals = False
            if outro is not None and "startMs" in outro and not outro.get("_searched") \
                    and ("tail" in windows or "vocal" in wanted):
                tail_vocals = demucs_tail(
                    detector, tail_load, librosa, tail_dur, outro,
                    stem_target if "tail" in windows else None, stems_require_marker,
                    cache_errors=cache_errors, window=tail_span,
                    file_size=stamp["file_size"], report=tail_report, device=stems_device,
                )
            if stem_target and stems_dir_to_write(stem_target, stems_require_marker) is None:
                share_ok = False
            if "vocal" in wanted:
                if vocal_ranges is None:
                    out["vocal"] = _failed("vocal activity failed (see analyzer log)")
                else:
                    data = {"vocal_ranges": vocal_ranges}
                    if tail_vocals:
                        data["tail_vocal_ranges"] = outro["vocalRanges"]
                        # Which window they describe: the controller merges
                        # them only into an outro on the same one.
                        if tail_span:
                            data["tail_window"] = "edges"
                    out["vocal"] = _ok(data)
            if "stems" in wanted:
                if not stems_dir:
                    out["stems"] = _unmeasurable("no-stems-dir")
                elif not share_ok:
                    out["stems"] = _unavailable(
                        f"stems root has no {STEMS_MARKER} marker (share not mounted here?)"
                    )
                elif cache_errors:
                    out["stems"] = _failed(cache_errors[0])
                elif skip_head_stems:
                    # Tail alone: ok only once its stems are on the share.
                    if outro is None or "startMs" not in outro:
                        out["stems"] = _unmeasurable(tail_reason or "tail-not-measured")
                    elif not tail_report.get("tail_stems_landed"):
                        out["stems"] = _failed("tail separation failed (see analyzer log)")
                    else:
                        out["stems"] = _ok({"tail_stems": True, "tail_stems_landed": True})
                elif stems_cached is None:
                    out["stems"] = _failed("separation failed (see analyzer log)")
                else:
                    # tail_stems_landed only when the tail was proven and asked
                    # for: False = it could have landed and did not, which the
                    # controller retries (stem-stamp-policy.ts); absent = no
                    # tail to cut (an unproven tail), nothing to retry.
                    # tail_stems keeps its old meaning (the tail separated).
                    data = {"stems_cached": stems_cached, "tail_stems": tail_vocals}
                    if "tail_stems_landed" in tail_report:
                        data["tail_stems_landed"] = tail_report["tail_stems_landed"]
                    out["stems"] = _ok(data)

    if "tail" in wanted and want_tail_vocals and outro is not None and "startMs" in outro \
            and not (wanted & {"vocal", "stems"}):
        detector = get_vocal_detector(force=True)
        if detector is not None:
            if tail_span:
                demucs_tail(detector, lambda **kw: source.load_tail(librosa, **kw), librosa,
                            placement["duration_ms"] / 1000.0, outro, window=tail_span)
            else:
                demucs_tail(detector, lambda **kw: source.load(librosa, **kw), librosa,
                            source.duration_s, outro)

    if "tail" in wanted and "tail" not in out:
        if outro is None:
            out["tail"] = _unmeasurable(tail_reason or "tail-not-measured")
        else:
            data = dict(outro)
            data.pop("_searched", None)
            lifted = {}
            if "tail_silence_ms" in data:
                lifted["tail_silence_ms"] = data.pop("tail_silence_ms")
                if "tail_start_ms" in data:
                    lifted["tail_start_ms"] = data.pop("tail_start_ms")
            if "tail_curve_unavailable" in data:
                lifted["tail_curve_unavailable"] = data.pop("tail_curve_unavailable")
            if tail_span:
                lifted["tail_window"] = "edges"
            out["tail"] = _ok({**lifted, **({"outro": data} if data else {})})

    if "head" in wanted and "head" not in out:
        try:
            head = facet_head(y, sr, librosa)
            # Same preference as analyze(): a measured first vocal range is a
            # truer intro than the energy heuristic.
            if vocal_ranges:
                head["intro_ms"] = int(float(vocal_ranges[0]["startMs"]))
            out["head"] = _ok(head)
        except Exception as e:  # noqa: BLE001
            out["head"] = _failed(e)

    if "loudness" in wanted and "loudness" not in out:
        try:
            loud = facet_loudness(y_src, sr)
            out["loudness"] = _ok(loud) if loud else _unmeasurable("no-loudness-meter")
        except Exception as e:  # noqa: BLE001
            out["loudness"] = _failed(e)

    if "clap" in wanted:
        embedder = get_embedder(force=True)
        if embedder is None:
            out["clap"] = _unavailable(_embed_error or "CLAP not installed (WITH_CLAP=0)")
        else:
            try:
                vec = facet_clap(embedder, source.clap_windows(librosa))
                out["clap"] = _ok({"audio_embedding": vec}) if vec is not None else _unmeasurable("no-decodable-window")
            except Exception as e:  # noqa: BLE001
                out["clap"] = _failed(e)

    # The whole-track beat grid reads the same whole-file input as edges and
    # loudness v2 (its own decode, mono at 22,050 Hz, for the model).
    if "grid" in wanted:
        out["grid"] = facet_grid(whole_input)
    # So does the per-bar structure, on the grid the controller sent.
    if "structure" in wanted:
        out["structure"] = facet_structure(whole_input, structure_grid)

    head = out.get("head", {}).get("data", {})
    outro = out.get("tail", {}).get("data", {}).get("outro")
    if head.get("grid_provenance") or (outro and outro.get("gridProvenance")):
        bind_grid_source(head, outro, source_fingerprint(
            getattr(source, "src_path", None), getattr(source, "complete", None)))
    return {name: out[name] for name in FACET_NAMES if name in out}


def open_source(librosa, req, facets):
    """Pick and open the source for a facet request. `ranged: true` with a url
    and facets that read only the tail tries RangedTailSource; anything it
    can't prove (no 206, unknown length, short track, …) falls back to the
    capped download, and the reason rides back in source.fallback."""
    fallback = None
    # A tail placed from the edges reads its own window (the local copy, or
    # just the window from the stream URL): the ranged end-of-file read and its
    # search are for an unplaced tail only.
    placed = parse_tail_window(req.get("tail_window")) is not None
    if req.get("ranged") and req.get("url") and set(facets) <= {"tail"} and not placed:
        ranged = RangedTailSource(req["url"])
        try:
            ranged.open(librosa)
            if ranged.duration_s <= OUTRO_SECONDS + 1.0:
                raise RangeUnsupported("short track (the capped download holds it whole)")
            return ranged, None
        except RangeUnsupported as e:
            ranged.close()
            fallback = str(e)
            log(f"ranged tail unavailable, using the capped download: {e}")
    elif req.get("ranged") and not placed:
        fallback = "ranged reads serve tail-only url requests"
    source = FileSource.from_request(url=req.get("url"), path=req.get("path"), complete=req.get("complete"),
                                     stream_url=req.get("stream_url"))
    try:
        source.open(librosa)
    except BaseException:
        source.close()
        raise
    return source, fallback


def track_whole_grid(cpu_tracker, audio, librosa, device):
    """Use a separate CUDA session so CPU picks never inherit its provider."""
    global _downbeat_gpu_tracker, _downbeat_gpu_last_used
    fallback_reason = None
    if device == "gpu" or (device == "auto" and os.environ.get("ANALYZE_DEVICE", "").strip().lower() != "cpu"):
        try:
            gpu_tracker = _downbeat_gpu_tracker
            if gpu_tracker is None:
                gpu_tracker = DownbeatTracker(BEAT_THIS_MODEL, DOWNBEAT_THREADS, device="gpu")
                gpu_tracker.load()
                if gpu_tracker.model_sha256 != cpu_tracker.model_sha256:
                    raise RuntimeError("Beat This model changed while loading CUDA")
                _downbeat_gpu_tracker = gpu_tracker
            beats, downbeats = gpu_tracker.track(audio, BT_SR, librosa)
            _downbeat_gpu_last_used = time.time()
            return beats, downbeats, "gpu", None
        except Exception as exc:  # noqa: BLE001 — explicitly report CPU fallback
            _downbeat_gpu_tracker = None
            fallback_reason = str(exc)[:400] or type(exc).__name__
    beats, downbeats = cpu_tracker.track(audio, BT_SR, librosa)
    return beats, downbeats, "cpu", fallback_reason


# A decode error this close to the end of the audio is a truncated last frame
# (the common MP3 case: "Header missing" on the final partial frame): every
# sample before it was decoded strictly, so the timestamps stay
# source-relative and the grid is kept. Anywhere earlier the strict refusal
# stands, since frames lost mid-file would shift every later timestamp.
# The end is the header's duration when the strict decode reaches it, else a
# lenient decode's length (a header 1.15 s past the audio, a Xing count a
# little off, refused 7 more in the backfill's retries): an MP3 without a Xing/VBR header has only an estimated
# duration, which probe_audio_format reports as unknown (fork backfill, 12 Dec:
# 1,419 of 1,426 refusals were MP3s, most of them with no trusted header).
# Measured on the fork's library: 27 of the first 29 MP3 refusals were on the
# last frame.
WHOLE_GRID_TAIL_ERROR_MS = 1000


def _decoded_ms(pcm):
    return len(pcm or b"") / 4 / BT_SR * 1000


# Fork (B47): a mid-file decode error in an MP3 is almost always a few frames
# whose header is corrupt ("Header missing"): the demuxer resyncs past them and
# a lenient decode comes out one frame (~26 ms) short per lost frame, which
# shifts every later beat. ffmpeg cannot put them back at their place: its MP3
# parser folds the corrupt bytes into a neighbouring packet and stamps the
# packets one frame apart, so the timestamps carry no gap for
# aresample=async to fill (measured: 3 lost frames left 52-78 ms of shift
# with async=1:min_hard_comp=0). So the tolerant decode works on the
# bitstream instead: it scans the frame chain, counts the frames each corrupt
# stretch held (its bytes over the neighbours' frame length; the Xing frame
# count settles VBR), puts that many SILENT frames of the stream's own layout
# in its place, and decodes the copy strictly. Every later sample keeps its
# source-relative time, and the copy must decode without a single error.
# Accepted only while the damage is small; the grid is stamped with what was
# filled (decodeRepair) so it stays visible. Beyond the bound, or on any other
# kind of error (FLAC, damaged frame data behind a valid header), the strict
# refusal stands and the note says how much was lost when it could be counted.
WHOLE_GRID_FILL_MAX_FRAMES = 10
WHOLE_GRID_FILL_MAX_MS = 300
# The filled copy's decoded length may differ from the header's duration by at
# most this many frames (encoder delay and padding move it by less than one).
WHOLE_GRID_FILL_LENGTH_FRAMES = 2
# The tolerant decode reads the file whole (a 2-hour 128 kbps mix is ~115 MB).
WHOLE_GRID_FILL_MAX_BYTES = 256 * 1024 * 1024

_MP3_KBPS = {
    True: (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0),
    False: (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0),
}
_MP3_RATES = {3: (44100, 48000, 32000), 2: (22050, 24000, 16000), 0: (11025, 12000, 8000)}


def mp3_frame_header(data, i):
    """(length, samples, rate, layout) of an MPEG Layer III frame header at
    data[i], else None. `layout` = (version, rate index), which a stream keeps
    in every frame. Pure."""
    if i + 4 > len(data):
        return None
    h = int.from_bytes(data[i:i + 4], "big")
    if (h >> 21) & 0x7FF != 0x7FF:
        return None
    version, layer, kbps_i, rate_i = (h >> 19) & 3, (h >> 17) & 3, (h >> 12) & 15, (h >> 10) & 3
    if version == 1 or layer != 1 or kbps_i in (0, 15) or rate_i == 3:
        return None
    mpeg1 = version == 3
    rate = _MP3_RATES[version][rate_i]
    length = (144 if mpeg1 else 72) * _MP3_KBPS[mpeg1][kbps_i] * 1000 // rate + ((h >> 9) & 1)
    return length, (1152 if mpeg1 else 576), rate, (version, rate_i)


def _id3v2_end(head):
    """Where a leading ID3v2 tag ends (0 without one), from its 10-byte header."""
    if len(head) >= 10 and head[:3] == b"ID3":
        return 10 + ((head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]) + (10 if head[5] & 0x10 else 0)
    return 0


def _mp3_audio_span(data):
    """(start, end) of the frame data: past an ID3v2 tag, before an ID3v1 one."""
    start = _id3v2_end(data)
    end = len(data)
    if end - start >= 128 and data[end - 128:end - 125] == b"TAG":
        end -= 128
    return min(start, end), end


def _mp3_xing_frames(data, offset, length):
    """The audio frame count a Xing/Info frame states, else None."""
    head = bytes(data[offset:offset + min(length, 64)])
    for tag in (b"Xing", b"Info"):
        k = head.find(tag)
        if k > 0 and k + 12 <= len(head) and int.from_bytes(head[k + 4:k + 8], "big") & 1:
            return int.from_bytes(head[k + 8:k + 12], "big")
    return None


def mp3_fill_plan(data):
    """Where an MP3's frame chain breaks and how many frames each break held.
    Returns None when the bytes are not a Layer III stream. Otherwise a dict:
    frames [(offset, length)] (the valid chain, Xing frame included), gaps
    [{"start", "end", "frames", "atMs"}] (bytes between two valid frames, or
    before the first one), samples (per frame), rate, xing (its frame count or
    None). A header is valid when the previous frame ends exactly on it, or
    when the next frame's header follows it on the same layout. Pure."""
    start, end = _mp3_audio_span(data)
    frames, gaps = [], []
    layout = None
    samples = rate = None
    gap_from = None
    i = start
    while i < end:
        h = mp3_frame_header(data, i)
        ok = False
        if h and h[0] > 4 and (layout is None or h[3] == layout):
            nxt = i + h[0]
            chained = gap_from is None and frames and frames[-1][0] + frames[-1][1] == i
            if chained or nxt >= end - 3:
                ok = nxt <= end
            else:
                h2 = mp3_frame_header(data, nxt)
                ok = bool(h2) and h2[3] == h[3]
        if ok:
            if layout is None:
                layout, samples, rate = h[3], h[1], h[2]
            if gap_from is not None:
                gaps.append({"start": gap_from, "end": i, "before": len(frames)})
                gap_from = None
            frames.append((i, h[0]))
            i += h[0]
        else:
            if gap_from is None:
                gap_from = i
            i += 1
    # Bytes after the last frame (a truncated last frame, an APE tag) are
    # left out of the copy: what they held is the tail case, not a hole.
    if len(frames) < 8:
        return None
    xing = _mp3_xing_frames(data, *frames[0])
    audio = len(frames) - (1 if xing is not None else 0)
    for g in gaps:
        k = g["before"]
        near = sorted(length for _, length in frames[max(0, k - 8):k + 8])
        typical = near[len(near) // 2]
        g["frames"] = max(0, round((g["end"] - g["start"]) / typical))
    # Bytes before a Xing frame are junk (the encoder writes that frame
    # first), never audio: dropped, not filled.
    inner = [g for g in gaps if not (xing is not None and g["before"] == 0)]
    for g in gaps:
        if g not in inner:
            g["frames"] = 0
    if xing is not None and inner:
        # The Xing frame count is the encoder's own: it settles a VBR
        # stream, where the neighbours' length is only a guess.
        missing = xing - audio
        counted = sum(g["frames"] for g in inner)
        if missing >= 0 and counted != missing:
            if len(inner) == 1:
                inner[0]["frames"] = missing
            else:
                total = sum(g["end"] - g["start"] for g in inner) or 1
                shares = [missing * (g["end"] - g["start"]) / total for g in inner]
                counts = [int(s) for s in shares]
                for j in sorted(range(len(inner)), key=lambda j: shares[j] - counts[j], reverse=True)[:missing - sum(counts)]:
                    counts[j] += 1
                for g, n in zip(inner, counts):
                    g["frames"] = n
    first_audio = 1 if xing is not None else 0
    filled = 0
    for g in gaps:
        g["atMs"] = round(max(0, g["before"] - first_audio + filled) * samples / rate * 1000)
        filled += g["frames"]
        del g["before"]
    return {"frames": frames, "gaps": gaps, "samples": samples, "rate": rate, "xing": xing,
            "start": start}


def mp3_silent_frame(data, like_offset):
    """A Layer III frame on the stream's own layout (version, rate, channel
    mode) at its highest bitrate, without CRC, whose side information is all
    zero: it decodes to one frame of silence, and its body leaves the bit
    reservoir full for the frame after it. Pure."""
    h = int.from_bytes(data[like_offset:like_offset + 4], "big")
    h = (h & ~(0xF << 12)) | (14 << 12)
    h = (h & ~(1 << 9)) | (1 << 16)
    head = h.to_bytes(4, "big")
    return head + bytes(mp3_frame_header(head, 0)[0] - 4)


def mp3_filled_copy(data, plan):
    """The MP3 with each gap replaced by its count of silent frames, the
    trailing bytes after the last frame left out. Pure."""
    out = bytearray(data[:plan["start"]])
    gaps = {g["end"]: g for g in plan["gaps"]}
    for offset, length in plan["frames"]:
        g = gaps.get(offset)
        if g:
            out += mp3_silent_frame(data, offset) * g["frames"]
        out += data[offset:offset + length]
    return bytes(out)


def whole_grid_fill_verdict(frames, filled_ms, decoded_ms, header_ms, frame_ms):
    """Whether a filled decode is close enough to the source to measure a grid
    on. Pure. The bound: at most WHOLE_GRID_FILL_MAX_FRAMES frames and
    WHOLE_GRID_FILL_MAX_MS of silence put back, and (when the header states a
    duration) a decoded length within WHOLE_GRID_FILL_LENGTH_FRAMES frames of
    it, so a stretch the frame count missed cannot pass."""
    if frames < 0 or frames > WHOLE_GRID_FILL_MAX_FRAMES or filled_ms > WHOLE_GRID_FILL_MAX_MS:
        return False
    if header_ms and abs(decoded_ms - header_ms) > WHOLE_GRID_FILL_LENGTH_FRAMES * frame_ms:
        return False
    return True


# Fork (B47 follow-up): why a whole-track grid refused a damaged file, as a
# code the controller records with the damage (beat-grid-damage-policy.ts
# GRID_DAMAGE_REASONS words it for the report). Every refusal carries one, so
# every refusal is recorded, held and reported.
#   unsupported  not an MP3 the tolerant decode can read (FLAC, too large)
#   uncounted    an MP3 whose frame chain shows no break to fill (bad frame
#                data behind a valid header)
#   too-damaged  more frames lost than the bound puts back
#   still-errors the filled copy still fails the strict decode
#   length-off   the filled copy is not the length the header states
#   truncated    the audio ends well before the header's duration (a cut-off
#                file: nothing is missing in the middle, the end is gone)
WHOLE_GRID_REFUSAL_REASONS = ("unsupported", "uncounted", "too-damaged", "still-errors", "length-off", "truncated")


def _read_whole_mp3(path):
    """The bytes of an MP3 the tolerant decode may read whole, else None:
    past an ID3v2 tag, its first 64 KiB must hold a chain of Layer III frames,
    and the file must fit WHOLE_GRID_FILL_MAX_BYTES."""
    try:
        with open(path, "rb") as f:
            f.seek(_id3v2_end(f.read(10)))
            if mp3_fill_plan(f.read(1 << 16)) is None or os.fstat(f.fileno()).st_size > WHOLE_GRID_FILL_MAX_BYTES:
                return None
            f.seek(0)
            return f.read()
    except (OSError, MemoryError):
        return None


def mp3_frames_missing(path):
    """How many audio frames an MP3's Xing/Info count states beyond the frames
    the file holds (a truncated file's loss), else None (not an MP3 read
    whole, no frame count, none missing)."""
    data = _read_whole_mp3(path)
    plan = mp3_fill_plan(data) if data else None
    if not plan or plan["xing"] is None:
        return None
    missing = plan["xing"] - (len(plan["frames"]) - 1) - sum(g["frames"] for g in plan["gaps"])
    return missing if missing > 0 else None


def whole_grid_short_note(note, path, decoded_ms, header_ms):
    """The decode note of a recording that decoded well short of its header's
    duration (decoded_short_of): the end of the audio is missing, so it is a
    refusal like any other, recorded with where the audio stops and how much
    is gone. Mutates `note`."""
    frames = mp3_frames_missing(path)
    note.update(kind=note.get("kind") if note.get("kind") == "mid" else "tail",
                atMs=round(decoded_ms), endMs=round(header_ms), lostMs=max(0, round(header_ms - decoded_ms)),
                positionsMs=[round(decoded_ms)], tolerated=False, reason="truncated")
    if frames is not None:
        note["lostFrames"] = frames
    else:
        note.pop("lostFrames", None)


class WholeGridRefused(Exception):
    """A whole-track grid refused after the decode (its note says why)."""


def whole_grid_tolerant_pcm(path, header_ms, cmd, note):
    """The B47 tolerant decode of an MP3 the strict decode refused mid-file:
    the copy with silent frames in place of the corrupt ones, decoded with
    the strict command. Returns the PCM when within the bound, else None.
    Fills `note` with lostFrames / lostMs / positionsMs whenever the frames
    could be counted, `tolerated` with the verdict, and on a refusal the
    `reason` (WHOLE_GRID_REFUSAL_REASONS)."""
    data = _read_whole_mp3(path)
    if data is None:
        note["reason"] = "unsupported"
        return None
    try:
        plan = mp3_fill_plan(data)
    except MemoryError:
        plan = None
    if plan is None or not plan["gaps"]:
        note["reason"] = "uncounted"
        return None
    frames = sum(g["frames"] for g in plan["gaps"])
    frame_ms = plan["samples"] / plan["rate"] * 1000
    lost_ms = round(frames * frame_ms)
    holes = [g for g in plan["gaps"] if g["frames"] > 0]
    note.update(lostFrames=frames, lostMs=lost_ms, positionsMs=[g["atMs"] for g in holes][:50], tolerated=False)
    if not whole_grid_fill_verdict(frames, lost_ms, None, None, frame_ms):
        note["reason"] = "too-damaged"
        return None
    fd, copy = tempfile.mkstemp(prefix="swgridfill_", suffix=".mp3")
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(mp3_filled_copy(data, plan))
        filled_cmd = [copy if c == path else c for c in cmd]
        try:
            pcm = subprocess.run(filled_cmd, capture_output=True, check=True, timeout=WHOLE_FILE_TIMEOUT_S).stdout
        except (OSError, subprocess.SubprocessError):
            note["reason"] = "still-errors"
            return None
    finally:
        try:
            os.remove(copy)
        except OSError:
            pass
    if not whole_grid_fill_verdict(frames, lost_ms, _decoded_ms(pcm), header_ms, frame_ms):
        note["reason"] = "length-off"
        return None
    note["tolerated"] = True
    return pcm


def whole_grid_repair_stamp(note):
    """The grid's provenance of a tolerant decode: how many frames of silence
    were put back, how long they last and where. Pure."""
    return {"frames": int(note.get("lostFrames") or 0), "ms": int(note.get("lostMs") or 0),
            "positionsMs": [int(p) for p in note.get("positionsMs") or []]}


def whole_grid_pcm(path, header_ms, note=None):
    """The strict (-xerror) mono decode for a whole-track grid. A decode that
    fails within WHOLE_GRID_TAIL_ERROR_MS of the audio's end keeps what it
    decoded; a mid-file failure is decoded again tolerantly (B47:
    whole_grid_tolerant_pcm) and kept when the damage is within the bound;
    any other failure raises as before. A decode error fills `note` (a dict)
    with where it was: {"kind": "tail" | "mid", "atMs", "endMs"}, plus, for a
    mid-file error whose lost frames could be counted, lostFrames, lostMs,
    positionsMs and tolerated, which the facet reports so the operator can
    list the damaged files."""
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", path, "-map", "0:a:0",
           "-ac", "1", "-ar", str(BT_SR), "-f", "f32le", "pipe:1"]
    note = {} if note is None else note

    def mid(at_ms, end_ms, error):
        note.update(kind="mid", atMs=at_ms, endMs=end_ms)
        pcm = whole_grid_tolerant_pcm(path, header_ms, cmd, note)
        if pcm is None:
            raise error from None
        return pcm

    try:
        return subprocess.run(cmd, capture_output=True, check=True, timeout=WHOLE_FILE_TIMEOUT_S).stdout
    except subprocess.CalledProcessError as e:
        decoded_ms = _decoded_ms(e.stdout)
        if decoded_ms <= 0:
            return mid(0, header_ms, e)
        if header_ms and header_ms - decoded_ms <= WHOLE_GRID_TAIL_ERROR_MS:
            note.update(kind="tail", atMs=round(decoded_ms), endMs=header_ms)
            return e.stdout
        # No header duration, or one the audio does not reach (a Xing frame
        # count a little off, or an encoder's padding): the audio ends where
        # a lenient decode ends.
        lenient = [c for c in cmd if c != "-xerror"]
        try:
            end_ms = _decoded_ms(subprocess.run(lenient, capture_output=True, timeout=WHOLE_FILE_TIMEOUT_S).stdout)
        except (OSError, subprocess.SubprocessError):
            return mid(round(decoded_ms), header_ms, e)
        if end_ms and end_ms - decoded_ms <= WHOLE_GRID_TAIL_ERROR_MS:
            note.update(kind="tail", atMs=round(decoded_ms), endMs=round(end_ms))
            return e.stdout
        return mid(round(decoded_ms), round(end_ms) if end_ms else header_ms, e)


def whole_beat_grid_facet(librosa, req, name):
    """Measure or identify the complete recording without a window or stems pass."""
    opt_in = req.get("whole_beat_grid_opt_in") is True
    if DOWNBEATS != "beat-this" and not opt_in:
        return _unavailable("Beat This is off")
    device = req.get("beat_grid_device", "cpu")
    if device not in ("auto", "cpu", "gpu"):
        return _failed("beat_grid_device must be auto, cpu or gpu")
    owned = False
    path = None
    source = None
    started = time.monotonic()
    decode_note = {}
    try:
        if req.get("path") and req.get("complete") is True:
            path = req["path"]
        elif req.get("stream_url") or req.get("url"):
            path, _ = fetch_audio(req.get("stream_url") or req["url"], whole=True)
            owned = True
        else:
            return _unavailable("no complete recording")
        source = source_fingerprint(path, True)
        if not source or source["bytes"] == 0:
            return _failed("recording fingerprint unavailable")
        if name == "beat_grid_source" or req.get("beat_grid_source") == source:
            return _ok({"beat_grid_source": source})

        if name == "stem_beats_cues":
            grid = req.get("stem_beats_grid")
            if not isinstance(grid, dict) or grid.get("source") != source:
                return _failed("Stem Beats requires a source-matched whole-track grid")
            duration_ms = grid.get("durationMs")
            if type(duration_ms) is not int or not 0 < duration_ms <= 1_200_000:
                return _failed("Stem Beats requires a recording of at most 20 minutes")
            tracker = None
            model = None
        if name == "beat_grid":
            tracker = get_downbeat_tracker(whole_grid_opt_in=opt_in)
            model = model_name_for_sha256(tracker.model_sha256) if tracker else None
            if tracker is None or model is None:
                return _unavailable("A supported Beat This model is unavailable")
        import numpy as np

        decode_started = time.monotonic()
        header_ms = probe_audio_format(path).duration_ms
        pcm = whole_grid_pcm(path, header_ms, decode_note)
        audio = np.frombuffer(pcm, dtype="<f4")
        duration_s = len(audio) / BT_SR
        duration_ms = round(duration_s * 1000)
        if duration_ms <= 0 or not np.all(np.isfinite(audio)):
            return _failed("no decodable audio")
        if decoded_short_of(header_ms, duration_ms):
            # Fork (B47 follow-up): a refusal like any other, so it carries
            # its note and the fingerprint (the except below) and is recorded.
            whole_grid_short_note(decode_note, path, duration_ms, header_ms)
            raise WholeGridRefused("the recording decoded short of its header duration")
        if name == "stem_beats_cues":
            from stem_beats_cues import cues_from_whole_grid

            cues = cues_from_whole_grid(grid, source, audio, BT_SR)
            if not owned and source != source_fingerprint(path, True):
                return _failed("recording changed during cue fitting")
            return _ok({"stem_beats_cues": cues})

        grid_started = time.monotonic()
        beats, downbeats, measured_device, fallback_reason = track_whole_grid(tracker, audio, librosa, device)
        grid_finished = time.monotonic()
        # The tracker allows one frame of endpoint rounding. Store only
        # markers within the measured portion of the decoded recording.
        beats_ms = [round(float(t) * 1000) for t in beats if t <= duration_s]
        downbeats_ms = [round(float(t) * 1000) for t in downbeats if t <= duration_s]
        if not owned and source != source_fingerprint(path, True):
            return _failed("recording changed during measurement")
        # Fork: the half-bar drop, measured here where the audio is.
        try:
            half_bar_drop = whole_grid_half_bar_drop(audio, BT_SR, beats_ms, downbeats_ms)
        except Exception as ex:  # noqa: BLE001 — the grid still ships; its bars stay held
            log(f"whole grid: drop detection failed ({ex}); the bar line stays the majority's")
            half_bar_drop = None
        return _ok({"beat_grid_device": measured_device, "beat_grid_fallback_reason": fallback_reason,
                    **({"decode_error": decode_note} if decode_note else {}),
                    "beat_grid_timings": {"decodeMs": round((grid_started - decode_started) * 1000),
                                          "gridMs": round((grid_finished - grid_started) * 1000),
                                          "totalMs": round((time.monotonic() - started) * 1000)},
                    "whole_beat_grid": {
            "status": "ready" if len(beats_ms) >= 4 and len(downbeats_ms) >= 2 else "sparse",
            "version": 1, "backend": "beat-this-onnx", "model": model, "modelSha256": tracker.model_sha256,
            "preprocessingVersion": PREPROCESSING_VERSION,
            "durationMs": duration_ms, "beatsMs": beats_ms, "downbeatsMs": downbeats_ms, "source": source,
            **({"halfBarDrop": half_bar_drop} if half_bar_drop is not None else {}),
            # Fork (B47): the frames a tolerant decode filled with silence.
            **({"decodeRepair": whole_grid_repair_stamp(decode_note)} if decode_note.get("tolerated") else {}),
        }})
    except Exception as e:  # noqa: BLE001 — failed measurements remain retryable
        failed = _failed(e)
        if decode_note:
            # Fork (B47): the fingerprint rides with a decode refusal, so the
            # controller can hold its verdict until the file itself changes.
            failed["data"] = {"decode_error": decode_note,
                              **({"beat_grid_source": source} if source else {})}
        return failed
    finally:
        _remove_owned_download(owned, path)


def restore_pick_window(destination, window, side, start, end, source, edge_samples):
    cache_key = window.get("cacheKey")
    if not isinstance(cache_key, str) or not re.fullmatch(r"[0-9a-f]{64}", cache_key):
        return False
    workspace = os.path.dirname(destination)
    parent = os.path.dirname(workspace)
    feature = os.path.dirname(parent)
    if (not os.path.basename(workspace).startswith(".pick-")
            or os.path.basename(parent) != "pick-time" or os.path.basename(feature) != "stembeats"):
        return False
    model_key = hashlib.sha256(DEMUCS_MODEL.encode()).hexdigest()
    retained = os.path.join(os.path.dirname(feature), f".pick-window-v1-{cache_key}-{model_key}")
    names = [f"{side}-{stem}.flac" for stem in ("drums", "bass", "other", "vocals")]
    if edge_samples:
        names.append("original-edge.flac")
    try:
        if os.path.islink(retained) or not os.path.isdir(retained):
            return False
        manifest = os.path.join(retained, "window.json")
        if os.path.islink(manifest) or not os.path.isfile(manifest):
            return False
        with open(manifest, encoding="utf-8") as file:
            metadata = json.load(file)
        canonical = {key: value for key, value in metadata.items() if key != "model"}
        encoded = json.dumps(canonical, ensure_ascii=False, separators=(",", ":")).encode()
        if metadata.get("model") != DEMUCS_MODEL or hashlib.sha256(encoded).hexdigest() != cache_key:
            return False
        expected = dict(side=side, startSample=start, endSample=end, sha256=source["sha256"],
                        bytes=source["bytes"], edgeSamples=edge_samples)
        if any(metadata.get(key) != value for key, value in expected.items()):
            return False
        files = [os.path.join(retained, name) for name in names]
        if any(os.path.islink(file) or not os.path.isfile(file) or os.path.getsize(file) == 0 for file in files):
            return False
        for file, name in zip(files, names):
            with shared_output(os.path.join(destination, name)) as tmp:
                shutil.copyfile(file, tmp)
        return True
    except (OSError, ValueError, AttributeError):
        return False


def stem_beats_window_facet(librosa, req):
    """Separate a source-bound, sample-exact window into a private workspace."""
    import numpy as np
    import soundfile as sf

    device = req.get("stems_device")
    window = req.get("stem_beats_window")
    if not isinstance(window, dict):
        return _failed("missing Stem Beats window")
    side, start, end = (window.get(k) for k in ("side", "startSample", "endSample"))
    source = window.get("source")
    destination = window.get("destination")
    edge_samples = window.get("originalEdgeSamples", 0)
    if (side not in ("head", "tail") or type(start) is not int or type(end) is not int
            or not 0 <= start < end <= 1200 * DEMUCS_SR or end - start > 120 * DEMUCS_SR
            or type(edge_samples) is not int or not 0 <= edge_samples <= min(end - start, 8 * DEMUCS_SR)
            or not isinstance(source, dict) or source.get("complete") is not True
            or not isinstance(destination, str) or not os.path.isabs(destination)
            or os.path.basename(destination) != side):
        return _failed("invalid Stem Beats window")
    marker = os.path.join(os.path.dirname(destination), ".subwave-stembeats")
    if not os.path.isfile(marker) or not os.path.isdir(destination):
        return _failed("Stem Beats workspace is unavailable to the analyzer")

    owned = False
    path = None
    try:
        started = time.perf_counter()
        if req.get("path") and req.get("complete") is True:
            path = req["path"]
        elif req.get("url"):
            path, owned = fetch_audio(req["url"], whole=True)
        else:
            return _failed("Stem Beats requires a complete recording")
        if source_fingerprint(path, True) != source:
            return _failed("Stem Beats source differs from the planned recording")
        source_ms = round((time.perf_counter() - started) * 1000)
        if restore_pick_window(destination, window, side, start, end, source, edge_samples):
            return _ok({"stem_beats_window": {
                "side": side, "startSample": start, "endSample": end, "source": source,
                "sampleRate": DEMUCS_SR, "model": DEMUCS_MODEL,
                "sourceMs": source_ms, "extractionMs": 0,
            }})
        started = time.perf_counter()
        counted = extract_window_by_count(path, start / DEMUCS_SR, (end - start) / DEMUCS_SR)
        try:
            audio, sr = load_audio(librosa, counted, sr=DEMUCS_SR, mono=False)
        finally:
            os.remove(counted)
        if sr != DEMUCS_SR or np.shape(audio) != (2, end - start):
            return _failed("decoded Stem Beats window is incomplete")
        detector = get_vocal_detector(force=True)
        if detector is None:
            return _unavailable("Demucs unavailable")
        original_edge = None
        if edge_samples:
            original_edge = (audio[:, :edge_samples] if side == "tail" else audio[:, -edge_samples:]).copy()
        stems = detector.separate(audio, device=device) if device else detector.separate(audio)
        if set(stems) != {"drums", "bass", "other", "vocals"} or any(
                np.shape(data) != np.shape(audio) or not np.isfinite(data).all() for data in stems.values()):
            return _failed("invalid Stem Beats separation output")
        if not owned and source_fingerprint(path, True) != source:
            return _failed("Stem Beats source changed during separation")
        if not os.path.isfile(marker):
            return _failed("Stem Beats workspace was released")
        for name, data in stems.items():
            # A timed-out caller may have removed the workspace. Never recreate it.
            with shared_output(os.path.join(destination, f"{side}-{name}.flac")) as tmp:
                sf.write(tmp, data.T, DEMUCS_SR, subtype="PCM_16", format="FLAC")
        if original_edge is not None:
            with shared_output(os.path.join(destination, "original-edge.flac")) as tmp:
                sf.write(tmp, original_edge.T, DEMUCS_SR, subtype="PCM_16", format="FLAC")
        return _ok({"stem_beats_window": {
            "side": side, "startSample": start, "endSample": end, "source": source,
            "sampleRate": DEMUCS_SR, "model": DEMUCS_MODEL,
            "sourceMs": source_ms, "extractionMs": round((time.perf_counter() - started) * 1000),
        }})
    except Exception as exc:  # noqa: BLE001 — optional preparation may fail independently
        return _failed(exc)
    finally:
        _remove_owned_download(owned, path)


def stem_beats_audition_facet(req):
    try:
        from stem_beats_audition import render
        return _ok({"stem_beats_audition": render(req.get("stem_beats_audition") or {})})
    except Exception as exc:  # noqa: BLE001 — audition errors do not stop analysis
        return _failed(exc)


def analyze_facet_request(librosa, req):
    """The worker's facet entry point: parse, open the source, compute, close.
    Raises FacetRequestError for a malformed request. Fetch / source-open
    failures fail the request; window failures stay inside their facets."""
    requested = req.get("facets")
    stems_device = req.get("stems_device")
    if stems_device is not None and (stems_device != "cpu" or requested not in (["stems"], ["stem_beats_window"])):
        raise FacetRequestError("CPU stem extraction is only supported on stem-only requests")
    if requested == ["stem_beats_audition"]:
        return {"facets": {"stem_beats_audition": stem_beats_audition_facet(req)}}
    if requested == ["stem_beats_window"]:
        return {"facets": {"stem_beats_window": stem_beats_window_facet(librosa, req)}}
    if requested in (["beat_grid"], ["beat_grid_source"], ["stem_beats_cues"]):
        name = requested[0]
        return {"facets": {name: whole_beat_grid_facet(librosa, req, name)}}
    facets = parse_facets(requested)
    # The whole-file facets stream the music server's URL (or read a local
    # copy known to be complete); `stream_url` rides along with a path request.
    whole_input = whole_file_input(req.get("path"), req.get("complete"), req.get("stream_url") or req.get("url"))
    if all(f in WHOLE_FILE_LANE_FACETS or f == "grid" for f in facets):
        # Nothing here needs the capped download the window facets decode:
        # fetching it would read up to ANALYZE_MAX_BYTES for no use. The grid
        # streams the whole file too (its own mono decode, for the model); it
        # never reaches the one-shot --whole-file lane, which holds no model.
        # The structure does, on the grid the request carries.
        result = whole_file_facets(whole_input, facets)
        if "grid" in facets:
            result["grid"] = facet_grid(whole_input, raw_beats=req.get("grid_raw_beats") is True)
        if "structure" in facets:
            result["structure"] = facet_structure(whole_input, req.get("structure_grid"))
        edges = result.get("edges") or {}
        dur_ms = (edges.get("data") or {}).get("decoded_duration_ms") or \
            ((result.get("structure") or {}).get("data") or {}).get("decoded_ms")
        return {
            "facets": {name: result[name] for name in FACET_NAMES if name in result},
            "source": {"kind": "whole-file", "duration_s": round(dur_ms / 1000.0, 3) if dur_ms else None,
                       "complete": True},
        }
    source, fallback = open_source(librosa, req, facets)
    try:
        result = analyze_facets(
            librosa, source, facets, stems_dir=req.get("stems_dir"),
            want_tail_vocals=req.get("tail_vocals") is True,
            stems_require_marker=req.get("stems_require_marker") is True,
            whole_input=whole_input,
            tail_window=req.get("tail_window"),
            stems_windows=parse_stems_windows(req.get("stems_windows")),
            stems_device=stems_device,
            source_size=req.get("source_size"),
            structure_grid=req.get("structure_grid"),
        )
        described = source.describe()
        if fallback:
            described["fallback"] = fallback
        return {"facets": result, "source": described}
    finally:
        source.close()

def whole_file_once(stream_in, stream_out):
    """One-shot whole-file lane: `analyze_worker.py --whole-file` reads ONE
    facet request (whole-file facets only) from stdin and prints one answer
    line. No librosa and no model are imported, so it starts in tens of
    milliseconds and the sidecar can run many side by side, outside the pool
    whose workers hold CLAP/Demucs."""
    try:
        req = json.loads(stream_in.readline() or "{}")
        facets = parse_facets(req.get("facets"))
        if not all(f in WHOLE_FILE_LANE_FACETS for f in facets):
            raise FacetRequestError(f"--whole-file serves only the whole-file facets ({', '.join(WHOLE_FILE_LANE_FACETS)})")
        out = {"ok": True, **analyze_facet_request(None, req)}
    except Exception as e:  # noqa: BLE001 — reported, never a traceback
        out = {"ok": False, "error": redact_urls(str(e))[:500]}
    stream_out.write(json.dumps(out) + "\n")
    stream_out.flush()


@contextlib.contextmanager
def stem_cache_lease(req):
    # Hold the actual worker's read lease even if its HTTP caller times out.
    filename = req.get("stem_cache_gate")
    if not filename:
        yield
        return
    import sqlite3
    from pathlib import Path

    if not isinstance(filename, str) or not os.path.isabs(filename) or os.path.basename(filename) != "stem-cache-gate.db":
        raise ValueError("Invalid stem cache gate")
    with contextlib.closing(sqlite3.connect(Path(filename).as_uri() + "?mode=ro", uri=True, timeout=0)) as db:
        db.execute("BEGIN")
        db.execute("SELECT count(*) FROM sqlite_master").fetchone()
        yield


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "--whole-file":
        sys.stderr = RedactingStream(sys.stderr)
        whole_file_once(sys.stdin, sys.stdout)
        return

    try:
        import librosa  # noqa: F401
        import numpy  # noqa: F401
    except Exception as e:  # pragma: no cover
        emit({"id": None, "ok": False, "fatal": True, "error": f"import failed: {e}"})
        sys.exit(1)

    # Pre-warm the CLAP model (when enabled) BEFORE announcing ready, so the
    # one-time model download / load is paid during boot rather than on the
    # first /analyze — which would otherwise risk the request timeout and a
    # cascade while later requests queue behind a still-loading worker. A load
    # failure here just disables embeddings (get_embedder caught it); the worker
    # still boots and analyses bpm/key. The sidecar imposes no ready timeout; a
    # local-venv boot that exceeds its ready window simply restarts and finds
    # the weights cached the second time.
    if EMBED_ENABLED:
        log("ANALYZE_AUDIO_EMBEDDING on — loading CLAP model...")
        get_embedder()
    if VOCAL_ENABLED:
        log("ANALYZE_VOCAL_ACTIVITY on — loading Demucs model...")
        get_vocal_detector()
    # Loaded at boot so a missing model or onnxruntime is in the log before
    # the first track rather than in the middle of a pass. Fractions of a
    # second; a failure here just means librosa's grid (get_downbeat_tracker).
    if DOWNBEATS:
        log(f"ANALYZE_DOWNBEATS={DOWNBEATS} — loading the downbeat model...")
        get_downbeat_tracker()

    # Tell the controller whether this worker can actually emit "sounds-like"
    # audio embeddings, so the admin UI can warn *before* a fruitless run rather
    # than after the fingerprint bar stays at 0. Capable = the CLAP libs are
    # present (image built WITH_CLAP=1) and we haven't already hit a hard load
    # failure. find_spec avoids importing torch when embeddings are off.
    audio_capable = (not _embed_failed) and (
        _embedder is not None
        or all(importlib.util.find_spec(m) is not None for m in ("torch", "transformers"))
    )
    # Same probe for vocal activity — the demucs + torch libs present (image
    # built WITH_DEMUCS=1) and no hard load failure yet.
    vocal_capable = (not _vocal_failed) and (
        _vocal_detector is not None
        or all(importlib.util.find_spec(m) is not None for m in ("torch", "demucs"))
    )
    # Text-tower probe: unlike onnx-mode audio (which runs without torch), the
    # text tower always needs torch + transformers, in both backend modes.
    text_capable = (not _embed_failed) and all(
        importlib.util.find_spec(m) is not None for m in ("torch", "transformers")
    )

    ready = {
        "id": None,
        "ready": True,
        "audio_embedding_capable": audio_capable,
        "vocal_activity_capable": vocal_capable,
        # Version signal as much as a capability: only workers that compute
        # tail vocal ranges (outro.vocalRanges) emit this key at all, so the
        # controller can gate the tail-vocal backfill widening on `=== true`
        # and a stale sidecar image never causes re-analysis churn.
        "tail_vocal_capable": vocal_capable,
        "text_embedding_capable": text_capable,
        # Version signal: this worker understands {"facets": [...]} requests.
        "facets_capable": True,
        # This worker reads tail-only facet requests by HTTP Range ("ranged").
        "ranged_tail_capable": True,
        # The whole-file facets (loudness v2, edges) need an ffmpeg binary;
        # older workers never emit the key.
        "whole_file_capable": shutil.which("ffmpeg") is not None,
        # Version signal: whole-file loudness answers carry `loudness_curve`.
        # Older workers never emit the key; the controller re-plans a v2
        # figure stored without a curve only on `=== true`.
        "loudness_curve_capable": shutil.which("ffmpeg") is not None,
        # The whole-track beat grid (Beat This!, heavy images). Libraries
        # installed, not yet loaded: a failed load rides back as
        # capability_loss()["beat_grid"]. Older workers never emit the key.
        "grid_capable": grid_capable() and shutil.which("ffmpeg") is not None,
        # The per-bar structure (numpy + scipy + ffmpeg, no model). Older
        # workers never emit the key; the controller plans it only on true.
        "structure_capable": structure_capable(),
        # Version signal: whole-file loudness answers carry `fine_levels`
        # (loudness v3). Older workers never emit the key; the controller
        # re-plans a figure stored without them only on `=== true`.
        "fine_levels_capable": shutil.which("ffmpeg") is not None,
        # Version signal: tail answers carry the short-term loudness curve
        # (tail v3). Older workers never emit the key; the controller re-plans
        # a placed tail stored without a curve only on `=== true`.
        "tail_loudness_curve_capable": tail_loudness_curve_capable(),
    }
    # Which tracker draws the bar grid, present only when one is configured
    # AND loaded, so a default worker's ready line is byte-identical. Nothing
    # reads it yet; it is the signal an automatic re-grid would key on.
    if _downbeat_tracker is not None:
        ready["downbeats"] = DOWNBEATS
    log("ready")
    emit(ready)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            emit({"id": None, "ok": False, "error": f"bad json: {e}"})
            continue
        rid = req.get("id")
        # Transition render (feature: stem-blend transitions) — dispatched by
        # op key; a pure mix of cached stems, seconds of CPU, no model.
        if req.get("op") == "render_transition":
            try:
                with stem_cache_lease(req):
                    result = render_transition(req)
                emit({"id": rid, **result})
            except Exception as e:  # noqa: BLE001 — one bad render never kills the worker
                emit({"id": rid, "ok": False, "error": str(e)})
            continue
        # Text-embedding request — {"texts": ["...", ...]} instead of url/path.
        # An explicit text request force-loads CLAP like embed:true does (the
        # caller asked for the shared audio-text space; env default irrelevant).
        texts = req.get("texts")
        if texts is not None:
            if (
                not isinstance(texts, list)
                or not texts
                or len(texts) > 64
                or not all(isinstance(t, str) and t.strip() for t in texts)
            ):
                emit({"id": rid, "ok": False, "error": "texts must be 1-64 non-empty strings"})
                continue
            with _model_lock:
                embedder = get_embedder(force=True)
                if embedder is None:
                    emit({"id": rid, "ok": False, "error": "CLAP unavailable (load failed or libs absent)"})
                    continue
                try:
                    emit({"id": rid, "ok": True, "text_embeddings": embedder.embed_texts(texts)})
                except Exception as e:  # noqa: BLE001 — one bad request never kills the worker
                    emit({"id": rid, "ok": False, "error": str(e)})
                # Re-stamp on the way out so the clock reads from the END of the
                # work, not its start. get_embedder() stamped on entry.
                _touch_heavy()
            continue
        url = req.get("url")
        path = req.get("path")
        facets = req.get("facets")
        if not url and not path and facets != ["stem_beats_audition"]:
            emit({"id": rid, "ok": False, "error": "missing url or path"})
            continue
        try:
            import librosa

            # No unconditional clock stamp here: this is the general request
            # path and a lean bpm/key pass must NOT keep CLAP/Demucs pinned
            # (#1204). The heavy clock is stamped inside get_embedder /
            # get_vocal_detector; _model_lock is what keeps an unload from
            # racing this request.
            with stem_cache_lease(req):
                heavy_before = _heavy_last_used
                if facets is not None:
                    with _model_lock:
                        result = analyze_facet_request(librosa, req)
                        if _heavy_last_used != heavy_before:
                            _touch_heavy()
                    emit({"id": rid, "ok": True, **result})
                    continue
                with _model_lock:
                    result = analyze(
                        librosa, url=url, path=path,
                        embed=req.get("embed"), vocal=req.get("vocal"),
                        complete=req.get("complete"), stems_dir=req.get("stems_dir"),
                        embedding_only=req.get("embedding_only") is True,
                        stems_require_marker=req.get("stems_require_marker") is True,
                        tail_window=req.get("tail_window"), stream_url=req.get("stream_url"),
                        source_size=req.get("source_size"),
                    )
                    # If a getter stamped the clock, this request DID use a model —
                    # re-stamp so the countdown starts from the end of the work, not
                    # its start (Demucs on a long track holds the lock for minutes).
                    if _heavy_last_used != heavy_before:
                        _touch_heavy()
                emit({"id": rid, "ok": True, **result})
        except Exception as e:
            emit({"id": rid, "ok": False, "error": str(e)})


if __name__ == "__main__":
    main()
