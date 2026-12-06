# Liquidsoap 2.5

Both the broadcast and AIO images run a stock upstream 2.5 image, pinned by
its multi-platform manifest digest. Today that is a TEST TARGET, not a
release: `savonet/liquidsoap:rolling-release-v2.5.x` as rebuilt on 5 Dec 2026
(`sha256:327d3a6f8179045c955042ee6a8048c1cb77cffc3516152b547ae304ef1722a3`,
`liquidsoap --version`: `2.5.0+git@6ab0f53`, savonet/liquidsoap main 122
commits past 2.5.0-rc2, with savonet/liquidsoap#5754, #5758 and #5766). The
2.5.0 final replaces it, pinned the same way, once the checks below pass on
the final.

This build also removed the deprecated functions (`set`/`get`, the
`extra/deprecations.liq` aliases, savonet/liquidsoap#5715) and the deprecated
callback arguments (`on_stop=`, `on_start=`, … on operators; #5714): a
callback is registered with the source's method instead
(`o.on_stop(synchronous=true, f)`, which 2.4.6 also has). `radio.liq` used
none of them; `scripts/fx-render-test.sh` passed `on_stop=shutdown` to its
renders and now uses the method.

Keep the `liquidsoap` stage identical in both Dockerfiles; CI compares the two
executables.

`radio.liq` needs 2.5: switch settings live on each child source, `cross`
takes one duration, and shared state is updated in `atomic` sections. The
port keeps every 2.4 behaviour 2.5 changed by default; `liquidsoap/CLAUDE.md`
("Switching and concurrency") lists them. 2.4.x is sunset upstream.

What travels with the image:

- **Icecast-KH still comes through deb-multimedia.** The stock 2.4.6 and 2.5
  images ship no deb-multimedia source, so the runtime's `apt-get install
  icecast2` would install Debian's plain Icecast 2.4.4, which parses the
  `<x-forwarded-for>` trusted-proxy list but ignores it: behind the edge proxy
  every listener would be recorded with the proxy's container address and
  countries would disappear. Both Dockerfiles add the DMO source explicitly
  (keyring hash-checked) and pin it to `icecast2` alone, and the build fails if
  the installed Icecast is not KH. The keyring pin needs a manual bump when DMO
  rotates its keyring: their pool keeps only the current
  `deb-multimedia-keyring` package, so a source build fails at the `ADD` until
  the URL and both hashes are updated.
- **The codec stack is the 2.4.6 one.** The executable bundles a static FFmpeg 8
  and fdk-aac and loads Debian's libmp3lame0, libopus0, libflac and libvorbis at
  run time (measured in `/proc/<pid>/maps` while encoding, on 2.4.6 and 2.5
  alike; they are not `NEEDED` entries), so the image's apt state is still part
  of the MP3, Opus and FLAC encoders. DMO also ships libmp3lame0
  (`1:3.100-dmo3`), and the DMO pin above keeps it on Debian's build
  (`3.100-6`), as it does the AIO's CLI `ffmpeg`. Against 2.4.6 the base image
  drops libfaad2 and lilv (2.5 removed the faad decoder) and adds theora, speex,
  cairo and fontconfig. Opus stays hard CBR: 10 s of silence, noise and a tone
  encode to the same byte count on both versions.
- **More memory.** In the smoke test the broadcast container (Icecast and four
  encoders included) settles at ~190-210 MiB on 2.5.0-rc2 and ~154-157 MiB on
  the rolling build, against ~108-115 MiB on 2.4.6 (OCaml 5 runtime, more
  threads). The rolling build read 496 MiB of the 512 MiB smoke limit in its
  first second (2.4.6: 5 MiB) before settling; give the container headroom.
  The `liquidsoap` process alone, on the live mixer (mp3 mount, `--cpus 2`),
  peaks at ~573 MiB in its first seconds on the 3 Dec build (2.4.6: ~532 MiB,
  the 2 Dec build ~596 MiB) and holds ~209 MiB after 60 s (2.4.6: ~155 MiB,
  the 2 Dec build ~224 MiB). The 5 Dec build, side by side with the 3 Dec
  build and 2.4.6: ~573 MiB peak and ~219 MiB at 60 s (3 Dec 572 / 211,
  2.4.6 534 / 154).
  CPU in the smoke run: 6.4-7.1% rolling, 10.5-13.4% on 2.4.6.
- **Per-operator cost.** On 2.5.0-rc2 every source walked its whole subgraph
  for `remaining` once per frame, uncached, and each source-level track
  operator doubled the walk below it (savonet/liquidsoap#5733): an
  all-dissolve mixer cost 42.6% of a core against 22.3% on 2.4.6, so
  `radio.liq` builds its gestures and ducks on tracks. The rolling build
  freezes `remaining` per cycle (#5734) and the doubling is gone: the old,
  fully source-level script costs 5.7% on the same all-dissolve mixer, and
  the track-built one 5.6% (2.4.6: 8.0%; plain seams 4.8% vs 6.0%, mp3 mount
  only, `--cpus 2`). The 2 Dec build costs the same (dissolve 5.8%, plain
  4.6%, measured side by side with the 30 Nov build), and so does the 3 Dec
  one (dissolve 5.9%, plain 4.8%, sweep 6.3%, steady 4.0%, side by side with
  the 2 Dec build: 5.8, 4.8, 6.4, 4.1), and so does the 5 Dec one (dissolve
  5.9%, plain 5.0%, sweep 6.0%, steady 3.8%; side by side, the 3 Dec build
  6.0, 5.1, 6.0, 3.7 and 2.4.6 8.7, 6.2, 8.4, 4.5).

Known differences on 2.5 (2.5.0-rc2 and the rolling build alike unless
said), all measured against 2.4.6:

- **`liq_cue_in` lands one codec packet earlier** (savonet/liquidsoap#5324
  decodes the pre-roll before a seek target): 2.5 starts a track on the last
  packet that begins before its seek target (the cue, plus `start_time` for an
  MP3), where 2.4.6 started on the first packet at or after the cue. FLAC and
  ALAC land 4,096 samples earlier, AAC 1,024, an MP3 0 or 1,152, PCM WAV a
  constant 1,570; Vorbis and Opus are unchanged. Neither version trims inside
  a packet. Uncompensated, a stem-blend clip seam's clip → Y side aired
  69-82 ms off (a flam). The controller reads the mixer's version over telnet
  (`version`, cached per mixer) and, for a 2.5 mixer, stamps the cue just past
  the packet 2.4.6 would land on (`cue-landing.ts` `stampCueSec`), so 2.5
  lands on that same packet and the `liq_clip_cue_late` stamp is 2.4.6's.
  `scripts/stem-seam-test.sh cuein` renders the stamped cue and passes on
  both versions, and the clip → Y seam lands within 2 samples at every
  predecessor trim on both. WAV has no rule on either version (no stamp,
  aligned on the cue), so a WAV Y now airs 35.6 ms early at that seam. An
  unknown or unvalidated version (anything but 2.4.x and 2.5.x) gets no stamp.
- **A replaced source keeps its cached head.** A 2.5 source keeps whatever its
  consumer did not take for the next cycle. The rotate takes a stinger only up
  to its track mark, and the jingles playlist starts its next clip in that
  frame, so the rotate's jingle child holds about 10 ms of that clip, with its
  metadata. When `jingles.reload` swaps a fresh playlist into the
  `source.dynamic` slot between stingers, that head is the old list's: on the
  next turn it aired as a track of its own, used up the turn, and the new list
  aired one stinger late (an emptied list still aired one).
  `scripts/liquidsoap-jingle-swap.py` failed `idle` and `empty`. No script call
  drops a source's cache, so `radio.liq` stamps each playlist instance with a
  generation (`subwave_jingle_gen`): a head from a replaced instance is not
  counted by the rotate and writes no jingle marker, and the new list's clip
  takes the turn. The head's ~10 ms still airs, at the seam. 2.4.6 dropped it.
  Minimal repro with the stock `rotate` (correct on 2.4.6, one turn late on
  2.5.0-rc2):

  ```liquidsoap
  songs = playlist(mode="normal", reload_mode="never", "/w/songs.m3u")
  def mk(f) = playlist(register_server_commands=false, reload_mode="never", mode="normal", f) end
  pending = ref(null)
  slot = source.dynamic(self_sync=false, init=mk("/w/A.m3u"), fun () -> begin
    p = pending()
    pending := null
    p
  end)
  music = rotate([slot, songs])
  swapped = ref(false)
  music.on_track(synchronous=true, fun (m) -> begin
    print("AIR #{path.basename(m['filename'])} at #{music.time()}s")
    if path.basename(m["filename"]) == "s1.wav" and not swapped() then
      swapped := true
      pending := slot.prepare(mk("/w/B.m3u"))
      ignore(slot.is_ready())
    end
  end)
  output.file(%wav, "/w/out.wav", fallible=true, music)
  ```

  With 3 s songs and 1 s stingers it prints `a1 s1 b1 s2 b2` on 2.4.6 and
  `a1 s1 a2 s2 b1 s3` on 2.5.0-rc2, `a2` lasting about 10 ms.
  The repro is timing-dependent (a 12 s real-time rerun on 1 Dec printed
  `s1 b1 s2 b2` on all three images); `liquidsoap-jingle-swap.py` is the
  reliable check. On the rolling build it still fails `idle` and `empty`
  3 runs out of 3 without the generation stamp, and passes 4/4 with it.
- **A mixer start fades in.** The stdlib `smooth_add` runs its release on its
  first selection, so the programme rises from −23.6 dB (the two default duck
  depths) over 0.8 s after every mixer start; the ducks are then bit-identical.
- **A restart may open on a stinger.** Requests resolve in parallel, so with
  the mixer's own rotate the stinger can be ready before the first song.

On the rolling build (2.5.0+git@6ab0f53), on top of the above:

- **A 0 s seam after a track that ends on a frame boundary restarts a fallible
  output that reads `cross` directly.** A source behind `metadata.map` (as
  `cross_stamps` is), through `cross(duration=0., …)`, with an outgoing track
  whose length is a whole number of 882-sample frames: the output stops at the
  seam and starts again on the next tick (5378fe6, d21621f and 6ab0f53; not
  2.4.6 or 2.5.0-rc2). One sample shorter, or a 0.1 s cross, and it does not.
  This is the one case `stem-seam-test.sh` still fails (trim 0 at a 0 s
  station crossfade: 3 of 63 seams, renders truncated at P -> X, before the
  clip seam). Under an infallible `fallback(track_sensitive=false)` above
  `cross`, as radio.liq's dead-air guard is, the same script neither stops nor
  switches, so the live mounts should not see it. Repro (`p.flac`, `x.flac`:
  60 s each, 2,646,000 samples), prints `stop at` 60.0 s then the end on the
  rolling builds, only the end on 2.4.6:

  ```liquidsoap
  q = sequence([once(single("/w/p.flac")), once(single("/w/x.flac"))])
  q = metadata.map(update=true, strip=true, fun (_) -> [("x", "1")], q)
  s = cross(duration=0., fun (a, b) -> sequence([a.source, b.source]), q)
  clock.assign_new(sync="none", [s])
  o = output.dummy(fallible=true, s)
  o.on_stop(synchronous=true, fun () -> print("stop at #{source.time(s)}"))
  ```

- **A clip seam restarted the outputs on the 2 and 3 Dec builds
  (savonet/liquidsoap#5754 regression, #5761; fixed by #5758 for whole-frame
  delays and by #5766 for the rest).** `dj_transition` delays a clip seam's
  incoming side with `sequence(merge=true, [blank(duration=b_delay), b_source])`
  under the transition's `add`. On the 2 Dec build every fallible output
  downstream of such a seam ended its tick on a partial frame, read it as the
  end of its source, stopped, and started again on the next tick. On the live
  image `/stream.mp3` closed its Icecast connection at the X -> clip seam, was
  refused for 3 s ("Mountpoint in use") and dropped its listener; the 30 Nov
  build kept it for the whole run. The audio itself is intact: an appended
  render matches sample for sample. #5758 (`blank` ends a short track on its
  own sample) fixed it for delays of a whole number of frames, which is what
  the repro below uses, but not for a delay that ends inside a frame: with the
  repro's files, a delay of 3,654, 3,800 or 4,536 samples still stops at the
  delayed seams on the 3 Dec build, and the same transition over sine tracks
  restarts for 8 of 86 delays swept over 0-882 and 3,528-4,410 samples (4 on
  the 2 Dec build, none on 2.4.6). `stem-seam-test.sh` failed on 3 of its 7
  trims on that build (9 of 63 seams; 48 on the 2 Dec build), every failure a render
  truncated by the restart (`output.file` reopens), while every seam it can
  measure places Y at +1 sample, as on 2.4.6. Plain seams and gestures (no
  delayed incoming) are unaffected. Repro, outside `radio.liq` (pink noise: P
  of 2,645,999 samples, X and Y of 60 s, a 12 s clip): with `d` = 0.08 the 2 Dec
  build prints `stop at` 119.86 s and 131.64 s (both delayed seams), then the
  end (191.6 s), the 3 Dec build only the end; with `d` = 3654. / 44100. the
  3 Dec build still prints 131.65 s. 2.4.6 prints only the end for both,
  and so does the 5 Dec build (6ab0f53) at every delay tried (3,528, 441,
  3,654, 3,700, 3,800, 4,536, 5,958, 4,300, 882 and 123 samples; the 3 Dec
  build restarts at 7 of them), and over sine tracks at none of 374 delays
  (the 3 Dec build: 11 of 90). `stem-seam-test.sh` passes the trims that
  failed from it (221 and 441).

  ```liquidsoap
  d = 0.08
  def t(a, f) = once(single("annotate:#{a}:/w/#{f}")) end
  q = sequence([t("liq_cross_duration=\"0\"", "p.flac"), t("liq_cross_duration=\"0.3\"", "x.flac"),
                t("liq_cross_duration=\"0.3\"", "clip.wav"), t("liq_cross_duration=\"0\"", "y.flac")])
  def tr(a, b) =
    a_s = (a.source : source(audio=pcm(stereo)))
    b_s = (b.source : source(audio=pcm(stereo)))
    (add(normalize=false, [a_s, sequence(merge=true, [blank(duration=d), b_s])]) : source)
  end
  s = cross(duration=0., tr, q)
  clock.assign_new(sync="none", [s])
  o = output.file(%wav(header=false), fallible=true, append=true, "/w/out.raw", s)
  o.on_stop(synchronous=true, fun () -> print("stop at #{source.time(s)}"))
  ```

- **The ducks release before a clip's end** (savonet/liquidsoap#5678): the
  stdlib `smooth_add`, and so `smooth_add_track`, fades a clip that ends by
  itself over its last `duration` (0.8 s voice and intro, 0.3 s SFX) while the
  music comes back up, instead of raising the music over the `duration` after
  it. Duck renders match the stdlib `smooth_add` on plain sources bit for bit.
- **`file.write` has no `temp_dir`** (savonet/liquidsoap#5668): an atomic write
  renames a uniquely named hidden temp file in the destination's directory.
- **Encoders follow savonet/liquidsoap#5728** (the encoder specification, in
  the 5 Dec build). Every encoder radio.liq builds still type-checks, every
  bitrate branch included (literal parameters are now checked at `--check`).
  The streams are unchanged where it matters: MP3 stays CBR (418/417-byte
  frames at 128 kbps, 626/627 at 192), Opus stays hard CBR (240-byte packets
  every 20 ms at 96 kbps, silence, noise and a tone alike), Ogg-FLAC stays
  16-bit, measured on the encoders and on the smoke test's Icecast mounts.
  What changed: an encoder now flushes the end of its input (one more MP3
  frame, Opus packet or ~740 bytes of AAC per stream end), native Ogg streams
  carry an `ENCODER=Liquidsoap/…` comment, and the hourly archive (`output.file`
  with `%mp3`) gets LAME's Info frame, so players read its exact length, plus
  an ID3v2 tag of its first metadata when it has one.

Fixed on the rolling build: `cross` no longer skips the sub-frame remainder of
the outgoing track (savonet/liquidsoap#5717: 144 samples on 2.4.6 and rc2, 0
on the rolling build with the issue's repro), and the per-frame `remaining`
walk is frozen per cycle (savonet/liquidsoap#5733). Since 2.5.0+git@5378fe6 a
source-level `add` keeps an input's mid-frame track mark on its sample
(savonet/liquidsoap#5753, fixed by #5754; the 30 Nov build padded it with
silence to the next frame): the issue's repro places the track exactly where
2.4.6 does (0 or -1 sample off at x = 0.082857, 0.031, 0.0555 and 0.1312 s;
the 30 Nov build was 198-756 late), the clip seam's Y is back to +1
sample, the dead-air guard's gaps match 2.4.6 again (40 ms starve, 200 ms loop
seams; 60 and 251 ms on the 30 Nov build), and the stock source-level
`smooth_add` renders bit for bit like `smooth_add_track` across a music
track change. Since 2.5.0+git@d21621f `blank(duration=d)` shorter than a
frame ends on its own sample (savonet/liquidsoap#5758): the same repro at
x = 0.0028 s places the track at sample 123, where 2.4.6 and the 2 Dec build
put it at 882 (the next frame). Since 2.5.0+git@6ab0f53 a delayed incoming
side whose delay ends inside a frame no longer restarts the outputs
(savonet/liquidsoap#5761, fixed by #5766; above).

Why not 2.4.5 or older (the history behind the old 2.4.6 minimum):

- **Unifier growth** ([savonet/liquidsoap#5257](https://github.com/savonet/liquidsoap/pull/5257),
  with #5336 and #5342). On 2.4.5 a long-running station spends an increasing
  share of CPU walking unifier reference chains, and a restart clears the chains
  without fixing their growth. Earlier SUB/WAVE images rebuilt 2.4.5 from source
  with #5257 backported; 2.4.6 shipped it.
- **Lost partial frame after `cross`** (#5296). On 2.4.5, `sequence` drops the
  first chunk of the incoming source when the source before it ends partway
  through a 20 ms frame. Every `dj_transition` ends in a `sequence`, so the
  track after a crossfade lost up to one frame, which put up to 20 ms of beat
  error on a stem-blend clip seam (#1933). `scripts/stem-seam-test.sh` sweeps
  the predecessor across a frame and measures 0.3 ms at every phase on 2.4.6,
  and 0.2 ms on the P → X seam on 2.5.0-rc2.

**Per-operator cost** ([savonet/liquidsoap#5733](https://github.com/savonet/liquidsoap/issues/5733)).
Each source walks its whole subgraph for `remaining` once per frame, uncached,
and a source-level `amplify`/`comb`/`add` (the stdlib `fade.scale` and
`smooth_add` included) is a muxer over the effect and its input, so each
nested one doubles the walk below it. `radio.liq` therefore builds its
transition gestures and its three ducks on tracks (`track.audio.*`, one muxer
per chain for the metadata). On the live 2.4.6 mixer (mp3 only, 2 CPUs) that
took a plain seam from 7.7% to 6.3% of a core and an all-dissolve mixer from
23.9% to 8.1%, every render bit-identical; on 2.5 #5734 removed the doubling,
so there the track form is CPU-neutral (above). `smooth_add_track` copies the
pinned image's stdlib `smooth_add` (the 2.5 `on_select` form, with the #5678
fade-out): recheck it against the stdlib on every upgrade (2.4.6's
`transitions=` form is not what 2.5 runs, and the 2.5 form airs no voice on
2.4.6); `scripts/fx-render-test.sh duckdepth` renders it and fails a duck that
does not duck.

Moving to a new release: run `scripts/fx-render-test.sh` and
`scripts/stem-seam-test.sh` with `LIQ_IMAGE` set to it, check `radio.liq` with
`liquidsoap --check`, then follow the validation below.

## Validation

The [v1.18.0 validation report](../../docs/validation/liquidsoap-1.18.0/README.md)
records published-image identity checks, broadcast and AIO smoke results, and
the shortened endurance comparison. It also lists the checks still unverified.

From the repository root:

```sh
docker build -f docker/Dockerfile.broadcast -t subwave-test/broadcast:smoke .
docker build -f docker/Dockerfile.aio --target liquidsoap \
  -t subwave-test/aio-liquidsoap:smoke .
python3 scripts/liquidsoap-image-smoke.py subwave-test/broadcast:smoke
python3 scripts/liquidsoap-image-smoke.test.py -v
python3 scripts/liquidsoap-resume-fallback.py subwave-test/broadcast:smoke   # resume into another show airs the new fallback
```

On a rootless Docker daemon `host-gateway` does not reach the host, so every
subhttp: download in `liquidsoap-resume-fallback.py` fails and most cases fail
on any image; set `RESUME_TEST_HOST` to the host's LAN address there.

The smoke test uses a unique container, an ephemeral loopback port, disposable
state and generated tones. It runs the baked `radio.liq`, checks repeated track
changes, both voice channels and a manual jingle, then decodes non-silent MP3,
Opus, AAC and FLAC captures. It retains logs and per-minute Docker CPU/memory
samples and removes its container on exit, including SIGTERM. Containers default
to 2 CPUs, 512 MiB, 128 processes and bounded Docker logs; `--cpus` and `--memory`
can override those resource limits. It needs Docker, Python 3 and ffmpeg.
It does not start a controller or connect to a music library.

Music gets a 30-second startup allowance. Thereafter the generated tracks must
produce at least three new starts in every 60-second interval, and the latest
`now-playing.json` timestamp must remain at most 30 seconds old. Re-reading an
unchanged marker never refreshes it. Future/backwards timestamps and markers
for anything other than the generated music are rejected. Missing/partially
written files may recover only while the last valid timestamp remains fresh.
Healthy emergency audio cannot satisfy these music-progress checks. The
deterministic CLI tests include the old false-pass case, normal progress and
delayed startup, without needing Docker or sleeping in real time.

The AIO target above validates its Liquidsoap stage, not the complete
AIO application. Full AIO builds remain part of release validation.

Before production rollout, run a 24–48-hour soak with frequent transitions:

```sh
python3 scripts/liquidsoap-image-smoke.py subwave-test/broadcast:smoke \
  --seconds 86400 --evidence-dir /real-disk/new-soak-directory \
  --test-source-sha "$(git rev-parse HEAD)" --image-source-sha BUILD_COMMIT
```

Use a durable supervisor such as a dedicated systemd service for a day-long
run, with stdout/stderr redirected to a persistent log. Do not hold a shared
build/test resource lock for the duration. Give that service a stop timeout and
an independent cleanup action for the unique container name in `status.json`,
so forced termination also removes only its disposable container.

`--evidence-dir` must be new or empty. `status.json` is atomically updated with
the immutable image ID, supplied image/test commit SHAs, runner SHA-256, UTC
start/deadline, resource limits, progress heartbeat, final result and cleanup
status. `stats.jsonl` retains per-minute CPU/memory samples plus track counts
and marker age; `intervals.jsonl` records successful music-progress intervals.
Both Docker and Liquidsoap's file diagnostics are retained and checked during
the run, so a warning cannot disappear unnoticed when Docker logs rotate.
Timestamped clock catch-up warnings inside the same 30-second startup allowance
are retained in `status.json` as `startup_latency_warnings`. Any later warning,
or one whose timestamp cannot be parsed, fails the run. The container uses UTC
for these comparisons. This allows the observed stock and patched cold-boot
catch-up without excusing latency during steady operation.

Review the retained CPU samples for growth and both logs for latency warnings.
Passing the short smoke test or structural regression does not establish
long-uptime production behaviour. Deploy the tested broadcast image during a
quiet period, retain the previous image for rollback and monitor CPU over the
following weeks.
