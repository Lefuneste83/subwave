// Why a DJ transition effect did not make it onto a seam — the vocabulary of the
// durable seam record (`plays.transition_drops`, the `track.play` event and the
// Stats panel's Transitions card). One code per strip site in the drain, so a
// count means one thing; the booth log keeps its own human sentence per site.
//
// Codes are STORED, so they are append-only: renaming one orphans every row
// already written under it. Retire a code by leaving it here unused.
//
// Also the admin seam read's shape (GET /dj/seam), below the labels: it lives
// here because a mirrored schema module may import nothing but zod, and its drop
// reasons are this file's.
import { z } from 'zod';

export const MIX_DROP_REASONS = [
  'dj-mode-off',     // the on-air persona left DJ mode between pick and drain
  'switched-off',    // the operator switched this effect off (transitions.effects)
  'no-predecessor',  // nothing on air to transition from (first track after boot)
  'stem-seam',       // a pre-rendered stem blend owns the seam
  'show-boundary',   // the seam is a show-change cut, which airs as a plain fade
  'variety',         // the anti-streak rule: a third identical ask in a row
  'yields-to-exit',  // the previous track already exits through a washout or loop
  'pair-fit',        // the measured pair does not suit this effect
  'no-tempo',        // the exit loop needs the track's measured tempo
  'bed',             // an instrumental bed replaced the seam it was chosen for
  'pause-talk',      // a pause-and-talk break replaced the seam it was chosen for
  'jingle-seam',     // a jingle aired between the two tracks; the mixer stood down
  'hot-mix',         // a DJ Hot Mix seam beat-mixes the pair (music/hot-mix-seam.ts)
] as const;

export type MixDropReason = (typeof MIX_DROP_REASONS)[number];

export const MIX_DROP_REASON_LABELS: Record<MixDropReason, string> = {
  'dj-mode-off': 'DJ mode off',
  'switched-off': 'Switched off',
  'no-predecessor': 'Nothing to follow',
  'stem-seam': 'Stem blend seam',
  'show-boundary': 'Show change cut',
  'variety': 'Repeat rule',
  'yields-to-exit': 'Previous exit effect',
  'pair-fit': 'Pair did not suit it',
  'no-tempo': 'No measured tempo',
  'bed': 'Bed took the seam',
  'pause-talk': 'Pause-and-talk break',
  'jingle-seam': 'Jingle in between',
  'hot-mix': 'Hot Mix seam',
};

// ---------------------------------------------------------------------------
// The seam a DJ Hot Mix show made, as the seam record names it (`plays.
// transition`, the History row, the Stats card; queue/pure.ts hotMixSeamTier
// decides). On a Hot Mix show the mixer owns every seam, so no DJ gesture airs
// there and the label says how far the mix got instead, best first:
//   phrase    — beat-matched, placed on both tracks' phrases (phrase mix);
//   beat      — beat-matched on the grids, no phrase placement;
//   safe      — could not be beat-matched: the outgoing bass rides out and
//               the incoming track starts on a downbeat (safe-out-policy.ts);
//   crossfade — nothing better was possible: a plain crossfade.
// What the controller ARMED, like every seam label: a mixer older than the
// controller can still differ. Labels are STORED, so they are append-only.
export const HOT_MIX_SEAM_TIERS = ['phrase', 'beat', 'safe', 'crossfade'] as const;

export type HotMixSeamTier = (typeof HOT_MIX_SEAM_TIERS)[number];

export const HOT_MIX_SEAM_LABELS: Record<HotMixSeamTier, string> = {
  phrase: 'Hot Mix · Phrase',
  beat: 'Hot Mix · Beat',
  safe: 'Hot Mix · Safe',
  crossfade: 'Hot Mix · Crossfade',
};

// One line each for the hover on a History row.
export const HOT_MIX_SEAM_MEANINGS: Record<HotMixSeamTier, string> = {
  phrase: 'Beat-matched and placed on the phrases',
  beat: 'Beat-matched on the beat grids',
  safe: 'Not beat-matched: bass out, in on a downbeat',
  crossfade: 'Not beat-matched: plain crossfade',
};

