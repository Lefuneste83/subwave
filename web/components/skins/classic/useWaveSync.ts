'use client';

// Feeds the player's own audio to waveSync.ts and hands the waveform the offset
// it learns. It reads for 8 to 24 s, then rests 45 s, on a timer of its own that
// is only set while a waveform is on screen: no frame loop, and nothing at rest.

import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { HeardSignal } from '@/lib/hooks';
import type { SongWave } from './songWave';
import { DrawnOffset, REST_MS, WaveSync, listenIn, rememberOffset, rememberedOffset } from './waveSync';

/** The analyser holds 85 ms at 48 kHz, so a read this often overlaps the last. */
const READ_MS = 40;
/** How soon to look again at a player that makes no sound. */
const QUIET_MS = 10_000;
/** HTMLMediaElement.HAVE_FUTURE_DATA. */
const HAVE_FUTURE_DATA = 3;

// Storage can be blocked, and the line then starts from the station's clock.
const recall = (src: string) => { try { return rememberedOffset(window.localStorage, src); } catch { return null; } };
const keep = (src: string, offset: number) => { try { rememberOffset(window.localStorage, src, offset); } catch { /* blocked */ } };

export interface WaveSyncOptions {
  audioRef: RefObject<HTMLAudioElement | null>;
  tunedIn: boolean;
  /** A waveform is on screen, and the analyser reads. */
  on: boolean;
  songId: string | null;
  wave: SongWave | null;
  /** By the station's own clock, never by one this offset already moved. */
  trackStartedAt: number | null;
  readSignal: () => HeardSignal | null;
  /** Corrections land at once instead of gliding. */
  calm: boolean;
  /** Told the offset whenever one is taken. A connection nothing is known of says
   *  nothing: the last one's is nearer than none, and the time shown would jump
   *  ahead and back. Stable identity. */
  onOffset: (ms: number) => void;
}

/** How many ms the station's clock runs ahead of the sound, as drawn at `now`; 0
 *  until this connection has been heard well enough to say. Stable identity. */
export function useWaveSync({ audioRef, tunedIn, on, songId, wave, trackStartedAt, readSignal, calm, onOffset }: WaveSyncOptions): (now: number) => number {
  const syncRef = useRef<WaveSync | null>(null);
  const drawnRef = useRef<DrawnOffset | null>(null);
  const sync = useCallback(() => (syncRef.current ??= new WaveSync()), []);
  const drawn = useCallback(() => (drawnRef.current ??= new DrawnOffset()), []);
  const songRef = useRef({ id: songId, startedAt: trackStartedAt });
  /** Set while the sampling effect runs: look now rather than when the timer says. */
  const wakeRef = useRef<(() => void) | null>(null);

  // What was learnt holds for one connection. Every new one sets a new src, and
  // the skip over a woken station's silence (lib/idleSkip.ts) changes the rate.
  useEffect(() => {
    const el = audioRef.current;
    if (!tunedIn || !el) return;
    const forget = () => {
      syncRef.current = new WaveSync(recall(el.currentSrc || el.src));
      syncRef.current.learnt.song(songRef.current.id);
      drawn().set(syncRef.current.learnt.offset ?? 0, Date.now(), true);
      if (syncRef.current.learnt.offset != null) onOffset(syncRef.current.learnt.offset);
      wakeRef.current?.();
    };
    let ranDry = false;
    const onWaiting = () => { ranDry = true; sync().drop(); };
    const onPlaying = () => {
      if (ranDry) sync().learnt.shaken();
      ranDry = false;
      sync().drop();
      wakeRef.current?.();
    };
    forget();
    el.addEventListener('loadstart', forget);
    el.addEventListener('ratechange', forget);
    el.addEventListener('waiting', onWaiting);
    el.addEventListener('playing', onPlaying);
    return () => {
      el.removeEventListener('loadstart', forget);
      el.removeEventListener('ratechange', forget);
      el.removeEventListener('waiting', onWaiting);
      el.removeEventListener('playing', onPlaying);
    };
  }, [audioRef, tunedIn, sync, drawn, onOffset]);

  useEffect(() => {
    const last = songRef.current;
    songRef.current = { id: songId, startedAt: trackStartedAt };
    const { learnt } = sync();
    if (last.id !== songId) learnt.song(songId);
    else if (last.startedAt == null || trackStartedAt == null || !learnt.startMoved(trackStartedAt - last.startedAt)) return;
    drawn().set(learnt.offset ?? 0, Date.now(), false);
  }, [songId, trackStartedAt, sync, drawn]);

  useEffect(() => {
    if (!on || !wave || trackStartedAt == null) return;
    let timer: number | undefined;
    const look = () => {
      window.clearTimeout(timer);
      if (document.hidden) return sync().drop();
      const wait = step(wave, trackStartedAt);
      if (wait != null) timer = window.setTimeout(look, wait);
    };
    /** Until the next step; null when this song has no more to tell. */
    const step = (song: SongWave, startedAt: number): number | null => {
      const listener = sync();
      const el = audioRef.current;
      const now = Date.now();
      if (!el || el.paused || el.muted || el.volume === 0 || el.playbackRate !== 1 || el.readyState < HAVE_FUTURE_DATA) {
        listener.drop();
        return QUIET_MS;
      }
      if (!listener.listening) {
        const wait = listenIn(song, startedAt, listener.learnt.offset, now);
        if (wait !== 0) return wait;
      }
      const signal = readSignal();
      if (!signal) return QUIET_MS;
      const wait = listener.read(song, startedAt, signal.samples, signal.sampleRate, signal.endSec, signal.heardAt);
      if (wait == null) return READ_MS;
      const { offset } = listener.learnt;
      if (offset != null) {
        drawn().set(offset, now, !calm);
        onOffset(offset);
      }
      if (offset != null && wait === REST_MS) keep(el.currentSrc, offset);
      return wait;
    };
    wakeRef.current = look;
    document.addEventListener('visibilitychange', look);
    look();
    return () => {
      window.clearTimeout(timer);
      wakeRef.current = null;
      document.removeEventListener('visibilitychange', look);
      sync().drop();
    };
  }, [on, wave, trackStartedAt, audioRef, readSignal, calm, sync, drawn, onOffset]);

  return useCallback((now: number) => drawn().at(now), [drawn]);
}
