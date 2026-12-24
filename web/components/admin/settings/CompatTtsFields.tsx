'use client';

// The request settings every OpenAI-compatible speech server takes, for the
// main one (TtsSection) and the fallback's own (TtsFallbackServerFields). Each
// is a plain value and onChange; a caller disables them with a <fieldset>.
import type { ChangeEvent } from 'react';
import { Trash2 } from 'lucide-react';
import { Input } from '../../ui/input';
import { Label } from '../../ui/label';
import { fieldAria } from '../../../lib/form';
import { Btn, Seg } from '../ui';
import type { CloudTtsCfg } from './shared';

// The speaking DJ's language as an ISO code in each request (`compatSendLanguage`). The controller owns the mapping and
// the mixed-language rule (deliveryHint in cloud-speech.ts).
export function CompatLanguageControl({ baseId, value, onChange }: {
  /** Names the control for its label and help text; one per page. */
  baseId: string;
  value: boolean;
  onChange: (v: string) => void;
}) {
  const aria = fieldAria(baseId, undefined, { hasDescription: true });
  return (
    <div className="field mt-4">
      <Label {...aria.labelledByProps}>Send each DJ’s language</Label>
      <Seg
        {...aria.groupProps}
        value={value ? 'on' : 'off'}
        options={[{ id: 'off', label: 'Off' }, { id: 'on', label: 'On' }]}
        onChange={onChange}
      />
      <p {...aria.descriptionProps} className="field-hint max-w-[620px]">
        Adds the DJ’s on-air language as an ISO code (<code>language: fr</code>) to each request,
        for multilingual servers such as Chatterbox. A line mixing languages sends none. Your own{' '}
        <code>language</code> request parameter wins.
      </p>
    </div>
  );
}

// Quick-add names for the servers operators actually run. These are hints, not
// a schema — a compatibility server accepts whatever its own implementation
// defines, which is exactly why the field is free-form (issue #1317).
const COMPAT_PARAM_SUGGESTIONS: { key: string; value: string; note: string }[] = [
  { key: 'temperature', value: '0.8', note: 'Chatterbox · variation' },
  { key: 'seed', value: '0', note: 'Chatterbox · repeatability' },
  { key: 'exaggeration', value: '0.5', note: 'Chatterbox · intensity' },
  { key: 'cfg_weight', value: '0.5', note: 'Chatterbox · pacing' },
];

const COMPAT_PARAM_MAX = 20;

export function CompatParamsControl({ rows, onChange: setRows }: {
  rows: CloudTtsCfg['compatParams'];
  onChange: (next: CloudTtsCfg['compatParams']) => void;
}) {
  const used = new Set(rows.map(r => r.key.trim()));
  return (
    <div className="field mt-4">
      <Label>Extra generation parameters</Label>
      <div className="field-hint mb-2 max-w-[620px]">
        Extra fields for every <code>/audio/speech</code> request, for knobs your server supports
        beyond the OpenAI API, such as Chatterbox’s <code>temperature</code> and <code>seed</code>.
        Values that look like JSON (<code>0.8</code>, <code>42</code>, <code>true</code>) are sent as
        JSON, the rest as text. <code>model</code>, <code>voice</code>, <code>input</code>{' '}
        and <code>speed</code> can’t be overridden.
      </div>
      <div className="flex flex-col gap-2">
        {rows.map((row, idx) => (
          <div
            key={idx}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[220px_220px_auto] sm:justify-start"
          >
            <Input
              aria-label="Parameter name"
              value={row.key}
              onChange={(e: ChangeEvent<HTMLInputElement>) =>
                setRows(rows.map((r, i) => i === idx ? { ...r, key: e.target.value } : r))}
              placeholder="name (e.g. temperature)"
              maxLength={60}
              className="min-w-0"
            />
            <Input
              aria-label="Parameter value"
              value={row.value}
              onChange={(e: ChangeEvent<HTMLInputElement>) =>
                setRows(rows.map((r, i) => i === idx ? { ...r, value: e.target.value } : r))}
              placeholder="value (e.g. 0.8)"
              maxLength={400}
              className="col-start-1 row-start-2 min-w-0 sm:col-start-2 sm:row-start-1"
            />
            <Btn
              sm
              title="Remove parameter"
              className="col-start-2 row-start-1 size-9 shrink-0 sm:col-start-3 sm:size-auto"
              onClick={() => setRows(rows.filter((_, i) => i !== idx))}
            >
              <Trash2 size={12} />
            </Btn>
          </div>
        ))}
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <Btn
          className="min-h-9 sm:min-h-0"
          disabled={rows.length >= COMPAT_PARAM_MAX}
          onClick={() => setRows([...rows, { key: '', value: '' }])}
        >
          Add parameter
        </Btn>
        {COMPAT_PARAM_SUGGESTIONS.filter(s => !used.has(s.key)).map(s => (
          <Btn
            key={s.key}
            sm
            title={s.note}
            className="min-h-9 sm:min-h-0"
            disabled={rows.length >= COMPAT_PARAM_MAX}
            onClick={() => setRows([...rows, { key: s.key, value: s.value }])}
          >
            + {s.key}
          </Btn>
        ))}
      </div>
    </div>
  );
}
