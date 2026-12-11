'use client';

// Library → History's "Show file paths" switch (operator, 11 Dec): off by
// default, remembered in this browser. Read after mount only, since
// localStorage does not exist on the server render; a browser that refuses
// storage simply forgets the choice.

import { useEffect, useState } from 'react';

export const HISTORY_PATHS_KEY = 'subwave.library.historyPaths';

type Store = Pick<Storage, 'getItem' | 'setItem'> | null | undefined;

const browserStore = (): Store => {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
};

export function readShowPaths(store: Store = browserStore()): boolean {
  try { return store?.getItem(HISTORY_PATHS_KEY) === '1'; } catch { return false; }
}

export function writeShowPaths(on: boolean, store: Store = browserStore()): void {
  try { store?.setItem(HISTORY_PATHS_KEY, on ? '1' : '0'); } catch { /* storage refused: not remembered */ }
}

// One row's path line, under its title: the full path, wrapped anywhere, or
// why the row has none.
export function HistoryPathLine({ filePath, trackId }: { filePath?: string | null; trackId: string | null }) {
  return (
    <div className="font-mono text-[10.5px] break-all text-muted" data-history-path="" title={filePath ?? undefined}>
      {filePath || (trackId ? 'no path in the library (track gone or never walked)' : 'no track id recorded for this play')}
    </div>
  );
}

export function useShowPaths(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(false);
  useEffect(() => { setOn(readShowPaths()); }, []);
  return [on, (next: boolean) => { setOn(next); writeShowPaths(next); }];
}
