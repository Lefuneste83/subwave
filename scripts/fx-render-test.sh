#!/usr/bin/env bash
# Transition-FX render harness: offline validation of the DJ sweep/washout
# against the real Liquidsoap image. `liquidsoap --check` does not catch runtime
# behaviour (native `echo` type-checks but is a no-op in this build), so the
# renders are the evidence and the WAVs are the deliverable.
#
# Usage:
#   scripts/fx-render-test.sh probe
#       Phase 0 — can filter.rc + comb be instantiated inside a cross transition
#       callback on a request.queue-backed source? Renders dry vs fx and compares
#       md5 so a silent no-op can't pass. Decides per-branch (A) vs global-bus (B).
#   scripts/fx-render-test.sh render <a-audio> <b-audio> [dry|sweep|washout|both|blend|dissolve|chop|loop]
#       Phase 1 — render the a→b transition with the production envelope logic
#       (mirrored from radio.liq) and print an RMS-over-time table. Default
#       renders every variant.
#   scripts/fx-render-test.sh xchain
#       Regression checks for distinct tracks, repeated files/jingles and
#       metadata replay; every transition must buffer its outgoing stamp.
#   scripts/fx-render-test.sh loopcheck
#       Regression check — fail if Loop's capture-pass level differs from the
#       plain transition by more than 1 dB on deterministic pink noise.
#   scripts/fx-render-test.sh loopgaps
#       Regression check — fail if Loop drops out at a repeat: any 5 ms window
#       more than 6 dB under its neighbours on a steady 1 kHz tone, for an
#       on-grid and an off-grid bar (a comb never keeps its first frame).
#   scripts/fx-render-test.sh jingleseam
#       Regression check — on A -> jingle -> B, B's entry gesture must stand
#       down on the jingle's seam yet still arm on a direct A -> B seam. Lifts
#       the arming lines, the jingle mark and the cross stamps from radio.liq.
#   scripts/fx-render-test.sh eqpower
#       Regression check — the plain crossfade's equal-power curve (J4) holds the
#       level mid-cross where linear dips ~3 dB, and only song-to-song seams take
#       it. Lifts equal_power_fade and the equal_power_seam rule from radio.liq.
#   scripts/fx-render-test.sh ampgain
#       Regression check — a transition gain must ignore the incoming track's
#       liq_amplify (every amplify in dj_transition passes override=null). Lifts
#       the sweep's incoming side and renders it with an annotated incoming.
#   scripts/fx-render-test.sh jingledry
#       Regression check — a stinger shorter than the crossfade must air dry at
#       full level, not as its own fade-in under the outgoing track. Lifts the
#       seam block and the jingle mark from radio.liq.
#   scripts/fx-render-test.sh sweepstep
#       Regression check — the sweep must not step the level when it engages,
#       must hold the blend within 1 dB of the linear plain crossfade, and must
#       still choke the outgoing's highs. Lifts both sweep blocks from radio.liq.
#       A sweep seam never takes the equal-power curve, so the reference is the
#       linear fade.
#   scripts/fx-render-test.sh safelate
#       Regression check — a Hot Mix track whose planned partner does not
#       arrive (a coast track, or a pick naming another seam) takes the safe
#       transition from its fallback stamps inside the mix-lead buffer: the
#       incoming track at full on the outgoing bar line, the outgoing bass pot
#       cut, the outgoing alone and dry until then, no stretch on the incoming;
#       the planned partner still gets the mix seam. Lifts the cross stamps,
#       dj_transition and hot_mix_tempo from radio.liq, and proves it sees the
#       bug by rendering the lifted block with the partner-missing rule off.
#   scripts/fx-render-test.sh safelate
#       Regression check — a Hot Mix track whose planned partner does not
#       arrive (a coast track, or a pick naming another seam) takes the safe
#       transition from its fallback stamps inside the mix-lead buffer: the
#       incoming track at full on the outgoing bar line, the outgoing bass pot
#       cut, the outgoing alone and dry until then, no stretch on the incoming;
#       the planned partner still gets the mix seam. Lifts the cross stamps,
#       dj_transition and hot_mix_tempo from radio.liq, and proves it sees the
#       bug by rendering the lifted block with the partner-missing rule off.
#   scripts/fx-render-test.sh hotmix
#       Regression check — a Hot Mix seam places the incoming downbeat on the
#       outgoing beat grid: click tracks with a known grid, B within 1 ms of A's
#       beats at x1.0 and within 5 ms median when stretched (x0.96). Lifts the
#       cross stamps, dj_transition and hot_mix_tempo from radio.liq.
#   scripts/fx-render-test.sh hmbypass
#       Regression check — the tempo stretch at x1.0 (unstamped tracks, and a
#       stamp no predecessor names) is transparent: lag 0 at every track
#       boundary, float rounding only (soundtouch is not bit-exact at 1.0).
#   scripts/fx-render-test.sh hmpots
#       Regression check — the DESK BASS POT is the 70 Hz shelf to -26 dB with
#       no dip at any level, and the dry track at level 1.
#   scripts/fx-render-test.sh hmoff
#       Regression check — with liquidsoap_hotmix.txt absent, every seam (each
#       gesture, jingles, a clip seam, a show cut, a bed, a pair carrying Hot
#       Mix stamps) renders bit-identical to the last radio.liq without Hot Mix
#       (HMOFF_BASE overrides it); the file saying true must differ.
#   scripts/fx-render-test.sh orphans
#       Regression check — jingle seams must not leave never-started clocks
#       behind (a_source/b_source built but unused on a jingle seam leaked ~3
#       clocks per jingle on air). Lifts the a_source / b_source / seam blocks
#       from radio.liq, plays tracks and jingles for ORPHANS_SECS (default 60 s,
#       capped at 0.5 CPU) and counts `ticks: 0` clocks over the telnet.
#
# Output lands in .fx-render/ next to this script (gitignored).

set -euo pipefail

IMAGE="${LIQ_IMAGE:-savonet/liquidsoap:v2.4.6}"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$HERE/.fx-render"
mkdir -p "$WORK"

liq() { # liq <script.liq> [env FX=...]
  local script="$1"; shift
  docker run --rm --user "$(id -u):$(id -g)" -v "$WORK":/work "$@" \
    "$IMAGE" "/work/$script" 2>&1
}

gen_tones() {
  # Deterministic inputs: A = 440 Hz sine, B = 880 Hz sine, 12 s each, -12 dB.
  [ -f "$WORK/a.wav" ] || ffmpeg -v error -y -f lavfi -i "sine=frequency=440:duration=12" -af volume=-12dB -ar 44100 -ac 2 "$WORK/a.wav"
  [ -f "$WORK/b.wav" ] || ffmpeg -v error -y -f lavfi -i "sine=frequency=880:duration=12" -af volume=-12dB -ar 44100 -ac 2 "$WORK/b.wav"
}

probe() {
  gen_tones
  cat > "$WORK/probe.liq" <<'LIQ'
# Phase-0 probe: instantiate filter.rc (x2) + comb on the outgoing branch inside
# a cross transition callback over a request.queue-backed source, the exact
# topology radio.liq's per-branch effects need. FX=on closes the filter and
# raises comb feedback statically so a dry-vs-fx md5 compare proves the operators
# touch the audio at all.
settings.log.stdout := true
settings.log.level := 3

fx_on = environment.get("FX") == "on"
fx_cut = ref(9000.)
fx_fb  = ref(-90.)
if fx_on then
  fx_cut := 500.
  fx_fb  := -3.
end

q = request.queue(id="q")
q.push(request.create("/work/a.wav"))
q.push(request.create("/work/b.wav"))

def t(a, b) =
  log("PROBE: transition fired")
  d = 4.
  a_src = fade.out(duration=d, a.source)
  a_src = filter.rc(frequency={fx_cut()}, mode="low", wetness=1.,
            filter.rc(frequency={fx_cut()}, mode="low", wetness=1., a_src))
  a_src = comb(delay=0.3, feedback={fx_fb()}, a_src)
  # INCOMING branch too: the bass-swap HPF + surfacing LPF live on b — prove
  # the same operator class instantiates on the incoming side of the callback.
  b_src = fade.in(duration=d, b.source)
  b_src = filter.rc(frequency={fx_cut()}, mode="high", wetness=1.,
            filter.rc(frequency={fx_cut()}, mode="low", wetness=1., b_src))
  add(normalize=false, [a_src, b_src])
end

music = cross(duration=4., t, q)
out = environment.get("OUT")
output.file(%wav, fallible=true, "/work/#{out}", music)
clock.assign_new(sync="none", [music])
thread.run(delay=25., fun() -> shutdown())
LIQ

  echo "== probe: dry render =="
  local log_dry log_fx
  log_dry=$(liq probe.liq -e FX=off -e OUT=probe-dry.wav) || { echo "$log_dry"; echo "PROBE FAILED (dry run crashed)"; return 1; }
  echo "== probe: fx render =="
  log_fx=$(liq probe.liq -e FX=on -e OUT=probe-fx.wav) || { echo "$log_fx"; echo "PROBE FAILED (fx run crashed)"; return 1; }

  local verdict=0
  for l in "$log_dry" "$log_fx"; do
    if grep -qi "early computation" <<<"$l"; then
      echo "VERDICT: FAIL — 'Early computation of source content-type' fired. Use Approach B (global-bus)."
      verdict=1
    fi
    if ! grep -q "PROBE: transition fired" <<<"$l"; then
      echo "VERDICT: FAIL — transition callback never fired."
      verdict=1
    fi
  done
  [ "$verdict" = 0 ] || { echo "--- dry log ---"; echo "$log_dry" | tail -30; return 1; }

  local m_dry m_fx
  m_dry=$(md5sum "$WORK/probe-dry.wav" | cut -d' ' -f1)
  m_fx=$(md5sum "$WORK/probe-fx.wav" | cut -d' ' -f1)
  if [ "$m_dry" = "$m_fx" ]; then
    echo "VERDICT: FAIL — fx render is bit-identical to dry (operators are no-ops in-callback)."
    return 1
  fi
  echo "VERDICT: PASS — filter.rc + comb instantiate inside the cross callback and audibly alter the render."
  echo "  dry: $m_dry"
  echo "  fx:  $m_fx"
}

rms_table() { # rms_table <wav> — RMS per 0.5 s window so envelope shape is visible
  ffprobe -v error -f lavfi "amovie=$1,astats=metadata=1:reset=22050,ametadata=print:key=lavfi.astats.Overall.RMS_level" -show_entries frame_tags=lavfi.astats.Overall.RMS_level -of csv=p=0 2>/dev/null \
    | awk '{printf "%5.1fs  %s dB\n", NR*0.5, $0}'
}

segment_rms() { # segment_rms <wav> <start-seconds> <duration-seconds>
  ffmpeg -hide_banner -nostats -ss "$2" -t "$3" -i "$1" \
    -af astats=metadata=0:reset=0 -f null - 2>&1 \
    | awk '/Overall/{overall=1} overall && /RMS level dB/{print $NF; exit}'
}

