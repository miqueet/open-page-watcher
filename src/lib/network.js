import { isHttpUrl } from './watch.js';

// Telling "this page changed or broke" apart from "this computer has no
// working internet connection right now".
//
// Two cases are handled:
//   offline: Chrome says it's offline, or sites can't be reached at all.
//   portal:  the network answers, but with its own page instead of the
//            site's: a Wi-Fi hotspot, hotel or airport login or captcha page
//            (a "captive portal").
// In both cases nothing is saved, no alert is sent and the check doesn't
// count as failed; checks wait and catch up once the connection is back.
//
// To find out which it is without asking any outside service, the extension
// sends a small request (HEAD, no cookies) to other https sites that the
// user already watches. A captive portal can't answer for an https site
// (it has no certificate for it), so if none of them answers, the
// connection is the problem, not the page.

export const OFFLINE_MESSAGE = 'No internet connection. Nothing was saved; this page is checked again once the connection is back.';
export const PORTAL_MESSAGE = 'The network showed its own page instead (like a Wi-Fi sign-in or captcha page). Nothing was saved; checks resume once you’re signed in to the network.';

// How many other sites are asked at most, how long each may take, and how
// long a "the connection works" answer is trusted.
export const PROBE_SITES = 3;
export const PROBE_TIMEOUT_MS = 10_000;
export const REACHABLE_CACHE_MS = 60_000;

// Whether an error means the request never got an answer: no connection,
// the name couldn't be looked up, the connection was refused or reset, a
// certificate didn't match (what a captive portal causes for https pages),
// or a hidden tab showed Chrome's own error page.
export function isNetworkError(e) {
  if (!e) return false;
  if (e.network === true) return true;
  const message = String(e.message || e);
  if (e.name === 'TypeError' && /failed to fetch|networkerror|network error|load failed/i.test(message)) return true;
  return /took longer than \d+ seconds to (?:respond|load)|showing error page|\bnet::ERR_|\bERR_(?:INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NETWORK_CHANGED|CONNECTION_|ADDRESS_UNREACHABLE|TIMED_OUT|CERT_)/i.test(message);
}

// Errors that say nothing about the connection: the watch's own settings,
// the organization's policy or missing site access. No need to look further.
export function connectionUnrelated(message) {
  return /^(?:Access to this site has not been granted|Your organization doesn't allow watching|The watched text is over 2 million characters)/i.test(String(message || ''));
}

// Which other sites to ask whether the connection works: https sites the
// user watches (and gave access to), other than the one being checked,
// starting after the last one asked so a site that is down doesn't decide
// every time. Returns origins like https://example.com.
export function probeOrigins(urls, { exclude = '', after = '', limit = PROBE_SITES } = {}) {
  let skipHost = '';
  try {
    if (exclude) skipHost = new URL(exclude).hostname;
  } catch {
    // not a URL: nothing to skip
  }
  const origins = [];
  for (const url of urls) {
    if (!isHttpUrl(url)) continue;
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname === skipHost) continue;
    if (!origins.includes(u.origin)) origins.push(u.origin);
  }
  origins.sort();
  const start = after ? origins.findIndex((o) => o > after) : 0;
  const rotated = start > 0 ? [...origins.slice(start), ...origins.slice(0, start)] : origins;
  return rotated.slice(0, limit);
}

// Asks each origin for its front page headers. Any answer at all (even an
// error status or a redirect) means the connection works. Resolves to true
// (some site answered), false (none did) or null (there was nobody to ask).
export async function anyReachable(origins, fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS) {
  if (!origins.length) return null;
  const attempts = origins.map(async (origin) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      await fetchImpl(`${origin}/`, {
        method: 'HEAD', credentials: 'omit', cache: 'no-store', redirect: 'manual', signal: controller.signal,
      });
      return true;
    } finally {
      clearTimeout(timer);
    }
  });
  try {
    return await Promise.any(attempts);
  } catch {
    return false;
  }
}

// The connection state kept in storage, shown in the inbox:
//   { offline: false }  or
//   { offline: true, reason: 'offline' | 'portal', since: <time> }
export function connectionState(value) {
  if (!value || value.offline !== true) return { offline: false };
  return {
    offline: true,
    reason: value.reason === 'portal' ? 'portal' : 'offline',
    since: Number.isFinite(value.since) ? value.since : 0,
  };
}

export function connectionMessage(state) {
  const s = connectionState(state);
  if (!s.offline) return '';
  return s.reason === 'portal' ? PORTAL_MESSAGE : OFFLINE_MESSAGE;
}
