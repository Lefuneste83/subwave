'use client';

// The station fallback voice's own OpenAI-compatible server: its URL and key,
// always editable, and under them what is sent there. "Same as the main server"
// follows Cloud's settings, shown disabled; off, the same controls hold the
// fallback's own values, which are kept either way. Which server it is and
// what it gets are the controller's rules (schemas/tts-fallback.ts, mirrored).
import type { ChangeEvent } from 'react';
import type { AdminAuth } from '../../../lib/adminAuth';
import { fieldAria } from '../../../lib/form';
import {
  ttsFallbackFollowsMain, ttsFallbackKeyFor, ttsServerId, type TtsFallbackServer,
} from '../../../lib/schemas.generated';
import { useModelDiscovery } from '../../../hooks/useModelDiscovery';
import { useVoiceDiscovery } from '../../../hooks/useVoiceDiscovery';
import { Input } from '../../ui/input';
import { Label } from '../../ui/label';
import { ModelCombobox } from '../llm/ModelCombobox';
import { Btn, Seg } from '../ui';
import { CompatLanguageControl, CompatParamsControl } from './CompatTtsFields';
import { KeyTestResult, type CloudTtsCfg, type TtsFallbackForm } from './shared';

const ON_OFF = [{ id: 'off', label: 'Off' }, { id: 'on', label: 'On' }];

/** Turning "same as main" off starts from main's values, not a blank form, as
 *  long as this server has none of its own yet. */
export function ownValuesFrom(
  value: TtsFallbackForm, main: CloudTtsCfg & { sendSpeed: boolean },
): Partial<TtsFallbackForm> {
  if (value.model || value.compatParams.length || value.compatSendLanguage || value.sendSpeed) return {};
  return {
    voice: value.voice || main.voice,
    model: main.model,
    compatParams: main.compatParams.map(row => ({ ...row })),
    compatSendLanguage: main.compatSendLanguage,
    sendSpeed: main.sendSpeed,
  };
}

/** What the last check of the server says. Its voice list is the test: speech
 *  servers often have one and no model list. */
export function serverCheck(
  voices: { voices: readonly unknown[]; error: string | null },
  models: { models: readonly unknown[] },
): { ok: boolean; message: string; latencyMs: number } | null {
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
  if (voices.voices.length) return { ok: true, message: `Connected: ${count(voices.voices.length, 'voice')} found.`, latencyMs: 0 };
  if (models.models.length) {
    return { ok: true, message: `Connected: ${count(models.models.length, 'model')} found. It lists no voices, so type their names.`, latencyMs: 0 };
  }
  return voices.error
    ? { ok: false, message: `No voices or models from this server: ${voices.error}. Play sample below tries it for real.`, latencyMs: 0 }
    : null;
}

interface TtsFallbackServerFieldsProps {
  value: TtsFallbackForm;
  onChange: (patch: Partial<TtsFallbackForm>) => void;
  /** The main server as the form has it, plus its saved speed handling. */
  main: CloudTtsCfg & { sendSpeed: boolean };
  /** The resolved second server, or null while the URL is blank or main's. */
  server: TtsFallbackServer | null;
  /** The saved block; its key is only ever the 'set' sentinel. */
  saved?: Partial<TtsFallbackForm> & { apiKey?: string };
  keyInput: string;
  onKeyInput: (v: string) => void;
  adminFetch: AdminAuth['adminFetch'];
}

