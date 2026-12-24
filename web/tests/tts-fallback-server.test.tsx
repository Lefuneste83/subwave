// The fallback voice's own OpenAI-compatible server on Settings → Voice: what
// the form holds and saves, which controls are disabled while it follows the
// main server, and the warning when it is no second server at all.

import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TtsSection } from '../components/admin/settings/TtsSection';
import { settingsForm, ttsFallbackForm } from '../components/admin/settings/form-state';
import { ttsFallbackSaveBlock } from '../components/admin/settings/cloudSavePayload';
import { fallbackServerDependency } from '../components/admin/tts/previewApi';
import { ownValuesFrom, serverCheck } from '../components/admin/settings/TtsFallbackServerFields';
import type { FormState } from '../components/admin/settings/shared';

const MAIN = {
  enabled: true, provider: 'openai-compatible', baseUrl: 'http://main:5000/v1', model: 'main-model', voice: 'main-voice',
  compatParams: [{ key: 'temperature', value: '0.8' }], compatSendLanguage: true,
};
const FALLBACK = {
  enabled: true, engine: 'cloud', cloudProvider: 'openai-compatible', voice: 'own-voice',
  baseUrl: 'http://second:5000/v1', apiKey: 'set', sameAsMain: true, model: 'own-model',
  compatParams: [{ key: 'seed', value: '7' }],
};

// The other fields a saved station has, so an untouched form reads as saved.
const SAVED = { kokoro: { voice: 'bf_isabella' }, pocketTts: { voice: 'alba' }, gemini: { voice: 'Puck' } };

