#!/usr/bin/env python3
"""B47: the whole-track grid's tolerant decode of an MP3 with a few corrupt
frames. The corrupt frames are filled with silence at their place, so every
later sample keeps its source-relative time; beyond the bound the strict
refusal stands. Real MP3s are built with ffmpeg (libmp3lame) and their frame
headers overwritten, as a corrupt download or disk leaves them ("Header
missing"); the cases skip when ffmpeg or its MP3 encoder is unavailable.

Run: npm test -- analyzer-python (from controller/), or python3 this file.
"""

import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import analyze_worker as aw  # noqa: E402

failures = 0
skipped = 0


def test(name, fn):
    global failures, skipped
    try:
        if fn() == "skip":
            skipped += 1
            print(f"  - {name} (skipped: ffmpeg with libmp3lame unavailable)")
        else:
            print(f"  ✓ {name}")
    except Exception as err:  # noqa: BLE001 — a failed assert is a reported case
        failures += 1
        print(f"  ✗ {name}\n      {type(err).__name__}: {err}")


SR = aw.BT_SR
FRAME_MS = 1152 / 44100 * 1000


def _ffmpeg_mp3():
    try:
        r = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return False
    return r.returncode == 0 and "libmp3lame" in r.stdout


HAVE_FFMPEG = _ffmpeg_mp3()
TMP = tempfile.mkdtemp(prefix="sw-b47-")


def make_mp3(name, *encode):
    """30 s of clicks every 500 ms over a quiet tone, as an MP3."""
    path = os.path.join(TMP, name)
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i",
                    "aevalsrc='if(lt(mod(t,0.5),0.01),sin(2*PI*1000*t),0)+0.01*sin(2*PI*220*t)':s=44100:d=30",
                    "-ac", "2", "-c:a", "libmp3lame", *encode, path], check=True, capture_output=True)
    return path


def corrupt(src, name, frame_indexes):
    """A copy with the headers of the given audio frames zeroed."""
    data = bytearray(open(src, "rb").read())
    plan = aw.mp3_fill_plan(bytes(data))
    for k in frame_indexes:
        offset = plan["frames"][k][0]
        data[offset:offset + 4] = b"\0\0\0\0"
    dst = os.path.join(TMP, name)
    with open(dst, "wb") as f:
        f.write(data)
    return dst


def clean_pcm(path):
    return aw.whole_grid_pcm(path, aw.probe_audio_format(path).duration_ms)


def onsets_ms(pcm):
    import array
    a = array.array("f")
    a.frombytes(pcm)
    out, i = [], 0
    while i < len(a):
        if abs(a[i]) > 0.3:
            out.append(i / SR * 1000)
            i += int(0.3 * SR)
        else:
            i += 1
    return out


def offsets_after(clean, other, after_ms):
    """Each clean click after `after_ms` against the nearest click in `other`."""
    out = []
    for c in clean:
        if c <= after_ms:
            continue
        near = min(other, key=lambda o: abs(o - c))
        out.append(near - c)
    return out


# --- pure parts -------------------------------------------------------------

def t_frame_header():
    # MPEG-1 Layer III, 128 kbps, 44.1 kHz, no padding: 417 bytes, 1152 samples.
    assert aw.mp3_frame_header(bytes.fromhex("fffb9064"), 0) == (417, 1152, 44100, (3, 0))
    # Padding adds one byte; MPEG-2 frames hold 576 samples.
    assert aw.mp3_frame_header(bytes.fromhex("fffb9264"), 0)[0] == 418
    assert aw.mp3_frame_header(bytes.fromhex("fff39064"), 0)[1:3] == (576, 22050)
    # Not Layer III, a free/bad bitrate, a reserved rate, no sync: none.
    for h in ("fffd9064", "fffb0064", "fffbf064", "fffb9c64", "00000000"):
        assert aw.mp3_frame_header(bytes.fromhex(h), 0) is None, h


