'use client';

// The waveform of the song this listener hears (songWave.ts), asked for once a
// song. `none` is a final answer: the station has no levels for it.

import { useEffect, useState } from 'react';
import { useStationClient } from '@/lib/stationClient';
import { WAVE_POINTS, askAgainMs, songWave, type SongWave } from './songWave';

export type SongWaveState = { status: 'asking' | 'none'; wave: null } | { status: 'wave'; wave: SongWave };

const ASKING: SongWaveState = { status: 'asking', wave: null };
const NONE: SongWaveState = { status: 'none', wave: null };

/** `on`: only a listener who is tuned in sees a waveform, so only they ask. */
export function useSongWave(songId: string | null, on: boolean): SongWaveState {
  const client = useStationClient();
  const [answer, setAnswer] = useState<{ id: string; state: SongWaveState } | null>(null);

  useEffect(() => {
    if (!songId || !on) return;
    let live = true;
    let timer: number | undefined;
    const ask = async (attempt: number) => {
      const peaks = await client.currentPeaks(songId, WAVE_POINTS, 'fine');
      if (!live) return;
      const wait = askAgainMs(peaks, attempt);
      if (wait != null) timer = window.setTimeout(() => void ask(attempt + 1), wait);
      // No answer says nothing about the song: what is drawn stays drawn.
      if (peaks === null) return;
      const wave = peaks === 'gone' || peaks.id !== songId ? null : songWave(peaks);
      setAnswer({ id: songId, state: wave ? { status: 'wave', wave } : NONE });
    };
    void ask(0);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [client, songId, on]);

  if (!songId) return NONE;
  return answer?.id === songId ? answer.state : ASKING;
}
