// Reading, saving and previewing the station fallback's own server fields
// (settings.tts.fallback.baseUrl and its neighbours). What they MEAN is
// schemas/tts-fallback.ts; this file only checks values and guards the key.

import { MODEL_ID_MAX } from '../schemas/llm-call-models.js';
import { stripSecretControlChars } from '../schemas/settings.js';
import {
  ttsFallbackKeyFor,
  ttsServerOrigin,
  type TtsFallbackServer,
  type TtsFallbackServerSettings,
} from '../schemas/tts-fallback.js';
import { validateCompatParams, type CompatParam } from './compat-params.js';

const PARAMS_LABEL = 'tts.fallback.compatParams';

/** An OpenAI-compatible TTS base URL as it is stored: '' or http(s), no
 *  trailing slash. Shared by the main server and the fallback's. */
export function validateTtsBaseUrl(raw: unknown, label: string): string {
  const v = String(raw).trim();
  if (v.length > 200) throw new Error(`${label} must be 0-200 chars`);
  if (v && !/^https?:\/\//i.test(v)) {
    throw new Error(`${label} must start with http:// or https://`);
  }
  return v.replace(/\/+$/, '');
}

// Blank is allowed, unlike tts.cloud.model: the field is unused while the
// fallback follows the main server, and a server with no model is skipped.
function validateModel(raw: unknown): string {
  const v = String(raw ?? '').trim();
  if (v.length > MODEL_ID_MAX || /[\r\n]/.test(v)) {
    throw new Error(`tts.fallback.model must be 0-${MODEL_ID_MAX} chars with no line breaks`);
  }
  return v;
}

function orElse<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** Load path: never throws, a bad value reads as unset. */
export function normalizeTtsFallbackServer(r: Record<string, unknown>): TtsFallbackServerSettings {
  return {
    baseUrl: typeof r.baseUrl === 'string'
      ? orElse(() => validateTtsBaseUrl(r.baseUrl, 'tts.fallback.baseUrl'), '')
      : '',
    apiKey: typeof r.apiKey === 'string' ? r.apiKey : '',
    sameAsMain: r.sameAsMain !== false,
    model: typeof r.model === 'string' ? orElse(() => validateModel(r.model), '') : '',
    compatParams: orElse<CompatParam[]>(() => validateCompatParams(r.compatParams, PARAMS_LABEL), []),
    compatSendLanguage: r.compatSendLanguage === true,
    sendSpeed: r.sendSpeed === true,
    keepDjVoice: r.keepDjVoice !== false,
  };
}

/** Save path: strict, and a field the patch leaves out keeps its saved value. */
export function applyTtsFallbackServerPatch(
  saved: TtsFallbackServerSettings,
  patch: Record<string, unknown>,
): TtsFallbackServerSettings {
  const bool = (key: 'sameAsMain' | 'compatSendLanguage' | 'sendSpeed' | 'keepDjVoice'): boolean => {
    const v = patch[key];
    if (v === undefined) return saved[key];
    if (typeof v !== 'boolean') throw new Error(`tts.fallback.${key} must be a boolean`);
    return v;
  };
  const baseUrl = patch.baseUrl !== undefined
    ? validateTtsBaseUrl(patch.baseUrl, 'tts.fallback.baseUrl')
    : saved.baseUrl;
  // 'set' is getRedacted()'s sentinel for "the key on file". A key belongs to
  // the server it was typed for, so a URL on another origin (blank included,
  // or A → blank → B would carry it over) drops it unless a new one comes along.
  const typedKey = patch.apiKey !== undefined && patch.apiKey !== 'set';
  const apiKey = typedKey
    ? stripSecretControlChars(String(patch.apiKey))
    : ttsServerOrigin(baseUrl) === ttsServerOrigin(saved.baseUrl) ? saved.apiKey : '';
  return {
    baseUrl,
    apiKey,
    sameAsMain: bool('sameAsMain'),
    model: patch.model !== undefined ? validateModel(patch.model) : saved.model,
    compatParams: patch.compatParams !== undefined
      ? validateCompatParams(patch.compatParams, PARAMS_LABEL)
      : saved.compatParams,
    compatSendLanguage: bool('compatSendLanguage'),
    sendSpeed: bool('sendSpeed'),
    keepDjVoice: bool('keepDjVoice'),
  };
}

/** An UNSAVED fallback server to audition, already resolved by the form. The
 *  key is the one typed beside the URL, else the saved fallback key when the
 *  URL is still on its origin; never the main server's. Throws like a save. */
export function previewTtsFallbackServer(
  raw: unknown,
  saved: Partial<TtsFallbackServerSettings> | null | undefined,
): TtsFallbackServer {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const baseUrl = validateTtsBaseUrl(r.baseUrl ?? '', 'tts.fallback.baseUrl');
  if (!baseUrl) throw new Error('tts.fallback.baseUrl is required to preview the fallback server');
  const model = validateModel(r.model);
  if (!model) throw new Error('The fallback server needs a model');
  const typed = typeof r.apiKey === 'string' && r.apiKey !== 'set' ? stripSecretControlChars(r.apiKey) : '';
  return {
    baseUrl,
    apiKey: typed || ttsFallbackKeyFor(saved, baseUrl),
    model,
    voice: '',
    keepDjVoice: false,
    compatParams: validateCompatParams(r.compatParams, PARAMS_LABEL),
    compatSendLanguage: r.compatSendLanguage === true,
    sendSpeed: r.sendSpeed === true,
  };
}
