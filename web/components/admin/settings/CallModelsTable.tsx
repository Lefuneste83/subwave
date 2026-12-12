'use client';

// Fork: per-call models for one LLM leg (controller schemas/llm-call-models.ts).
// Under the leg's Model field, a "Context routing" switch: off (the default)
// sends every call on this leg to the leg's model and hides the table; on
// opens the table, where each kind of call the station makes can name its own
// model on the leg's provider (an empty row uses the leg's model). Turning it
// off keeps the table for later. Switch and table are leg fields, so the swap
// button moves both with their leg (controller settings/llm-swap.ts).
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
  /** This leg's "Context routing" switch; on opens the table. */
  on: boolean;
  onToggle: (on: boolean) => void;
}

export function CallModelsTable({ leg, legModel, models, value, onChange, on, onToggle }: CallModelsTableProps) {
  const set = Object.keys(value).filter(k => value[k]).length;
  const legName = leg === 'main' ? 'main model' : 'backup model';
  const setRow = (id: string, model: string) => {
    const next = { ...value };
    if (model.trim() && model.trim() !== legModel) next[id] = model.trim();
    else delete next[id];
    onChange(next);
  };

  return (
    <div className="grid gap-3">
      <label className="flex cursor-pointer items-start gap-2 text-[13px] leading-[1.5] text-ink">
        <input
          type="checkbox"
          checked={on}
          onChange={e => onToggle(e.target.checked)}
          className="mt-1 accent-[var(--accent)]"
        />
        <span className="min-w-0">
          <b>Context routing</b>
          {set > 0 && <Pill className={cn('ml-2', !on && 'opacity-50')}>{set}</Pill>}
          <span className="block text-[12px] text-muted">
            {on
              ? `Each kind of call below runs on the model you pick for it; an empty row uses the ${legName}.`
              : `Off: every call uses the ${legName}.${set > 0 ? ` Your ${set} per-call choice${set === 1 ? ' is' : 's are'} kept for when you turn it back on.` : ' Turn on to pick a model per kind of call.'}`}
          </span>
        </span>
      </label>

      {on && (
        <div className="grid gap-3 border-l border-[var(--separator-strong)] pl-4">
          <div className="field-hint">
            Models come from this leg&apos;s provider. Empty uses the {legName}
            {legModel ? <> (<code>{legModel}</code>)</> : null}. A tool-capable model suits <b>Track selection</b>;
            a stronger writer suits <b>DJ speech</b>.
            {leg === 'backup' && ' On failover a call runs on its backup row, or the backup model.'}
          </div>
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
                                className="min-w-0 flex-1"
                              />
                            ) : (
                              <Input
                                value={value[k.id] ?? ''}
                                onChange={e => setRow(k.id, e.target.value)}
                                placeholder={`${legName} (default)`}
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
          {set > 0 && (
            <div>
              <Btn onClick={() => onChange({})}>Clear this table</Btn>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
