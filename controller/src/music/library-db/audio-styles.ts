// The audio styles facet's storage (`styles`, opt-in): the Discogs styles the
// analyzer guessed from the track's audio (analyze_worker.facet_styles, MAEST)
// and the facet's own state, on the track's row in columns added by name
// (schema.ts ensureNamedColumns):
//   audio_styles           JSON array of the styles kept (lower-cased, most
//                          probable first; audio-styles-policy.selectAudioStyles),
//                          NULL when none passed the cut-off. What readers read,
//                          through crowd-tags-policy only.
//   audio_styles_json      the answer's scores as stored ([{style, genre, p}],
//                          the top ten), so a changed cut-off re-selects without
//                          a re-read (and the dossier can show them)
//   audio_styles_model     the model that answered (mtg-upf/discogs-maest-…)
//   audio_styles_at        when it last answered (ok or unmeasurable)
//   audio_styles_status / _version / _reason / _attempts
//                          the facet row's own state: its failures never touch
//                          the track's shared analysis failure count, nor the
//                          other way round (like the grid's table, grid.ts)
//
// Who is measured and who reads the guess is music/audio-styles-policy.ts;
// this module only stores. The row follows the track: a replaced file clears
// it (tracks.clearTrackAudio), an ID rotation carries it (id-adoption.ts).

import { requireDb } from './handle.js';
import { audioStyleName, type AudioStyleScore } from '../audio-styles-policy.js';

// The analyzer's styles answer version (analyze_worker.STYLES_VERSION).
export const AUDIO_STYLES_FACET_VERSION = 1;

export type AudioStylesStatus = 'ok' | 'unmeasurable' | 'failed';

// The columns, in schema order (ensureNamedColumns, id-adoption's group).
export const AUDIO_STYLES_COLUMNS: ReadonlyArray<[string, string]> = [
  ['audio_styles', 'TEXT'], ['audio_styles_json', 'TEXT'], ['audio_styles_model', 'TEXT'], ['audio_styles_at', 'TEXT'],
  ['audio_styles_status', 'TEXT'], ['audio_styles_version', 'INTEGER'], ['audio_styles_reason', 'TEXT'],
  ['audio_styles_attempts', 'INTEGER'],
];

// The analyzer's `styles` data, as parsed by parseAudioStylesAnswer.
export interface AudioStylesAnswer {
  version: number;
  model: string | null;
  scores: AudioStyleScore[];
}

// The most score rows an answer may carry (the worker sends ten).
const MAX_SCORES = 50;

// THE parser of the score rows, for the analyzer's answer ({style, genre, p}
// rows; the worker also sends the raw label) and the stored JSON alike.
// Strict: a row without a style or a p in [0, 1] makes the whole list null
// (a failed attempt, never a partial one).
export function parseAudioStyleScores(rows: unknown): AudioStyleScore[] | null {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_SCORES) return null;
  const out: AudioStyleScore[] = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') return null;
    const o = r as Record<string, unknown>;
    const style = typeof o.style === 'string' ? audioStyleName(o.style) : '';
    const p = o.p;
    if (!style || typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) return null;
    out.push({ style, genre: typeof o.genre === 'string' && o.genre.trim() ? o.genre.trim() : null, p });
  }
  return out;
}

// The worker's whole `styles` data: version, model, scores. null = malformed.
export function parseAudioStylesAnswer(data: unknown): AudioStylesAnswer | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const version = typeof d.styles_version === 'number' && Number.isInteger(d.styles_version) ? d.styles_version : null;
  const scores = parseAudioStyleScores(d.styles);
  if (version == null || !scores) return null;
  return { version, model: typeof d.model === 'string' && d.model ? d.model.slice(0, 200) : null, scores };
}

export function parseStoredAudioStyleScores(json: string | null | undefined): AudioStyleScore[] | null {
  if (!json) return null;
  try {
    return parseAudioStyleScores(JSON.parse(json));
  } catch {
    return null;
  }
}

// The facet derivation's view of the columns (facets.ts FACET_SOURCE_SELECT).
export const AUDIO_STYLES_SOURCE_SELECT =
  `audio_styles_status AS styles_status, audio_styles_version AS styles_version,
   audio_styles_reason AS styles_reason, audio_styles_attempts AS styles_attempts`;

export interface AudioStylesSourceRow {
  styles_status?: AudioStylesStatus | null;
  styles_version?: number | null;
  styles_reason?: string | null;
  styles_attempts?: number | null;
}

// The styles facet row of one track: the stored state as is, none when never
// attempted. Pure.
export function deriveAudioStylesRow(row: AudioStylesSourceRow):
  { status: AudioStylesStatus; version: number; reason: string | null; attempts: number } | null {
  if (row.styles_status !== 'ok' && row.styles_status !== 'unmeasurable' && row.styles_status !== 'failed') return null;
  return {
    status: row.styles_status,
    version: row.styles_version ?? AUDIO_STYLES_FACET_VERSION,
    reason: row.styles_reason ?? null,
    attempts: row.styles_attempts ?? 0,
  };
}

// A measured answer: the kept styles, the scores and the model; attempts back
// to 0. `kept` is the policy's selection (selectAudioStyles), passed in so this
// module holds no rule.
export function writeAudioStyles(id: string, a: AudioStylesAnswer, kept: readonly string[], at = new Date().toISOString()): void {
  requireDb().prepare(
    `UPDATE tracks SET audio_styles = ?, audio_styles_json = ?, audio_styles_model = ?, audio_styles_at = ?,
       audio_styles_status = 'ok', audio_styles_version = ?, audio_styles_reason = NULL, audio_styles_attempts = 0
     WHERE id = ?`,
  ).run(kept.length ? JSON.stringify(kept) : null, JSON.stringify(a.scores), a.model, at, Math.round(a.version), id);
}

// The analyzer read the file and could not guess (too short): settled at this
// version. A guess stored before goes: it described a reading this version no
// longer makes.
export function recordAudioStylesUnmeasurable(id: string, version: number, reason: string, at = new Date().toISOString()): void {
  requireDb().prepare(
    `UPDATE tracks SET audio_styles = NULL, audio_styles_json = NULL, audio_styles_model = NULL, audio_styles_at = ?,
       audio_styles_status = 'unmeasurable', audio_styles_version = ?, audio_styles_reason = ?, audio_styles_attempts = 0
     WHERE id = ?`,
  ).run(at, Math.round(version), reason.slice(0, 500), id);
}

// An attempt that failed: one more attempt, the reason kept. A measured guess
// stays (and stays 'ok').
export function recordAudioStylesFailure(id: string, reason: string): void {
  requireDb().prepare(
    `UPDATE tracks SET audio_styles_reason = ?,
       audio_styles_attempts = COALESCE(audio_styles_attempts, 0) + 1,
       audio_styles_version = COALESCE(audio_styles_version, ?),
       audio_styles_status = CASE WHEN audio_styles_status = 'ok' THEN 'ok' ELSE 'failed' END
     WHERE id = ?`,
  ).run(reason.slice(0, 500), AUDIO_STYLES_FACET_VERSION, id);
}

// For tracks.clearTrackAudio: the guess was made on the old file.
export const CLEAR_AUDIO_STYLES_SQL = AUDIO_STYLES_COLUMNS.map(([c]) => `${c} = NULL`).join(', ');