render() {
  local a_in="$1" b_in="$2" mode="${3:-all}"
  # Normalise inputs to WAV so the container needs no codecs beyond PCM.
  # A: a mid-song slice ending where the transition fires (its "outro" here);
  # B: the track's real opening (what rises under the effect).
  ffmpeg -v error -y -ss 45 -i "$a_in" -ar 44100 -ac 2 -t 50 "$WORK/ra.wav"
  ffmpeg -v error -y -i "$b_in" -ar 44100 -ac 2 -t 40 "$WORK/rb.wav"

  cat > "$WORK/render.liq" <<'LIQ'
# Phase-1 render: the a→b transition with the production envelope logic. Keep the
# closures in lockstep with liquidsoap/radio.liq's dj_transition. Envelopes must
# be pure functions of source.elapsed() (audio time) so they render correctly
# under sync="none"; wall-clock thread envelopes do not.
settings.log.stdout := true
settings.log.level := 3

mode = environment.get("MODE")   # dry | sweep | washout | both | blend | dissolve | chop | loop
sweep_on   = mode == "sweep"   or mode == "both"
washout_on = mode == "washout" or mode == "both"
blend_on   = mode == "blend"
dissolve_on = mode == "dissolve"
chop_on    = mode == "chop"
loop_on    = mode == "loop"
loop_bar   = float_of_string(default=2.0, environment.get(default="2.0", "BAR"))

q = request.queue(id="q")
q.push(request.create("/work/ra.wav"))
q.push(request.create("/work/rb.wav"))

def t(a, b) =
  d = 12.
  log("RENDER: transition fired mode=#{mode} d=#{d}")
  a_src =
    if washout_on then
      fade.out(duration=d, type="exp", a.source)
    elsif sweep_on or chop_on then
      fade.out(duration=d, type="log", a.source)
    elsif loop_on then
      a.source
    else
      fade.out(duration=d, a.source)
    end
  a_src =
    if sweep_on then
      sweep_src = a_src
      def sweep_cut() =
        e = source.elapsed(sweep_src)
        e = if e < 0. then 0. else e end
        t_close = 0.45 * d
        t_hold  = 0.55 * d
        t_back  = 0.85 * d
        # Dive to the floor, touch it briefly, then partially re-open as the
        # incoming takes over: a sustained floor reads as "the track went quiet".
        depth =
          if e < t_close then
            x = e / t_close
            3.0 * x * x - 2.0 * x * x * x
          elsif e < t_hold then
            1.0
          elsif e < t_back then
            x = (e - t_hold) / (t_back - t_hold)
            1.0 - 0.6 * (3.0 * x * x - 2.0 * x * x * x)
          else
            0.4
          end
        9000.0 * pow(1100.0 / 9000.0, depth)
      end
      # Engage ramp + makeup, in lockstep with radio.liq's sweep LEVEL block.
      def sweep_engage() =
        e = source.elapsed(sweep_src)
        e = if e < 0. then 0. else e end
        t_eng = 0.06 * d
        x = if e >= t_eng then 1.0 else e / t_eng end
        3.0 * x * x - 2.0 * x * x * x
      end
      def sweep_gain() =
        e = source.elapsed(sweep_src)
        e = if e < 0. then 0. else e end
        g_early = 1.12
        g_late  = 0.88
        t_from = 0.40 * d
        t_to   = 0.70 * d
        g =
          if e <= t_from then g_early
          elsif e >= t_to then g_late
          else
            x = (e - t_from) / (t_to - t_from)
            g_early + (3.0 * x * x - 2.0 * x * x * x) * (g_late - g_early)
          end
        1.0 + sweep_engage() * (g - 1.0)
      end
      # Parallel dry bleed, the "never goes quiet" guarantee. Wetness on cascaded
      # stages multiplies the dry path, so a wetness cap can't hold a floor; an
      # explicit dry branch around a full-wet chain keeps 30% of the untouched
      # track in the mix however deep the cutoff dives.
      swept = filter.rc(frequency=sweep_cut, mode="low", wetness=1.,
                filter.rc(frequency=sweep_cut, mode="low", wetness=1., a_src))
      # Built on tracks, as radio.liq (the per-frame `remaining` walk).
      sweep_in = source.tracks(a_src)
      sweep_mix = track.audio.add(normalize=false,
        [track.audio.amplify(override=null, fun () -> 1.0 - 0.70 * sweep_engage(), sweep_in.audio),
         track.audio.amplify(override=null, fun () -> 0.75 * sweep_engage(), source.tracks(swept).audio)])
      source(sweep_in.{audio = track.audio.amplify(override=null, sweep_gain, sweep_mix)})
    else a_src end
  a_src =
    if blend_on then
      ha_src = a_src
      def blend_hp() =
        e = source.elapsed(ha_src)
        e = if e < 0. then 0. else e end
        t_end = 0.65 * d
        x = if e >= t_end then 1.0 else e / t_end end
        sxx = 3.0 * x * x - 2.0 * x * x * x
        30.0 * pow(1800.0 / 30.0, sxx)
      end
      blend_low = filter.rc(frequency=blend_hp, mode="low", wetness=1., a_src)
      add(normalize=false, [a_src, amplify(override=null, -1., blend_low)])
    else a_src end
  a_src =
    if washout_on then
      wash_src = a_src
      def wash_fb() =
        e = source.elapsed(wash_src)
        e = if e < 0. then 0. else e end
        fb_max = -1.0
        fb_off = -90.0
        t_swell = 0.10 * d
        t_hold  = 0.85 * d
        t_rel   = 0.97 * d
        if e < t_swell then
          x = e / t_swell
          s = 3.0 * x * x - 2.0 * x * x * x
          fb_off + s * (fb_max - fb_off)
        elsif e < t_hold then fb_max
        elsif e < t_rel then fb_max + ((e - t_hold) / (t_rel - t_hold)) * (fb_off - fb_max)
        else fb_off end
      end
      def wash_gain() =
        e = source.elapsed(wash_src)
        e = if e < 0. then 0. else e end
        g_max = 1.95
        t_from = 0.30 * d
        t_to   = 0.55 * d
        if e <= t_from then 1.0
        elsif e >= t_to then g_max
        else
          x = (e - t_from) / (t_to - t_from)
          1.0 + (3.0 * x * x - 2.0 * x * x * x) * (g_max - 1.0)
        end
      end
      def tail_cut() =
        e = source.elapsed(wash_src)
        e = if e < 0. then 0. else e end
        t_from = 0.35 * d
        t_to   = 0.90 * d
        x = if e <= t_from then 0.0 elsif e >= t_to then 1.0 else (e - t_from) / (t_to - t_from) end
        s = 3.0 * x * x - 2.0 * x * x * x
        9000.0 * pow(3000.0 / 9000.0, s)
      end
      def tail_wet() =
        e = source.elapsed(wash_src)
        e = if e < 0. then 0. else e end
        t_on = 0.20 * d
        x = if e >= t_on then 1.0 else e / t_on end
        3.0 * x * x - 2.0 * x * x * x
      end
      # Built on tracks, as radio.liq (the per-frame `remaining` walk).
      wash_in = source.tracks(a_src)
      washed = source({audio = track.audio.comb(delay=0.30, feedback=wash_fb, wash_in.audio)})   # radio.liq's default tap
      washed = filter.rc(frequency=tail_cut, mode="low", wetness=tail_wet,
                 filter.rc(frequency=tail_cut, mode="low", wetness=tail_wet, washed))
      source(wash_in.{audio = track.audio.amplify(override=null, wash_gain, source.tracks(washed).audio)})
    else a_src end
  # DISSOLVE — keep in lockstep with radio.liq's dissolve block: 4 parallel
  # combs at mutually prime delays, shared swell/hold/release feedback, ONE
  # -4x dry subtraction for the whole cluster (#1565), cascaded darkening
  # lowpass, late makeup.
  a_src =
    if dissolve_on then
      diss_src = a_src
      def diss_fb() =
        e = source.elapsed(diss_src)
        e = if e < 0. then 0. else e end
        fb_max = -0.5
        fb_off = -90.0
        t_swell = 0.10 * d
        t_hold  = 0.80 * d
        t_rel   = 0.93 * d
        if e < t_swell then
          x = e / t_swell
          s = 3.0 * x * x - 2.0 * x * x * x
          fb_off + s * (fb_max - fb_off)
        elsif e < t_hold then fb_max
        elsif e < t_rel then fb_max + ((e - t_hold) / (t_rel - t_hold)) * (fb_off - fb_max)
        else fb_off end
      end
      def diss_gain() =
        e = source.elapsed(diss_src)
        e = if e < 0. then 0. else e end
        g_max = 1.3
        t_from = 0.25 * d
        t_to   = 0.50 * d
        if e <= t_from then 1.0
        elsif e >= t_to then g_max
        else
          x = (e - t_from) / (t_to - t_from)
          1.0 + (3.0 * x * x - 2.0 * x * x * x) * (g_max - 1.0)
        end
      end
      def diss_cut() =
        e = source.elapsed(diss_src)
        e = if e < 0. then 0. else e end
        t_from = 0.30 * d
        t_to   = 0.90 * d
        x = if e <= t_from then 0.0 elsif e >= t_to then 1.0 else (e - t_from) / (t_to - t_from) end
        s = 3.0 * x * x - 2.0 * x * x * x
        7000.0 * pow(1200.0 / 7000.0, s)
      end
      def diss_wet() =
        e = source.elapsed(diss_src)
        e = if e < 0. then 0. else e end
        t_on = 0.10 * d
        x = if e >= t_on then 1.0 else e / t_on end
        3.0 * x * x - 2.0 * x * x * x
      end
      # Built on tracks, as radio.liq (the per-frame `remaining` walk).
      a_audio = source.tracks(a_src).audio
      taps = track.audio.add(normalize=false,
        [track.audio.comb(delay=0.089, feedback=diss_fb, a_audio),
         track.audio.comb(delay=0.113, feedback=diss_fb, a_audio),
         track.audio.comb(delay=0.151, feedback=diss_fb, a_audio),
         track.audio.comb(delay=0.181, feedback=diss_fb, a_audio),
         track.audio.amplify(override=null, -4., a_audio)])
      taps = track.audio.amplify(override=null, 0.7, taps)
      washed = source({audio = taps})
      washed = filter.rc(frequency=diss_cut, mode="low", wetness=diss_wet,
                 filter.rc(frequency=diss_cut, mode="low", wetness=diss_wet, washed))
      wash = track.audio.amplify(override=null, diss_gain, source.tracks(washed).audio)
      add(normalize=false, [a_src, source({audio = wash})])
    else a_src end
  # CHOP — keep in lockstep with radio.liq's chop block: compressed clock
  # dd=min(d,10) shared with the incoming fade, accelerating gate (beat →
  # eighths → sixteenth stutter), duty shrink, floor decay, smoothstep edges
  # (frame-stepped on air), engage ramp, master release. Fixed p=0.5 here (the
  # harness has no BPM). d=12 here, so the render exercises the d > 10 case.
  chop_dd = if d > 10. then 10. else d end
  a_src =
    if chop_on then
      p = 0.5
      dd = chop_dd
      chop_src = a_src
      def chop_gain() =
        e = source.elapsed(chop_src)
        e = if e < 0. then 0. else e end
        pp =
          if e < 0.40 * dd then p
          elsif e < 0.72 * dd then 0.5 * p
          else 0.25 * p
          end
        beat = int_of_float(e / pp)
        ph = e / pp - float_of_int(beat)
        t1 = 0.15 * dd
        t2 = 0.72 * dd
        duty =
          if e < t1 then
            x = e / t1
            1.0 - (3.0 * x * x - 2.0 * x * x * x) * 0.45
          elsif e < t2 then
            x = (e - t1) / (t2 - t1)
            0.55 - (3.0 * x * x - 2.0 * x * x * x) * 0.25
          else
            0.30
          end
        f_end = 0.25 * dd
        floor_g =
          if e >= f_end then 0.0
          else
            x = e / f_end
            0.45 * (1.0 - (3.0 * x * x - 2.0 * x * x * x))
          end
        eps = 0.012 / pp
        shape =
          if ph < eps then
            x = ph / eps
            3.0 * x * x - 2.0 * x * x * x
          elsif ph < duty then 1.0
          elsif ph < duty + eps then
            x = (ph - duty) / eps
            1.0 - (3.0 * x * x - 2.0 * x * x * x)
          else 0.0
          end
        g_gate = floor_g + (1.0 - floor_g) * shape
        t_eng = 0.08 * dd
        wet =
          if e >= t_eng then 1.0
          else
            x = e / t_eng
            3.0 * x * x - 2.0 * x * x * x
          end
        g = 1.0 - wet * (1.0 - g_gate)
        master =
          if e < 0.82 * dd then 1.0
          elsif e < 0.92 * dd then
            x = (e - 0.82 * dd) / (0.10 * dd)
            1.0 - (3.0 * x * x - 2.0 * x * x * x)
          else 0.0
          end
        g * master
      end
      amplify(override=null, chop_gain, a_src)
    else a_src end
  # LOOP — keep in lockstep with radio.liq's loop block: comb is a one-shot
  # feed-forward echo, so the loop is a cascade of doubling delays (taps at every
  # bar multiple), a hard dry gate after the capture pass, ride-out darkening
  # lowpass, and a complementary output ride leaving headroom for the incoming
  # fade. feedback=0.0 makes each delayed copy unity; the non-overlapping bar
  # slots need no global makeup. The bar is snapped to the frame grid and the
  # dry gate held one extra frame, because a comb never keeps its first frame
  # (radio.liq FRAME RULES). BAR defaults to 2.0 (no BPM stamp here).
  a_src =
    if loop_on then
      bar = loop_bar
      fd = frame.duration()
      bar = fd * float_of_int(int_of_float(bar / fd + 0.5))
      log("RENDER: loop bar=#{bar}")
      loop_src = a_src
      def loop_dry() =
        e = source.elapsed(loop_src)
        e = if e < 0. then 0. else e end
        if e < bar + 0.5 * fd then 1.0 else 0.0 end
      end
      def loop_cut() =
        e = source.elapsed(loop_src)
        e = if e < 0. then 0. else e end
        t_from = 0.45 * d
        t_to   = 0.90 * d
        x = if e <= t_from then 0.0 elsif e >= t_to then 1.0 else (e - t_from) / (t_to - t_from) end
        s = 3.0 * x * x - 2.0 * x * x * x
        9000.0 * pow(2500.0 / 9000.0, s)
      end
      def loop_wet() =
        e = source.elapsed(loop_src)
        e = if e < 0. then 0. else e end
        t_on = bar + 0.15 * d
        x = if e >= t_on then 1.0 elsif e <= bar then 0.0 else (e - bar) / (0.15 * d) end
        3.0 * x * x - 2.0 * x * x * x
      end
      def loop_gain() =
        e = source.elapsed(loop_src)
        e = if e < 0. then 0. else e end
        if e >= d then 0.0 else 1.0 - e / d end
      end
      # Built on tracks, as radio.liq (the per-frame `remaining` walk).
      loop_in = source.tracks(a_src)
      gated  = track.audio.amplify(override=null, loop_dry, loop_in.audio)
      looped = track.audio.comb(delay=bar, feedback=0.0, gated)
      looped = track.audio.comb(delay=2.0 * bar, feedback=0.0, looped)
      looped = if 4.0 * bar < d then track.audio.comb(delay=4.0 * bar, feedback=0.0, looped) else looped end
      looped = if 8.0 * bar < d then track.audio.comb(delay=8.0 * bar, feedback=0.0, looped) else looped end
      looped = source({audio = looped})
      looped = filter.rc(frequency=loop_cut, mode="low", wetness=loop_wet,
                 filter.rc(frequency=loop_cut, mode="low", wetness=loop_wet, looped))
      source(loop_in.{audio = track.audio.amplify(override=null, loop_gain, source.tracks(looped).audio)})
    else a_src end
  b_fade = if chop_on then chop_dd else d end
  b_src = fade.in(duration=b_fade, b.source)
  b_src =
    if blend_on then
      bin_src = b_src
      def blend_lp() =
        e = source.elapsed(bin_src)
        e = if e < 0. then 0. else e end
        t_open = 0.70 * d
        x = if e >= t_open then 1.0 else e / t_open end
        sxx = 3.0 * x * x - 2.0 * x * x * x
        250.0 * pow(9000.0 / 250.0, sxx)
      end
      def blend_lp_wet() =
        e = source.elapsed(bin_src)
        e = if e < 0. then 0. else e end
        t_from = 0.70 * d
        t_to   = 0.82 * d
        x = if e <= t_from then 0.0 elsif e >= t_to then 1.0 else (e - t_from) / (t_to - t_from) end
        1.0 - (3.0 * x * x - 2.0 * x * x * x)
      end
      filter.rc(frequency=blend_lp, mode="low", wetness=blend_lp_wet,
        filter.rc(frequency=blend_lp, mode="low", wetness=blend_lp_wet, bin_src))
    else b_src end
  b_src =
    if sweep_on then
      in_src = b_src
      def surf_cut() =
        e = source.elapsed(in_src)
        e = if e < 0. then 0. else e end
        t_open = 0.30 * d
        x = if e >= t_open then 1.0 else e / t_open end
        s = 3.0 * x * x - 2.0 * x * x * x
        500.0 * pow(9000.0 / 500.0, s)
      end
      def surf_wet() =
        e = source.elapsed(in_src)
        e = if e < 0. then 0. else e end
        t_from = 0.20 * d
        t_to   = 0.32 * d
        x = if e <= t_from then 0.0 elsif e >= t_to then 1.0 else (e - t_from) / (t_to - t_from) end
        1.0 - (3.0 * x * x - 2.0 * x * x * x)
      end
      def bass_amt() =
        e = source.elapsed(in_src)
        e = if e < 0. then 0. else e end
        t_from = 0.38 * d
        t_to   = 0.55 * d
        x = if e <= t_from then 0.0 elsif e >= t_to then 1.0 else (e - t_from) / (t_to - t_from) end
        0.0 - (1.0 - (3.0 * x * x - 2.0 * x * x * x))
      end
      bsf = filter.rc(frequency=surf_cut, mode="low", wetness=surf_wet,
              filter.rc(frequency=surf_cut, mode="low", wetness=surf_wet, in_src))
      bsf_low = filter.rc(frequency=160., mode="low", wetness=1., bsf)
      add(normalize=false, [bsf, amplify(override=null, bass_amt, bsf_low)])
    else b_src end
  add(normalize=false, [a_src, b_src])
end

music = cross(duration=12., t, (q:source))
out = environment.get("OUT")
output.file(%wav, fallible=true, "/work/#{out}", music)
clock.assign_new(sync="none", [music])
thread.run(delay=40., fun() -> shutdown())
LIQ

  local modes
  case "$mode" in
    all) modes="dry sweep washout both blend dissolve chop loop" ;;
    loopcheck) modes="dry loop" ;;
    *)   modes="$mode" ;;
  esac
  for m in $modes; do
    echo "== render: $m =="
    liq render.liq -e MODE="$m" -e BAR="${BAR:-2.0}" -e OUT="render-$m.wav" | grep -Ei "RENDER:|error|early computation" || true
    echo "--- RMS over time ($m) — transition region ---"
    rms_table "$WORK/render-$m.wav" 2>/dev/null | sed -n '90,140p' || true
    echo "wav: $WORK/render-$m.wav"
  done

  if [ "$mode" = loopcheck ]; then
    # ra.wav is 50s and cross() buffers its final 12s, so the transition starts
    # at 38s. The first 2s are Loop's capture pass (bar=2.0 in this harness).
    local dry_rms loop_rms delta
    dry_rms=$(segment_rms "$WORK/render-dry.wav" 38 2)
    loop_rms=$(segment_rms "$WORK/render-loop.wav" 38 2)
    [ -n "$dry_rms" ] && [ -n "$loop_rms" ] || { echo "LOOPCHECK FAIL — could not measure rendered RMS"; return 1; }
    delta=$(awk -v loop="$loop_rms" -v dry="$dry_rms" 'BEGIN { printf "%.2f", loop - dry }')
    printf 'Loop capture-pass RMS: dry=%s dB loop=%s dB delta=%s dB\n' "$dry_rms" "$loop_rms" "$delta"
    awk -v delta="$delta" 'BEGIN { if (delta < 0) delta = -delta; exit !(delta <= 1.0) }' \
      || { echo "LOOPCHECK FAIL — capture-pass level differs from plain crossfade by more than 1 dB"; return 1; }
    echo "LOOPCHECK PASS — capture-pass level is within 1 dB of plain crossfade"
  fi
}

