'use client';

// The sound quality key: it names the stream that is playing, and opens the
// choice between the standard one and FLAC. Drawn only where that choice can be
// kept (lib/streamMount.ts losslessOffered). It sits in the header, and on a
// phone, where a long station name needs that room, beside the heart.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { cn } from '@/lib/cn';
import { onRadioGroupKeyDown } from '@/lib/radioKeys';
import type { SoundQuality as Choice, StreamMount } from '@/lib/streamMount';
import type { PlayerQuality } from '@/hooks/usePlayer';
import { usePopoverDismiss } from '@/components/skins/LyricsSettings';

const MOUNT_NAME: Record<StreamMount, string> = { mp3: 'MP3', opus: 'Opus', flac: 'FLAC' };

/** What the choice does not say by itself: that it isn't what plays, and why. */
function qualityNote({ choice, mount, losslessFailed }: PlayerQuality): string | null {
  if (choice !== 'lossless' || mount === 'flac') return null;
  return losslessFailed
    ? 'Lossless didn\u2019t play here, so this is MP3 until you reload the page.'
    : 'Lossless starts the next time you tune in.';
}

export interface SoundQualityProps {
  quality: PlayerQuality;
  onPick: (choice: Choice) => void;
  /** Beside the heart, with that row's look. Without it, the header's text key. */
  stageKey?: string;
}

export default function SoundQuality({ quality, onPick, stageKey }: SoundQualityProps) {
  const id = useId();
  const { choice, mount } = quality;
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const chosenRef = useRef<HTMLButtonElement>(null);
  usePopoverDismiss(open, close, popoverRef, buttonRef);
  useEffect(() => { if (open) chosenRef.current?.focus(); }, [open]);

  const options: Array<{ value: Choice; label: string }> = [
    // Standard is Opus where the browser and the station both have it.
    { value: 'standard', label: `Standard (${mount === 'opus' ? 'Opus' : 'MP3'})` },
    { value: 'lossless', label: 'Lossless (FLAC)' },
  ];
  const note = qualityNote(quality);

  return (
    // On the stage the panel hangs from the whole track block, as the lyrics
    // settings do, because the key is too far right for it on a phone.
    <div className={stageKey ? 'sm:hidden' : 'relative mr-4 hidden items-center sm:flex'}>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Sound quality, playing ${MOUNT_NAME[mount]}`}
        title="Sound quality"
        className={cn(
          'font-mono text-[11px] leading-4 font-bold tracking-[0.08em] uppercase',
          stageKey ?? 'v3-focus relative cursor-pointer border-0 bg-transparent p-0 transition-colors before:absolute before:-inset-x-2 before:-inset-y-2.5 before:content-[""]',
          mount === 'flac' ? 'text-vermilion' : open ? 'text-ink' : 'text-muted hover:text-ink',
        )}
      >
        {MOUNT_NAME[mount]}
      </button>
      {open && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="Sound quality"
          className={cn(
            'absolute top-full z-10 border border-line bg-bg p-3 text-left tracking-normal normal-case shadow-lg',
            // Short of the DotRail (80px on a phone), which draws above it.
            stageKey ? 'left-0 mt-3 w-[min(340px,calc(100vw-6rem))]' : '-right-9 mt-6 w-[280px]',
          )}
        >
          <span id={`${id}-name`} className="block text-[9px] tracking-[0.28em] text-muted uppercase">Sound quality</span>
          <div role="radiogroup" aria-labelledby={`${id}-name`} aria-describedby={`${id}-cost`} onKeyDown={onRadioGroupKeyDown} className="mt-2 grid gap-1.5">
            {options.map(({ value, label }) => {
              const picked = value === choice;
              return (
                <button
                  key={value}
                  ref={picked ? chosenRef : undefined}
                  type="button"
                  role="radio"
                  aria-checked={picked}
                  tabIndex={picked ? 0 : -1}
                  onClick={() => onPick(value)}
                  className={cn(
                    'v3-focus flex min-h-10 cursor-pointer items-center gap-2.5 border px-3 py-2 text-left text-[13px] text-ink transition-colors',
                    picked ? 'border-vermilion bg-[var(--accent-soft)]' : 'border-separator-strong bg-transparent hover:border-ink',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn('size-2 shrink-0 rounded-full', picked ? 'bg-vermilion' : 'ring-1 ring-muted')}
                  />
                  {label}
                </button>
              );
            })}
          </div>
          <p id={`${id}-cost`} className="m-0 mt-2 text-[11px] leading-snug text-muted">
            Lossless uses about 400 MB an hour, several times the standard stream.
          </p>
          <p role="status" className={cn('m-0 text-[11px] leading-snug text-ink', note && 'mt-1.5')}>{note}</p>
        </div>
      )}
    </div>
  );
}