def t_bound():
    ok = aw.whole_grid_fill_verdict
    assert ok(10, 261, 30_000, 30_000, FRAME_MS)
    assert not ok(11, 287, 30_000, 30_000, FRAME_MS), "11 frames passed the bound"
    assert not ok(8, 301, 30_000, 30_000, FRAME_MS), "301 ms passed the bound"
    assert ok(0, 0, 30_000, 30_000, FRAME_MS), "junk removal with no frame lost was refused"
    # The decoded length must sit within two frames of the header's duration.
    assert ok(3, 78, 30_000 - 2 * FRAME_MS + 1, 30_000, FRAME_MS)
    assert not ok(3, 78, 30_000 - 3 * FRAME_MS, 30_000, FRAME_MS), "a short copy passed"
    assert ok(3, 78, 25_000, None, FRAME_MS), "no header: the frame bound alone decides"


def t_silent_frame():
    frame = aw.mp3_silent_frame(bytes.fromhex("fffb9264"), 0)
    length, samples, rate, layout = aw.mp3_frame_header(frame, 0)
    assert len(frame) == length and samples == 1152 and rate == 44100 and layout == (3, 0)
    assert frame[4:] == bytes(len(frame) - 4), "the side information and body are zero"
    assert frame[1] & 1 == 1, "no CRC"


def _frame(kbps_index, fill=b"\x55"):
    h = (0xFFFB9064 & ~(0xF << 12)) | (kbps_index << 12)
    head = h.to_bytes(4, "big")
    return head + fill * (aw.mp3_frame_header(head, 0)[0] - 4)


def _xing(count):
    body = bytearray(_frame(9, b"\0"))
    body[36:48] = b"Xing" + (1).to_bytes(4, "big") + count.to_bytes(4, "big")
    return bytes(body)


def t_plan_counts_frames_and_xing_settles_vbr():
    small = _frame(9)    # 128 kbps, 417 bytes
    big = _frame(14)     # 320 kbps, 1044 bytes
    frames = [small] * 20 + [big] + [small] * 20
    broken = bytearray(b"".join(frames))
    offset = 20 * len(small)
    broken[offset:offset + 4] = b"\0\0\0\0"
    # No Xing frame: the gap is counted from its neighbours' length (1044 /
    # 417 ≈ 2.5 → 3), the best a stream without a frame count allows.
    plan = aw.mp3_fill_plan(bytes(broken))
    assert [g["frames"] for g in plan["gaps"]] == [3], plan["gaps"]
    assert plan["gaps"][0]["atMs"] == round(20 * FRAME_MS)
    # With the encoder's Xing count (41 audio frames), the gap held one.
    plan = aw.mp3_fill_plan(_xing(41) + bytes(broken))
    assert [g["frames"] for g in plan["gaps"]] == [1], plan["gaps"]
    assert plan["gaps"][0]["atMs"] == round(20 * FRAME_MS), "the Xing frame is not audio"
    # Two gaps share the Xing shortfall by their bytes.
    two = bytearray(_xing(32) + b"".join([small] * 10 + [big] + [small] * 10 + [big] + [small] * 10))
    for k in (10, 21):
        at = len(_xing(32)) + k * len(small) + (len(big) - len(small) if k == 21 else 0)
        two[at:at + 4] = b"\0\0\0\0"
    plan = aw.mp3_fill_plan(bytes(two))
    assert [g["frames"] for g in plan["gaps"]] == [1, 1], plan["gaps"]
    assert [g["atMs"] for g in plan["gaps"]] == [round(10 * FRAME_MS), round(21 * FRAME_MS)], plan["gaps"]
    # The copy holds the valid frames plus one silent frame per lost one.
    copy = aw.mp3_fill_plan(aw.mp3_filled_copy(bytes(two), plan))
    assert copy["gaps"] == [] and len(copy["frames"]) == 1 + 32, (copy["gaps"], len(copy["frames"]))
    # Junk before a Xing frame is dropped, never counted as audio.
    plan = aw.mp3_fill_plan(b"\x01" * 900 + _xing(20) + small * 20)
    assert [g["frames"] for g in plan["gaps"]] == [0], plan["gaps"]