loopcheck() {
  ffmpeg -v error -y -f lavfi -i "anoisesrc=color=pink:amplitude=0.1:duration=100:seed=1407" \
    -ar 44100 -ac 2 "$WORK/loopcheck-a.wav"
  ffmpeg -v error -y -f lavfi -i "anoisesrc=color=pink:amplitude=0.1:duration=45:seed=1408" \
    -ar 44100 -ac 2 "$WORK/loopcheck-b.wav"
  render "$WORK/loopcheck-a.wav" "$WORK/loopcheck-b.wav" loopcheck
}

xdur() {
  # Which track's liq_cross_duration governs a transition? Stamp 12s on the
  # outgoing track against a cross default of 4s: a callback logging d=12 for a→b
  # with a 78s output proves a track's stamp governs its OWN end. The washout
  # canvas stands on this (the queue computes prev→item compatibility, but the
  # stamp rules item→next).
  gen_tones
  ffmpeg -v error -y -i "$WORK/a.wav" -t 50 -af apad=whole_dur=50 "$WORK/ra.wav"
  ffmpeg -v error -y -i "$WORK/b.wav" -t 40 -af apad=whole_dur=40 "$WORK/rb.wav"
  cat > "$WORK/xdur.liq" <<'LIQ'
settings.log.stdout := true
settings.log.level := 3
q = request.queue(id="q")
q.push(request.create('annotate:liq_cross_duration="12":/work/ra.wav'))
q.push(request.create("/work/rb.wav"))
def t(a, b) =
  d = float_of_string(default=4., a.metadata["liq_cross_duration"])
  log("XDUR: transition d=#{d} (a stamped 12, default 4)")
  add(normalize=false, [fade.out(duration=d, a.source), fade.in(duration=d, b.source)])
end
music = cross(duration=4., persist_override=true, t, q)
output.file(%wav, fallible=true, "/work/xdur.wav", music)
clock.assign_new(sync="none", [music])
thread.run(delay=30., fun() -> shutdown())
LIQ
  local log duration
  log=$(liq xdur.liq)
  echo "$log" | grep -E "XDUR|rror" || true
  grep -q "XDUR: transition d=12.0" <<<"$log" \
    || { echo "XDUR FAIL — the outgoing track's duration stamp did not reach its transition"; return 1; }
  duration=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$WORK/xdur.wav")
  echo "output duration (78 = buffer followed a's stamp; 86 = it didn't):"
  echo "$duration"
  awk -v duration="$duration" 'BEGIN { exit !(duration >= 77.9 && duration <= 78.1) }' \
    || { echo "XDUR FAIL — output duration shows the stamped outgoing buffer was not retained"; return 1; }
  echo "XDUR PASS — the outgoing track owns its stamped end-of-track buffer"
}

# The lifted cross-stamp region reads radio.liq's Hot Mix switch, a top-level
# ref outside it: define it at radio.liq's own default (stretch not built), and
# only when radio.liq declares it, so an older mixer gets nothing extra.
hot_mix_ref() {
  grep -m1 -E '^hot_mix_stretch = ref\((true|false)\)$' "$HERE/../liquidsoap/radio.liq" || true
}

xchain() {
  # Do cross's buffers follow each track's OWN stamp along a chain? Two tracks
  # (xdur) cannot see it: the 2.4.5 lag only shows from the third transition on,
  # where each tail used to be sized by the stamp of the track two back. Five
  # tones with distinct stamps run through the OLD wiring (raw
  # liq_cross_duration) and the NEW one (cross_stamps + strip_cross_stamps,
  # lifted verbatim from radio.liq so the harness cannot drift from the mixer).
  # Repeated files are new airings, while injected metadata repeats within an
  # airing must retain its original incoming stamp. Unstamped jingles use the
  # station default. Expected durations come from the input, not the rewrite.
  local f
  for f in 1 2 3 4 5; do
    [ -f "$WORK/x$f.wav" ] || ffmpeg -v error -y -f lavfi -i "sine=frequency=$((220 + f * 110)):duration=30" -af volume=-12dB -ar 44100 -ac 2 "$WORK/x$f.wav"
  done
  { hot_mix_ref; awk '/^cross_prev_end = ref/{on=1} /^# BUFFER SIZING/{on=0} on' "$HERE/../liquidsoap/radio.liq"; } > "$WORK/xchain-stamps.liq"
  grep -q "def strip_cross_stamps" "$WORK/xchain-stamps.liq" \
    || { echo "XCHAIN FAIL — could not lift cross_stamps/strip_cross_stamps out of radio.liq"; return 1; }
  cat > "$WORK/xchain.liq" <<'LIQ'
settings.log.stdout := true
settings.log.level := 3
crossfade_duration = ref(5.0)
mode = environment.get(default="new", "MODE")
scenario = environment.get(default="distinct", "SCENARIO")
q = request.queue(id="q")
repeated = scenario == "repeated-file" or scenario == "repeated-jingle"
jingles = scenario == "repeated-jingle"
tracks = [
  ("x1", "/work/x1.wav", "4"),
  ("x2", "/work/x2.wav", if jingles then "" else "9" end),
  ("x3", if repeated then "/work/x2.wav" else "/work/x3.wav" end,
         if jingles then "" else "3" end),
  ("x4", "/work/x4.wav", "7"),
  ("x5", "/work/x5.wav", "6")
]
list.iter(fun ((title, fname, stamp)) -> begin
  expected = if stamp == "" then string(crossfade_duration()) else stamp end
  uri = 'annotate:title="#{title}",liq_cross_duration="#{stamp}",expected_cross="#{expected}":#{fname}'
  ignore(q.push(request.create(uri)))
end, tracks)
if scenario == "metadata-replay" then
  q.on_position(position=1., synchronous=true, fun (_, m) -> begin
    log("XCHAIN REPLAY: #{m['title']}")
    q.insert_metadata(new_track=false, m)
  end)
end
%include "/work/xchain-stamps.liq"
def t(a, b) =
  key = if mode == "new" then "liq_cross_end_duration" else "liq_cross_duration" end
  stamp = float_of_string(default=crossfade_duration(), a.metadata[key])
  expected = float_of_string(default=crossfade_duration(), a.metadata["expected_cross"])
  ra = source.remaining(a.source)
  rb = source.remaining(b.source)
  if b.metadata["title"] != "" then
    log("XCHAIN: #{a.metadata['title']} -> #{b.metadata['title']} expected=#{expected} stamp=#{stamp} a_buf=#{ra} b_buf=#{rb}")
  end
  d = if mode == "new" then min(ra, rb) else stamp end
  out = add(normalize=false, [fade.out(duration=d, initial_metadata=a.metadata, a.source),
                              fade.in(duration=d, initial_metadata=b.metadata, b.source)])
  if mode == "new" then strip_cross_stamps(out) else out end
end
music = if mode == "new" then metadata.map(update=true, strip=true, cross_stamps, q) else q end
music = cross(duration=crossfade_duration(), persist_override=true, t, music)
output.file(%wav, fallible=true, "/work/xchain-#{scenario}-#{mode}.wav", music)
clock.assign_new(sync="none", [music])
thread.run(delay=25., fun() -> shutdown())
LIQ
  local scenario m log bad=0
  for scenario in distinct repeated-file repeated-jingle metadata-replay; do
    for m in old new; do
      # The old distinct chain is the reference for the original buffer lag.
      [ "$m" = new ] || [ "$scenario" = distinct ] || continue
      echo "== $scenario ($m)"
      log=$(liq xchain.liq -e MODE=$m -e SCENARIO=$scenario) || { echo "$log"; return 1; }
      echo "$log" | grep -E "XCHAIN:|XCHAIN REPLAY:|rror" || true
      if [ "$m" = new ]; then
        # Buffers sit one 0.02 s frame under the stamp at most.
        echo "$log" | grep "XCHAIN:" | awk '{
          for (i = 1; i <= NF; i++) { split($i, kv, "="); v[kv[1]] = kv[2] }
          if (v["stamp"] != v["expected"] || v["a_buf"] < v["expected"] - 0.05 || v["a_buf"] > v["expected"] + 0.05 || v["b_buf"] < v["expected"] - 0.05 || v["b_buf"] > v["expected"] + 0.05) bad++
          n++
        } END { exit !(n == 4 && bad == 0) }' || bad=1
        if [ "$scenario" = metadata-replay ]; then
          [ "$(echo "$log" | grep -c 'XCHAIN REPLAY:')" = 5 ] || bad=1
        fi
      fi
    done
  done
  [ "$bad" = 0 ] || { echo "XCHAIN FAIL — a transition did not buffer its outgoing track's own stamp"; return 1; }
  echo "XCHAIN PASS — every transition buffers its outgoing stamp on both sides"
}

