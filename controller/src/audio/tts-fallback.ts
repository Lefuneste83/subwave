import { ttsFallbackVoiceFor, ttsServerId, type TtsFallbackServer } from '../schemas/tts-fallback.js';

// Expressive engines render square-bracket directions; fallback engines speak
// them literally. Keep the primary text untouched and sanitize only its rescue.
export function fallbackTextFor(requested: string, cloudCueFamily: string | null, text: string): string {
  const expressiveRequest = requested === 'chatterbox'
    || requested === 'gemini'
    || cloudCueFamily === 'fish-s21'
    || cloudCueFamily === 'elevenlabs-v3';
  if (!expressiveRequest || !text) return text;
  return text.replace(/\s*\[[^\]\r\n]{1,80}\]\s*/g, ' ').replace(/\s+/g, ' ').trim();
}

// A voice slot the dispatcher can speak with: an engine plus an optional
// persona-shaped override carrying the voice (and cloud provider).
// `personaTts: null` on the hardcoded rungs is load-bearing: a cloud persona
// rerouted off an unconfigured provider and rescued onto `cloud` would
// otherwise re-apply the dead provider instead of the credentials the
// availability probe just validated. Only an explicitly configured slot
// carries an override — the persona's own rescue voice or the operator's
// station fallback — where it is an explicit instruction.
export interface RescueSlot {
  engine: string;
  personaTts: { engine: string; voice: string; cloudProvider: string } | null;
  /**
   * The caller must NOT substitute the persona's own override for this slot's
   * `null`. Set by `stationSlot()` only — `plainSlot()` deliberately leaves it
   * unset, because there `null` means "nothing configured" and the persona's own
   * voice is the right one.
   *
   * Without it the two meanings of `null` are indistinguishable at the one place
   * that resolves it: `speak()` does `primarySlot.personaTts ?? personaTts`, so
   * a persona on an unconfigured cloud provider whose same-engine hop resolved
   * to `stationSlot('cloud')` got its OWN dead provider reattached and the render
   * went back to the provider the availability probe had just rejected (#1793).
   */
  stationDefault?: boolean;
  /** The station fallback's own OpenAI-compatible server, when it has one.
   *  Holds that server's key: never log or serialise a slot. */
  server?: TtsFallbackServer;
}

export interface TtsTarget {
  engine: string;
  cloudProvider?: string | null;
  /** Set for the fallback's own server; absent is the station's main one. */
  server?: Pick<TtsFallbackServer, 'baseUrl'> | null;
}

function slotTarget(slot: RescueSlot): TtsTarget {
  return {
    engine: slot.engine,
    cloudProvider: slot.personaTts?.cloudProvider ?? null,
    server: slot.server ?? null,
  };
}

// Cloud is the one engine that does not identify a render target on its own:
// its providers share a dispatcher but are independent failure domains, so a
// failed provider must not blacklist a healthy one used as the rescue. The
// fallback's own server is one more: same provider id, another machine.
export function sameTtsTarget(
  left: TtsTarget,
  right: TtsTarget,
  defaultCloudProvider: string | null | undefined = null,
): boolean {
  if (left.engine !== right.engine) return false;
  if (left.engine !== 'cloud') return true;
  const provider = (target: TtsTarget) => target.cloudProvider || defaultCloudProvider || null;
  return provider(left) === provider(right)
    && ttsServerId(left.server?.baseUrl) === ttsServerId(right.server?.baseUrl);
}

export interface TtsFallbackConfig {
  enabled?: boolean;
  engine?: string;
  voice?: string;
  cloudProvider?: string;
}

// An explicit rescue voice ({engine, voice, cloudProvider}) as a slot, or null
// when absent or naming an engine this build doesn't know. The one builder for
// both explicit rungs, so their shape and the `openai` provider default (unused
// by every engine but cloud) live in one place.
function explicitSlot(
  voice: { engine?: string; voice?: string; cloudProvider?: string } | null | undefined,
  engines: readonly string[],
): RescueSlot | null {
  if (!voice || typeof voice !== 'object') return null;
  const engine = voice.engine || '';
  if (!engines.includes(engine)) return null;
  return {
    engine,
    personaTts: {
      engine,
      voice: voice.voice || '',
      cloudProvider: voice.cloudProvider || 'openai',
    },
  };
}

