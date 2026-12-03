// Whether listener requests are open right now, and the line a listener reads
// when they are not. One decision for both sides of it: POST /request refuses
// on it, and GET /state publishes it so a player can say so BEFORE a listener
// types a request (a refusal after the fact wastes their time).
//
// Closed when the station turned requests off (REQUESTS_DISABLED, or
// settings.requests.enabled false), or the show on air closes them
// (show.closeRequests: a live set, an album played start to finish). The
// station check comes first and keeps its existing line.
//
// Fork: a DJ Hot Mix show also closes them unless its operator opened them
// (hotMix.closeRequests, on by default; music/hot-mix-policy.ts takesRequests),
// so the effective switch is show.closeRequests OR the Hot Mix rule, and a Hot
// Mix show keeps its own line. Same reason, same shape on the wire.
//
// Deliberately NOT here:
// - the zero-listener pause: it is about nobody listening, the page asking is
//   often the first listener, and it lifts the moment they tune in, so
//   publishing it would show a closed box to exactly the person about to open
//   it. POST /request still answers it on its own, after this check;
// - operator pushes (POST /dj/queue-track, /dj/queue-block): they reach
//   queue.push() without passing through POST /request, so a closed show never
//   holds them (manual triggers are exempt from every automatic gate).

import * as settings from '../settings.js';
import { REQUESTS_DISABLED } from '../middleware/ratelimit.js';
import { takesRequests } from '../music/hot-mix-policy.js';

// The station-off line, unchanged from the one POST /request always sent.
export const REQUESTS_CLOSED_MESSAGE = 'Requests are temporarily closed.';

export type RequestsClosure =
  | { open: true }
  | { open: false; reason: 'station' | 'show'; message: string };

type ShowLike = { name?: unknown; closeRequests?: unknown; hotMix?: unknown } | null | undefined;

/** A show closes requests only on an explicit `true`: absent or malformed is
 *  open, as every show was before the switch existed. Fork: or a Hot Mix show
 *  that closes them (takesRequests). */
export function showClosesRequests(show: ShowLike): boolean {
  return show?.closeRequests === true || !takesRequests(show);
}

/** The listener's line for a show that closes requests. Fork: a Hot Mix show
 *  that closes them says it is mixed live. */
export function showClosedMessage(show: ShowLike): string {
  const name = typeof show?.name === 'string' ? show.name.trim() : '';
  if (!takesRequests(show)) {
    return `${name || 'This show'} is mixed live, track into track. Nothing is prerecorded, so requests are closed until the set ends.`;
  }
  return name
    ? `Requests are closed during ${name}. They reopen when the show ends.`
    : 'Requests are closed during this show. They reopen when it ends.';
}

export function requestsClosure(input: { disabledByEnv: boolean; stationEnabled: unknown; show: ShowLike }): RequestsClosure {
  if (input.disabledByEnv || input.stationEnabled === false) {
    return { open: false, reason: 'station', message: REQUESTS_CLOSED_MESSAGE };
  }
  if (showClosesRequests(input.show)) {
    return { open: false, reason: 'show', message: showClosedMessage(input.show) };
  }
  return { open: true };
}

// Judged on the show on air now (schedule or takeover), the one a listener
// hears, like the clean show's request hold.
export function requestsClosureNow(): RequestsClosure {
  const s = settings.get() as { requests?: { enabled?: unknown } } | null;
  return requestsClosure({
    disabledByEnv: REQUESTS_DISABLED,
    stationEnabled: s?.requests?.enabled,
    show: settings.resolveActiveShow(),
  });
}

/** GET /state's `requests` field, an explicit allowlist: whether requests are
 *  open and, when closed, why and the line to show. Nothing else of the show
 *  or the request settings goes out. */
export type PublicRequestsState = { open: true } | { open: false; reason: 'station' | 'show'; message: string };

export function publicRequestsState(c: RequestsClosure): PublicRequestsState {
  return c.open ? { open: true } : { open: false, reason: c.reason, message: c.message };
}