loopgaps() {
  # A steady tone makes every repeat seam visible: a clean tape loop holds a
  # flat envelope (only the slow ride-out), a dropout reads as a hole. ra.wav
  # is 50s and cross() buffers its final 12s, so the transition starts at 38s;
  # the window stops at 80% of d, before the ride-out has taken the level down.
  ffmpeg -v error -y -f lavfi -i "sine=frequency=1000:duration=100" -af volume=-12dB \
    -ar 44100 -ac 2 "$WORK/loopgaps-a.wav"
  ffmpeg -v error -y -f lavfi -i "anullsrc=r=44100:cl=stereo" -t 45 "$WORK/loopgaps-b.wav"
  local bar holes bad=0
  for bar in 2.0 1.87; do
    BAR="$bar" render "$WORK/loopgaps-a.wav" "$WORK/loopgaps-b.wav" loop >/dev/null
    holes=$(ffprobe -v error -f lavfi \
      "amovie=$WORK/render-loop.wav,atrim=start=38:end=47.6,asetnsamples=n=220:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level" \
      -show_entries frame_tags=lavfi.astats.Overall.RMS_level -of csv=p=0 2>/dev/null \
      | awk '{ v[NR] = ($0 ~ /inf/) ? -200 : $0 + 0 }
             END {
               n = 0
               for (i = 11; i <= NR - 10; i++) {
                 m = -999
                 for (j = i - 10; j <= i + 10; j++) if (v[j] > m) m = v[j]
                 if (v[i] < m - 6) n++
               }
               print n
             }')
    printf 'Loop bar=%s: %s window(s) of 5 ms more than 6 dB under their neighbours\n' "$bar" "$holes"
    [ "$holes" = 0 ] || bad=1
  done
  [ "$bad" = 0 ] || { echo "LOOPGAPS FAIL — the loop drops out at a repeat seam"; return 1; }
  echo "LOOPGAPS PASS — every repeat seam is gapless"
}

jingleseam() {
  # A stinger sits upstream of cross, so on A -> J -> B the J -> B seam reads
  # B's entry flag. The arming lines, the jingle mark and the cross-stamp
  # rewrite are LIFTED from radio.liq so the harness cannot drift from the
  # mixer; each seam logs what it armed.
  gen_tones
  { hot_mix_ref; awk '/^cross_prev_end = ref/{on=1} /^# BUFFER SIZING/{on=0} on' "$HERE/../liquidsoap/radio.liq"; } > "$WORK/jseam-stamps.liq"
  grep -E '^  (boundary_fading|jingle_out|washing|looping|sweeping|dissolving|chopping|blending) = ' \
    "$HERE/../liquidsoap/radio.liq" > "$WORK/jseam-arming.liq"
  local mark
  mark=$(grep -m1 -oE 'metadata\.map\(update=true, fun \(_\) -> \[\("subwave_jingle", "true"\)\]' "$HERE/../liquidsoap/radio.liq")
  [ "$(wc -l < "$WORK/jseam-arming.liq")" = 8 ] && [ -n "$mark" ] && grep -q "def cross_stamps" "$WORK/jseam-stamps.liq" \
    || { echo "JINGLESEAM FAIL — could not lift the arming lines / jingle mark / cross stamps from radio.liq"; return 1; }
  # Since Hot Mix every arming line stands down on a mixed seam (`not mixed`,
  # read from the seam's liq_mix stamps). These tones carry none, so no seam
  # here is mixed; defined only when radio.liq has it.
  if grep -qE '^  mixed = ' "$HERE/../liquidsoap/radio.liq"; then
    { echo "  mixed = false"; cat "$WORK/jseam-arming.liq"; } > "$WORK/jseam-arming.tmp" && mv "$WORK/jseam-arming.tmp" "$WORK/jseam-arming.liq"
  fi
  # Likewise the safe transition (`not safe_on`, read from liq_safe_* stamps
  # these tones do not carry); defined only when radio.liq has it.
  if grep -qE '^  safe_on = ' "$HERE/../liquidsoap/radio.liq"; then
    { echo "  safe_on = false"; cat "$WORK/jseam-arming.liq"; } > "$WORK/jseam-arming.tmp" && mv "$WORK/jseam-arming.tmp" "$WORK/jseam-arming.liq"
  fi
  {
    cat <<'LIQ'
settings.log.stdout := true
settings.log.level := 3
crossfade_duration = ref(3.0)
scenario = environment.get(default="jingle", "SCENARIO")
# single() resolves a static file before the clock starts; a request.queue
# resolves asynchronously and `sequence` skips one that is not ready yet,
# which reorders the seams from run to run.
sa = once(single('annotate:title="A":/work/a.wav'))
sb = once(single('annotate:title="B",liq_sweep="true":/work/b.wav'))
sj = once(single('annotate:title="J":/work/a.wav'))
LIQ
    echo "jingle = ${mark}, sj)"
    cat <<'LIQ'
music = if scenario == "jingle" then sequence([sa, jingle, sb]) else sequence([sa, sb]) end
%include "/work/jseam-stamps.liq"
def t(a, b) =
%include "/work/jseam-arming.liq"
  log("JSEAM: #{a.metadata['title']} -> #{b.metadata['title']} jingle_out=#{jingle_out} sweeping=#{sweeping} chopping=#{chopping} dissolving=#{dissolving} blending=#{blending}")
  d = min(source.remaining(a.source), source.remaining(b.source))
  add(normalize=false, [fade.out(duration=d, a.source), fade.in(duration=d, b.source)])
end
music = metadata.map(update=true, strip=true, cross_stamps, music)
music = cross(duration=crossfade_duration(), persist_override=true, t, music)
output.file(%wav, fallible=true, on_stop=shutdown, "/work/jseam.wav", music)
clock.assign_new(sync="none", [music])
LIQ
  } > "$WORK/jseam.liq"
  local log_j log_d
  log_j=$(liq jseam.liq -e SCENARIO=jingle) || { echo "$log_j"; return 1; }
  log_d=$(liq jseam.liq -e SCENARIO=direct) || { echo "$log_d"; return 1; }
  echo "$log_j" "$log_d" | grep -E "JSEAM:|rror" | grep -v "loading cache" || true
  grep -q "JSEAM: A -> J jingle_out=false sweeping=false" <<<"$log_j" \
    && grep -q "JSEAM: J -> B jingle_out=true sweeping=false chopping=false dissolving=false blending=false" <<<"$log_j" \
    && grep -q "JSEAM: A -> B jingle_out=false sweeping=true" <<<"$log_d" \
    || { echo "JINGLESEAM FAIL — an entry gesture fired on the jingle's seam, or stopped arming on a direct one"; return 1; }
  echo "JINGLESEAM PASS — the jingle's seam is a plain fade; the direct seam still arms B's sweep"
}

# jdry_render <stinger.wav> <cross seconds> <out name> — A, the stinger, B through
# the seam block LIFTED from radio.liq, rendered to $WORK/<out>.wav.
jdry_render() {
  awk '/^  seam =$/{on=1} on{print} on&&/^    end$/{exit}' "$HERE/../liquidsoap/radio.liq" > "$WORK/jdry-seam.liq"
  local mark
  mark=$(grep -m1 -oE 'metadata\.map\(update=true, fun \(_\) -> \[\("subwave_jingle", "true"\)\]' "$HERE/../liquidsoap/radio.liq")
  grep -q "jingle_in" "$WORK/jdry-seam.liq" && [ -n "$mark" ] \
    || { echo "JINGLEDRY FAIL — could not lift the seam block / jingle mark from radio.liq"; return 1; }
  {
    cat <<'LIQ'
settings.log.stdout := true
settings.log.level := 2
sa = once(single('annotate:title="A":/work/a.wav'))
sb = once(single('annotate:title="B":/work/b.wav'))
LIQ
    echo "sj = once(single('annotate:title=\"J\":/work/$1'))"
    echo "jingle = ${mark}, sj)"
    cat <<'LIQ'
music = sequence([sa, jingle, sb])
def t(a, b) =
  jingle_out = a.metadata["subwave_jingle"] == "true"
  jingle_in = b.metadata["subwave_jingle"] == "true"
  d = min(source.remaining(a.source), source.remaining(b.source))
  a_source = fade.out(duration=d, initial_metadata=a.metadata, a.source)
  b_source = fade.in(duration=d, initial_metadata=b.metadata, b.source)
%include "/work/jdry-seam.liq"
  seam
end
LIQ
    echo "music = cross(duration=$2., persist_override=true, t, music)"
    echo "output.file(%wav, fallible=true, on_stop=shutdown, \"/work/$3.wav\", music)"
    echo 'clock.assign_new(sync="none", [music])'
  } > "$WORK/$3.liq"
  liq "$3.liq" > "$WORK/$3.log" || { cat "$WORK/$3.log"; return 1; }
}

# jdry_band <render> <freq> <start> — mean level of one tone over 400 ms, whole dB.
jdry_band() {
  local v
  v=$(ffmpeg -v info -ss "$3" -t 0.4 -i "$WORK/$1.wav" -af "bandpass=f=$2:width_type=h:w=60,volumedetect" -f null - 2>&1 \
    | sed -n 's/.*mean_volume: \(-\{0,1\}[0-9]*\).*/\1/p')
  echo "${v:--99}"
}

jingledry() {
  # Tones sit near -36 dB through the band filter; "at level" is -38 or above,
  # "gone" is -55 or below.
  gen_tones
  [ -f "$WORK/j.wav" ] || ffmpeg -v error -y -f lavfi -i "sine=frequency=1000:duration=2.8" -af volume=-12dB -ar 44100 -ac 2 "$WORK/j.wav"
  [ -f "$WORK/jlong.wav" ] || ffmpeg -v error -y -f lavfi -i "sine=frequency=1000:duration=8" -af volume=-12dB -ar 44100 -ac 2 "$WORK/jlong.wav"

  # A stinger shorter than the crossfade. A is 12 s; its tail fades over the
  # stinger's 2.8 s (9.2 -> 12.0), then the stinger runs 12.0 -> 14.8. Blended,
  # it was already at level by 11.4 and gone by 12.0.
  jdry_render j.wav 10 jdry || return 1
  local early head mid under
  early=$(jdry_band jdry 1000 11.4); head=$(jdry_band jdry 1000 12.0)
  mid=$(jdry_band jdry 1000 13.2); under=$(jdry_band jdry 440 12.0)
  echo "short stinger: before its start ${early} dB, head ${head} dB, middle ${mid} dB, outgoing under it ${under} dB"
  [ "$early" -le -55 ] && [ "$head" -ge -38 ] && [ "$mid" -ge -38 ] && [ "$under" -le -55 ] \
    || { echo "JINGLEDRY FAIL — the stinger is blended into the outgoing track's fade instead of following it"; return 1; }

  # A stinger longer than the crossfade (8 s under a 3 s cross): it runs
  # 12.0 -> 20.0 and must keep its last second, with B starting dry after it.
  jdry_render jlong.wav 3 jdrylong || return 1
  local tail bhead bearly
  tail=$(jdry_band jdrylong 1000 19.4); bhead=$(jdry_band jdrylong 880 20.2); bearly=$(jdry_band jdrylong 880 19.4)
  echo "long stinger: its last second ${tail} dB, next track under it ${bearly} dB, next track's head ${bhead} dB"
  # 880 Hz sits close to the stinger's 1000 Hz, so the filter leaks about -47 dB
  # of the stinger into B's band; B itself mixed under would read near -36.
  [ "$tail" -ge -38 ] && [ "$bearly" -le -44 ] && [ "$bhead" -ge -38 ] \
    || { echo "JINGLEDRY FAIL — the end of a long stinger is faded, or the next track is mixed under it"; return 1; }
  echo "JINGLEDRY PASS — a stinger airs dry after the outgoing track's fade and keeps its own ending"
}

# Equal-power crossfade (J4). Two halves, both LIFTED from radio.liq so the
# harness cannot drift from the mixer:
#   1. the curve: equal_power_fade over two independent pink noises against
#      the linear fade.in/fade.out pair, measured at the middle of the cross.
#      Linear powers add to 0.5 there (-3 dB); equal-power must hold within
#      1 dB of the steady level and never rise more than 1.5 dB above it.
#      The incoming alone (out of silence) must also arrive no faster than the
#      linear fade-in over the first quarter of the cross: a quiet ending into
#      a loud start is a fade-in from silence, and a curve that brings the
#      incoming up early made it abrupt (heard on air).
#      The incoming carrying a per-track liq_amplify (as every analysed track
#      does on air, applied before the cross like radio.liq) must take that
#      gain ONCE and still follow the curve: within 0.5 dB of the unannotated
#      incoming minus the gain, every half-second from 1 s into the cross to
#      5 s after it. amplify's default override would replace the curve with
#      the gain (no fade-in, then a step of that gain at the end of the cross).
#   2. the seam rule: equal_power_seam must be true for a plain song-to-song
#      seam only. A stem-blend clip seam, a jingle, a bed, a pause break or any
#      gesture flag keeps the linear curve (a clip is rendered FROM the tracks
#      it joins, so equal-power over it would sum time-aligned copies, +3 dB).
eqpower() {
  mkdir -p "$WORK"
  local radio="$HERE/../liquidsoap/radio.liq"
  awk '/^half_pi = /{on=1} on{print} on&&/^end$/{exit}' "$radio" > "$WORK/eqp-fade.liq"
  grep -q 'def equal_power_fade' "$WORK/eqp-fade.liq" \
    || { echo "EQPOWER FAIL — could not lift equal_power_fade out of radio.liq"; return 1; }
  { grep -E '^  jingle_(out|in) = ' "$radio"
    awk '/^  def flagged\(m, k\)/{on=1} on{print} on&&/liq_blend"\)$/{exit}' "$radio"; } > "$WORK/eqp-rule.liq"
  grep -q 'equal_power_seam =' "$WORK/eqp-rule.liq" \
    || { echo "EQPOWER FAIL — could not lift the equal_power_seam rule out of radio.liq"; return 1; }
  # The rule stands down on a safe-transition seam (`not safe_on`, read from
  # liq_safe_* stamps no case here carries); defined only when radio.liq has it.
  if grep -qE '^  safe_on = ' "$radio"; then
    { echo "  safe_on = false"; cat "$WORK/eqp-rule.liq"; } > "$WORK/eqp-rule.tmp" && mv "$WORK/eqp-rule.tmp" "$WORK/eqp-rule.liq"
  fi

  [ -f "$WORK/eqp-a.wav" ] || ffmpeg -v error -y -f lavfi -i "anoisesrc=color=pink:seed=11:amplitude=0.25" -t 16 -ar 44100 -ac 2 "$WORK/eqp-a.wav"
  [ -f "$WORK/eqp-b.wav" ] || ffmpeg -v error -y -f lavfi -i "anoisesrc=color=pink:seed=97:amplitude=0.25" -t 16 -ar 44100 -ac 2 "$WORK/eqp-b.wav"
  [ -f "$WORK/eqp-s.wav" ] || ffmpeg -v error -y -f lavfi -i "anullsrc=r=44100:cl=stereo" -t 16 "$WORK/eqp-s.wav"
  local mode src
  for mode in lin ep linin epin epgain; do
    # Name the silent-outgoing modes: a `*in` glob also matches `lin`, which
    # turned the linear reference into a fade-in out of silence.
    src=a; case "$mode" in linin|epin|epgain) src=s ;; esac
    bsrc='single("/work/eqp-b.wav")'
    [ "$mode" = epgain ] && bsrc='single("annotate:liq_amplify=\"-6 dB\":/work/eqp-b.wav")'
    cat > "$WORK/eqp-$mode.liq" <<LIQ
settings.frame.audio.samplerate := 44100
$(cat "$WORK/eqp-fade.liq")
d = 10.
def trans(a, b) =
  if "$mode" == "ep" or "$mode" == "epin" or "$mode" == "epgain" then
    add(normalize=false, [equal_power_fade(span=d, rising=false, a.source), equal_power_fade(span=d, rising=true, b.source)])
  else
    add(normalize=false, [fade.out(duration=d, a.source), fade.in(duration=d, b.source)])
  end
end
s = amplify(override="liq_amplify", 1., sequence([once(single("/work/eqp-$src.wav")), once($bsrc)]))
s = cross(duration=d, trans, s)
output.file(%wav, fallible=true, on_stop=shutdown, "/work/eqp-$mode.wav", s)
LIQ
  done
  liq eqp-lin.liq > "$WORK/eqp-lin.log" 2>&1 &
  liq eqp-ep.liq > "$WORK/eqp-ep.log" 2>&1 &
  liq eqp-linin.liq > "$WORK/eqp-linin.log" 2>&1 &
  liq eqp-epin.liq > "$WORK/eqp-epin.log" 2>&1 &
  liq eqp-epgain.liq > "$WORK/eqp-epgain.log" 2>&1 &
  wait
  # Steady = A's body (1..5 s) and B's (17..21 s); the cross runs 6..16 s.
  local res
  res=$(for mode in lin ep; do
    ffmpeg -v error -i "$WORK/eqp-$mode.wav" -af "asetnsamples=n=4410,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=print:file=-" -f null - 2>/dev/null \
      | awk -v m="$mode" -F= '/RMS_level/{v[n++]=$2} END{
          s=0;c=0; for(i=10;i<50;i++){s+=10^(v[i]/10);c++} for(i=170;i<210;i++){s+=10^(v[i]/10);c++} st=10*log(s/c)/log(10);
          s=0;c=0; for(i=105;i<115;i++){s+=10^(v[i]/10);c++} mid=10*log(s/c)/log(10)-st;
          mx=-99; for(i=62;i<158;i+=10){s=0;for(j=i;j<i+10;j++)s+=10^(v[j]/10); x=10*log(s/10)/log(10)-st; if(x>mx)mx=x}
          printf "%s %.2f %.2f\n", m, mid, mx }'
  done)
  echo "$res" | awk '{printf "  %-3s midpoint %+.1f dB, loudest second of the cross %+.1f dB (vs steady)\n", $1, $2, $3}'
  echo "$res" | awk '$1=="lin"{ok=($2<=-2.0 && $2>=-4.5)} $1=="ep"{okp=($2>=-1.0 && $2<=1.0 && $3<=1.5)} END{exit !(ok && okp)}' \
    || { echo "EQPOWER FAIL — the linear pair should dip ~3 dB mid-cross and equal-power hold within 1 dB"; return 1; }
  # The incoming out of silence, first quarter of the cross (6.0 .. 8.5 s).
  local early
  early=$(for mode in linin epin; do
    ffmpeg -hide_banner -nostats -ss 6.0 -t 2.5 -i "$WORK/eqp-$mode.wav" -af astats=metadata=0:reset=0 -f null - 2>&1 \
      | awk '/Overall/{o=1} o && /RMS level dB/{print $NF; exit}'
  done | paste -sd' ')
  echo "$early" | awk '{printf "  incoming out of silence, first quarter: linear %.1f dB, equal-power %.1f dB\n", $1, $2}'
  echo "$early" | awk 'NF == 2 {ok = ($2 <= $1 + 0.5)} END {exit !ok}' \
    || { echo "EQPOWER FAIL — the equal-power incoming rises faster than the linear fade-in"; return 1; }
  # The incoming with liq_amplify -6 dB vs without, 7..21 s in 0.5 s windows
  # (the cross runs 6..16 s): the gain once, on the same curve, everywhere.
  local gain
  gain=$(for mode in epin epgain; do
    ffmpeg -v error -i "$WORK/eqp-$mode.wav" -af "asetnsamples=n=22050,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=print:file=-" -f null - 2>/dev/null \
      | awk -F= '/RMS_level/{v[n++]=$2} END{for(i=14;i<42;i++) printf "%s ", v[i]; print ""}'
  done | awk 'NR==1{for(i=1;i<=NF;i++)a[i]=$i; n=NF} NR==2{w=0; for(i=1;i<=n;i++){d=a[i]-$i-6; if(d<0)d=-d; if(d>w)w=d}; printf "%.2f\n", w}')
  echo "  incoming with liq_amplify -6 dB: worst half-second off (unannotated - 6 dB) by $gain dB"
  awk -v w="$gain" 'BEGIN{exit !(w != "" && w <= 0.5)}' \
    || { echo "EQPOWER FAIL — a per-track liq_amplify replaces the equal-power curve on the incoming"; return 1; }

  cat > "$WORK/eqp-rule-run.liq" <<LIQ
