'use client';

// Fork: per-call models for one LLM leg (controller schemas/llm-call-models.ts).
// Collapsed under the leg's Model field by default. Each kind of call the
// station makes can name its own model on the leg's provider; an empty row
// uses the leg's model. The main leg's table also carries the station-wide
// "Disable context routing" switch, which sends every call to its leg's own
// model and keeps both tables for later. The swap button moves each table
// with its leg (controller settings/llm-swap.ts LLM_LEG_FIELDS).
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { LLM_CALL_GROUPS, LLM_CALL_KINDS } from '@/lib/schemas.generated';
import { cn } from '../../../lib/cn';
import { ModelCombobox } from '../llm/ModelCombobox';
import { Input } from '../../ui/input';
import { Btn, Pill } from '../ui';

interface CallModelsTableProps {
  /** 'main' or 'backup': the leg this table routes. */
  leg: 'main' | 'backup';
  /** The leg's own model, what an empty row uses. */
  legModel: string;
  /** The leg provider's discovered models; empty = type an id. */
  models: string[];
  value: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  /** "Disable context routing" (station-wide; shown on the main leg). */
  off: boolean;
  onOffChange?: (off: boolean) => void;
}

export function CallModelsTable({ leg, legModel, models, value, onChange, off, onOffChange }: CallModelsTableProps) {
  const [open, setOpen] = useState(false);
  const set = Object.keys(value).filter(k => value[k]).length;
  const setRow = (id: string, model: string) => {
    const next = { ...value };
    if (model.trim() && model.trim() !== legModel) next[id] = model.trim();
    else delete next[id];
    onChange(next);
  };
  const legName = leg === 'main' ? 'main model' : 'backup model';

  return (
    <div className="grid gap-2">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center gap-2 text-left font-[inherit] text-[12px] text-muted hover:text-ink"
      >
        <ChevronRight className={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')} strokeWidth={2.5} aria-hidden />
        <span className="font-bold tracking-[0.15em] uppercase">Per-call models</span>
        <span className="hidden sm:inline">
          {off ? 'routing disabled: every call uses its leg\'s model' : `a different ${leg === 'main' ? 'main' : 'backup'} model for each kind of call`}
        </span>
        {set > 0 && <Pill className={cn('ml-auto shrink-0', off && 'opacity-50')}>{set}</Pill>}
      </button>

      {open && (
        <div className="grid gap-3 border-l border-[var(--separator-strong)] pl-4">
          {onOffChange && (
            <label className="flex cursor-pointer items-start gap-2 text-[13px] leading-[1.5] text-ink">
              <input
                type="checkbox"
                checked={off}
                onChange={e => onOffChange(e.target.checked)}
                className="mt-1 accent-[var(--accent)]"
              />
              <span>
                <b>Disable context routing</b>
                <span className="block text-[12px] text-muted">
                  Every call uses the main model (and the backup model on failover). Both tables are kept for when you turn it back on.
                </span>
              </span>
            </label>
          )}
          <div className="field-hint">
            Each row picks the model one kind of call runs on, from this leg&apos;s provider. Empty uses the {legName}
            {legModel ? <> (<code>{legModel}</code>)</> : null}. A tool-capable model suits <b>Track selection</b>;
            a stronger writer suits <b>DJ speech</b>.
            {leg === 'backup' && ' On failover a call runs on its backup row, or the backup model.'}
          </div>
          <div className={cn('grid gap-4', off && 'pointer-events-none opacity-50')} aria-disabled={off}>
            {LLM_CALL_GROUPS.map(group => {
              const kinds = LLM_CALL_KINDS.filter(k => k.group === group.id);
              if (kinds.length === 0) return null;
              return (
                <div key={group.id} className="grid gap-1">
                  <div className="text-[13px]">
                    <b>{group.label}</b> <span className="text-[12px] text-muted">· {group.hint}</span>
                  </div>
                  <table className="w-full border-collapse text-[12px]">
                    <tbody>
                      {kinds.map(k => (
                        <tr key={k.id} className="border-t border-[var(--separator)] align-top">
                          <td className="w-[55%] py-1.5 pr-3">
                            <div className="font-semibold text-ink">{k.label}</div>
                            <div className="text-muted">{k.description}</div>
                            <code className="text-[10px] text-muted">{[k.id, ...(k.aliases ?? [])].join(' · ')}</code>
                          </td>
                          <td className="py-1.5">
                            <div className="flex items-center gap-1">
                              {models.length > 0 ? (
                                <ModelCombobox
                                  allowCustom
                                  models={models}
                                  value={value[k.id] ?? ''}
                                  onChange={v => setRow(k.id, v)}
                                  placeholder={`${legName} (default)`}
                                  disabled={off}
                                  className="min-w-0 flex-1"
                                />
                              ) : (
                                <Input
                                  value={value[k.id] ?? ''}
                                  onChange={e => setRow(k.id, e.target.value)}
                                  placeholder={`${legName} (default)`}
                                  disabled={off}
                                  className="min-w-0 flex-1"
                                />
                              )}
                              {value[k.id] && (
                                <Btn onClick={() => setRow(k.id, '')} title={`Use the ${legName}`} aria-label={`Reset ${k.label} to the ${legName}`}>×</Btn>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            })}
          </div>
          {set > 0 && !off && (
            <div>
              <Btn onClick={() => onChange({})}>Clear this table</Btn>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