// Why a DJ Hot Mix seam stopped short of the phrase mix, as the seam record
// keeps it (`plays.transition_why`, music/hot-mix-reason.ts classifies the
// planner's own sentence; the full sentence stays in the booth log). Absent on
// a phrase seam, a show with the phrase mix off, and every non-Hot Mix seam.
// Codes are STORED, so they are append-only.
//   bars-unsure-*   — the grid's bar line is not trusted, so no structure was
//                     measured on that track (grid-policy.ts gridDecision bars)
//   no-structure-*  — bars trusted, structure not (yet) measured on this grid
//   short-intro     — fewer than the phrase's bars before the first hard kick
//   intro-shape     — the entry would skip full bars or sit too deep
//   outro-shape     — the outgoing track ends early or the cut skips full bars
//   no-full-section — a track has no full section to mix on
//   grid-unsteady   — the window or the overlap is off a trusted grid
//   no-grid         — no beat grid measured
//   no-downbeat     — no downbeat near the incoming track's start
//   tempo-gap       — the tempos are too far apart to sync
//   too-short       — a track is too short for the transition
//   no-length       — the outgoing track's length is unknown
//   mixer           — the mixer image lacks a Hot Mix capability
//   not-in-library  — a track outside the library
//   landing-unknown — a cue-in landing nobody measured stood the seam down
export const HOT_MIX_REASONS = [
  'bars-unsure-in', 'bars-unsure-out', 'no-structure-in', 'no-structure-out',
  'short-intro', 'intro-shape', 'outro-shape', 'no-full-section', 'grid-unsteady',
  'no-grid', 'no-downbeat', 'tempo-gap', 'too-short', 'no-length', 'mixer',
  'not-in-library', 'landing-unknown', 'other',
] as const;

export type HotMixReason = (typeof HOT_MIX_REASONS)[number];

export const HOT_MIX_REASON_LABELS: Record<HotMixReason, string> = {
  'bars-unsure-in': 'Bars unsure (in)',
  'bars-unsure-out': 'Bars unsure (out)',
  'no-structure-in': 'No structure (in)',
  'no-structure-out': 'No structure (out)',
  'short-intro': 'Short intro',
  'intro-shape': 'Intro shape',
  'outro-shape': 'Outro shape',
  'no-full-section': 'No full section',
  'grid-unsteady': 'Grid unsteady',
  'no-grid': 'No grid',
  'no-downbeat': 'No downbeat',
  'tempo-gap': 'Tempo gap',
  'too-short': 'Too short',
  'no-length': 'Unknown length',
  'mixer': 'Mixer',
  'not-in-library': 'Not in library',
  'landing-unknown': 'Landing unknown',
  'other': 'Other',
};

// ---------------------------------------------------------------------------
// The admin seam read (GET /dj/seam): what the controller ARMED for each seam,
// read from the queue's memory, for a console that draws the station mixing
// each join. Admin only, never part of a public allowlist.
//
// It is the controller's view, never a mixer measurement: a mixer older than
// the controller can still differ. `seamIn.source` says which record a label
// is: `armed` for a seam still to come (queue/pure.ts nextTransitionLabel),
// `recorded` for the seam into the track on air (seamRecordAtPlay, the same
// value written to plays.transition_* when it started). Labels and drop
// reasons are the controller's own; a client never works out precedence.
//
// Times are epoch ms on the station clock (live edge: listeners hear them
// stream.bufferSeconds later). Lengths are seconds. A value the controller has
// not measured or stamped is ABSENT, never zero.

// Restated from schemas/settings.ts TRANSITION_EFFECTS (a mirrored module
// imports nothing but zod). Pinned equal by seam-read.test.ts.
export const SEAM_EFFECTS = ['sweep', 'washout', 'blend', 'dissolve', 'chop', 'loop'] as const;

const seamEffectSchema = z.enum(SEAM_EFFECTS);

export const seamDropSchema = z.object({
  effect: seamEffectSchema,
  reason: z.enum(MIX_DROP_REASONS),
  /** MIX_DROP_REASON_LABELS[reason]. */
  label: z.string(),
  /** The length-cap washout the controller armed itself (washoutAuto). */
  auto: z.literal(true).optional(),
});

export const seamInSchema = z.object({
  /** "Washout + Sweep", "Stem blend", "After jingle"…; null when the
   *  controller has no label (an unsent pick, or no song before it). */
  label: z.string().nullable(),
  source: z.enum(['armed', 'recorded']),
});