equal_power_crossfade = ref(true)
fails = ref(0)
def check(name, am, bm, on, expect) =
  equal_power_crossfade := on
  a = {metadata=am}
  b = {metadata=bm}
$(sed 's/^/  /' "$WORK/eqp-rule.liq")
  if equal_power_seam != expect then
    fails := fails() + 1
    print("EQRULE MISMATCH #{name}: got #{equal_power_seam}, expected #{expect}")
  else
    print("EQRULE ok #{name}: #{equal_power_seam}")
  end
end
song = [("title", "A song")]
check("song to song", song, song, true, true)
check("setting off", song, song, false, false)
check("into a stem-blend clip", song, [("subwave_clip", "1")], true, false)
check("out of a stem-blend clip", [("subwave_clip", "1")], song, true, false)
check("into a jingle", song, [("subwave_jingle", "true")], true, false)
check("out of a jingle", [("subwave_jingle", "true")], song, true, false)
check("into a bed", song, [("subwave_kind", "bed")], true, false)
check("out of a pause break", [("subwave_kind", "pause-talk")], song, true, false)
check("washout", [("liq_washout", "true")], song, true, false)
check("loop", [("liq_loop", "true")], song, true, false)
check("sweep", song, [("liq_sweep", "true")], true, false)
check("dissolve", song, [("liq_dissolve", "true")], true, false)
check("chop", song, [("liq_chop", "true")], true, false)
check("blend", song, [("liq_blend", "true")], true, false)
check("show-boundary fade", [("liq_show_fade", "true")], song, true, true)
print("EQRULE fails=#{fails()}")
shutdown()
LIQ
  local out
  out=$(liq eqp-rule-run.liq 2>&1 | grep 'EQRULE')
  echo "$out" | sed 's/^/  /'
  echo "$out" | grep -q 'EQRULE fails=0' \
    || { echo "EQPOWER FAIL — equal_power_seam arms on a seam that must stay linear (or misses a plain one)"; return 1; }
  echo "EQPOWER PASS — equal-power holds the level through a plain crossfade, and only song-to-song seams take it"
}

# ampgain — a transition gain must not pick up the incoming track's liq_amplify.
# Every analysed track reaches the cross with a per-track loudness gain in its
# `liq_amplify` metadata (applied once, before the cross, as in radio.liq).
# Liquidsoap's `amplify` replaces its own factor with that metadata unless it
# is called with override=null, so a gesture gain on the incoming side becomes
# the track gain applied a second time. The sweep's bass swap is the incoming
# gain that shows it: lifted from radio.liq, rendered with the incoming plain
# and with liq_amplify "-6 dB", its low band (< 100 Hz) must sit exactly 6 dB
# down (within 0.5 dB) in every 1 s window from the start of the cross to 3 s
# after it, skipping windows under -60 dB (the fade-in's first second, where a
# 16-bit render's quantisation floor, not the gain, sets the difference). The same block with override=null stripped is rendered too and must
# FAIL that tolerance, so the check is proven to see the bug (the fx renders
# elsewhere push un-annotated files and cannot).
ampgain() {
  mkdir -p "$WORK"
  local radio="$HERE/../liquidsoap/radio.liq"
  awk '/^  # SWEEP, incoming side/{on=1} on{print} on&&/^    end$/{exit}' "$radio" > "$WORK/amp-fixed.liq"
  grep -q 'bass_amt' "$WORK/amp-fixed.liq" \
    || { echo "AMPGAIN FAIL — could not lift the sweep's incoming side out of radio.liq"; return 1; }
  sed 's/amplify(override=null, /amplify(/g' "$WORK/amp-fixed.liq" > "$WORK/amp-bug.liq"
  [ -f "$WORK/amp-s.wav" ] || ffmpeg -v error -y -f lavfi -i "anullsrc=r=44100:cl=stereo" -t 20 "$WORK/amp-s.wav"
  [ -f "$WORK/amp-b.wav" ] || ffmpeg -v error -y -f lavfi -i "anoisesrc=color=pink:seed=5:amplitude=0.25" -t 30 -ar 44100 -ac 2 "$WORK/amp-b.wav"
  local v ann b
  for v in fixed bug; do for ann in plain gain; do
    b='single("/work/amp-b.wav")'
    [ "$ann" = gain ] && b='single("annotate:liq_amplify=\"-6 dB\":/work/amp-b.wav")'
    cat > "$WORK/amp-$v-$ann.liq" <<LIQ
settings.frame.audio.samplerate := 44100
d = 12.
def tr(a, b) =
  sweeping = true
  b_source = fade.in(duration=d, b.source)
$(cat "$WORK/amp-$v.liq")
  add(normalize=false, [fade.out(duration=d, a.source), b_source])
end
s = amplify(override="liq_amplify", 1., sequence([once(single("/work/amp-s.wav")), once($b)]))
s = cross(duration=d, tr, s)
output.file(%wav, fallible=true, on_stop=shutdown, "/work/amp-$v-$ann.wav", s)
LIQ
    liq "amp-$v-$ann.liq" > "$WORK/amp-$v-$ann.log" 2>&1 &
  done; done
  wait
  # The cross runs 8..20 s. Low band, 1 s windows 8..22 s: worst |gain - plain + 6|.
  lowband() {
    ffmpeg -v error -i "$WORK/amp-$1.wav" -af "lowpass=f=100,lowpass=f=100,asetnsamples=n=44100,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=print:file=-" -f null - 2>/dev/null \
      | awk -F= '/RMS_level/{v[n++]=$2} END{for(i=8;i<23;i++) printf "%s ", v[i]; print ""}'
  }
  worst() {
    { lowband "$1-plain"; lowband "$1-gain"; } | awk 'NR==1{for(i=1;i<=NF;i++)a[i]=$i; n=NF} NR==2{w=0; for(i=1;i<=n;i++){if(a[i]<-60)continue; d=a[i]-$i-6; if(d<0)d=-d; if(d>w)w=d}; printf "%.2f\n", w}'
  }
  local wf wb
  wf=$(worst fixed); wb=$(worst bug)
  echo "  sweep bass swap, incoming with liq_amplify -6 dB: worst 1 s window off (plain - 6 dB) by $wf dB (radio.liq), $wb dB (override=null stripped)"
  awk -v w="$wb" 'BEGIN{exit !(w != "" && w > 1.0)}' \
    || { echo "AMPGAIN FAIL — the check cannot see the bug: the stripped block also holds -6 dB"; return 1; }
  awk -v w="$wf" 'BEGIN{exit !(w != "" && w <= 0.5)}' \
    || { echo "AMPGAIN FAIL — a transition gain on the incoming picks up its liq_amplify"; return 1; }
  echo "AMPGAIN PASS — the incoming's liq_amplify applies once; the sweep's gains ignore it"
}

# sweepstep — the sweep must
# not change the level when it engages, and must hold the blend within 1 dB of
# the linear plain crossfade, while still choking the outgoing's highs. The
# a-side and b-side sweep blocks are LIFTED from radio.liq so the harness cannot
# drift from the mixer. Deterministic pink noise, A and B at the same level.
sweepstep_render() { # sweepstep_render <mode dry|sweep> <out>
  # Drop the last run's output first, so a failed render is never measured.
  rm -f "$WORK/$2"
  cat > "$WORK/sweepstep.liq" <<LIQ
settings.log.stdout := true
settings.log.level := 2
q = request.queue(id="q")
q.push(request.create("/work/sweepstep-a.wav"))
q.push(request.create("/work/sweepstep-b.wav"))
def t(a, b) =
  d = 12.
  sweeping = $( [ "$1" = sweep ] && echo true || echo false )
  a_source =
    if sweeping then fade.out(duration=d, type="log", a.source)
    else fade.out(duration=d, a.source) end
$(cat "$WORK/sweepstep-a.liq")
  b_source = fade.in(duration=d, b.source)
$(cat "$WORK/sweepstep-b.liq")
  add(normalize=false, [a_source, b_source])
end
music = cross(duration=12., t, (q:source))
output.file(%wav, fallible=true, "/work/$2", music)
clock.assign_new(sync="none", [music])
thread.run(delay=40., fun() -> shutdown())
LIQ
  local log
  log=$(liq sweepstep.liq) || { echo "$log"; echo "SWEEPSTEP FAIL — the $1 render failed (Liquidsoap log above)"; return 1; }
}

sweepstep() {
  local src="$HERE/../liquidsoap/radio.liq"
  awk '/^  # SWEEP ENVELOPE/{on=1} on{print} on&&/^    end$/{exit}' "$src" > "$WORK/sweepstep-a.liq"
  awk '/^  # SWEEP, incoming side/{on=1} on{print} on&&/^    end$/{exit}' "$src" > "$WORK/sweepstep-b.liq"
  grep -q 'sweep_cut' "$WORK/sweepstep-a.liq" && grep -q 'surf_cut' "$WORK/sweepstep-b.liq" \
    || { echo "SWEEPSTEP FAIL — could not lift the sweep blocks from radio.liq"; return 1; }
  ffmpeg -v error -y -f lavfi -i "anoisesrc=color=pink:seed=1:duration=50" -af volume=-14dB -ar 44100 -ac 2 "$WORK/sweepstep-a.wav"
  ffmpeg -v error -y -f lavfi -i "anoisesrc=color=pink:seed=2:duration=40" -af volume=-14dB -ar 44100 -ac 2 "$WORK/sweepstep-b.wav"
  sweepstep_render dry sweepstep-dry.wav || return 1
  sweepstep_render sweep sweepstep-sweep.wav || return 1
  # A is 50 s and cross() buffers its final 12 s: the blend runs 38 s -> 50 s.
  local fail=0 x0 delta
  diff_db() { # diff_db <start> <len> [filter] — sweep minus dry, dB; fails when either side measures nothing
    local f="${3:-anull}" a b
    a=$(ffmpeg -hide_banner -nostats -ss "$1" -t "$2" -i "$WORK/sweepstep-dry.wav" -af "$f,astats=metadata=0:reset=0" -f null - 2>&1 | awk '/Overall/{o=1} o && /RMS level dB/{print $NF; exit}')
    b=$(ffmpeg -hide_banner -nostats -ss "$1" -t "$2" -i "$WORK/sweepstep-sweep.wav" -af "$f,astats=metadata=0:reset=0" -f null - 2>&1 | awk '/Overall/{o=1} o && /RMS level dB/{print $NF; exit}')
    # A short or silent render reads empty or -inf, which awk would score as a
    # 0 dB difference and pass.
    [[ "$a" =~ ^-?[0-9]+(\.[0-9]+)?$ && "$b" =~ ^-?[0-9]+(\.[0-9]+)?$ ]] || return 1
    awk -v a="$a" -v b="$b" 'BEGIN { printf "%.2f", b - a }'
  }
  delta=$(diff_db 38.0 0.25) || { echo "SWEEPSTEP FAIL — no level measured at the engage (a render came out short or silent)"; return 1; }
  echo "engage (first 0.25 s): ${delta} dB against the linear fade"
  awk -v d="$delta" 'BEGIN { exit !(d >= -0.5 && d <= 0.5) }' || { echo "SWEEPSTEP FAIL — the level steps when the sweep engages"; fail=1; }
  for x0 in 38 39 40 41 42 43 44 45 46 47 48 49; do
    delta=$(diff_db "$x0" 1) || { echo "SWEEPSTEP FAIL — no level measured at ${x0} s (a render came out short or silent)"; return 1; }
    echo "  ${x0}-$((x0 + 1)) s: ${delta} dB"
    awk -v d="$delta" 'BEGIN { exit !(d >= -1.0 && d <= 1.0) }' || { echo "SWEEPSTEP FAIL — blend level off the linear fade by more than 1 dB at ${x0} s"; fail=1; }
  done
  # Still a sweep: the outgoing's highs are choked mid-blend.
  # 40-42 s: the cutoff is diving while the outgoing still carries the blend
  # (the linear fade's highs come mostly from it here); later the incoming is
  # fully open and its own highs fill the band.
  delta=$(diff_db 40 2 "highpass=f=4000,highpass=f=4000") || { echo "SWEEPSTEP FAIL — no high-band level measured at 40 s"; return 1; }
  echo "highs (>4 kHz) mid-blend: ${delta} dB against the linear fade"
  awk -v d="$delta" 'BEGIN { exit !(d <= -6.0) }' || { echo "SWEEPSTEP FAIL — the sweep no longer chokes the highs"; fail=1; }
  [ "$fail" = 0 ] && echo "SWEEPSTEP PASS — no step at the engage, blend within 1 dB of the linear fade, highs still choked"
  return "$fail"
}