def t_stamp():
    assert aw.whole_grid_repair_stamp({"lostFrames": 3, "lostMs": 78, "positionsMs": [10423, 18286]}) == \
        {"frames": 3, "ms": 78, "positionsMs": [10423, 18286]}


# --- real MP3s --------------------------------------------------------------

def _case(encode, name, frames, tolerated):
    if not HAVE_FFMPEG:
        return "skip"
    clean = make_mp3(f"clean-{name}.mp3", *encode)
    bad = corrupt(clean, f"bad-{name}.mp3", frames)
    header_ms = aw.probe_audio_format(bad).duration_ms
    # Strict: the corrupt frames refuse the decode.
    try:
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", bad, "-f", "null", "-"],
                       capture_output=True, check=True, timeout=60)
        raise AssertionError("the strict decode accepted the corrupt file")
    except subprocess.CalledProcessError:
        pass
    note = {}
    if not tolerated:
        try:
            aw.whole_grid_pcm(bad, header_ms, note)
            raise AssertionError("damage beyond the bound was kept")
        except subprocess.CalledProcessError:
            pass
        assert note["kind"] == "mid" and note["tolerated"] is False, note
        assert note["lostFrames"] == len(frames), note
        assert note["reason"] == "too-damaged", note
        return None
    pcm = aw.whole_grid_pcm(bad, header_ms, note)
    ref = clean_pcm(clean)
    assert note["kind"] == "mid" and note["tolerated"] is True, note
    assert note["lostFrames"] == len(frames), note
    assert note["lostMs"] == round(len(frames) * FRAME_MS), note
    # Silence at their place: the decode is as long as the clean file's, to
    # the sample (one frame of slack allowed by the contract).
    assert abs(len(pcm) - len(ref)) <= 4 * SR * FRAME_MS / 1000, (len(pcm), len(ref))
    # Each corrupt frame is reported where it was in the source.
    first_audio = 1 if aw.mp3_fill_plan(open(clean, "rb").read())["xing"] is not None else 0
    expected = sorted({round((k - first_audio) * FRAME_MS) for k in frames})
    holes = note["positionsMs"]
    assert len(holes) <= len(expected) and all(any(abs(h - e) <= 1 for e in expected) for h in holes), (holes, expected)
    # Every click after the damage lands where the clean file has it.
    clicks = onsets_ms(ref)
    after = offsets_after(clicks, onsets_ms(pcm), max(expected) + 500)
    assert len(after) >= 10, after
    worst = max(abs(x) for x in after)
    assert worst <= 2.0, f"clicks after the damage are {worst:.1f} ms off the clean file's"
    # And the lenient decode production used before really did shift them.
    lenient = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", bad, "-map", "0:a:0", "-ac", "1",
                              "-ar", str(SR), "-f", "f32le", "pipe:1"], capture_output=True, timeout=60).stdout
    assert max(abs(x) for x in offsets_after(clicks, onsets_ms(lenient), max(expected) + 500)) > 20
    return None


def t_cbr_one_frame():
    return _case(["-b:a", "128k"], "cbr1", [400], True)


def t_cbr_three_frames():
    return _case(["-b:a", "128k"], "cbr3", [400, 401, 700], True)


def t_vbr_three_frames():
    return _case(["-q:a", "4"], "vbr3", [300, 301, 900], True)


def t_low_bitrate_mono():
    return _case(["-b:a", "64k", "-ac", "1"], "mono2", [500, 800], True)


def t_behind_a_large_id3_tag():
    # Cover art makes the ID3v2 tag larger than the 64 KiB the sniff reads:
    # the sniff starts past the tag.
    if not HAVE_FFMPEG:
        return "skip"
    clean = make_mp3("clean-id3.mp3", "-b:a", "128k")
    bad = corrupt(clean, "bad-id3.mp3", [400])
    data = open(bad, "rb").read()
    body = data[aw._mp3_audio_span(data)[0]:]
    size = 200_000
    syncsafe = bytes([(size >> 21) & 0x7F, (size >> 14) & 0x7F, (size >> 7) & 0x7F, size & 0x7F])
    tagged = os.path.join(TMP, "bad-id3-big.mp3")
    with open(tagged, "wb") as f:
        f.write(b"ID3\x04\x00\x00" + syncsafe + bytes(size) + body)
    note = {}
    pcm = aw.whole_grid_pcm(tagged, aw.probe_audio_format(tagged).duration_ms, note)
    assert note.get("tolerated") is True and note["lostFrames"] == 1, note
    assert abs(len(pcm) - len(clean_pcm(clean))) <= 4 * SR * FRAME_MS / 1000