export const seamItemSchema = z.object({
  id: z.string().nullable(),
  title: z.string().nullable(),
  artist: z.string().nullable(),
  bpm: z.number().optional(),
  musicalKey: z.string().optional(),
  gainDb: z.number().optional(),
  /** The playable span, after both cues: the queue's own duration ladder. */
  durationSec: z.number().optional(),
  /** Handed over to the mixer. Never "playable": resolution is the probe's. */
  sent: z.boolean(),
  /** The six gestures as armed on this track: entry gestures (sweep, blend,
   *  dissolve, chop) for the seam into it, exit gestures (washout, loop) for
   *  the seam out of it. Null until sent: before its drain a flag is the
   *  picker's proposal, which vetoes may strip and drain policy may add to. */
  armed: z.record(seamEffectSchema, z.boolean()).nullable(),
  washoutAuto: z.literal(true).optional(),
  /** The washout's delay tap (mix.washoutDelayFor). */
  washoutDelaySec: z.number().optional(),
  /** The chop gate's period (mix.chopPeriodFor). */
  chopPeriodSec: z.number().optional(),
  /** One bar of this track's tempo, for its exit loop (mix.loopBarFor). */
  loopBarSec: z.number().optional(),
  /** This track's own exit cross; absent means the mixer's crossfade. */
  crossSec: z.number().optional(),
  /** Cued out at a show change: its exit is a plain fade, every gesture down. */
  showFade: z.literal(true).optional(),
  /** The seam INTO this track is a pre-rendered stem blend. */
  stemSeam: z.literal(true).optional(),
  /** A rendered stem clip airs right after this track. */
  stemBlend: z.literal(true).optional(),
  /** The DJ's ask on this pick before any strip (plays.transition_ask). */
  transitionAsk: z.union([seamEffectSchema, z.literal('normal')]).optional(),
  /** Who asked. Only the AI DJ's picks carry an ask today. */
  askedBy: z.literal('dj').optional(),
  mixDrops: z.array(seamDropSchema),
  /** A bed was pushed ahead of this track; its link airs over the bed. */
  bedded: z.literal(true).optional(),
  bedEntrySec: z.number().optional(),
  bedDelaySec: z.number().optional(),
  pauseDelaySec: z.number().optional(),
  cueInSec: z.number().optional(),
  cueOutSec: z.number().optional(),
  /** The seam into this track. */
  seamIn: seamInSchema,
});

export const seamMarkersSchema = z.object({
  /** jingle-playing.json. `placement: 'over'` is an ID over the music, not a
   *  jingle between two songs. */
  jingle: z.object({
    startedAt: z.number(),
    filename: z.string().optional(),
    durationSec: z.number().optional(),
    /** How long it waited behind a jingle fed just before it. */
    queuedSec: z.number().optional(),
    placement: z.enum(['between', 'over']),
  }).optional(),
  /** bed-playing.json. */
  bed: z.object({ startedAt: z.number(), filename: z.string().optional() }).optional(),
  /** voice-playing.json: the latest spoken clip. */
  voice: z.object({
    startedAt: z.number(),
    voiceId: z.string(),
    channel: z.enum(['say', 'intro']).optional(),
    filename: z.string().optional(),
  }).optional(),
  /** pause-talk-playing.json: the silence a pause-and-talk break airs as. */
  pauseTalk: z.object({
    startedAt: z.number(),
    pauseId: z.string().optional(),
    filename: z.string().optional(),
  }).optional(),
});

export const seamReadSchema = z.object({
  /** When the controller answered. */
  asOf: z.number(),
  /** What `upcoming[].airsAt` (and /state's) means: 'fade-start' is the
   *  instant the item's fade in begins, the same instant later stamped as its
   *  startedAt, with each seam's overlap already taken off. Absent on a
   *  station from before that, whose airsAt is the previous item's end. */
  airsAtIs: z.literal('fade-start').optional(),
  /** The saved station crossfade, for a seam with no crossSec of its own. The
   *  mixer reads it at startup, so a change since needs /restart-mixer. */
  crossfadeSec: z.number().optional(),
  /** Gestures the operator switched off (transitions.effects). */
  switchedOff: z.array(seamEffectSchema),
  current: seamItemSchema.extend({
    /** Air start, shifted past idle pauses as /state's is. */
    startedAt: z.number().optional(),
  }).nullable(),
  upcoming: z.array(seamItemSchema.extend({
    /** The forecast fade-start (see airsAtIs), the same clock as /state's. */
    airsAt: z.number().optional(),
  })),
  /** The latest start stamp of each marker, on the mixer's clock. A marker
   *  file is never deleted, so a stamp can be old: compare it with asOf. */
  markers: seamMarkersSchema,
});

export type SeamDrop = z.infer<typeof seamDropSchema>;
export type SeamItem = z.infer<typeof seamItemSchema>;
export type SeamMarkers = z.infer<typeof seamMarkersSchema>;
export type SeamRead = z.infer<typeof seamReadSchema>;