safelate() {
  # A planned Hot Mix seam X -> Y whose partner Y does not arrive in time: the
  # coast (or another pick) follows X instead. X carries its mix plan
  # (liq_mix_out/liq_mix_lead, which cross_stamps sizes the buffer from) and
  # the safe fallback measured to its cut (liq_safe_out/liq_safe_lead). The
  # mixer must take the safe transition inside that buffer, never a plain
  # crossfade over the whole lead. A = 40 s of 50 Hz (its bass) + 3 kHz,
  # B = 20 s of 880 Hz, each -12 dB; A's bar 2 s, its lead to the cut 2 s, so B
  # enters at full at 38.0 s (A's end less the lead) and A plays dry until its
  # pot cut just before.
  local rl="$HERE/../liquidsoap/radio.liq" fail=0
  umask 022
  [ -f "$WORK/sl-a.wav" ] || ffmpeg -v error -y -f lavfi -i "sine=frequency=50:duration=40" -f lavfi -i "sine=frequency=3000:duration=40" \
    -filter_complex "[0][1]amix=inputs=2:normalize=0,volume=-12dB" -ar 44100 -ac 2 "$WORK/sl-a.wav"
  [ -f "$WORK/sl-b.wav" ] || ffmpeg -v error -y -f lavfi -i "sine=frequency=880:duration=20" -af volume=-12dB -ar 44100 -ac 2 "$WORK/sl-b.wav"
  awk '/^cross_prev_end = |^# CLIP SEAM SLACK/{on=1} on{print} on&&/^  strip_cross_stamps\(seam\)$/{getline; print; exit}' "$rl" > "$WORK/sl-cross.liq"
  awk '/^def hot_mix_tempo\(s\) =/{on=1} on{print} on&&/^end$/{exit}' "$rl" > "$WORK/sl-tempo.liq"
  grep -q 'def dj_transition' "$WORK/sl-cross.liq" && grep -q 'def cross_stamps' "$WORK/sl-cross.liq" \
    && grep -q 'soundtouch' "$WORK/sl-tempo.liq" \
    || { echo "SAFELATE FAIL — could not lift cross_stamps / dj_transition / hot_mix_tempo from radio.liq"; return 1; }
  # The control: the same block with the partner-missing rule switched off
  # (only where radio.liq has it), which must fail the check below.
  sed -E 's/^  late_partner = .*/  late_partner = false/' "$WORK/sl-cross.liq" > "$WORK/sl-cross-off.liq"
  local variant
  for variant in on off; do
    local cross_file="sl-cross.liq"; [ "$variant" = off ] && cross_file="sl-cross-off.liq"
    cat > "$WORK/sl-$variant.liq" <<LIQ
settings.log.stdout := true
settings.log.level := 3
crossfade_duration = ref(10.)
equal_power_crossfade = ref(false)
hot_mix_stretch = ref(true)
%include "/work/$cross_file"
%include "/work/sl-tempo.liq"
a = once(single(environment.get("A_URI")))
b = once(single(environment.get("B_URI")))
music = sequence([a, b])
music = amplify(override="liq_amplify", 1., music)
music = hot_mix_tempo(music)
music = metadata.map(update=true, strip=true, cross_stamps, music)
music = cross(duration=crossfade_duration(), persist_override=true, dj_transition, music)
clock.assign_new(sync="none", [music])
o = output.file(%wav, "/work/" ^ environment.get("OUT"), fallible=true, music)
o.on_stop(synchronous=true, shutdown)
LIQ
  done
  local A_URI='annotate:liq_mix_out="pz",liq_mix_lead="16.0000",liq_safe_out="2.0000",liq_safe_lead="2.0000",liq_cross_duration="16":/work/sl-a.wav'
  local coast='annotate:liq_cross_duration="10":/work/sl-b.wav'
  local other='annotate:liq_mix_in="other",liq_mix_tempo="1.040000",liq_mix_hold="8.0000",liq_mix_glide="4.0000",liq_cross_duration="10":/work/sl-b.wav'
  local partner='annotate:liq_mix_in="pz",liq_mix_tempo="1.000000",liq_mix_hold="16.0000",liq_mix_glide="0.0000",liq_cross_duration="10":/work/sl-b.wav'
  band() { # band <wav> <start> <dur> <filter> → RMS dB of that band
    ffmpeg -hide_banner -nostats -ss "$2" -t "$3" -i "$1" -af "$4,astats=metadata=0:reset=0" -f null - 2>&1 \
      | awk '/Overall/{o=1} o && /RMS level dB/{print $NF; exit}'
  }
  # check <variant> <case> <B uri>: prints one line, returns 1 on a miss.
  check() {
    local v="$1" c="$2" b_uri="$3" out="sl-$1-$2.wav" log
    log=$(liq "sl-$v.liq" -e A_URI="$A_URI" -e B_URI="$b_uri" -e OUT="$out") || { echo "$log" | tail -20; return 2; }
    echo "$log" > "$WORK/sl-$v-$c.log"
    local w="$WORK/$out" bp="bandpass=f=880:width_type=q:width=8" lp="lowpass=f=100,lowpass=f=100"
    local b_pre b_before b_after b_steady a_dry a_line a_cut len
    b_pre=$(band "$w" 30 7.5 "$bp"); b_before=$(band "$w" 37.85 0.12 "$bp"); b_after=$(band "$w" 38.03 0.12 "$bp")
    b_steady=$(band "$w" 45 2 "$bp")
    a_dry=$(band "$w" 5 5 "$lp"); a_line=$(band "$w" 35 2.5 "$lp"); a_cut=$(band "$w" 38.2 0.6 "$lp")
    len=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$w")
    local missing=0 safeline=0 mixline=0
    grep -q 'safe out (planned partner missing): buffered' <<<"$log" && safeline=1
    grep -qE '\[hotmix:3\] buffered ' <<<"$log" && mixline=1
    echo "  $v/$c: safe-missing line $safeline, mix line $mixline; B band before 37.5 s $b_pre dB, at 37.85 $b_before dB, at 38.03 $b_after dB, steady $b_steady dB; A bass dry $a_dry dB, 35-37.5 s $a_line dB, after the cut $a_cut dB; length $len s"
    awk -v pre="$b_pre" -v bef="$b_before" -v aft="$b_after" -v st="$b_steady" -v dry="$a_dry" -v line="$a_line" -v cut="$a_cut" -v len="$len" -v sl="$safeline" -v ml="$mixline" -v c="$c" 'BEGIN{
      if (c == "partner") exit !(ml == 1 && sl == 0)
      ok = (sl == 1 && ml == 0)
      ok = ok && pre < -40 && bef < -40            # B silent before the bar line
      ok = ok && aft > st - 1.5 && aft < st + 1.5  # B at full on the bar line
      ok = ok && line > dry - 1.5                  # A alone and dry up to it
      ok = ok && cut < line - 15                   # A bass pot cut
      ok = ok && len > 57.85 && len < 58.05        # B unstretched from 38.0 s (x1.04 would end ~0.4 s early; the stretch drops ~70 ms at stream end)
      exit !ok }' || missing=1
    return $missing
  }
  local r
  for c in coast other partner; do
    local uri; case "$c" in coast) uri="$coast" ;; other) uri="$other" ;; partner) uri="$partner" ;; esac
    r=0; check on "$c" "$uri" || r=$?
    [ "$r" = 2 ] && { echo "SAFELATE FAIL — the lifted mixer did not run ($c)"; return 1; }
    [ "$r" = 0 ] || { echo "    ^ miss"; fail=1; }
  done
  if grep -qE '^  late_partner = ' "$WORK/sl-cross.liq"; then
    r=0; check off coast "$coast" || r=$?
    [ "$r" = 2 ] && { echo "SAFELATE FAIL — the control mixer did not run"; return 1; }
    [ "$r" = 1 ] || { echo "SAFELATE FAIL — the check cannot see the bug: the partner-missing rule off still passes"; return 1; }
    echo "    ^ control (rule off): fails as it must"
  fi
  [ "$fail" = 0 ] || { echo "SAFELATE FAIL — a planned Hot Mix seam whose partner did not arrive is not the safe transition on the outgoing bar line"; return 1; }
  echo "SAFELATE PASS — a missing partner takes the safe transition inside the mix lead (incoming at full on the bar line, outgoing bass cut, no stretch); the partner keeps the mix seam"
}

# The Hot Mix checks below lift the mixer region (cross stamps, bass pots,
# dj_transition) and the tempo stretch from radio.liq into a small mixer:
# A then B through amplify, the stretch, cross_stamps and cross, as in radio.liq.
# hm_lift <radio.liq> <prefix>: writes <prefix>-cross.liq and <prefix>-tempo.liq.
hm_lift() {
  awk '/^cross_prev_end = |^# CLIP SEAM SLACK/{on=1} on{print} on&&/^  strip_cross_stamps\(seam\)$/{getline; print; exit}' "$1" > "$2-cross.liq"
  awk '/^def hot_mix_tempo\(s\) =/{on=1} on{print} on&&/^end$/{exit}' "$1" > "$2-tempo.liq"
  grep -q 'def dj_transition' "$2-cross.liq" && grep -q 'def cross_stamps' "$2-cross.liq"
}

# hm_mixer <out.liq> <cross.liq> <tempo.liq or ""> <stretch true|false>: the
# two-track mixer. A_URI, B_URI and OUT come from the environment.
hm_mixer() {
  local stretch_line="music = music"
  [ -n "$3" ] && stretch_line="music = hot_mix_tempo(music)"
  {
    cat <<LIQ
settings.log.stdout := true
settings.log.level := 3
crossfade_duration = ref(10.)
equal_power_crossfade = ref(false)
hot_mix_stretch = ref($4)
%include "/work/$(basename "$2")"
LIQ
    [ -n "$3" ] && echo "%include \"/work/$(basename "$3")\""
    cat <<LIQ
music = sequence([once(single(environment.get("A_URI"))), once(single(environment.get("B_URI")))])
music = amplify(override="liq_amplify", 1., music)
$stretch_line
music = metadata.map(update=true, strip=true, cross_stamps, music)
music = cross(duration=crossfade_duration(), persist_override=true, dj_transition, music)
clock.assign_new(sync="none", [music])
o = output.file(%wav, "/work/" ^ environment.get("OUT"), fallible=true, music)
o.on_stop(synchronous=true, shutdown)
LIQ
  } > "$1"
}

hotmix() {
  # A Hot Mix seam with a known grid. A = 40 s of 1 kHz clicks every 0.5 s
  # (120 BPM), B = clicks at 3 kHz from its first sample, every 0.5 s (x1.0)
  # or every 0.48 s (125 BPM, stamped to start at x0.96, held over the 8 s
  # overlap, then gliding back). The controller planned B's first sample, a
  # downbeat, to play `liq_mix_lead` = 8 s before A ends, i.e. on A's beat at
  # 32.0 s. Each side renders on its own (the other side a silent file of the
  # same length, same stamps), and every B click in the overlap is matched to
  # the nearest A click: within 1 ms each at x1.0, within 5 ms median through
  # the stretch (soundtouch's splices move a click by a few ms).
  local rl="$HERE/../liquidsoap/radio.liq"
  umask 022
  mkdir -p "$WORK"
  hm_lift "$rl" "$WORK/hm" && grep -q 'soundtouch' "$WORK/hm-tempo.liq" \
    || { echo "HOTMIX FAIL — could not lift cross_stamps / dj_transition / hot_mix_tempo from radio.liq"; return 1; }
  hm_mixer "$WORK/hm.liq" "$WORK/hm-cross.liq" "$WORK/hm-tempo.liq" true
  click() { # click <out> <seconds> <period> <Hz>
    [ -f "$WORK/$1" ] || ffmpeg -v error -y -f lavfi -i "aevalsrc='if(lt(mod(n,$(awk -v p="$3" 'BEGIN{printf "%d", p*44100}')),441),0.5*sin(2*PI*$4*t),0)':s=44100:d=$2" -ac 2 "$WORK/$1"
  }
  click hm-a.wav 40 0.5 1000; click hm-b1.wav 30 0.5 3000; click hm-b2.wav 30 0.48 3000
  [ -f "$WORK/hm-a0.wav" ] || ffmpeg -v error -y -f lavfi -i "anullsrc=r=44100:cl=stereo" -t 40 "$WORK/hm-a0.wav"
  [ -f "$WORK/hm-b0.wav" ] || ffmpeg -v error -y -f lavfi -i "anullsrc=r=44100:cl=stereo" -t 30 "$WORK/hm-b0.wav"
  local a_meta='liq_mix_out="hm1",liq_mix_lead="8.0000",liq_cross_duration="8"'
  local b1_meta='liq_mix_in="hm1",liq_mix_tempo="1.000000",liq_mix_hold="8.0000",liq_mix_glide="0.0000",liq_cross_duration="10"'
  local b2_meta='liq_mix_in="hm1",liq_mix_tempo="0.960000",liq_mix_hold="8.0000",liq_mix_glide="4.0000",liq_cross_duration="10"'
  local r out a b log
  for r in a b1 b2; do
    case "$r" in
      a)  a="hm-a.wav";  b="annotate:$b1_meta:/work/hm-b0.wav" ;;
      b1) a="hm-a0.wav"; b="annotate:$b1_meta:/work/hm-b1.wav" ;;
      b2) a="hm-a0.wav"; b="annotate:$b2_meta:/work/hm-b2.wav" ;;
    esac
    ( liq hm.liq -e A_URI="annotate:$a_meta:/work/$a" -e B_URI="$b" -e OUT="hm-out-$r.wav" > "$WORK/hm-$r.log" 2>&1 ) &
  done
  wait
  for r in a b1 b2; do
    [ -s "$WORK/hm-out-$r.wav" ] || { tail -20 "$WORK/hm-$r.log"; echo "HOTMIX FAIL — the lifted mixer did not run ($r)"; return 1; }
    grep -qE '\[hotmix:3\] buffered .*incoming waits [0-9.]+s' "$WORK/hm-$r.log" \
      || { grep -E 'hotmix' "$WORK/hm-$r.log" | tail -5 || true; echo "HOTMIX FAIL — the seam was not aligned as a Hot Mix seam ($r)"; return 1; }
  done
  grep -m1 'incoming waits' "$WORK/hm-b1.log" | sed 's/^.*\[hotmix:3\]/  x1.0:/'
  local prc=0
  python3 - "$WORK" <<'PY' || prc=$?