def t_beyond_the_bound():
    return _case(["-b:a", "128k"], "many", [100 + 60 * i for i in range(12)], False)


def t_unreadable_file_keeps_the_old_note():
    # Nothing counted, nothing claimed: only the reason, so the refusal is
    # still recorded (FLAC and other formats land here).
    note = {}
    assert aw.whole_grid_tolerant_pcm("/nonexistent/x.mp3", None, [], note) is None
    assert note == {"reason": "unsupported"}, note
    path = os.path.join(TMP, "not-mp3.bin")
    with open(path, "wb") as f:
        f.write(os.urandom(64 * 1024))
    note = {}
    assert aw.whole_grid_tolerant_pcm(path, None, [], note) is None and note == {"reason": "unsupported"}, note


# --- B47 follow-up: every refusal says why, the real failure shapes ---------

STRICT = ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", "IN", "-map", "0:a:0",
          "-ac", "1", "-ar", str(SR), "-f", "f32le", "pipe:1"]


def _strict(path):
    return [path if c == "IN" else c for c in STRICT]


def t_each_refusal_names_its_reason():
    if not HAVE_FFMPEG:
        return "skip"
    clean = make_mp3("clean-why.mp3", "-b:a", "128k")
    # A clean chain: nothing to fill, so the strict error stays unexplained.
    note = {}
    assert aw.whole_grid_tolerant_pcm(clean, None, _strict(clean), note) is None
    assert note == {"reason": "uncounted"}, note
    bad = corrupt(clean, "bad-why.mp3", [400])
    header_ms = aw.probe_audio_format(bad).duration_ms
    # The filled copy decodes, but not to the header's length.
    note = {}
    assert aw.whole_grid_tolerant_pcm(bad, header_ms + 10_000, _strict(bad), note) is None
    assert note["reason"] == "length-off" and note["lostFrames"] == 1 and note["tolerated"] is False, note
    # The filled copy still fails the strict decode.
    note = {}
    failing = _strict(bad)[:-1] + ["/nonexistent-dir/out.raw"]
    assert aw.whole_grid_tolerant_pcm(bad, header_ms, failing, note) is None
    assert note["reason"] == "still-errors", note
    # Within the bound and the length: kept, no reason.
    note = {}
    assert aw.whole_grid_tolerant_pcm(bad, header_ms, _strict(bad), note) is not None
    assert note.get("tolerated") is True and "reason" not in note, note


class _Tracker:
    model_sha256 = "stub"


def _facet(path):
    """The grid facet on `path`, the model stubbed out: what it answers
    about the decode is the subject here."""
    saved = (aw.get_downbeat_tracker, aw.model_name_for_sha256, aw.model_may_measure, aw.DOWNBEATS, aw.track_whole_grid,
             aw.whole_grid_half_bar_drop)
    aw.get_downbeat_tracker = lambda **_: _Tracker()
    aw.model_name_for_sha256 = lambda _s: "stub"
    aw.model_may_measure = lambda _s: True
    aw.DOWNBEATS = "beat-this"
    aw.track_whole_grid = lambda _t, _a, _l, _d: ([0.5, 1.0, 1.5, 2.0], [0.5, 2.0], "cpu", None)
    aw.whole_grid_half_bar_drop = lambda *_: None
    try:
        return aw.whole_beat_grid_facet(None, {"path": path, "complete": True}, "beat_grid")
    finally:
        (aw.get_downbeat_tracker, aw.model_name_for_sha256, aw.model_may_measure, aw.DOWNBEATS, aw.track_whole_grid,
         aw.whole_grid_half_bar_drop) = saved


