// The station fallback voice's own OpenAI-compatible server
// (settings.tts.fallback.baseUrl and the fields beside it): which server it is,
// what is sent to it, and which key may go there. Pure and mirrored to the
// admin form, so the page's warning and preview use the dispatcher's own rules.
//
// It is a second server only when its URL names one: a blank URL, or the main
// server's (settings.tts.cloud.baseUrl), leaves the fallback on the main server
// exactly as before these fields existed.
//
// The main server's key never leaves with these requests, whatever
// `sameAsMain` says: that flag follows the main server's request settings, and
// a credential is not one of them.

const TTS_COMPAT_PROVIDER = 'openai-compatible';

/** The server fields of `settings.tts.fallback`. The four from `model` down to
 *  `sendSpeed`, and `keepDjVoice`, are the fallback's own values: kept, but not
 *  used, while `sameAsMain` is followed. */
export interface TtsFallbackServerSettings {
  baseUrl: string;
  apiKey: string;
  sameAsMain: boolean;
  model: string;
  compatParams: { key: string; value: string }[];
  compatSendLanguage: boolean;
  sendSpeed: boolean;
  keepDjVoice: boolean;
}

/** What a render on the second server uses. */
export interface TtsFallbackServer {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** For a line whose DJ has no voice of its own on this kind of server. */
  voice: string;
  keepDjVoice: boolean;
  compatParams: { key: string; value: string }[];
  compatSendLanguage: boolean;
  sendSpeed: boolean;
}

type LooseTtsFallback = Partial<TtsFallbackServerSettings> & {
  engine?: string;
  cloudProvider?: string;
  voice?: string;
};

type LooseTtsMain = {
  provider?: string;
  baseUrl?: string;
  model?: string;
  voice?: string;
  compatParams?: { key: string; value: string }[];
  compatSendLanguage?: boolean;
  sendSpeed?: boolean;
};

/** One spelling per server: case, a default port, credentials in the URL and
 *  trailing slashes don't make another. '' when blank. */
export function ttsServerId(url: unknown): string {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return raw.replace(/\/+$/, '').toLowerCase();
  }
}

/** The origin a saved key belongs to. '' when blank; an unreadable URL is its
 *  own origin, so it never matches another. */
export function ttsServerOrigin(url: unknown): string {
  const id = ttsServerId(url);
  try {
    return id ? new URL(id).origin : '';
  } catch {
    return id;
  }
}

/** True when the fallback is an OpenAI-compatible voice at all, on whichever
 *  server. */
export function isCompatTtsFallback(fallback: LooseTtsFallback | null | undefined): boolean {
  return fallback?.engine === 'cloud' && fallback.cloudProvider === TTS_COMPAT_PROVIDER;
}

/** True when the fallback speaks through a server the main settings don't name. */
export function ttsFallbackHasOwnServer(
  fallback: LooseTtsFallback | null | undefined,
  main: LooseTtsMain | null | undefined,
): boolean {
  if (!isCompatTtsFallback(fallback)) return false;
  const id = ttsServerId(fallback?.baseUrl);
  return !!id && id !== ttsServerId(main?.baseUrl);
}

/** Whether "same as main" applies. It needs an OpenAI-compatible main server:
 *  another provider's model and voice ids mean nothing to this one, so the
 *  fallback's own values are used. */
export function ttsFallbackFollowsMain(
  fallback: LooseTtsFallback | null | undefined,
  main: LooseTtsMain | null | undefined,
): boolean {
  return fallback?.sameAsMain !== false && main?.provider === TTS_COMPAT_PROVIDER;
}

/** The second server as a render uses it, or null when the fallback has none.
 *  Read at speak time, so a change to the main settings is followed at once. */
export function resolveTtsFallbackServer(
  tts: { fallback?: LooseTtsFallback | null; cloud?: LooseTtsMain | null } | null | undefined,
): TtsFallbackServer | null {
  const own = tts?.fallback;
  const main = tts?.cloud;
  if (!own || !ttsFallbackHasOwnServer(own, main)) return null;
  const follows = ttsFallbackFollowsMain(own, main);
  const from = (follows ? main : own) || {};
  return {
    baseUrl: String(own.baseUrl).trim().replace(/\/+$/, ''),
    apiKey: own.apiKey || '',
    model: (from.model || '').trim(),
    voice: from.voice || '',
    keepDjVoice: follows || own.keepDjVoice !== false,
    compatParams: from.compatParams || [],
    compatSendLanguage: from.compatSendLanguage === true,
    sendSpeed: from.sendSpeed === true,
  };
}

/** The voice a line takes on the second server: the DJ's own when that voice
 *  is an OpenAI-compatible one, so its id means something there; else the
 *  server's default. `djSlot` is the RESOLVED slot, or null for a line that is
 *  not a DJ's. */
export function ttsFallbackVoiceFor(
  server: Pick<TtsFallbackServer, 'voice' | 'keepDjVoice'>,
  djSlot: { engine?: string; cloudProvider?: string | null; voice?: string } | null | undefined,
): string {
  const own = server.keepDjVoice
    && djSlot?.engine === 'cloud'
    && djSlot.cloudProvider === TTS_COMPAT_PROVIDER
    ? (djSlot.voice || '').trim()
    : '';
  return own || server.voice;
}

/** The saved fallback key, only for the origin it was saved with. */
export function ttsFallbackKeyFor(
  saved: LooseTtsFallback | null | undefined,
  url: unknown,
): string {
  const origin = ttsServerOrigin(url);
  return origin && origin === ttsServerOrigin(saved?.baseUrl) ? saved?.apiKey || '' : '';
}