function render(
  fallback: Record<string, unknown> = {},
  { cloud = {}, edit = f => f }: { cloud?: Record<string, unknown>; edit?: (f: FormState) => FormState } = {},
): string {
  const client = new QueryClient();
  try {
    const values = { tts: { ...SAVED, defaultEngine: 'cloud', cloud: { ...MAIN, ...cloud }, fallback: { ...FALLBACK, ...fallback } } };
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <TtsSection
          data={{ values, tts: { engines: ['piper', 'cloud'], available: { cloud: true } } }}
          form={edit(settingsForm(values))}
          setForm={() => {}}
          busy={false}
          saveSettings={async () => true}
          adminFetch={async () => { throw new Error('rendering must not fetch'); }}
          refresh={async () => {}}
          fieldErrors={{}}
        />
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}

const input = (html: string, id: string) => new RegExp(`<input[^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? '';
const zone = (html: string) => /<fieldset[^>]*aria-label="Fallback server settings"[^>]*>[\s\S]*?<\/fieldset>/.exec(html)?.[0] ?? '';
const flag = (html: string) => /<input type="checkbox"[^>]*>(?=<span[^>]*><b>Same as the main server)/.exec(html)?.[0] ?? '';
const edited = (patch: Partial<FormState['tts']['fallback']>) => (f: FormState): FormState =>
  ({ ...f, tts: { ...f.tts, fallback: { ...f.tts.fallback, ...patch } } });

test('the form reads an older station as it always did, and never holds the key', () => {
  assert.deepEqual(ttsFallbackForm(undefined), {
    enabled: false, engine: 'piper', voice: '', cloudProvider: 'openai',
    baseUrl: '', sameAsMain: true, model: '', compatParams: [], compatSendLanguage: false, sendSpeed: false, keepDjVoice: true,
  });
  assert.equal('apiKey' in settingsForm({ tts: { fallback: FALLBACK } }).tts.fallback, false);
});

test('the save block carries every field, trimmed, and a key only when typed', () => {
  const block = ttsFallbackSaveBlock({
    ...ttsFallbackForm(FALLBACK), baseUrl: ' http://second:5000/v1// ', model: ' m ',
    compatParams: [{ key: ' seed ', value: ' 7 ' }, { key: '', value: '' }],
  });
  assert.deepEqual(block, {
    enabled: true, engine: 'cloud', voice: 'own-voice', cloudProvider: 'openai-compatible',
    baseUrl: 'http://second:5000/v1', sameAsMain: true, model: 'm', compatParams: [{ key: 'seed', value: '7' }],
    compatSendLanguage: false, sendSpeed: false, keepDjVoice: true,
  });
  assert.equal(ttsFallbackSaveBlock(ttsFallbackForm(FALLBACK), ' k ').apiKey, 'k');
});

test('same as main: main’s values, disabled; the URL and key stay editable', () => {
  const html = render();
  assert.match(flag(html), /checked=""/);
  assert.doesNotMatch(flag(html), / disabled=/);
  assert.match(zone(html), /^<fieldset disabled=""/);
  assert.match(input(html, 'tts-fallback-model'), /value="main-model"/);
  assert.match(zone(html), /value="temperature"/);
  assert.doesNotMatch(zone(html), /value="seed"/);
  assert.match(html, /<input[^>]*aria-label="Cloud voice"[^>]*disabled=""[^>]*value="main-voice"|<input[^>]*disabled=""[^>]*aria-label="Cloud voice"[^>]*value="main-voice"/);
  for (const id of ['tts-fallback-url', 'tts-fallback-key']) {
    assert.ok(input(html, id));
    assert.doesNotMatch(input(html, id), / disabled=/);
    assert.match(html, new RegExp(`<label[^>]*for="${id}"`));
  }
  assert.match(input(html, 'tts-fallback-key'), /on file/);
  assert.doesNotMatch(html, /No second server set|main server’s own URL/);
});

test('off: its own values, editable', () => {
  const html = render({ sameAsMain: false });
  assert.doesNotMatch(flag(html), /checked/);
  assert.match(zone(html), /^<fieldset(?![^>]*disabled)/);
  assert.match(input(html, 'tts-fallback-model'), /value="own-model"/);
  assert.match(zone(html), /value="seed"/);
  assert.match(html, /<input[^>]*aria-label="Cloud voice"[^>]*value="own-voice"/);
  assert.match(render({ sameAsMain: false, model: '' }), /won’t play without a model/);
});

test('a main provider of another kind leaves nothing to follow', () => {
  const html = render({}, { cloud: { provider: 'elevenlabs' } });
  assert.match(flag(html), /disabled=""/);
  assert.doesNotMatch(flag(html), /checked/);
  assert.match(input(html, 'tts-fallback-model'), /value="own-model"/);
});

test('a blank or same URL warns, and has no second-server settings', () => {
  assert.match(render({ baseUrl: '' }), /role="alert"[^>]*><strong>No second server set\./);
  assert.equal(zone(render({ baseUrl: '' })), '');
  assert.match(render({ baseUrl: 'http://MAIN:5000/v1/' }), /role="alert"[^>]*><strong>This is the main server’s own URL\./);
  // Only an OpenAI-compatible fallback has the fields at all.
  assert.equal(input(render({ engine: 'piper', voice: '' }), 'tts-fallback-url'), '');
  assert.equal(input(render({ cloudProvider: 'openai', voice: 'alloy' }), 'tts-fallback-url'), '');
});

test('moving the URL says the key on file goes', () => {
  const html = render({}, { edit: edited({ baseUrl: 'http://third:5000/v1' }) });
  assert.match(input(html, 'tts-fallback-key'), /placeholder="Optional"/);
  assert.match(html, /belongs to the previous server and is removed on save/);
});

test('an edited fallback marks the page unsaved', () => {
  assert.match(render(), /This is the saved, running config\./);
  assert.match(render({}, { edit: edited({ baseUrl: 'http://third:5000/v1' }) }), /aren’t live until you Save/);
  assert.match(render({}, { edit: edited({ voice: 'x' }) }), /aren’t live until you Save/);
  // A blank row is not an edit.
  assert.match(render({}, { edit: edited({ compatParams: [...FALLBACK.compatParams, { key: '', value: '' }] }) }), /This is the saved, running config\./);
});

test('a sample is keyed by the server’s content, not its object', () => {
  const server = { baseUrl: 'http://b/v1', model: 'm', compatParams: [], compatSendLanguage: false, sendSpeed: false };
  assert.equal(fallbackServerDependency(server), fallbackServerDependency({ ...server }));
  assert.notEqual(fallbackServerDependency(server), fallbackServerDependency({ ...server, apiKey: 'k' }));
  assert.notEqual(fallbackServerDependency(server), fallbackServerDependency(undefined));
});

test('turning the flag off starts from main’s values, and never over values of its own', () => {
  const main = { ...settingsForm({ tts: { cloud: MAIN } }).tts.cloud, sendSpeed: true };
  const blank = ttsFallbackForm({ ...FALLBACK, voice: '', model: '', compatParams: [] });
  const seeded = ownValuesFrom(blank, main);
  assert.deepEqual(seeded, {
    voice: 'main-voice', model: 'main-model', compatParams: MAIN.compatParams, compatSendLanguage: true, sendSpeed: true,
  });
  assert.notEqual(seeded.compatParams![0], main.compatParams[0], 'a copy: editing one leaves the other');
  assert.equal(ownValuesFrom({ ...blank, voice: 'own-voice' }, main).voice, 'own-voice');
  assert.deepEqual(ownValuesFrom(ttsFallbackForm(FALLBACK), main), {});
});

test('the server has a test button and a model refresh, each off when it has nothing to ask', () => {
  const button = (html: string, label: RegExp) => new RegExp(`<button[^>]*>(?:${label.source})</button>`).exec(html)?.[0] ?? '';
  const TEST = /Test connection|Testing…/;
  assert.ok(button(render(), TEST));
  assert.match(button(render({ baseUrl: '' }), TEST), /disabled=""[^>]*>Test connection/);
  assert.match(/<button[^>]*title="Refresh model list"[^>]*>/.exec(zone(render({ sameAsMain: false })))?.[0] ?? '', /<button/);
  assert.match(/<button[^>]*title="Refresh model list"[^>]*>/.exec(zone(render()))?.[0] ?? '', /disabled=""/);
});

test('the check passes on a voice list alone, and says why a server gave nothing', () => {
  const none = { models: [] };
  assert.equal(serverCheck({ voices: [], error: null }, none), null);
  assert.deepEqual(serverCheck({ voices: [1, 2], error: null }, none), { ok: true, message: 'Connected: 2 voices found.', latencyMs: 0 });
  assert.match(serverCheck({ voices: [], error: 'HTTP 404' }, { models: [1] })?.message ?? '', /^Connected: 1 model found\. It lists no voices/);
  const failed = serverCheck({ voices: [], error: 'Timed out' }, none);
  assert.equal(failed?.ok, false);
  assert.match(failed?.message ?? '', /Timed out/);
});