def _ape_tag():
    """An APEv2 tag (header, a 64 KiB cover-art item, footer), as a tagger
    appends it. The cover's bytes hold stray frame syncs, which is what the
    parser trips on ("Header missing")."""
    import random
    rnd = random.Random(47)
    blob = bytes(rnd.getrandbits(8) for _ in range(64 * 1024))
    item = len(blob).to_bytes(4, "little") + (2).to_bytes(4, "little") + b"Cover Art (Front)\0" + blob
    def part(flags):
        return b"APETAGEX" + (2000).to_bytes(4, "little") + (len(item) + 32).to_bytes(4, "little") \
            + (1).to_bytes(4, "little") + flags.to_bytes(4, "little") + bytes(8)
    return part(0xA0000000) + item + part(0x80000000)


def _truncated(name, keep_frames, cut_bytes, tags):
    """A 30 s 320 kbps MP3 (Info frame counting every frame) cut inside frame
    `keep_frames`, as the operator's test files are: the Info count and the
    header duration still say 30 s. With `tags`, an APEv2 and an ID3v1 tag
    follow the cut, and an ID3v2 tag with 13.5 kB of zero padding leads."""
    clean = make_mp3(f"clean-{name}.mp3", "-b:a", "320k")
    data = open(clean, "rb").read()
    plan = aw.mp3_fill_plan(data)
    offset, length = plan["frames"][keep_frames]
    body = data[:offset + cut_bytes]
    if tags:
        pad = 13_551
        syncsafe = bytes([(pad >> 21) & 0x7F, (pad >> 14) & 0x7F, (pad >> 7) & 0x7F, pad & 0x7F])
        body = b"ID3\x04\x00\x00" + syncsafe + bytes(pad) + body[aw._mp3_audio_span(body)[0]:]
        body += _ape_tag() + b"TAG" + bytes(125)
    path = os.path.join(TMP, f"trunc-{name}.mp3")
    with open(path, "wb") as f:
        f.write(body)
    return clean, path, plan


def _truncation_case(name, tags):
    if not HAVE_FFMPEG:
        return "skip"
    keep = 760  # of 1,150 audio frames: ~19.8 s of 30 s
    # The bytes of the cut frame left: as in the operator's two files (451
    # before the tags; a short stub alone gives the reservoir error).
    clean, bad, plan = _truncated(name, keep, 451 if tags else 100, tags)
    strict = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", bad, "-f", "null", "-"],
                            capture_output=True, text=True, timeout=60)
    if tags:
        # The 68DH shape: the strict decode stops on "Header missing" at the cut.
        assert strict.returncode != 0 and "Header missing" in strict.stderr, strict.stderr
    else:
        # The 6QMW shape: the cut frame's bit reservoir breaks ("invalid new
        # backstep") and the strict decode still exits 0.
        assert strict.returncode == 0 and "backstep" in strict.stderr, strict.stderr
    answer = _facet(bad)
    assert answer["status"] == "failed" and "short of its header" in answer["reason"], answer
    note = answer["data"]["decode_error"]
    header_ms = aw.probe_audio_format(bad).duration_ms
    assert note["kind"] == "tail" and note["reason"] == "truncated" and note["tolerated"] is False, note
    assert note["endMs"] == header_ms and abs(header_ms - 30_000) < 100, (note, header_ms)
    # Where the audio stops, and what is gone, to one frame.
    assert abs(note["atMs"] - keep * FRAME_MS) <= FRAME_MS, note
    assert abs(note["lostMs"] - (header_ms - note["atMs"])) <= 1, note
    assert abs(note["lostFrames"] - (plan["xing"] - keep)) <= 1, (note, plan["xing"])
    assert note["positionsMs"] == [note["atMs"]], note
    # The fingerprint rides with it, so the controller can hold the file.
    assert answer["data"]["beat_grid_source"]["bytes"] == os.path.getsize(bad), answer["data"]
    # What decoded is the clean file's start, sample for sample: nothing is
    # missing in the middle, only the end is gone.
    import array
    a, b = array.array("f"), array.array("f")
    a.frombytes(clean_pcm(clean))
    b.frombytes(subprocess.run([c for c in _strict(bad) if c != "-xerror"], capture_output=True, timeout=60).stdout)
    n = int((keep - 2) * FRAME_MS / 1000 * SR)
    assert max(abs(x - y) for x, y in zip(a[:n], b[:n])) < 1e-4, "the audio before the cut moved"
    return None