// The operator's configured fallback (settings.tts.fallback) as a slot, or null
// when absent, disabled, or naming an engine this build doesn't know. One
// answer shared by the pre-flight reroute and the mid-render rescue. With a
// `server` of its own the slot carries it, and the voice is the speaking DJ's
// (`djSlot`, resolved; null for a line that is not a DJ's) where it means
// something there (ttsFallbackVoiceFor).
export function configuredSlot(
  fallback: TtsFallbackConfig | null | undefined,
  engines: readonly string[],
  server: TtsFallbackServer | null = null,
  djSlot: { engine?: string; cloudProvider?: string | null; voice?: string } | null = null,
): RescueSlot | null {
  const slot = fallback?.enabled ? explicitSlot(fallback, engines) : null;
  if (!slot?.personaTts || !server) return slot;
  return {
    engine: slot.engine,
    personaTts: { ...slot.personaTts, voice: ttsFallbackVoiceFor(server, djSlot) },
    server,
  };
}

export interface PersonaFallbackVoiceConfig {
  engine?: string;
  voice?: string;
  cloudProvider?: string;
}

// A persona's own rescue voice (persona.fallbackVoice, #2029) as a slot, or null
// when absent or naming an engine this build doesn't know. Same shape as
// configuredSlot(): engine + provider + voice, never the persona's own `tts`
// (#1793) — voice identity, with the station's credentials.
export function personaRescueSlot(
  fallbackVoice: PersonaFallbackVoiceConfig | null | undefined,
  engines: readonly string[],
): RescueSlot | null {
  return explicitSlot(fallbackVoice, engines);
}

// Pure ordering for speak()'s runtime rescue chain, kept out of tts.ts so
// scripts/tts-fallback.test.ts can pin it without the engine modules.
//
// Order: the configured slots in the order given — speak() passes the
// persona's own rescue voice, then the operator's station fallback (each engine
// AND voice) — then the configured default engine, Piper (universal local
// floor), Kokoro (for when Piper was the failed primary). The primary,
// duplicates and anything `usable` rejects are dropped. No configured slot
// reproduces the pre-fallback order exactly.
//
// Dedup is by ENGINE, first-wins, so a configured slot's voice survives when
// it and a later rung name the same engine. Dedup stays engine-keyed even though
// EXCLUSION is provider-keyed for cloud (sameTtsTarget): one cloud attempt per
// rescue, since a second buys another round-trip while the local floor waits.
// So a persona `cloud` rescue displaces the station fallback's or default's
// `cloud` rung; if it fails, the chain goes on to the local floor. The one
// exception is a station fallback on its own server: the operator added that
// machine to be tried, so an earlier `cloud` rung does not displace it.
//
// `usable` gets each configured slot's own cloud provider and server, and null
// for the hardcoded ones, so the probe agrees with the call.
export function orderedFallbacks(
  primary: string | TtsTarget,
  configured: RescueSlot | null | ReadonlyArray<RescueSlot | null>,
  defaultEngine: string | null | undefined,
  usable: (engine: string, cloudProvider?: string | null, server?: TtsFallbackServer | null) => boolean,
  defaultCloudProvider: string | null | undefined = null,
): RescueSlot[] {
  const primaryTarget: TtsTarget = typeof primary === 'string'
    ? { engine: primary }
    : primary;
  const configuredSlots = (Array.isArray(configured) ? configured : [configured])
    .filter((slot): slot is RescueSlot => !!slot);
  const candidates: RescueSlot[] = [
    ...configuredSlots,
    // `stationDefault` for the same reason `stationSlot()` sets it: these are
    // hardcoded rungs, so their `null` means "engine's own credentials" and a
    // caller must not backfill it with the persona's override.
    ...[defaultEngine, 'piper', 'kokoro'].map((engine) => ({
      engine: engine || '',
      personaTts: null,
      stationDefault: true,
    })),
  ];
  const out: RescueSlot[] = [];
  for (const slot of candidates) {
    const { engine } = slot;
    const target = slotTarget(slot);
    if (
      !engine
      || sameTtsTarget(target, primaryTarget, defaultCloudProvider)
      || (!slot.server && out.some((s) => s.engine === engine))
    ) continue;
    if (!usable(engine, slot.personaTts?.cloudProvider ?? null, slot.server ?? null)) continue;
    out.push(slot);
  }
  return out;
}