import array, statistics, sys, wave
work = sys.argv[1]
def onsets(name, thr=0.002):  # the other side is digital silence; both sides fade over the lead
    w = wave.open(f"{work}/{name}")
    x = array.array('h', w.readframes(w.getnframes()))[0::2]
    t, quiet, out = int(thr * 32767), 0, []
    for i, v in enumerate(x):
        if abs(v) > t:
            if quiet >= 2205: out.append(i)
            quiet = 0
        else:
            quiet += 1
    return out
a = onsets("hm-out-a.wav")
ok = True
for case, tol, stat in (("b1", 1.0, "max"), ("b2", 5.0, "median")):
    # B's first click enters at the fade's zero: matched from its second on.
    b = [i for i in onsets(f"hm-out-{case}.wav") if 32 * 44100 + 4410 <= i < 40 * 44100 - 2205]
    errs = [(i - min(a, key=lambda j: abs(j - i))) / 44.1 for i in b]
    if len(errs) < 14:
        print(f"  {case}: only {len(errs)} incoming clicks in the overlap"); ok = False; continue
    mags = [abs(e) for e in errs]
    v = max(mags) if stat == "max" else statistics.median(mags)
    first = b[0] / 44100
    print(f"  {'x1.0' if case == 'b1' else 'x0.96'}: incoming second click at {first:.4f} s (planned 32.5000), {len(errs)} clicks, "
          f"offset to the outgoing grid median {statistics.median(errs):+.2f} ms, max |{max(mags):.2f}| ms ({stat} limit {tol} ms)")
    ok = ok and v <= tol
sys.exit(0 if ok else 1)
PY
  [ "$prc" = 0 ] || { echo "HOTMIX FAIL — the incoming track is not placed on the outgoing beat grid"; return 1; }
  echo "HOTMIX PASS — a Hot Mix seam lands the incoming downbeat on the outgoing grid (x1.0 within 1 ms, stretched within 5 ms median)"
}

hmbypass() {
  # The tempo stretch at x1.0 (every unstamped track, and a stamped one whose
  # predecessor does not name it) must leave the audio where it was: no lag at
  # the start or at any track boundary, nothing but float rounding (within 11
  # LSB of 16-bit, as radio.liq states; soundtouch is not bit-exact at 1.0,
  # which is why the stretch is built only while a show has Hot Mix on), and
  # only the stream's very end may be lost (< 50 ms). Three tracks of pink
  # noise, the second stamped with liq_mix_in that no liq_mix_out names.
  local rl="$HERE/../liquidsoap/radio.liq"
  umask 022
  mkdir -p "$WORK"
  awk '/^def hot_mix_tempo\(s\) =/{on=1} on{print} on&&/^end$/{exit}' "$rl" > "$WORK/hb-tempo.liq"
  grep -q 'soundtouch' "$WORK/hb-tempo.liq" || { echo "HMBYPASS FAIL — could not lift hot_mix_tempo from radio.liq"; return 1; }
  local s
  for s in 1 2 3; do
    [ -f "$WORK/hb-$s.wav" ] || ffmpeg -v error -y -f lavfi -i "anoisesrc=color=pink:seed=$((s + 40)):amplitude=0.25" -t 10 -ar 44100 -ac 2 "$WORK/hb-$s.wav"
  done
  local v
  for v in dry st; do
    cat > "$WORK/hb-$v.liq" <<LIQ
settings.log.level := 3
%include "/work/hb-tempo.liq"
s = sequence([once(single("/work/hb-1.wav")),
  once(single("annotate:liq_mix_in=\"nobody\",liq_mix_tempo=\"1.040000\",liq_mix_hold=\"6.0000\",liq_mix_glide=\"2.0000\":/work/hb-2.wav")),
  once(single("/work/hb-3.wav"))])
$( [ "$v" = st ] && echo 's = hot_mix_tempo(s)' )
clock.assign_new(sync="none", [s])
o = output.file(%wav, fallible=true, "/work/hb-$v.wav", s)
o.on_stop(synchronous=true, shutdown)
LIQ
    ( liq "hb-$v.liq" > "$WORK/hb-$v.log" 2>&1 ) &
  done
  wait
  [ -s "$WORK/hb-dry.wav" ] && [ -s "$WORK/hb-st.wav" ] || { tail -20 "$WORK/hb-st.log"; echo "HMBYPASS FAIL — a render did not run"; return 1; }
  local prc=0
  python3 - "$WORK" <<'PY' || prc=$?
import array, sys, wave
work = sys.argv[1]
def pcm(name):
    w = wave.open(f"{work}/{name}")
    return array.array('h', w.readframes(w.getnframes()))
d, s = pcm("hb-dry.wav"), pcm("hb-st.wav")
lost = (len(d) - len(s)) // 2
n = min(len(d), len(s))
def worst(lag):  # worst |stretched shifted by lag - dry| over the second around each boundary
    w = 0
    for b in (0, 882000, 1764000):  # track starts at 0, 10 and 20 s (interleaved stereo)
        for i in range(max(b - 44100, 4), min(b + 44100, n - 4)):
            w = max(w, abs(s[i + 2 * lag] - d[i]))
    return w
at0 = max(abs(s[i] - d[i]) for i in range(n))
near = {lag: worst(lag) for lag in (-2, -1, 1, 2)}
print(f"  x1.0 stretch vs dry: worst |diff| {at0} LSB over {n // 2} frames at lag 0 "
      f"(lags -2..2 around each boundary: {', '.join(f'{k:+d}: {v}' for k, v in sorted(near.items()))}), "
      f"{lost} frames ({lost / 44.1:.1f} ms) lost at the stream end")
ok = at0 <= 11 and all(v > 11 for v in near.values()) and 0 <= lost < 2205
sys.exit(0 if ok else 1)
PY
  [ "$prc" = 0 ] || { echo "HMBYPASS FAIL — the x1.0 stretch moves or colours the audio"; return 1; }
  echo "HMBYPASS PASS — the stretch at x1.0 is transparent (lag 0 at every boundary, rounding only); an unmatched stamp stays at x1.0"
}

hmpots() {
  # The DESK BASS POT shape: two cascaded first-order low shelves at 70 Hz,
  # -26 dB at the minimum. Steady sines from 10 Hz to 10 kHz through
  # bass_pot at level 0 (the minimum), 0.5 and 1: at 0 the gain is the shelf
  # (-26 dB floor, -13 dB at its 70 Hz centre, 0 dB in the highs) within
  # 0.5 dB of the analogue prototype; at 0 and 0.5 it never dips (rises with
  # frequency, never under the floor: the old blend into a high-pass dug a
  # notch); at 1 it is the dry track (within 1 LSB).
  local rl="$HERE/../liquidsoap/radio.liq"
  umask 022
  mkdir -p "$WORK"
  awk '/^bass_pot_floor_db = /{on=1} on{print} on&&/^def bass_pot\(~level, s\) =/{p=1} p&&/^end$/{exit}' "$rl" > "$WORK/hp-pot.liq"
  grep -q 'def bass_pot(~level' "$WORK/hp-pot.liq" && grep -q 'def bass_pot_min' "$WORK/hp-pot.liq" \
    || { echo "HMPOTS FAIL — could not lift the DESK BASS POT from radio.liq"; return 1; }
  local freqs="10 20 30 40 50 70 100 150 200 300 500 1000 2000 5000 10000" f i=0 parts=""
  if [ ! -f "$WORK/hp-tones.wav" ]; then
    for f in $freqs; do
      ffmpeg -v error -y -f lavfi -i "sine=frequency=$f:duration=2" -af volume=-12dB -ar 44100 -ac 2 "$WORK/hp-t$i.wav"
      parts="$parts -i $WORK/hp-t$i.wav"; i=$((i + 1))
    done
    # shellcheck disable=SC2086
    ffmpeg -v error -y $parts -filter_complex "concat=n=$i:v=0:a=1" "$WORK/hp-tones.wav"
    rm -f "$WORK"/hp-t[0-9]*.wav
  fi
  local v
  for v in dry 0 0.5 1; do
    local chain='s'
    case "$v" in 0) chain='bass_pot(level={0.}, s)' ;; 0.5) chain='bass_pot(level={0.5}, s)' ;; 1) chain='bass_pot(level={1.}, s)' ;; esac
    cat > "$WORK/hp-$v.liq" <<LIQ
settings.log.level := 3
%include "/work/hp-pot.liq"
s = once(single("/work/hp-tones.wav"))
s = $chain
clock.assign_new(sync="none", [s])
o = output.file(%wav, fallible=true, "/work/hp-$v.wav", s)
o.on_stop(synchronous=true, shutdown)
LIQ
    ( liq "hp-$v.liq" > "$WORK/hp-$v.log" 2>&1 ) &
  done
  wait
  for v in dry 0 0.5 1; do
    [ -s "$WORK/hp-$v.wav" ] || { tail -20 "$WORK/hp-$v.log"; echo "HMPOTS FAIL — the pot render did not run ($v)"; return 1; }
  done
  local prc=0
  python3 - "$WORK" "$freqs" <<'PY' || prc=$?
import array, math, sys, wave
work, freqs = sys.argv[1], [float(f) for f in sys.argv[2].split()]
def pcm(name):
    w = wave.open(f"{work}/{name}")
    return array.array('h', w.readframes(w.getnframes()))[0::2]
dry = pcm("hp-dry.wav")
def gains(name):
    x, out = pcm(name), []
    for k in range(len(freqs)):  # each tone 2 s; read its last second (filters settled)
        a, b = (2 * k + 1) * 44100, (2 * k + 2) * 44100
        r = lambda y: math.sqrt(sum(v * v for v in y[a:b]) / (b - a))
        out.append(20 * math.log10(r(x) / r(dry)))
    return out
g = 10 ** (-26 / 40)
fc = 70 / math.sqrt(g)
def shelf(f):  # analogue prototype of one stage, squared for the cascade
    w = 2 * math.pi * f; wc = 2 * math.pi * fc
    return 2 * 20 * math.log10(abs(complex(0, w) + g * wc) / abs(complex(0, w) + wc))
ok = True
for name in ("0", "0.5"):
    gs = gains(f"hp-{name}.wav")
    print(f"  level {name}: " + " ".join(f"{int(f)}:{v:.1f}" for f, v in zip(freqs, gs)))
    ok = ok and all(b >= a - 0.1 for a, b in zip(gs, gs[1:])) and min(gs) >= -26.3
    if name == "0":
        dev = max(abs(v - shelf(f)) for f, v in zip(freqs, gs))
        at70 = gs[freqs.index(70)]
        print(f"  minimum: {at70:.2f} dB at 70 Hz, {gs[0]:.2f} dB at 10 Hz, {gs[-1]:.2f} dB at 10 kHz; worst deviation from the shelf {dev:.2f} dB")
        ok = ok and dev <= 0.5 and gs[0] <= -24.5 and gs[-1] >= -0.2
one = pcm("hp-1.wav")
diff = max(abs(a - b) for a, b in zip(one, dry))
print(f"  level 1 vs dry: worst |diff| {diff} LSB, lengths {len(one)} / {len(dry)}")
ok = ok and diff <= 1 and len(one) == len(dry)
sys.exit(0 if ok else 1)
PY
  [ "$prc" = 0 ] || { echo "HMPOTS FAIL — the bass pot is not the -26 dB 70 Hz shelf, dips, or is not dry at 1"; return 1; }
  echo "HMPOTS PASS — the bass pot is a monotonic 70 Hz shelf to -26 dB, and dry at level 1"
}