def t_truncated_with_tags_after_the_cut():
    return _truncation_case("tags", True)


def t_truncated_inside_a_frame_backstep():
    return _truncation_case("bare", False)


def t_small_zero_patch_across_a_header():
    # A 600-byte run of zeros from inside one frame across the next header
    # ("Header missing"): one frame lost, filled at its place.
    if not HAVE_FFMPEG:
        return "skip"
    clean = make_mp3("clean-patch.mp3", "-b:a", "320k")
    data = bytearray(open(clean, "rb").read())
    plan = aw.mp3_fill_plan(bytes(data))
    at = plan["frames"][501][0] - 300
    data[at:at + 600] = bytes(600)
    bad = os.path.join(TMP, "bad-patch.mp3")
    with open(bad, "wb") as f:
        f.write(data)
    note = {}
    pcm = aw.whole_grid_pcm(bad, aw.probe_audio_format(bad).duration_ms, note)
    assert note["kind"] == "mid" and note["tolerated"] is True and note["lostFrames"] == 1, note
    ref = clean_pcm(clean)
    assert abs(len(pcm) - len(ref)) <= 4 * SR * FRAME_MS / 1000, (len(pcm), len(ref))
    after = offsets_after(onsets_ms(ref), onsets_ms(pcm), 500 * FRAME_MS + 500)
    assert len(after) >= 10 and max(abs(x) for x in after) <= 2.0, after
    answer = _facet(bad)
    assert answer["status"] == "ok", answer
    assert answer["data"]["whole_beat_grid"]["decodeRepair"]["frames"] == 1, answer["data"]


try:
    test("Layer III frame headers: length, samples, rate", t_frame_header)
    test("the bound: 10 frames, 300 ms, length within two frames", t_bound)
    test("the silent frame decodes as one silent frame of the stream's layout", t_silent_frame)
    test("the frame plan: counts by neighbours, the Xing count settles VBR", t_plan_counts_frames_and_xing_settles_vbr)
    test("the grid's repair stamp", t_stamp)
    test("CBR, one corrupt frame: filled in place, clicks after it unmoved", t_cbr_one_frame)
    test("CBR, three corrupt frames in two places: filled in place", t_cbr_three_frames)
    test("VBR (Xing count), three corrupt frames: filled in place", t_vbr_three_frames)
    test("64 kbps mono, two corrupt frames: filled in place", t_low_bitrate_mono)
    test("behind a 200 kB ID3v2 tag: found and filled in place", t_behind_a_large_id3_tag)
    test("twelve corrupt frames: refused, the loss counted", t_beyond_the_bound)
    test("an unreadable or non-MP3 file: refused as before, no counts", t_unreadable_file_keeps_the_old_note)
    test("each refusal of the tolerant decode names its reason", t_each_refusal_names_its_reason)
    test("cut inside a frame, APE + ID3v1 after (Header missing): refused as truncated, counted",
         t_truncated_with_tags_after_the_cut)
    test("cut inside a frame, nothing after (invalid backstep, exit 0): refused as truncated, counted",
         t_truncated_inside_a_frame_backstep)
    test("a 600-byte zero patch across a header: one frame filled in place", t_small_zero_patch_across_a_header)
finally:
    for name in os.listdir(TMP):
        os.remove(os.path.join(TMP, name))
    os.rmdir(TMP)

print(f"{'FAILED' if failures else 'passed'}: {failures} failure(s), {skipped} skipped")
sys.exit(1 if failures else 0)
