// The words of the beat-grid backfill's live log (beat-grid-backfill.ts), one
// line per track: what happened to it, how long it took and where it ran, and
// for a decode error, where in the file it was, so the operator can spot the
// files worth replacing as the scan goes. Pure, so it is tested alone.
import type { TaggerEventKind } from './tagger-progress.js';

export interface BackfillLineDecode { kind: 'tail' | 'mid'; atMs: number; endMs: number | null }

export type BackfillLineResult =
  | { outcome: 'measured'; grid: { status: string }; device?: 'cpu' | 'gpu'; fallbackReason?: string; decodeError?: BackfillLineDecode }
  | { outcome: 'reused' | 'missing' | 'unavailable' | 'conflict'; reason?: string }
  | { outcome: 'failed'; reason: string; decodeError?: BackfillLineDecode };

export function clock(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '?';
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function decodeNote(d: BackfillLineDecode): string {
  return d.kind === 'mid'
    ? `mid-file decode error at ${clock(d.atMs)} of ${clock(d.endMs)}: the file is damaged`
    : `last-frame decode error at ${clock(d.atMs)} kept`;
}

export function backfillLine(label: string, r: BackfillLineResult, elapsedMs: number):
  { kind: TaggerEventKind; text: string; fallback?: string } {
  const took = seconds(elapsedMs);
  if (r.outcome === 'measured') {
    const where = r.device === 'gpu' ? 'CUDA' : r.device === 'cpu' ? 'CPU' : null;
    const parts = [`${took}${where ? ` on ${where}` : ''}`];
    if (r.decodeError) parts.push(decodeNote(r.decodeError));
    const ready = r.grid.status === 'ready';
    return {
      kind: ready ? (r.decodeError ? 'warning' : 'success') : 'info',
      text: `${ready ? 'Ready' : 'No usable grid'} · ${label} · ${parts.join(' · ')}`,
      ...(r.fallbackReason ? { fallback: `CPU fallback for ${label}: ${r.fallbackReason}` } : {}),
    };
  }
  if (r.outcome === 'failed') {
    return { kind: 'error', text: `Failed · ${label} · ${r.decodeError ? decodeNote(r.decodeError) : r.reason} · ${took}` };
  }
  if (r.outcome === 'reused') return { kind: 'info', text: `Skipped · ${label} · its grid is current` };
  if (r.outcome === 'missing') return { kind: 'info', text: `Skipped · ${label} · no longer in the library` };
  return { kind: 'info', text: `Skipped · ${label}${r.reason ? ` · ${r.reason}` : ''}` };
}

const WAITS: Record<string, string> = {
  paused: 'Paused. The tracks in progress finish first.',
  quiet: 'Waiting for quiet time (listeners are tuned in).',
  maintenance: 'Waiting: another library job is running.',
  'on-air': 'Waiting: the analyzer is busy with on-air work.',
};

export function waitLine(reason: string): string {
  return WAITS[reason] ?? `Waiting: ${reason}.`;
}