hmoff() {
  # With liquidsoap_hotmix.txt absent the mixer must render exactly what the
  # mixer before Hot Mix did, on every seam: each gesture, a jingle either
  # side, a clip seam, a show-change cut, a bed, and a pair carrying Hot Mix
  # stamps, alone and with a sweep flag (both ignored while the stretch is not
  # built: the sweep must still arm). The mixer region of this
  # radio.liq, with its own switch read from an empty state dir and its own
  # stretch line, against the same region of the last radio.liq without Hot Mix
  # (HMOFF_BASE, default: the parent of the commit that added
  # `hot_mix_stretch`), md5 for md5. As a control, the same Hot Mix pair with
  # the file saying "true" must differ.
  local rl="$HERE/../liquidsoap/radio.liq" base="${HMOFF_BASE:-}"
  umask 022
  mkdir -p "$WORK/hmoff-state-off" "$WORK/hmoff-state-on"
  echo true > "$WORK/hmoff-state-on/liquidsoap_hotmix.txt"
  if [ -z "$base" ]; then
    base=$(git -C "$HERE/.." log --format=%H -S'hot_mix_stretch = ref(false)' -- liquidsoap/radio.liq | tail -1)
    [ -n "$base" ] && base="$base^"
  fi
  [ -n "$base" ] && git -C "$HERE/.." show "$base:liquidsoap/radio.liq" > "$WORK/ho-base-radio.liq" 2>/dev/null \
    || { echo "HMOFF FAIL — no radio.liq without Hot Mix to compare with (set HMOFF_BASE)"; return 1; }
  ! grep -q 'hot_mix_stretch' "$WORK/ho-base-radio.liq" || { echo "HMOFF FAIL — the base $base already has Hot Mix"; return 1; }
  hm_lift "$WORK/ho-base-radio.liq" "$WORK/ho-base" && hm_lift "$rl" "$WORK/ho-new" \
    || { echo "HMOFF FAIL — could not lift the mixer region from radio.liq or the base"; return 1; }
  awk '/^hot_mix_stretch = ref\(false\)$/{on=1} on{print} on&&/^log\(label="hotmix"/{exit}' "$rl" > "$WORK/ho-switch.liq"
  local stretch_line
  stretch_line=$(grep -m1 -E '^music = if hot_mix_stretch\(\) then hot_mix_tempo\(music\) else music end$' "$rl")
  grep -q 'file.exists' "$WORK/ho-switch.liq" && [ -n "$stretch_line" ] \
    || { echo "HMOFF FAIL — could not lift the liquidsoap_hotmix.txt switch / the stretch line from radio.liq"; return 1; }
  local tree eqp
  for tree in base new on; do for eqp in false true; do
    {
      echo 'settings.log.stdout := true'
      echo 'settings.log.level := 3'
      echo 'crossfade_duration = ref(6.)'
      echo "equal_power_crossfade = ref($eqp)"
      if [ "$tree" = base ]; then
        echo '%include "/work/ho-base-cross.liq"'
      else
        echo "state_dir = \"/work/hmoff-state-$( [ "$tree" = on ] && echo on || echo off )\""
        echo '%include "/work/ho-switch.liq"'
        echo '%include "/work/ho-new-cross.liq"'
        echo '%include "/work/ho-new-tempo.liq"'
      fi
      echo 'music = sequence([once(single(environment.get("A_URI"))), once(single(environment.get("B_URI")))])'
      echo 'music = amplify(override="liq_amplify", 1., music)'
      [ "$tree" = base ] || echo "$stretch_line"
      echo 'music = metadata.map(update=true, strip=true, cross_stamps, music)'
      echo 'music = cross(duration=crossfade_duration(), persist_override=true, dj_transition, music)'
      echo 'clock.assign_new(sync="none", [music])'
      echo 'o = output.file(%wav, "/work/" ^ environment.get("OUT"), fallible=true, music)'
      echo 'o.on_stop(synchronous=true, shutdown)'
    } > "$WORK/ho-$tree-$eqp.liq"
  done; done
  [ -f "$WORK/ho-a.wav" ] || ffmpeg -v error -y -f lavfi -i "anoisesrc=color=pink:seed=21:amplitude=0.25" -t 16 -ar 44100 -ac 2 "$WORK/ho-a.wav"
  [ -f "$WORK/ho-b.wav" ] || ffmpeg -v error -y -f lavfi -i "anoisesrc=color=pink:seed=22:amplitude=0.25" -t 16 -ar 44100 -ac 2 "$WORK/ho-b.wav"
  local mix_a='liq_mix_out="ho1",liq_mix_lead="4.0000",liq_safe_out="",liq_mix_bass="build",liq_mix_build="1.0000",liq_cross_duration="6"'
  local mix_b='liq_mix_in="ho1",liq_mix_tempo="1.030000",liq_mix_hold="4.0000",liq_mix_glide="2.0000",liq_mix_punch="2.0000"'
  # name|eqp|A stamps|B stamps
  local cases="plain|false||
eqpower|true||
sweep|false||liq_sweep=\"true\"
washout|false|liq_washout=\"true\",liq_washout_delay=\"0.3\"|
loop|false|liq_loop=\"true\",liq_loop_bar=\"2.0\"|
dissolve|false||liq_dissolve=\"true\"
chop|false||liq_chop=\"true\",liq_chop_period=\"0.5\"
blend|false||liq_blend=\"true\"
jingle_in|false||subwave_jingle=\"true\"
jingle_out|false|subwave_jingle=\"true\"|
clip|false||subwave_clip=\"1\",liq_clip_lead=\"3.0\"
showfade|true|liq_show_fade=\"true\"|
bed|true||subwave_kind=\"bed\"
hotmix|false|$mix_a|$mix_b
hotmix_eqp|true|$mix_a|$mix_b
hotmix_sweep|false|$mix_a|$mix_b,liq_sweep=\"true\""
  local name e am bm uri_a uri_b
  while IFS='|' read -r name e am bm; do
    uri_a="/work/ho-a.wav"; [ -n "$am" ] && uri_a="annotate:$am:/work/ho-a.wav"
    uri_b="/work/ho-b.wav"; [ -n "$bm" ] && uri_b="annotate:$bm:/work/ho-b.wav"
    for tree in base new; do
      ( liq "ho-$tree-$e.liq" -e A_URI="$uri_a" -e B_URI="$uri_b" -e OUT="ho-$tree-$name.wav" > "$WORK/ho-$tree-$name.log" 2>&1 ) &
    done
    if [ "$name" = hotmix ]; then
      ( liq "ho-on-$e.liq" -e A_URI="$uri_a" -e B_URI="$uri_b" -e OUT="ho-on-$name.wav" > "$WORK/ho-on-$name.log" 2>&1 ) &
    fi
    while [ "$(jobs -rp | wc -l)" -ge "${HMOFF_JOBS:-6}" ]; do sleep 0.2; done
  done <<<"$cases"
  wait
  local fail=0 n=0 mb mn
  while IFS='|' read -r name e am bm; do
    [ -s "$WORK/ho-base-$name.wav" ] && [ -s "$WORK/ho-new-$name.wav" ] \
      || { tail -5 "$WORK/ho-new-$name.log"; echo "HMOFF FAIL — a render did not run ($name)"; return 1; }
    mb=$(md5sum < "$WORK/ho-base-$name.wav" | cut -c1-12); mn=$(md5sum < "$WORK/ho-new-$name.wav" | cut -c1-12)
    n=$((n + 1))
    if [ "$mb" = "$mn" ]; then echo "  $name: identical ($mb)"; else echo "  $name: DIFFERS (base $mb, this tree $mn)"; fail=1; fi
  done <<<"$cases"
  grep -q 'tempo stretch: off' "$WORK/ho-new-plain.log" || { echo "HMOFF FAIL — the switch did not read the empty state dir as off"; return 1; }
  [ -s "$WORK/ho-on-hotmix.wav" ] && grep -q 'tempo stretch: built' "$WORK/ho-on-hotmix.log" \
    || { tail -5 "$WORK/ho-on-hotmix.log"; echo "HMOFF FAIL — the control (file says true) did not run"; return 1; }
  [ "$(md5sum < "$WORK/ho-on-hotmix.wav")" != "$(md5sum < "$WORK/ho-base-hotmix.wav")" ] \
    || { echo "HMOFF FAIL — the check cannot see Hot Mix: the file saying true renders the base too"; return 1; }
  echo "  control: the Hot Mix pair with the file saying true differs, as it must"
  [ "$fail" = 0 ] || { echo "HMOFF FAIL — with liquidsoap_hotmix.txt absent a seam renders differently from the mixer without Hot Mix ($base)"; return 1; }
  echo "HMOFF PASS — with liquidsoap_hotmix.txt absent all $n seams render bit-identical to the mixer without Hot Mix"
}

orphans() {
  # Liquidsoap 2.4.6 never frees an operator that was built and never wired in:
  # it stays as its own never-started clock (`ticks: 0` in `clock.dump`) and the
  # stream clock scans it every frame. A jingle seam reads the raw a.source /
  # b.source, so dj_transition must not build the faded/effected a_source /
  # b_source for it. This plays tracks and jingles through a cross with the
  # a_source / b_source / seam blocks LIFTED from radio.liq, then counts the
  # orphan clocks over the telnet `clock.dump` after a full GC. Before the fix
  # this left several (1,478 on air after 8 days); after it must be zero.
  local secs="${ORPHANS_SECS:-60}" rounds="${ORPHANS_ROUNDS:-3}" rl="$HERE/../liquidsoap/radio.liq" mark
  [ -f "$WORK/ot.wav" ] || ffmpeg -v error -y -f lavfi -i "sine=frequency=440:duration=4" -af volume=-12dB -ar 44100 -ac 2 "$WORK/ot.wav"
  [ -f "$WORK/oj.wav" ] || ffmpeg -v error -y -f lavfi -i "sine=frequency=1000:duration=1.2" -af volume=-12dB -ar 44100 -ac 2 "$WORK/oj.wav"
  printf '/work/ot.wav\n' > "$WORK/orph-tracks.m3u"
  printf '/work/oj.wav\n' > "$WORK/orph-jingles.m3u"
  grep -E '^  (boundary_fading|jingle_out|jingle_in|washing|looping|sweeping|dissolving|chopping|blending) = ' "$rl" > "$WORK/orph-arming.liq"
  awk '/^half_pi = /{on=1} on{print} on&&/^end$/{exit}' "$rl" > "$WORK/orph-eqfade.liq"
  awk '/^  def flagged\(m, k\)/{on=1} on{print} on&&/liq_blend"\)$/{exit}' "$rl" > "$WORK/orph-eqrule.liq"
  awk '/^  a_source =$/{n++} n==1{print} n==1&&/^    end$/{exit}' "$rl" > "$WORK/orph-a.liq"
  # The first b_source is either one line (`b_source = fade.in(...)`) or an if-block.
  awk '/^  b_source =/{ if ($0 ~ /fade\.in/) {print; exit} on=1 } on{print} on&&/^    end$/{exit}' "$rl" > "$WORK/orph-b.liq"
  awk '/^  seam =$/{on=1} on{print} on&&/^    end$/{exit}' "$rl" > "$WORK/orph-seam.liq"
  mark=$(grep -m1 -oE 'metadata\.map\(update=true, fun \(_\) -> \[\("subwave_jingle", "true"\)\]' "$rl")
  [ "$(wc -l < "$WORK/orph-arming.liq")" = 9 ] && [ -n "$mark" ] && [ -s "$WORK/orph-a.liq" ] \
    && grep -q 'def equal_power_fade' "$WORK/orph-eqfade.liq" && grep -q 'equal_power_seam =' "$WORK/orph-eqrule.liq" \
    && grep -q "fade.in" "$WORK/orph-b.liq" && grep -q "jingle_in" "$WORK/orph-seam.liq" \
    || { echo "ORPHANS FAIL — could not lift the arming lines / a_source / b_source / seam blocks from radio.liq"; return 1; }
  # The arming lines and the equal-power rule also stand down on a Hot Mix
  # seam (`not mixed`) and a safe transition (`not safe_on`), read from stamps
  # these tones do not carry; defined only when radio.liq has them.
  if grep -qE '^  mixed = ' "$rl"; then
    { echo "  mixed = false"; cat "$WORK/orph-arming.liq"; } > "$WORK/orph-arming.tmp" && mv "$WORK/orph-arming.tmp" "$WORK/orph-arming.liq"
  fi
  if grep -qE '^  safe_on = ' "$rl"; then
    { echo "  safe_on = false"; cat "$WORK/orph-arming.liq"; } > "$WORK/orph-arming.tmp" && mv "$WORK/orph-arming.tmp" "$WORK/orph-arming.liq"
  fi
  {
    cat <<'LIQ'
settings.log.stdout := true
settings.log.level := 2
settings.server.telnet := true
settings.server.telnet.bind_addr := "127.0.0.1"
settings.server.telnet.port := 1234
tracks = playlist(mode="randomize", reload_mode="never", "/work/orph-tracks.m3u")
LIQ
    echo "jingles = ${mark}, playlist(mode=\"randomize\", reload_mode=\"never\", \"/work/orph-jingles.m3u\"))"
    cat <<'LIQ'
music = rotate(weights=[1, 2], [jingles, tracks])
jseams = ref(0)
equal_power_crossfade = ref(true)
%include "/work/orph-eqfade.liq"
def t(a, b) =
%include "/work/orph-arming.liq"
%include "/work/orph-eqrule.liq"
  if jingle_in or jingle_out then jseams := jseams() + 1 end
  d = min(source.remaining(a.source), source.remaining(b.source))
  a_fade = d
  b_fade = d
%include "/work/orph-a.liq"
%include "/work/orph-b.liq"
%include "/work/orph-seam.liq"
  seam
end
music = amplify(override="liq_amplify", 1., music)
music = cross(duration=0.5, persist_override=true, t, music)
output.dummy(fallible=true, music)
clock.assign_new(sync="none", [music])
server.register("jseams", fun (_) -> string(jseams()))
LIQ
  } > "$WORK/orph.liq"
  cat > "$WORK/orph-probe.sh" <<'PROBE'
#!/usr/bin/env bash
# runs INSIDE the liquidsoap container: orph-probe.sh <seconds>
liquidsoap /work/orph.liq > /work/orph.log 2>&1 &
P=$!
q() { exec 3<>/dev/tcp/127.0.0.1/1234; printf '%s\nquit\n' "$1" >&3; timeout 20 cat <&3; exec 3>&-; }
sleep "$1"
q runtime.gc.full_major >/dev/null; sleep 2
D=$(q clock.dump)
echo "ORPHANS_RESULT jingle_seams=$(q jseams | head -1) clocks=$(grep -c 'ticks: ' <<<"$D") orphans=$(grep -c 'source.dynamic.*ticks: 0,' <<<"$D")"
kill $P
PROBE
  # The leak is probabilistic (an unused operator is only left behind some of the
  # time, 1 to 10 clocks per 200 seams measured), so one clean run proves little:
  # run several rounds, each in its own liquidsoap, and fail if ANY round leaks.
  local out n js r total=0 leaked=0
  for r in $(seq 1 "$rounds"); do
    out=$(docker run --rm --cpus 0.5 --user "$(id -u):$(id -g)" -v "$WORK":/work --entrypoint bash "$IMAGE" /work/orph-probe.sh "$secs" 2>&1) || { echo "$out"; return 1; }
    echo "round $r: $(grep ORPHANS_RESULT <<<"$out")"
    n=$(sed -n 's/.*orphans=\([0-9]*\).*/\1/p' <<<"$out" | tail -1)
    js=$(sed -n 's/.*jingle_seams=\([0-9]*\).*/\1/p' <<<"$out" | tail -1)
    [ "${js:-0}" -ge 20 ] || { echo "ORPHANS FAIL — only ${js:-0} jingle seams played in ${secs}s, the check did not exercise the leak"; return 1; }
    total=$((total + js))
    [ "${n:-1}" = 0 ] || leaked=$((leaked + n))
  done
  [ "$leaked" = 0 ] || { echo "ORPHANS FAIL — ${leaked} never-started clock(s) left behind after ${total} jingle seams in ${rounds} rounds (a jingle seam builds an operator it never uses)"; return 1; }
  echo "ORPHANS PASS — ${total} jingle seams over ${rounds} rounds left no orphaned clocks"
}

case "${1:-}" in
  probe)  probe ;;
  orphans) orphans ;;
  safelate) safelate ;;
  hotmix) hotmix ;;
  hmbypass) hmbypass ;;
  hmpots) hmpots ;;
  hmoff) hmoff ;;
  render) shift; render "$@" ;;
  loopcheck) loopcheck ;;
  loopgaps) loopgaps ;;
  jingleseam) jingleseam ;;
  jingledry) jingledry ;;
  eqpower) eqpower ;;
  ampgain) ampgain ;;
  sweepstep) sweepstep ;;
  xdur)   xdur ;;
  xchain) xchain ;;
  *) echo "usage: $0 probe | render <a-audio> <b-audio> [dry|sweep|washout|both|blend|dissolve|chop|loop|all] | loopcheck | loopgaps | jingleseam | jingledry | eqpower | ampgain | sweepstep | orphans | safelate | hotmix | hmbypass | hmpots | hmoff | xdur | xchain"; exit 2 ;;
esac