export function TtsFallbackServerFields({
  value, onChange, main, server, saved, keyInput, onKeyInput, adminFetch,
}: TtsFallbackServerFieldsProps) {
  const urlAria = fieldAria('tts-fallback-url', undefined, { hasDescription: true });
  const keyAria = fieldAria('tts-fallback-key', undefined, { hasDescription: true });
  const modelAria = fieldAria('tts-fallback-model', undefined, { hasDescription: true });
  const speedAria = fieldAria('tts-fallback-speed', undefined, { hasDescription: true });
  const voiceAria = fieldAria('tts-fallback-dj-voice', undefined, { hasDescription: true });
  const mainIsCompat = main.provider === 'openai-compatible';
  const follows = ttsFallbackFollowsMain(value, main);
  const keyOnFile = ttsFallbackKeyFor(saved, value.baseUrl) === 'set';
  const keyWillGo = saved?.apiKey === 'set' && !keyOnFile && !keyInput.trim();
  // What the disabled controls show is what is sent: main's values.
  const shown = follows ? { ...main, keepDjVoice: true } : value;

  const discovery = useModelDiscovery({
    provider: 'openai-compatible',
    scope: 'tts-fallback',
    baseUrl: server?.baseUrl ?? '',
    enabled: !!server,
    adminFetch,
  });
  // The same read the voice picker below makes, so it is asked once.
  const voices = useVoiceDiscovery({
    provider: 'openai-compatible',
    slot: 'fallback',
    baseUrl: server?.baseUrl ?? '',
    enabled: !!server,
    adminFetch,
  });
  const checking = voices.loading || discovery.loading || voices.stale;
  const check = server && !checking ? serverCheck(voices, discovery) : null;

  return (
    <div className="grid min-w-0 grid-cols-1 gap-4">
      <div className="field">
        <Label {...urlAria.labelProps}>Fallback server URL</Label>
        <div className="flex flex-wrap items-stretch gap-2 sm:flex-nowrap">
          <Input
            {...urlAria.controlProps}
            value={value.baseUrl}
            maxLength={200}
            inputMode="url"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="http://192.168.1.102:5000/v1"
            onChange={(e: ChangeEvent<HTMLInputElement>) => onChange({ baseUrl: e.target.value })}
          />
          <Btn
            onClick={() => { voices.refresh(); discovery.refresh(); }}
            disabled={!server || checking}
          >
            {server && checking ? 'Testing…' : 'Test connection'}
          </Btn>
        </div>
        <p {...urlAria.descriptionProps} className="field-hint">
          A second OpenAI-compatible speech server, tried when the main one fails. Include{' '}
          <code>/v1</code>, and use an address the controller container can reach.
        </p>
        <div role="status">
          {check && <KeyTestResult result={check} />}
          {check && keyInput.trim() && (
            <p className="field-hint">Tested without the key you just typed. Save it, then test again.</p>
          )}
        </div>
        {!server && (
          <div role="alert" className="mt-2 border border-[var(--danger)] px-3 py-2.5 text-[11px] leading-[1.6] text-[var(--danger)]">
            {ttsServerId(value.baseUrl)
              ? <><strong>This is the main server’s own URL.</strong> A fallback there is </>
              : <><strong>No second server set.</strong> This fallback uses the main server’s URL, so it is </>}
            skipped for every DJ already on that server. Enter another server’s URL to keep their voices.
          </div>
        )}
      </div>

      <div className="field">
        <Label {...keyAria.labelProps}>Fallback server API key</Label>
        <Input
          {...keyAria.controlProps}
          type="password"
          autoComplete="off"
          value={keyInput}
          placeholder={keyOnFile ? '•••••• (on file)' : 'Optional'}
          onChange={(e: ChangeEvent<HTMLInputElement>) => onKeyInput(e.target.value)}
        />
        <p {...keyAria.descriptionProps} className="field-hint">
          {keyWillGo
            ? 'The key on file belongs to the previous server and is removed on save. Enter this server’s key if it needs one.'
            : 'Only if this server needs one. The main server’s key is never sent here. Blank keeps the key on file.'}
        </p>
      </div>

      {server && (
        <div className="grid min-w-0 grid-cols-1 gap-3">
          <label className="flex cursor-pointer items-start gap-2 text-[13px] leading-[1.5] text-ink">
            <input
              type="checkbox"
              checked={follows}
              disabled={!mainIsCompat}
              onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.target.checked
                ? { sameAsMain: true }
                : { sameAsMain: false, ...ownValuesFrom(value, main) })}
              className="mt-1 accent-[var(--accent)]"
            />
            <span className="min-w-0">
              <b>Same as the main server</b>
              <span className="block text-[12px] text-muted">
                {!mainIsCompat
                  ? 'The main cloud provider isn’t an OpenAI-compatible server, so this one uses its own settings below.'
                  : follows
                    ? 'Model, parameters, language, speed and voices follow the main server. Turn off to set them here.'
                    : 'Off: this server gets the settings below. They are kept if you turn this back on.'}
              </span>
            </span>
          </label>

          <fieldset
            disabled={follows}
            aria-label="Fallback server settings"
            className="min-w-0 border-l border-[var(--separator-strong)] pl-4"
          >
            <div className="field">
              <Label {...modelAria.labelProps} {...modelAria.labelledByProps}>Model</Label>
              <div className="flex flex-wrap items-stretch gap-2 sm:flex-nowrap">
                {!follows && discovery.models.length > 0 ? (
                  <div role="group" {...modelAria.groupProps} className="min-w-0 flex-1">
                    <ModelCombobox
                      models={discovery.models}
                      value={shown.model}
                      onChange={model => onChange({ model })}
                      placeholder="Select a model"
                      allowCustom
                    />
                  </div>
                ) : (
                  <Input
                    {...modelAria.controlProps}
                    value={shown.model}
                    maxLength={256}
                    placeholder="chatterbox"
                    onChange={(e: ChangeEvent<HTMLInputElement>) => onChange({ model: e.target.value })}
                  />
                )}
                <Btn onClick={discovery.refresh} disabled={follows || discovery.loading} title="Refresh model list">↻</Btn>
              </div>
              <p {...modelAria.descriptionProps} className="field-hint">
                {discovery.loading
                  ? 'Checking the server for its models…'
                  : !follows && discovery.models.length > 0
                    ? `${discovery.models.length} model${discovery.models.length === 1 ? '' : 's'} found. Pick one from the list.`
                    : !follows && discovery.error
                      ? `This server gave no model list (${discovery.error}). Type the model id.`
                      : 'Model id exactly as this server reports it at /v1/models, required.'}
              </p>
              {!server.model && (
                <div role="alert" className="mt-2 text-[11px] leading-[1.6] text-[var(--danger)]">
                  This fallback won’t play without a model; it is skipped.
                </div>
              )}
            </div>
            <div className="field mt-4">
              <Label {...voiceAria.labelledByProps}>Keep each DJ’s own voice</Label>
              <Seg
                {...voiceAria.groupProps}
                value={shown.keepDjVoice ? 'on' : 'off'}
                options={ON_OFF}
                onChange={v => onChange({ keepDjVoice: v === 'on' })}
              />
              <p {...voiceAria.descriptionProps} className="field-hint">
                Sends the DJ’s own voice name, so this server needs the same voices. The voice below is for
                jingles and for DJs whose voice isn’t on an OpenAI-compatible server. Off, everyone gets it.
              </p>
            </div>
            <div className="field mt-4">
              <Label {...speedAria.labelledByProps}>Server handles speech speed</Label>
              <Seg
                {...speedAria.groupProps}
                value={shown.sendSpeed ? 'on' : 'off'}
                options={ON_OFF}
                onChange={v => onChange({ sendSpeed: v === 'on' })}
              />
              <p {...speedAria.descriptionProps} className="field-hint">
                On sends <code>speed</code> in each request. Off, the station adjusts the speed itself, which
                is safer: some servers distort when asked.
              </p>
            </div>
            <CompatLanguageControl
              baseId="tts-fallback-language"
              value={shown.compatSendLanguage}
              onChange={v => onChange({ compatSendLanguage: v === 'on' })}
            />
            <CompatParamsControl
              rows={shown.compatParams}
              onChange={compatParams => onChange({ compatParams })}
            />
          </fieldset>
        </div>
      )}
    </div>
  );
}
