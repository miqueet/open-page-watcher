import { extractText } from './lib/extract.js';
import { readEditors } from './lib/editors.js';
import { buildDiagnostics } from './lib/diagnostics.js';
import { formatChanged, summarizeFormat } from './lib/formatting.js';
import { markupChanged, summarizeMarkup } from './lib/markup.js';
import {
  pixelDifference, sameShape, describeShotChange, steadyCapture, captureCrop, COMPARE_WIDTH,
} from './lib/shots.js';
import { conditionMet, changedText, numberFocus } from './lib/conditions.js';
import { selectJson, jsonValuesText } from './lib/jsonpath.js';
import { highlightChanges, HIGHLIGHT_CSS } from './lib/highlight.js';
import {
  summarizeChange, inQuietHours, shouldHold, readyToFlush, queueAlert, digestMessage,
} from './lib/alerts.js';
import { pdfToText } from './lib/pdf.js';
import { getPolicy, checkSiteAllowed, applyPolicy } from './lib/policy.js';
import { needsSignIn, signInError, SIGN_IN_MESSAGE } from './lib/signin.js';
import { scriptsNeeded, scriptsError } from './lib/scriptpage.js';
import {
  sanitizeWatch, exportableWatch, postProcess, parseContextExpr, contextMatches, isDue, nextCheckTime, originPattern, sameDocument, comparisonKey, isHttpUrl,
} from './lib/watch.js';
import {
  getWatches, getWatch, updateWatches, getHistory, appendHistory, deleteHistory, appendLog, getLog,
  getSettings, sanitizeSettings, serialize, getKeptSites, updateKeptSites,
} from './lib/storage.js';
import { isSitePattern } from './lib/sites.js';
import { cleanHistory, mergeHistory, IMPORT_BATCH } from './lib/history.js';
import { readLimited, MAX_PAGE_BYTES, MAX_PDF_BYTES } from './lib/readlimit.js';
import {
  isNetworkError, connectionUnrelated, probeOrigins, anyReachable, connectionState, connectionMessage, REACHABLE_CACHE_MS,
} from './lib/network.js';

const TICK_ALARM = 'tick';
const FETCH_TIMEOUT_MS = 30_000;
const RENDER_TIMEOUT_MS = 45_000;
const MAX_TEXT_CHARS = 2_000_000; // per version, after extraction
const MAX_HTML_CHARS = 300 * 1024; // snapshot kept for the visual view
const MAX_CONCURRENT = 3;
const LIVE_MIN_GAP_MS = 10_000;
const EDITOR_READ_TIMEOUT_MS = 10_000;
// Saved with versions whose code editors were read in full (see record).
const READER_EDITORS = 2;
const OFFSCREEN_URL = 'src/offscreen.html';
const INBOX_URL = chrome.runtime.getURL('src/ui/inbox.html');
const EXTENSION_ORIGIN = chrome.runtime.getURL('');

const inFlight = new Set();
const renderTabs = new Set(); // hidden tabs opened by "render in tab" checks

// ---------------------------------------------------------------------------
// Lifecycle

chrome.runtime.onInstalled.addListener(setup);
chrome.runtime.onStartup.addListener(setup);

async function setup() {
  await chrome.alarms.create(TICK_ALARM, { periodInMinutes: 1, delayInMinutes: 0.1 });
  await setupMenus();
  await releaseUnusedAccess();
  await updateBadge();
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== TICK_ALARM) return;
  runDueChecks();
  flushAlerts().catch((e) => console.warn('Held alerts failed', e));
});

// Chrome tells the extension when it loses or regains its network: checks
// stop right away, and the ones that came due meanwhile run once it's back.
self.addEventListener('offline', () => {
  setConnection({ offline: true, reason: 'offline' }).catch(() => {});
});
self.addEventListener('online', () => {
  runDueChecks();
});

async function runDueChecks() {
  // Without a working connection, checks wait (they stay due) instead of
  // failing, and no hidden tabs are opened.
  if (!(await connectionReady())) return;
  const now = Date.now();
  const policy = await getPolicy();
  const due = Object.values(await getWatches())
    .filter((w) => isDue(applyPolicy(policy, w), now) && !inFlight.has(w.id))
    .sort((a, b) => a.lastCheckedAt - b.lastCheckedAt);
  const workers = Array.from({ length: Math.min(MAX_CONCURRENT, due.length) }, async () => {
    // Stop as soon as a check finds the connection gone; the rest stay due.
    while (due.length && !connectionDown) await checkWatch(due.shift().id, { scheduled: true });
  });
  await Promise.all(workers);
}

// ---------------------------------------------------------------------------
// Right-click menu and keyboard shortcut

const WEB_PAGES = ['http://*/*', 'https://*/*'];

async function setupMenus() {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({ id: 'watch-page', title: 'Watch this page for changes', contexts: ['page'], documentUrlPatterns: WEB_PAGES });
  chrome.contextMenus.create({ id: 'watch-part', title: 'Watch part of this page…', contexts: ['page', 'selection', 'image', 'link'], documentUrlPatterns: WEB_PAGES });
  chrome.contextMenus.create({ id: 'watch-link', title: 'Watch the linked page for changes', contexts: ['link'], targetUrlPatterns: WEB_PAGES });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  let task;
  if (info.menuItemId === 'watch-page') task = quickWatch(info.pageUrl || tab?.url, tab?.title);
  else if (info.menuItemId === 'watch-link') task = quickWatch(info.linkUrl, (info.selectionText || '').trim());
  else if (info.menuItemId === 'watch-part') task = startPicker(tab);
  task?.catch((e) => notifyProblem(e));
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'watch-part') startPicker(tab).catch((e) => notifyProblem(e));
});

// Asks for access to a site. Chrome may refuse to show the prompt outside a
// page of the extension; then the inbox offers an Allow button instead.
async function askAccess(url) {
  try {
    return await chrome.permissions.request({ origins: [originPattern(url)] });
  } catch {
    return false;
  }
}

async function quickWatch(url, name) {
  const watch = await enforcePolicy(sanitizeWatch({ url, name: name || '' }));
  await addWatches([watch]);
  await askAccess(watch.url);
  checkWatch(watch.id);
  await openInbox(watch.id);
}

// The context menu click or shortcut grants temporary access to the tab
// (activeTab), which is enough to run the picker.
async function startPicker(tab) {
  if (!tab?.id || !isHttpUrl(tab.url || '')) throw new Error('Only http and https pages can be watched.');
  checkSiteAllowed(await getPolicy(), tab.url);
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/picker.js'] });
  await askAccess(tab.url);
}

function notifyProblem(e) {
  return chrome.notifications.create(`problem:${Date.now()}`, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: "Couldn't add the watch",
    message: (e?.message || String(e)).slice(0, 300),
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Checking a watch

// Runs one check. `via` is 'schedule' (also used for "Check now") or 'live'
// (an open tab of the page changed); live checks read that tab directly.
// `scheduled` is set for checks the timer starts, as opposed to the user.
async function checkWatch(id, { via = 'schedule', tabId, scheduled = false } = {}) {
  if (inFlight.has(id)) return;
  inFlight.add(id);
  const started = Date.now();
  try {
    const stored = await getWatch(id);
    if (!stored) return;
    const policy = await getPolicy();
    const watch = applyPolicy(policy, stored);
    if (via === 'live' && !watch.live) return;
    let result;
    let error = '';
    let signIn = false;
    let scripts = '';
    let cookiesTurnedOn = false;
    let redirectBlocked = false;
    let network = false;
    try {
      checkSiteAllowed(policy, watch.url);
      const granted = await hasSiteAccess(watch.url);
      if (!granted) throw new Error('Access to this site has not been granted. Open the watch and click Allow.');
      if (via === 'live') result = await extractInTab(tabId, watch, { userTab: true });
      else if (watch.mode === 'tab') result = await renderAndExtract(watch);
      else {
        try {
          result = await fetchAndExtract(watch, policy, { scheduled });
        } catch (e) {
          // The page wants the user signed in: try once with their cookies,
          // and keep them on for this watch if that gets past the sign-in page.
          if (!e?.signIn || watch.sendCookies || watch.autoCookies === false || policy.disableCookies) throw e;
          result = await fetchAndExtract({ ...watch, sendCookies: true }, policy, { scheduled });
          cookiesTurnedOn = true;
        }
      }
      if (result.text.length > MAX_TEXT_CHARS) {
        throw new Error('The watched text is over 2 million characters. Select part of the page instead.');
      }
      if (result.html && result.html.length > MAX_HTML_CHARS) delete result.html;
      if (typeof result.format === 'string' && result.format.length > MAX_TEXT_CHARS) delete result.format;
      result.text = postProcess(result.text, watch);
    } catch (e) {
      error = e?.message || String(e);
      network = isNetworkError(e);
      signIn = e?.signIn === true;
      redirectBlocked = e?.redirectBlocked === true;
      if (signIn) error = signInMessage(watch, policy, { redirectBlocked });
      scripts = e?.scriptsNeeded || '';
      if (scripts && !renderAllowed(policy)) error += " Your organization doesn't allow reading pages in a hidden tab.";
    }
    // A failed check may only mean the connection is down, or that a Wi-Fi
    // sign-in page answered instead of the site: then it isn't counted.
    if (error && !connectionUnrelated(error)) {
      const down = await connectionDownFor(watch.url, { network });
      if (down) return await recordNoConnection(watch, down, { via, started });
      if (network) error = unreachableMessage(watch.url, error);
    }
    await record(watch, result, error, {
      via, started, signIn, scripts, cookiesTurnedOn, redirectBlocked,
    });
  } finally {
    inFlight.delete(id);
  }
}

// ---------------------------------------------------------------------------
// Connection: no internet, or a Wi-Fi sign-in page (src/lib/network.js)

let connectionDown = false; // mirrors the stored state, for running checks
let reachableAt = 0; // when another site last answered
let lastProbeOrigin = '';

// Whether the connection, rather than the page, is the problem with a check
// of `url`. Returns '' (the connection works, or nobody else could be asked),
// 'offline' or 'portal' (the network answered, but not the site).
async function connectionDownFor(url, { network = false } = {}) {
  if (!navigator.onLine) return 'offline';
  const works = await connectionWorks(url);
  if (works !== false) return '';
  return network ? 'offline' : 'portal';
}

// Asks a few other https sites the user watches whether they answer.
// true: one did; false: none did; null: there are no other sites to ask.
async function connectionWorks(excludeUrl = '') {
  if (!navigator.onLine) return false;
  if (Date.now() - reachableAt < REACHABLE_CACHE_MS) return true;
  const urls = [
    ...Object.values(await getWatches()).map((w) => w.url),
    ...(await getKeptSites()).map((p) => p.replace(/\*$/, '')),
  ];
  const candidates = probeOrigins(urls, { exclude: excludeUrl, after: lastProbeOrigin, limit: 10 });
  const origins = [];
  for (const origin of candidates) {
    if (origins.length >= 3) break;
    if (await hasSiteAccess(`${origin}/`)) origins.push(origin);
  }
  if (origins.length) lastProbeOrigin = origins[origins.length - 1];
  const works = await anyReachable(origins);
  if (works) reachableAt = Date.now();
  return works;
}

async function getConnection() {
  return connectionState((await chrome.storage.local.get('connection')).connection);
}

// Saves the connection state (shown in the inbox) when it changes. Coming
// back online runs the checks that came due meanwhile.
async function setConnection(next, { resume = true } = {}) {
  const now = Date.now();
  const before = await getConnection();
  const state = next.offline
    ? { offline: true, reason: next.reason, since: before.offline ? before.since : now }
    : { offline: false };
  connectionDown = state.offline;
  if (!state.offline) reachableAt = now;
  else reachableAt = 0;
  if (before.offline === state.offline && before.reason === state.reason) return;
  await chrome.storage.local.set({ connection: state });
  await broadcast({ type: 'connection' });
  if (resume && before.offline && !state.offline) runDueChecks();
}

// Before the timer runs checks: false while there's no working connection.
// While it's down, a few other sites are asked once a minute, so checks
// resume by themselves within a minute of the connection coming back.
async function connectionReady() {
  const state = await getConnection();
  connectionDown = state.offline;
  if (!navigator.onLine) {
    await setConnection({ offline: true, reason: 'offline' });
    return false;
  }
  if (!state.offline) return true;
  if ((await connectionWorks()) === false) return false;
  await setConnection({ offline: false }, { resume: false });
  return true;
}

// The check didn't reach the site: logged, but nothing saved, no alert, and
// not counted as a failed check. The watch stays due, so it's checked again
// as soon as the connection is back.
async function recordNoConnection(watch, reason, { via, started }) {
  const now = Date.now();
  await setConnection({ offline: true, reason });
  await appendLog(watch.id, {
    t: now, ok: false, changed: false, alerted: false, offline: true,
    error: connectionMessage({ offline: true, reason }), ms: now - started, via,
  });
  await broadcast({ type: 'changed', id: watch.id });
}

// The site itself couldn't be reached while other sites could.
function unreachableMessage(url, error) {
  if (!/failed to fetch|networkerror|showing error page/i.test(error)) return error;
  return `Couldn't connect to ${new URL(url).hostname}. The site may be down, or only reachable on another network (like a VPN).`;
}

// Runs a check the way the watch's schedule would, without saving anything
// or alerting, and returns the diagnostics file (src/lib/diagnostics.js).
async function diagnoseWatch(id, { includeContent = false, includeAddresses = false } = {}) {
  const stored = await getWatch(id);
  if (!stored) throw new Error('Watch not found');
  const policy = await getPolicy();
  const watch = applyPolicy(policy, stored);
  const started = Date.now();
  const run = { ok: false, error: '' };
  try {
    checkSiteAllowed(policy, watch.url);
    run.siteAccess = await hasSiteAccess(watch.url);
    if (!run.siteAccess) throw new Error('Access to this site has not been granted. Open the watch and click Allow.');
    const result = watch.mode === 'tab'
      ? await renderAndExtract(watch, { trace: run })
      : await fetchAndExtract(watch, policy, { trace: run });
    run.text = postProcess(result.text, watch);
    if (watch.regexFilter) run.beforeRegexFilterChars = result.text.length;
    if (result.html) run.htmlChars = result.html.length;
    if (result.shotError) run.screenshotError = result.shotError;
    if (result.kind) run.parsedAs = result.kind;
    if (typeof result.context === 'string') run.context = result.context;
    if (result.contextError) run.contextError = result.contextError;
    run.ok = true;
  } catch (e) {
    run.error = e?.message || String(e);
    if (e?.signIn) run.signInPage = true;
    if (e?.redirectBlocked) run.redirectBlocked = true;
    if (e?.scriptsNeeded) run.scriptsNeeded = e.scriptsNeeded;
  }
  run.ms = Date.now() - started;
  const [history, log] = await Promise.all([getHistory(id), getLog(id)]);
  return buildDiagnostics({
    version: chrome.runtime.getManifest().version,
    userAgent: navigator.userAgent,
    policy,
    watch: stored,
    history,
    log,
    run,
    includeContent: includeContent === true,
    includeAddresses: includeAddresses === true,
  });
}

function signInMessage(watch, policy, { redirectBlocked = false } = {}) {
  // The sign-in page itself wasn't read: the page sent the check on to
  // another site (usually its single sign-on page).
  const sent = redirectBlocked ? ' (it sent the check on to another site, usually its sign-in page)' : '';
  if (watch.mode === 'fetch' && !watch.sendCookies) {
    if (policy.disableCookies) return `${SIGN_IN_MESSAGE}${sent}. Your organization doesn't allow sending your cookies, which pages behind a sign-in need.`;
    if (watch.autoCookies === false) return `${SIGN_IN_MESSAGE}${sent}. If you're signed in to the site, turn on “Send my cookies” for this watch.`;
  }
  return `${SIGN_IN_MESSAGE}${sent}. Sign in to the site in Chrome, then check again.`;
}

// Reading a page in a hidden tab loads it as the signed-in user, so a policy
// against sending cookies rules it out too.
function renderAllowed(policy) {
  return !policy.disableRenderInTab && !policy.disableCookies;
}

async function record(watch, result, error, {
  via, started, signIn = false, scripts = '', cookiesTurnedOn = false, redirectBlocked = false,
}) {
  const { id } = watch;
  const now = Date.now();
  const logEntry = { t: now, ok: !error, changed: false, alerted: false, error, ms: now - started, via };

  if (error) {
    const updated = await updateWatches((all) => {
      const w = all[id];
      if (!w) return null;
      w.lastCheckedAt = now;
      if (via !== 'live') w.nextCheckAt = nextCheckTime(watch, now);
      w.lastError = error;
      w.errorCount = (w.errorCount || 0) + 1;
      if (signIn) w.signInNeeded = true;
      w.redirectBlocked = redirectBlocked;
      w.scriptsNeeded = scripts;
      return { ...w };
    });
    await appendLog(id, logEntry);
    // A sign-in page gets the watch's own sign-in action, and a page that
    // needs its scripts a question, instead of the "keeps failing" alert.
    if (updated && signIn) {
      if (via !== 'live' && !updated.signInHandled) await handleSignIn(updated, now).catch((e) => console.warn('Sign-in action failed', e));
    } else if (updated && scripts) {
      if (!updated.scriptsAsked) await askToRender(updated, now).catch((e) => console.warn('Asking to render failed', e));
    } else if (updated) {
      await maybeAlertError(updated, now);
    }
    await broadcast({ type: 'changed', id });
    return;
  }

  // A watch that tells versions apart (e.g. by the cluster the app shows)
  // compares each version only with earlier ones that showed the same.
  const contextOn = Boolean(watch.context?.expr);
  const context = contextOn ? String(result.context || '') : undefined;
  if (contextOn && !contextMatches(context, watch.context.only)) {
    logEntry.note = `Skipped: the page showed “${context || 'nothing'}”, not “${watch.context.only}”`;
    await updateWatches((all) => {
      const w = all[id];
      if (!w) return;
      w.lastCheckedAt = now;
      if (via !== 'live') w.nextCheckAt = nextCheckTime(watch, now);
      w.lastError = '';
      w.errorCount = 0;
      w.lastContext = context;
    });
    await appendLog(id, logEntry);
    await broadcast({ type: 'changed', id });
    return;
  }
  const allHistory = await getHistory(id);
  const history = contextOn ? allHistory.filter((h) => h.context === context) : allHistory;
  const previous = history[history.length - 1];
  if (contextOn && !previous && allHistory.length) logEntry.note = `First version for “${context || 'nothing found'}”`;
  const textChanged = !previous
    || comparisonKey(previous.text, watch.ignore) !== comparisonKey(result.text, watch.ignore);
  // Only the formatting changed (when the watch counts formatting).
  const formatOnly = !textChanged && watch.watchFormatting
    && formatChanged(previous.format, result.format, (f) => comparisonKey(f, watch.ignore));
  // Only the HTML elements or attributes changed (when the watch counts them).
  const markupOnly = !textChanged && !formatOnly && watch.watchHtml
    && markupChanged(previous.html, result.html, watch.ignoreAttributes, (k) => comparisonKey(k, watch.ignore));
  // Only the way it looks changed (when the watch compares screenshots).
  let shotOnly = null;
  if (!textChanged && !formatOnly && !markupOnly && watch.watchScreenshot && previous.shot && result.shot) {
    const diff = await compareShots(previous.shot, result.shot).catch(() => null);
    if (diff && (diff.resized || diff.percent >= watch.screenshotThreshold)) shotOnly = diff;
  }
  const changed = textChanged || formatOnly || markupOnly || Boolean(shotOnly);
  // Over plain http, a Wi-Fi sign-in page can answer in place of the site.
  // Before saving what looks like a new version, make sure the connection
  // really reaches the internet (https pages can't be faked that way).
  if (changed && new URL(watch.url).protocol === 'http:') {
    const down = await connectionDownFor(watch.url, { network: false });
    if (down) return recordNoConnection(watch, down, { via, started });
  }
  // A check got through, so the connection is back.
  if ((await getConnection()).offline) await setConnection({ offline: false });
  // The way the page is loaded just changed: this version is the new starting
  // point, not a change to alert about.
  // Code editors read in full for the first time give a new starting point
  // too: before, only their first screenful was saved.
  const editorsReadInFull = result.reader === READER_EDITORS && Boolean(previous) && previous.reader !== READER_EDITORS;
  const rebaseline = (watch.rebaseline === true || editorsReadInFull) && Boolean(previous) && changed;
  if (result.shotError) logEntry.note = `No screenshot: ${result.shotError}`;
  let alert = false;
  if (changed) {
    const entry = { t: now, text: result.text };
    if (result.html) entry.html = result.html;
    if (typeof result.format === 'string') entry.format = result.format;
    if (result.shot) entry.shot = result.shot;
    if (result.reader) entry.reader = result.reader;
    if (contextOn) entry.context = context;
    await appendHistory(id, entry, watch.historyLimit);
    if (previous && !rebaseline) {
      logEntry.changed = true;
      if (formatOnly) logEntry.note = 'Only the formatting changed';
      if (markupOnly) logEntry.note = 'Only the HTML changed';
      if (shotOnly) logEntry.note = 'Only the screenshot changed';
      alert = conditionMet(watch.condition, previous.text, result.text, history.map((h) => h.text));
    }
  } else if (previous.text === result.text && ((result.html && !previous.html)
    || (typeof result.format === 'string' && typeof previous.format !== 'string')
    || (result.shot && !previous.shot) || (result.reader && previous.reader !== result.reader))) {
    // Backfill the HTML of the current version so the visual view works, and
    // its formatting and screenshot so the next check has something to
    // compare with.
    await serialize(async () => {
      const key = `history:${id}`;
      const h = (await chrome.storage.local.get(key))[key] || [];
      const last = contextOn ? h.filter((v) => v.context === context).pop() : h[h.length - 1];
      if (last && last.text === result.text) {
        if (result.html && !last.html) last.html = result.html;
        if (typeof result.format === 'string' && typeof last.format !== 'string') last.format = result.format;
        if (result.shot && !last.shot) last.shot = result.shot;
        if (result.reader) last.reader = result.reader;
        await chrome.storage.local.set({ [key]: h });
      }
    });
  }
  let summary = '';
  if (previous && changed && !rebaseline) {
    if (formatOnly) summary = summarizeFormat(previous.format, result.format);
    else if (markupOnly) summary = summarizeMarkup(previous.html, result.html, watch.ignoreAttributes);
    else if (shotOnly) summary = describeShotChange(shotOnly.percent, shotOnly);
    else summary = summarizeChange(previous.text, result.text, 300, numberFocus(watch.condition));
  }
  logEntry.alerted = alert;
  if (alert && watch.pauseAfterAlert) logEntry.note = 'Paused after this alert (“Pause after the first alert” is on)';
  if (cookiesTurnedOn) logEntry.note = 'Turned on “Send my cookies” because the page asked you to sign in';
  else if (rebaseline && editorsReadInFull && watch.rebaseline !== true) logEntry.note = 'New starting point: the code editors on this page are now read in full';
  else if (rebaseline) logEntry.note = 'New starting point after changing how the page is loaded';
  await updateWatches((all) => {
    const w = all[id];
    if (!w) return;
    w.lastCheckedAt = now;
    if (via !== 'live') w.nextCheckAt = nextCheckTime(watch, now);
    w.lastError = '';
    w.errorCount = 0;
    if (contextOn) w.lastContext = context;
    if (cookiesTurnedOn) w.sendCookies = true;
    if (w.signInHandled && w.onSignIn === 'pause') w.paused = false; // paused only until signed in
    w.signInNeeded = false;
    w.signInHandled = false;
    w.redirectBlocked = false;
    w.scriptsNeeded = '';
    w.scriptsAsked = false;
    w.rebaseline = false;
    if (previous && changed && !rebaseline) {
      w.lastChangedAt = now;
      w.lastSummary = summary.length > 160 ? summary.slice(0, 159) + '…' : summary;
    }
    if (alert) w.unread = true;
    if (alert && w.pauseAfterAlert) w.paused = true;
  });
  await appendLog(id, logEntry);
  if (alert) await deliverAlert(watch, summary).catch((e) => console.warn('Alert failed', e));
  await updateBadge();
  await broadcast({ type: 'changed', id });
}

async function fetchAndExtract(watch, policy, { scheduled = false, trace = null } = {}) {
  const fetchStarted = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const options = {
    credentials: watch.sendCookies ? 'include' : 'omit',
    cache: 'no-store',
    signal: controller.signal,
  };
  let response;
  let bytes;
  try {
    // Asking first without following redirects shows whether the page sends
    // the check elsewhere. Following a redirect to a site the extension has
    // no access to (typically a single sign-on page) is blocked by Chrome,
    // which logs a CORS error to the extension's error list each time.
    response = await fetch(watch.url, { ...options, redirect: 'manual' });
    if (response.type === 'opaqueredirect') {
      // Last time that redirect led somewhere unreadable: the timer doesn't
      // try again until the page stops redirecting. Checks the user starts
      // still follow it.
      if (scheduled && watch.redirectBlocked) throw blockedRedirectError();
      try {
        response = await fetch(watch.url, { ...options, redirect: 'follow' });
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        throw blockedRedirectError();
      }
    }
    if (trace) {
      trace.fetch = {
        cookies: options.credentials === 'include',
        status: response.status,
        redirected: response.redirected,
        finalUrl: response.url || watch.url,
        contentType: response.headers.get('content-type') || '',
      };
    }
    if (needsSignIn({ status: response.status, watchUrl: watch.url, finalUrl: response.url || watch.url })) throw signInError();
    if (!response.ok) throw new Error(`The site answered with HTTP ${response.status}`);
    if (response.redirected) await checkRedirect(watch, response.url, policy);
    const isPdf = /application\/pdf/i.test(response.headers.get('content-type') || '');
    bytes = await readLimited(response, isPdf ? MAX_PDF_BYTES : MAX_PAGE_BYTES, { pdf: isPdf });
    if (trace) Object.assign(trace.fetch, { bytes: bytes.length, ms: Date.now() - fetchStarted });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('The site took longer than 30 seconds to respond');
    // A hidden tab reads the page where it already is, so its size doesn't
    // matter there: say so when that's an option.
    if (e.tooLarge && !/PDF/.test(e.message)) {
      e.message += renderAllowed(policy)
        ? '. A hidden tab can read it, because there it has no size limit.'
        : '. Watch a smaller page, or a feed or API of this site, instead.';
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }

  const contentType = response.headers.get('content-type') || '';
  if (/application\/pdf/i.test(contentType) || startsWithPdfMagic(bytes)) {
    return { text: await pdfToText(bytes), kind: 'pdf' };
  }

  const charset = /charset=([\w-]+)/i.exec(contentType)?.[1] || 'utf-8';
  let body;
  try {
    body = new TextDecoder(charset).decode(bytes);
  } catch {
    body = new TextDecoder('utf-8').decode(bytes);
  }

  const jsonPaths = watch.selectors.filter((sel) => sel.type === 'json');
  if (jsonPaths.length) {
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      throw new Error("The page isn't JSON, so the JSON paths can't be used");
    }
    const values = jsonPaths.flatMap((sel) => selectJson(data, sel.expr));
    if (!values.length) throw new Error('None of the JSON paths matched anything');
    return { text: jsonValuesText(values), kind: 'json' };
  }
  if (/json/i.test(contentType)) {
    try {
      // Pretty-printing can blow up deeply nested input; keep the raw body then.
      const pretty = JSON.stringify(JSON.parse(body), null, 2);
      return { text: pretty.length > MAX_TEXT_CHARS ? body : pretty, kind: 'json' };
    } catch {
      return { text: body, kind: 'text' };
    }
  }
  if (/^text\/plain/i.test(contentType)) return { text: body, kind: 'text' };

  await ensureOffscreen();
  const result = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'extract',
    html: body,
    mime: /xml/i.test(contentType) && !/html/i.test(contentType) ? 'application/xml' : 'text/html',
    spec: extractSpec(watch, response.url || watch.url),
  });
  if (trace && result) {
    trace.frames = [{
      frameId: 0,
      url: response.url || watch.url,
      ok: result.ok === true,
      error: result.ok ? '' : String(result.error || ''),
      matched: result.matched || 0,
      chars: typeof result.text === 'string' ? result.text.length : 0,
      childFrames: result.childFrames || [],
      editors: result.editors || [],
    }];
    trace.parsedAs = result.kind || 'html';
  }
  if (result && needsSignIn({
    watchUrl: watch.url, finalUrl: response.url || watch.url, signInForm: result.signInForm, title: result.title, found: result.ok,
  })) throw signInError();
  // A placeholder or empty shell instead of the page: ask before reading it
  // in a hidden tab, rather than saving the placeholder as a version.
  if (result && !result.kind && watch.askToRender !== false && (result.ok || typeof result.pageText === 'string')) {
    const reason = scriptsNeeded({
      text: result.text, pageText: result.pageText, scripts: result.scripts, emptyRoot: result.emptyRoot, selected: watch.selectors.length > 0, found: result.ok,
    });
    if (reason) throw scriptsError(reason, result.ok ? result.text : result.pageText);
  }
  if (!result?.ok) throw new Error(result?.error || 'Could not read the page');
  return result;
}

function blockedRedirectError() {
  const e = signInError();
  e.redirectBlocked = true;
  return e;
}

// A redirect must land on a site the organization allows, and on the same
// host or one the user has given access to.
async function checkRedirect(watch, finalUrl, policy) {
  const to = new URL(finalUrl);
  checkSiteAllowed(policy, finalUrl);
  if (to.hostname === new URL(watch.url).hostname) return;
  if (!(await hasSiteAccess(finalUrl))) {
    throw new Error(`The page redirected to ${to.host}, which this watch doesn't have access to`);
  }
}

function startsWithPdfMagic(bytes) {
  return bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
}

// userTab: the page is open in the user's own tab (live mode), so nothing
// the user may have typed is read. expect: the main frame must still show
// this page ({ url }) or site ({ origin }) when the extractor runs.
function extractSpec(watch, baseUrl, { userTab = false, expect = null } = {}) {
  // A regex filter keeps only bits of the text, so the formatting of the
  // rest isn't compared.
  const captureFormat = watch.watchFormatting === true && !watch.regexFilter;
  return {
    selectors: watch.selectors, excludes: watch.excludes, baseUrl, captureHtml: true, captureFormat, userTab, expect,
    context: parseContextExpr(watch.context?.expr),
  };
}

// Loads the page in a minimized window so its JavaScript can render, then
// extracts text and closes the window.
async function renderAndExtract(watch, { trace = null } = {}) {
  const renderStarted = Date.now();
  const win = await chrome.windows.create({ url: watch.url, state: 'minimized', focused: false });
  const tabId = win.tabs[0].id;
  renderTabs.add(tabId);
  try {
    await waitForTabComplete(tabId);
    await new Promise((r) => setTimeout(r, watch.renderDelaySeconds * 1000));
    const tab = await chrome.tabs.get(tabId);
    if (tab.url && needsSignIn({ watchUrl: watch.url, finalUrl: tab.url })) throw signInError();
    if (!tab.url || new URL(tab.url).origin !== new URL(watch.url).origin) {
      throw new Error('The page redirected to a different site');
    }
    if (trace) trace.render = { loadMs: Date.now() - renderStarted, waitSeconds: watch.renderDelaySeconds, finalUrl: tab.url || '' };
    const result = await extractInTab(tabId, watch, { expect: { origin: new URL(watch.url).origin }, trace });
    if (watch.watchScreenshot) {
      try {
        result.shot = await takeScreenshot(win.id, tabId, watch);
      } catch (e) {
        result.shotError = e?.message || String(e);
      }
    }
    return result;
  } finally {
    renderTabs.delete(tabId);
    chrome.windows.remove(win.id).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Screenshots (opt-in per watch, hidden-window mode only)

const MAX_SHOT_WIDTH = 1000;
const MAX_SHOT_HEIGHT = 2000;
const MAX_SHOT_CHARS = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Scrolls the hidden tab so the watched parts are in view and returns where
// they are, in CSS pixels of the viewport, once web fonts and images in view
// have loaded (otherwise the same page can look different from one check to
// the next). Injected, so self-contained.
async function screenshotArea(selectors) {
  const settle = (p) => Promise.race([p, new Promise((r) => setTimeout(r, 3000))]);
  try {
    await settle(document.fonts && document.fonts.ready);
  } catch {
    // no font loading API
  }
  const rects = [];
  for (const sel of selectors) {
    let nodes = [];
    try {
      if (sel.type === 'xpath') {
        const r = document.evaluate(sel.expr, document, null, 7, null);
        for (let i = 0; i < r.snapshotLength; i++) nodes.push(r.snapshotItem(i));
      } else nodes = Array.from(document.querySelectorAll(sel.expr));
    } catch {
      nodes = [];
    }
    for (const node of nodes) {
      const el = node.nodeType === 1 ? node : node.parentElement;
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) rects.push({ top: r.top + scrollY, left: r.left + scrollX, bottom: r.bottom + scrollY, right: r.right + scrollX });
    }
  }
  const images = Array.from(document.images).filter((img) => !img.complete);
  await settle(Promise.all(images.map((img) => new Promise((r) => {
    img.addEventListener('load', r, { once: true });
    img.addEventListener('error', r, { once: true });
  }))));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const view = { vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio };
  if (!rects.length) {
    scrollTo({ top: 0, left: 0, behavior: 'instant' });
    return { ...view, x: 0, y: 0, w: innerWidth, h: innerHeight };
  }
  const pad = 8;
  const top = Math.max(0, Math.min(...rects.map((r) => r.top)) - pad);
  const left = Math.max(0, Math.min(...rects.map((r) => r.left)) - pad);
  const bottom = Math.max(...rects.map((r) => r.bottom)) + pad;
  const right = Math.max(...rects.map((r) => r.right)) + pad;
  scrollTo({ top, left: right - left > innerWidth ? left : Math.max(0, right - innerWidth), behavior: 'instant' });
  const x = Math.max(0, left - scrollX);
  const y = Math.max(0, top - scrollY);
  return { ...view, x, y, w: Math.min(innerWidth - x, right - left), h: Math.min(innerHeight - y, bottom - top) };
}

async function captureWindow(windowId) {
  try {
    return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  } catch (e) {
    // Some systems don't draw minimized windows. Show it, without focus,
    // just long enough to take the picture.
    try {
      await chrome.windows.update(windowId, { state: 'normal', focused: false });
      await sleep(500);
      return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
    } catch {
      throw e;
    }
  }
}

// A WebP picture of the watched parts (or the top of the page), as a data URL.
async function takeScreenshot(windowId, tabId, watch) {
  const selectors = watch.selectors.filter((s) => s.type === 'css' || s.type === 'xpath');
  const measure = async () => (await chrome.scripting.executeScript({ target: { tabId }, func: screenshotArea, args: [selectors] }))[0]?.result;
  let area;
  let shot;
  let crop;
  // The hidden window can still be resizing, or the page moving, while the
  // picture is taken, and Chrome sometimes draws only the part of the page
  // that fits in the window. Measure before and after, and keep the picture
  // only if nothing moved and it holds the whole watched area; otherwise the
  // same page would look different from one check to the next.
  for (let attempt = 0; ; attempt++) {
    area = await measure();
    if (!area || !(area.w > 0) || !(area.h > 0)) throw new Error('The watched parts take up no space on the page');
    await sleep(300); // let the scroll paint
    shot = await createImageBitmap(await (await fetch(await captureWindow(windowId))).blob());
    const after = await measure();
    const steady = steadyCapture(area, after, shot);
    crop = steady ? captureCrop(area, shot) : null;
    if (crop) break;
    shot.close();
    if (attempt >= 3) {
      throw new Error(steady
        ? `The screenshot didn't hold the whole watched area (${shot.width}×${shot.height} for a ${area.vw}×${area.vh} page)`
        : `The page kept moving or resizing while the screenshot was taken (${area.vw}×${area.vh} then ${after?.vw}×${after?.vh})`);
    }
    await sleep(700);
  }
  const { sx, sy, sw, sh } = crop;
  // Saved at the area's size in CSS pixels, whatever resolution Chrome
  // captured at (it varies, e.g. for minimized windows), so two checks of the
  // same page always give pictures of the same size.
  const k = Math.min(1, MAX_SHOT_WIDTH / area.w, MAX_SHOT_HEIGHT / area.h);
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(area.w * k)), Math.max(1, Math.round(area.h * k)));
  canvas.getContext('2d').drawImage(shot, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  shot.close();
  const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.85 });
  const url = await blobToDataUrl(blob);
  if (url.length > MAX_SHOT_CHARS) throw new Error('The screenshot is too large to keep');
  return url;
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${blob.type};base64,${btoa(binary)}`;
}

// How different two stored screenshots are: { percent, resized }.
async function compareShots(before, after) {
  const decode = async (url) => {
    if (typeof url !== 'string' || !url.startsWith('data:image/')) throw new Error('Not a screenshot');
    return createImageBitmap(await (await fetch(url)).blob());
  };
  const [a, b] = await Promise.all([decode(before), decode(after)]);
  try {
    if (!sameShape(a, b)) return { percent: 100, resized: true };
    const width = Math.min(COMPARE_WIDTH, a.width);
    const height = Math.max(1, Math.round((a.height * width) / a.width));
    const pixels = (img) => {
      const c = new OffscreenCanvas(width, height);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, width, height);
      return ctx.getImageData(0, 0, width, height).data;
    };
    return { percent: pixelDifference(pixels(a), pixels(b)), resized: false };
  } finally {
    a.close();
    b.close();
  }
}

// Runs the extractor in a tab (and, if the watch asks for it, in the tab's
// frames that the extension has access to). trace, when given, collects what
// was found in each frame for the diagnostics export.
async function extractInTab(tabId, watch, { userTab = false, expect = null, trace = null } = {}) {
  const tab = await chrome.tabs.get(tabId);
  if (userTab) {
    // The tab may have moved on since it reported a change.
    if (tab.incognito || !sameDocument(tab.url || '', watch.url)) throw new Error('The tab no longer shows this page');
    expect = { url: watch.url };
  }
  const allFrames = Boolean(watch.includeFrames) && !userTab;
  const target = allFrames ? { tabId, allFrames: true } : { tabId };
  const { origins = [] } = await chrome.permissions.getAll();
  // While access to all sites is held for screenshots, Chrome runs scripts in
  // every frame; only frames from sites the user allowed are read.
  const frameAllowed = async (frameId, url) => frameId === 0 || !origins.includes(ALL_SITES)
    || (isHttpUrl(url) && (await hasSiteAccess(url)));
  const spec = extractSpec(watch, tab.url, { userTab, expect });

  // Code editors only draw the lines on screen; their whole text is read
  // separately (never in the user's own tab, where it may be their typing).
  const editorsByFrame = new Map();
  const pageHintsByFrame = new Map();
  const frameIds = [];
  if (!userTab && !(await getPolicy()).disableEditorReading) {
    const started = Date.now();
    try {
      const reads = await withTimeout(chrome.scripting.executeScript({
        target, world: 'MAIN', func: readEditors, args: [{ maxChars: MAX_TEXT_CHARS, copy: true }],
      }), EDITOR_READ_TIMEOUT_MS, 'Reading the code editors took too long');
      for (const r of reads) {
        frameIds.push(r.frameId);
        const editors = Array.isArray(r.result?.editors) ? r.result.editors.slice(0, 50) : [];
        if (editors.length && (await frameAllowed(r.frameId, r.result.frameUrl))) {
          editorsByFrame.set(r.frameId, editors.map((e) => ({
            kind: String(e?.kind || ''),
            source: typeof e?.text === 'string' ? String(e.source || 'model') : '',
            text: typeof e?.text === 'string' ? e.text : undefined,
            error: typeof e?.error === 'string' ? e.error.slice(0, 200) : undefined,
            // Only for the diagnostics file.
            attempts: Array.isArray(e?.attempts) ? e.attempts.slice(0, 5).map((a) => ({
              way: String(a?.way || '').slice(0, 20), result: String(a?.result || '').slice(0, 200),
            })) : undefined,
            hints: plainData(e?.hints),
          })));
          if (trace) pageHintsByFrame.set(r.frameId, plainData(r.result.page));
        }
      }
      if (trace) trace.editorRead = { ms: Date.now() - started };
    } catch (e) {
      if (trace) trace.editorRead = { ms: Date.now() - started, error: e?.message || String(e) };
    }
  }

  let injections;
  if (!editorsByFrame.size) {
    injections = await chrome.scripting.executeScript({ target, func: extractText, args: [spec] });
  } else {
    // Frames with editors each get their own editors' text.
    const plain = frameIds.filter((id) => !editorsByFrame.has(id));
    const runs = [...editorsByFrame].map(([frameId, editors]) => chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] }, func: extractText, args: [{ ...spec, editors }],
    }));
    if (plain.length) runs.push(chrome.scripting.executeScript({ target: { tabId, frameIds: plain }, func: extractText, args: [spec] }));
    injections = (await Promise.all(runs)).flat();
  }
  for (const i of injections) {
    if (i.frameId !== 0 && i.result && !(await frameAllowed(i.frameId, i.result.frameUrl))) {
      if (trace) (trace.skippedFrames ||= []).push(String(i.result.frameUrl || ''));
      i.result = null;
    }
  }
  injections.sort((a, b) => a.frameId - b.frameId);
  if (trace) {
    trace.frames = injections.filter((i) => i.result).map((i) => {
      const r = i.result;
      const editors = editorsByFrame.get(i.frameId) || [];
      return {
        frameId: i.frameId,
        url: String(r.frameUrl || ''),
        ok: r.ok === true,
        error: r.ok ? '' : String(r.error || ''),
        matched: r.matched || 0,
        chars: typeof r.text === 'string' ? r.text.length : 0,
        childFrames: Array.isArray(r.childFrames) ? r.childFrames : [],
        editors: (Array.isArray(r.editors) ? r.editors : []).map((e) => {
          const read = editors[e.index] || {};
          return {
            ...e, error: read.error || undefined, attempts: read.attempts, hints: read.hints,
          };
        }),
        editorsOnPage: editors.length,
        page: pageHintsByFrame.get(i.frameId),
      };
    });
  }
  const main = injections.find((i) => i.frameId === 0)?.result;
  const found = injections.map((i) => i.result).filter((r) => r?.ok);
  if (main && needsSignIn({
    watchUrl: watch.url, finalUrl: tab.url || watch.url, signInForm: main.signInForm, title: main.title, found: found.length > 0,
  })) throw signInError();
  if (!found.length) throw new Error(main?.error || 'Could not read the page');
  const html = found.map((r) => r.html || '').join('');
  const result = {
    text: found.map((r) => r.text).filter(Boolean).join('\n'),
    html: html.length <= MAX_HTML_CHARS ? html : '',
  };
  if (found.every((r) => typeof r.format === 'string')) result.format = found.map((r) => r.format).filter(Boolean).join('\n');
  if (typeof main?.context === 'string') result.context = main.context;
  if (main?.contextError) result.contextError = main.contextError;
  // Code editors whose whole text was read, so the first such version can be
  // a new starting point instead of a change (see record).
  if (found.some((r) => (r.editors || []).some((e) => e.source && e.source !== 'screen'))) result.reader = READER_EDITORS;
  return result;
}

// A small copy of what a page returned, keeping only plain values, for the
// diagnostics file.
function plainData(value) {
  if (!value || typeof value !== 'object') return undefined;
  try {
    const json = JSON.stringify(value, (k, v) => (typeof v === 'string' ? v.slice(0, 200) : v));
    return json.length <= 4000 ? JSON.parse(json) : undefined;
  } catch {
    return undefined;
  }
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function waitForTabComplete(tabId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('The page took longer than 45 seconds to load'));
    }, RENDER_TIMEOUT_MS);
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') {
        cleanup();
        resolve();
      }
    };
    function cleanup() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
    }
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => {
      if (t.status === 'complete') {
        cleanup();
        resolve();
      }
    }, () => {});
  });
}

// ---------------------------------------------------------------------------
// Live mode: while a watched page is open in a tab, a small observer in that
// tab reports DOM changes and the page is re-read right away.

const lastLiveCheck = new Map();
const pendingLiveCheck = new Map();

// At most one live check per watch every LIVE_MIN_GAP_MS; a change reported
// sooner than that is checked once the gap has passed.
function liveCheck(id, tabId) {
  const wait = (lastLiveCheck.get(id) || 0) + LIVE_MIN_GAP_MS - Date.now();
  if (wait > 0) {
    if (!pendingLiveCheck.has(id)) {
      pendingLiveCheck.set(id, setTimeout(() => {
        pendingLiveCheck.delete(id);
        liveCheck(id, tabId);
      }, wait));
    }
    return;
  }
  lastLiveCheck.set(id, Date.now());
  checkWatch(id, { via: 'live', tabId }).catch(() => {});
}

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete' || !tab.url?.startsWith('http') || tab.incognito || renderTabs.has(tabId)) return;
  const live = Object.values(await getWatches()).filter((w) => w.live && !w.paused && sameDocument(w.url, tab.url));
  if (!live.length || (await getPolicy()).disableLiveMode) return;
  if (!(await hasSiteAccess(tab.url))) return;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['src/live.js'] }).catch(() => {});
  for (const w of live) liveCheck(w.id, tabId);
});

async function onLiveChanged(tab) {
  if (tab.incognito) return {};
  const live = Object.values(await getWatches()).filter((w) => w.live && !w.paused && sameDocument(w.url, tab.url));
  for (const w of live) liveCheck(w.id, tab.id);
  return {};
}

// ---------------------------------------------------------------------------
// Offscreen document (HTML parsing and sound)

let offscreenStarting = null;

// Makes sure the offscreen document exists and is listening. Concurrent
// callers share one attempt; the document can exist before its script has
// registered its message listener, so we wait for it to answer a ping.
function ensureOffscreen() {
  offscreenStarting ||= (async () => {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    if (!contexts.length) {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: ['DOM_PARSER', 'AUDIO_PLAYBACK'],
        justification: 'Parse fetched pages without running their scripts, and play alert sounds.',
      });
    }
    for (let i = 0; i < 100; i++) {
      const pong = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'ping' }).catch(() => null);
      if (pong?.ok) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('The page reader did not start');
  })().finally(() => {
    offscreenStarting = null;
  });
  return offscreenStarting;
}

// ---------------------------------------------------------------------------
// Alerts

// Sends the alert now, or holds it for quiet hours or the combined summary.
async function deliverAlert(watch, summary) {
  if (!watch.notify && !watch.sound && !watch.speak) return;
  const now = Date.now();
  if (!shouldHold(await getSettings(), now)) {
    await notify([{ id: watch.id, name: watch.name, summary, t: now, count: 1, notify: watch.notify, sound: watch.sound, soundName: watch.soundName, speak: watch.speak }], now);
    return;
  }
  await serialize(async () => {
    const { pendingAlerts = [] } = await chrome.storage.local.get('pendingAlerts');
    const alert = { id: watch.id, name: watch.name, summary, t: now, notify: watch.notify, sound: watch.sound, soundName: watch.soundName, speak: watch.speak };
    await chrome.storage.local.set({ pendingAlerts: queueAlert(pendingAlerts, alert) });
  });
  await flushAlerts(now);
}

// Sends held alerts once quiet hours are over or the summary is due. Watches
// the user has already looked at (no longer unread) are left out.
async function flushAlerts(now = Date.now()) {
  const settings = await getSettings();
  const batch = await serialize(async () => {
    const { pendingAlerts = [], lastDigestAt = 0 } = await chrome.storage.local.get(['pendingAlerts', 'lastDigestAt']);
    if (!readyToFlush(settings, pendingAlerts, lastDigestAt, now)) return null;
    await chrome.storage.local.set({ pendingAlerts: [], lastDigestAt: now });
    return pendingAlerts;
  });
  if (!batch) return;
  const watches = await getWatches();
  await notify(batch.filter((p) => watches[p.id]?.unread), now);
}

async function notify(alerts, now) {
  const shown = alerts.filter((a) => a.notify);
  if (shown.length) {
    const { title, message } = digestMessage(shown);
    const single = shown.length === 1;
    await chrome.notifications.create(single ? `watch:${shown[0].id}:${now}` : `digest:${now}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message,
      buttons: single ? [{ title: 'View changes' }, { title: 'Open page' }] : [{ title: 'View changes' }],
      priority: 1,
    });
  }
  // One sound per batch: the most recent alert's choice.
  const sounding = alerts.filter((a) => a.sound).sort((a, b) => b.t - a.t);
  if (sounding.length) {
    await ensureOffscreen();
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'beep', sound: sounding[0].soundName }).catch(() => {});
  }
  const spoken = alerts.filter((a) => a.speak);
  if (spoken.length) {
    const text = spoken.length > 3
      ? `${spoken.length} watches changed.`
      : spoken.map((a) => `${a.name} changed. ${a.summary}`).join(' ');
    await speakLocally(text.slice(0, 500));
  }
}

// Some of Chrome's voices are online services that would receive the text,
// so only a voice that runs on this computer is used. With none, stay quiet.
async function speakLocally(text) {
  const voices = await chrome.tts.getVoices();
  const lang = navigator.language || 'en-US';
  // Voices from other extensions report `remote` however they like, and would
  // receive the text, so only Chrome's own on-device voices qualify.
  const local = voices.filter((v) => v.remote === false && !v.extensionId && v.voiceName);
  const voice = local.find((v) => v.lang === lang)
    || local.find((v) => v.lang?.split('-')[0] === lang.split('-')[0])
    || local[0];
  if (!voice) return;
  chrome.tts.speak(text, { voiceName: voice.voiceName, enqueue: true });
}

// Tells the user once a watch has failed several checks in a row, then at
// most every few minutes while it keeps failing.
async function maybeAlertError(watch, now) {
  const settings = await getSettings();
  const { errorAlerts } = settings;
  if (!errorAlerts.enabled || watch.errorCount < errorAlerts.after) return;
  if (inQuietHours(settings, new Date(now))) return; // it will still be failing afterwards
  // Kept in session storage: survives service worker restarts, not browser restarts.
  const { errorAlertTimes = {} } = await chrome.storage.session.get('errorAlertTimes');
  if (now - (errorAlertTimes[watch.id] || 0) < errorAlerts.minIntervalMinutes * 60_000) return;
  errorAlertTimes[watch.id] = now;
  await chrome.storage.session.set({ errorAlertTimes });
  await chrome.notifications.create(`watch:${watch.id}:${now}`, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: `Can't check: ${watch.name}`.slice(0, 120),
    message: `${watch.errorCount} checks in a row failed. ${watch.lastError}`.slice(0, 300),
    buttons: [{ title: 'View watch' }, { title: 'Open page' }],
    priority: 1,
  }).catch(() => {});
}

// Notification ids are "watch:<id>:<time>", "signin:<id>:<time>",
// "scripts:<id>:<time>" or "digest:<time>".
function parseNotification(notificationId) {
  const m = /^(watch|signin|scripts):([a-z0-9-]+):\d+$/i.exec(notificationId);
  return m ? { kind: m[1], id: m[2] } : { kind: '', id: null };
}

chrome.notifications.onClicked.addListener((notificationId) => {
  const { kind, id } = parseNotification(notificationId);
  if (kind === 'signin') openSignInTab(id).catch(() => {});
  else if (id || notificationId.startsWith('digest:')) openInbox(id);
  chrome.notifications.clear(notificationId);
});

chrome.notifications.onButtonClicked.addListener(async (notificationId, buttonIndex) => {
  const { kind, id } = parseNotification(notificationId);
  chrome.notifications.clear(notificationId);
  if (notificationId.startsWith('digest:')) return openInbox(null);
  if (!id) return;
  if (kind === 'signin') {
    if (buttonIndex === 0) return openSignInTab(id).catch(() => {});
    return openInbox(id);
  }
  if (kind === 'scripts') {
    if (buttonIndex === 0 && renderAllowed(await getPolicy())) return changeLoading(id, 'tab').catch(() => openInbox(id));
    return openInbox(id);
  }
  if (buttonIndex === 0) return openInbox(id);
  openPage(id).catch(() => {});
});

// ---------------------------------------------------------------------------
// Sign-in pages

// Does what the watch asks for when a check lands on a sign-in page. It runs
// once until a check gets through again, so the user isn't asked on every check.
async function handleSignIn(watch, now) {
  const action = watch.onSignIn || 'notify';
  if (action === 'nothing') return;
  if (action === 'notify') {
    if (inQuietHours(await getSettings(), new Date(now))) return; // asked again after quiet hours
    await chrome.notifications.create(`signin:${watch.id}:${now}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: `Sign in needed: ${watch.name}`.slice(0, 120),
      message: `${new URL(watch.url).hostname} asked you to sign in, so the page couldn't be checked. Once you're signed in, checks pick up again.`,
      buttons: [{ title: 'Open page to sign in' }, { title: 'View watch' }],
      priority: 1,
    });
  } else if (action === 'tab') {
    await openSignInTab(watch.id, { active: false });
  }
  await updateWatches((all) => {
    const w = all[watch.id];
    if (!w) return;
    w.signInHandled = true;
    if (action === 'pause') w.paused = true;
  });
  await broadcast({ type: 'changed', id: watch.id });
}

// ---------------------------------------------------------------------------
// Pages that need their scripts

// Asks once whether to read a page in a hidden tab, because downloading it
// without running scripts only gave a placeholder. Nothing changes until the
// user answers, here or in the inbox.
async function askToRender(watch, now) {
  if (inQuietHours(await getSettings(), new Date(now))) return; // asked after quiet hours
  const allowed = renderAllowed(await getPolicy());
  await chrome.notifications.create(`scripts:${watch.id}:${now}`, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: `Needs a hidden tab: ${watch.name}`.slice(0, 120),
    message: allowed
      ? `${new URL(watch.url).hostname} only shows this page once its scripts run. Read it in a hidden tab? That tab uses your Chrome sign-in for this site.`
      : `${new URL(watch.url).hostname} only shows this page once its scripts run, and your organization doesn't allow reading pages in a hidden tab.`,
    buttons: allowed ? [{ title: 'Read it in a hidden tab' }, { title: 'View watch' }] : [{ title: 'View watch' }],
    priority: 1,
  });
  await updateWatches((all) => {
    if (all[watch.id]) all[watch.id].scriptsAsked = true;
  });
  await broadcast({ type: 'changed', id: watch.id });
}

// The user's answer for a page that needs its scripts:
//   'tab':     read it in a hidden tab from now on
//   'cookies': download it with the user's cookies (some sites send the real
//              page to signed-in users)
//   'asis':    keep downloading it and save what comes back
async function changeLoading(id, how) {
  const policy = await getPolicy();
  if (how === 'tab' && !renderAllowed(policy)) throw new Error("Your organization doesn't allow reading pages in a hidden tab");
  if (how === 'cookies' && policy.disableCookies) throw new Error("Your organization doesn't allow sending your cookies");
  if (!['tab', 'cookies', 'asis'].includes(how)) throw new Error('Unknown choice');
  await updateWatches((all) => {
    const w = all[id];
    if (!w) throw new Error('Watch not found');
    if (how === 'tab') w.mode = 'tab';
    if (how === 'cookies') w.sendCookies = true;
    if (how === 'asis') w.askToRender = false;
    else w.rebaseline = true;
    w.scriptsNeeded = '';
    w.scriptsAsked = false;
  });
  await broadcast({ type: 'changed', id });
  await checkWatch(id);
}

// Opens the watched page so the user can sign in. The watch is checked again
// when that tab comes back to the page (sites usually return there after
// signing in) or is closed.
async function openSignInTab(id, { active = true } = {}) {
  const watch = await getWatch(id);
  if (!watch) throw new Error('Watch not found');
  const tab = await chrome.tabs.create({ url: watch.url, active });
  await serialize(async () => {
    const { signInTabs = {} } = await chrome.storage.session.get('signInTabs');
    signInTabs[tab.id] = id;
    await chrome.storage.session.set({ signInTabs });
  });
}

async function forgetSignInTab(tabId) {
  return serialize(async () => {
    const { signInTabs = {} } = await chrome.storage.session.get('signInTabs');
    const id = signInTabs[tabId];
    if (id) {
      delete signInTabs[tabId];
      await chrome.storage.session.set({ signInTabs });
    }
    return id;
  });
}

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete') return;
  const { signInTabs = {} } = await chrome.storage.session.get('signInTabs');
  const id = signInTabs[tabId];
  if (!id) return;
  const watch = await getWatch(id);
  if (!watch?.signInNeeded) {
    await forgetSignInTab(tabId);
    return;
  }
  if (sameDocument(tab.url || '', watch.url)) checkWatch(id);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const id = await forgetSignInTab(tabId);
  if (id && (await getWatch(id))?.signInNeeded) checkWatch(id);
});

// Opens the watched page and highlights what the latest change added.
async function openPage(id) {
  const watch = await getWatch(id);
  if (!watch) throw new Error('Watch not found');
  const tab = await chrome.tabs.create({ url: watch.url });
  const history = await getHistory(id);
  if (history.length < 2 || !(await hasSiteAccess(watch.url))) return 0;
  const { added } = changedText(history[history.length - 2].text, history[history.length - 1].text);
  const fragments = added.split('\n').map((l) => l.trim()).filter((l) => l.length >= 2).slice(0, 50);
  if (!fragments.length) return 0;
  // Dynamic pages may fill in after load, so try a few times.
  for (const wait of [0, 1500, 4000]) {
    try {
      await waitForTabComplete(tab.id);
      if (wait) await new Promise((r) => setTimeout(r, wait));
      const current = await chrome.tabs.get(tab.id);
      if (!sameDocument(current.url || current.pendingUrl || '', watch.url)) return 0; // navigated elsewhere
      const [{ result } = {}] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: highlightChanges,
        args: [fragments, watch.selectors.map(({ type, expr }) => ({ type, expr }))],
      });
      if (result > 0) {
        await chrome.scripting.insertCSS({ target: { tabId: tab.id }, css: HIGHLIGHT_CSS });
        return result;
      }
    } catch {
      return 0; // tab closed, or the page can't be scripted
    }
  }
  return 0;
}

async function openInbox(id) {
  const url = id ? `${INBOX_URL}#/w/${encodeURIComponent(id)}` : `${INBOX_URL}#/unread`;
  const [existing] = await chrome.tabs.query({ url: `${INBOX_URL}*` });
  if (existing) {
    await chrome.tabs.update(existing.id, { url, active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

async function updateBadge() {
  const unread = Object.values(await getWatches()).filter((w) => w.unread).length;
  await chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
  await chrome.action.setBadgeText({ text: unread ? String(Math.min(unread, 999)) : '' });
}

function broadcast(message) {
  return chrome.runtime.sendMessage({ target: 'ui', ...message }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Permissions housekeeping

// Access to all sites, asked for only while a watch compares screenshots
// (Chrome allows screenshots of a tab with nothing less).
const ALL_SITES = '<all_urls>';

// Whether the user allowed this site. Access to all sites, held for
// screenshots, doesn't count on its own: a site needs its own grant or a
// watch the user added for it, so screenshots never widen where checks,
// redirects or frames may go. (While access to all sites is held, Chrome
// doesn't record new per-site grants separately, hence the watch list.)
async function hasSiteAccess(url) {
  const pattern = originPattern(url);
  const { origins = [] } = await chrome.permissions.getAll();
  if (!origins.includes(ALL_SITES)) return chrome.permissions.contains({ origins: [pattern] });
  if (origins.includes(pattern)) return true;
  if ((await getKeptSites()).includes(pattern)) return true;
  const chosen = [...Object.values(await getWatches()), ...Object.values(await pickerSessions())];
  return chosen.some((w) => isHttpUrl(w.url) && originPattern(w.url) === pattern);
}

// Sites the user allowed on the Site access page and the organization still
// allows. Their access is kept even while no watch uses them.
async function keptSites() {
  const policy = await getPolicy();
  return (await getKeptSites()).filter((p) => {
    try {
      checkSiteAllowed(policy, p.replace(/\*$/, ''));
      return true;
    } catch {
      return false;
    }
  });
}

// Releases site access that no remaining watch needs.
// Removes every optional site permission no watch (or open picker) uses, e.g.
// access granted for a watch that then couldn't be saved. Sites the user
// allowed on the Site access page stay, unless the organization now blocks them.
async function releaseUnusedAccess() {
  const { origins = [] } = await chrome.permissions.getAll();
  const used = new Set(Object.values(await getWatches()).map((w) => originPattern(w.url)));
  for (const s of Object.values(await pickerSessions())) used.add(originPattern(s.url));
  const kept = await keptSites();
  for (const p of kept) used.add(p);
  await updateKeptSites(() => kept);
  for (const origin of origins) {
    if (!used.has(origin) && /^https?:\/\//.test(origin)) {
      await chrome.permissions.remove({ origins: [origin] }).catch(() => {}); // required ones can't be removed
    }
  }
  await releaseScreenshotAccess();
}

// Gives back access to all sites once no watch compares screenshots.
async function releaseScreenshotAccess() {
  const { origins = [] } = await chrome.permissions.getAll();
  if (!origins.includes(ALL_SITES)) return;
  const policy = await getPolicy();
  const screenshots = Object.values(await getWatches()).some((w) => applyPolicy(policy, w).watchScreenshot);
  if (!screenshots) await chrome.permissions.remove({ origins: [ALL_SITES] }).catch(() => {});
}

async function releaseUnusedOrigins(removedUrls) {
  const used = [...Object.values(await getWatches()), ...Object.values(await pickerSessions())].map((w) => originPattern(w.url));
  used.push(...await getKeptSites());
  const patterns = [...new Set(removedUrls.map(originPattern))].filter((p) => !used.includes(p));
  if (patterns.length) await chrome.permissions.remove({ origins: patterns }).catch(() => {});
}

// Access taken away elsewhere (e.g. on chrome://extensions) is forgotten
// here too, so the Site access page and later checks agree with Chrome.
chrome.permissions.onRemoved.addListener(async ({ origins = [] }) => {
  if (origins.length) await updateKeptSites((list) => list.filter((p) => !origins.includes(p)));
  await broadcast({ type: 'sites' });
});
chrome.permissions.onAdded.addListener(() => broadcast({ type: 'sites' }));

// ---------------------------------------------------------------------------
// Messages

// Applies organization policy to a watch being saved. Throws if the site isn't
// allowed or a new watch would exceed the limit.
async function enforcePolicy(watch) {
  const policy = await getPolicy();
  checkSiteAllowed(policy, watch.url);
  return applyPolicy(policy, watch);
}

// Stores new watches, checking the organization's limit inside the same write
// so that saves running at the same time can't both squeeze in.
async function addWatches(list) {
  const { maxWatches } = await getPolicy();
  await updateWatches((all) => {
    if (maxWatches && Object.keys(all).length + list.length > maxWatches) {
      throw new Error(`Your organization allows at most ${maxWatches} watches`);
    }
    for (const w of list) all[w.id] = w;
  });
}

// Changing any of these makes earlier versions incomparable with new ones.
const CONTENT_FIELDS = ['url', 'selectors', 'excludes', 'regexFilter', 'mode', 'includeFrames'];

const uiHandlers = {
  // "Try again" on the inbox's no-connection banner.
  async retryConnection() {
    reachableAt = 0;
    const ready = await connectionReady();
    if (ready) runDueChecks();
    return { offline: !ready };
  },

  async createWatch({ watch }) {
    const clean = await enforcePolicy(sanitizeWatch(watch));
    await addWatches([clean]);
    checkWatch(clean.id);
    return { id: clean.id };
  },

  async updateWatch({ watch }) {
    const before = await getWatch(watch?.id);
    if (!before) throw new Error('Watch not found');
    const clean = await enforcePolicy(sanitizeWatch(watch, before));
    const reset = CONTENT_FIELDS.some((f) => JSON.stringify(before[f]) !== JSON.stringify(clean[f]));
    const rescheduled = before.intervalMinutes !== clean.intervalMinutes
      || JSON.stringify(before.schedule) !== JSON.stringify(clean.schedule);
    if (rescheduled) clean.nextCheckAt = nextCheckTime(clean, clean.lastCheckedAt || Date.now());
    if (before.onSignIn !== clean.onSignIn) clean.signInHandled = false; // act on the new choice next check
    if (before.askToRender !== clean.askToRender || before.mode !== clean.mode) clean.scriptsAsked = false;
    // Turning on HTML or screenshot watching starts from what the page is now.
    if ((clean.watchHtml && !before.watchHtml) || (clean.watchScreenshot && !before.watchScreenshot)) clean.rebaseline = true;
    await updateWatches((all) => {
      all[clean.id] = clean;
    });
    if (reset) {
      await deleteHistory(clean.id);
      await updateWatches((all) => {
        if (all[clean.id]) Object.assign(all[clean.id], { lastCheckedAt: 0, nextCheckAt: 0 });
      });
      if (before.url !== clean.url) await releaseUnusedOrigins([before.url]);
      checkWatch(clean.id);
    }
    if (before.watchScreenshot && !clean.watchScreenshot) await releaseScreenshotAccess();
    await broadcast({ type: 'changed', id: clean.id });
    return { id: clean.id };
  },

  // Adds several pages at once with the same settings.
  async createWatches({ watches }) {
    if (!Array.isArray(watches) || !watches.length) throw new Error('Enter at least one address');
    if (watches.length > 200) throw new Error('Add at most 200 pages at a time');
    const clean = [];
    for (const w of watches) clean.push(await enforcePolicy(sanitizeWatch({ ...w, id: undefined })));
    await addWatches(clean);
    for (const w of clean) checkWatch(w.id);
    return { ids: clean.map((w) => w.id) };
  },

  async duplicateWatch({ id }) {
    const source = await getWatch(id);
    if (!source) throw new Error('Watch not found');
    const copy = await enforcePolicy(sanitizeWatch({
      ...exportableWatch(source), id: undefined, name: `${source.name} (copy)`.slice(0, 200),
    }));
    await addWatches([copy]);
    checkWatch(copy.id);
    return { id: copy.id };
  },

  async deleteWatch({ id }) {
    return uiHandlers.bulk({ ids: [id], action: 'delete' });
  },

  async openPage({ id }) {
    return { highlighted: await openPage(id) };
  },

  async openSignIn({ id }) {
    await openSignInTab(id);
    return {};
  },

  async changeLoading({ id, how }) {
    await changeLoading(id, how);
    return {};
  },

  async releaseUnusedAccess() {
    await releaseUnusedAccess();
    return {};
  },

  // Remembers a site the user just allowed on the Site access page, so its
  // access isn't given back while no watch uses it. Chrome's prompt has to
  // run in the page (it needs the click), so this only records it.
  async keepSite({ pattern }) {
    if (!isSitePattern(pattern)) throw new Error('Enter one site, like example.com');
    checkSiteAllowed(await getPolicy(), pattern.replace(/\*$/, ''));
    if (!(await chrome.permissions.contains({ origins: [pattern] }))) throw new Error('Chrome did not allow access to that site');
    await updateKeptSites((list) => [...list, pattern]);
    await broadcast({ type: 'sites' });
    return {};
  },

  // Takes away access to one site, or to all sites ('<all_urls>'). Watches
  // on it are kept; their checks report the missing access until it's allowed
  // again.
  async revokeSite({ pattern }) {
    if (pattern !== ALL_SITES && !isSitePattern(pattern)) throw new Error('Unknown site');
    await updateKeptSites((list) => list.filter((p) => p !== pattern));
    await chrome.permissions.remove({ origins: [pattern] }).catch(() => {});
    await broadcast({ type: 'sites' });
    return {};
  },

  async pickForForm(message, sender) {
    return pickForForm(message, sender);
  },

  async checkNow({ id }) {
    await checkWatch(id);
    return {};
  },

  async diagnoseWatch({ id, includeContent, includeAddresses }) {
    return { report: await diagnoseWatch(id, { includeContent, includeAddresses }) };
  },

  async setRead({ id, read }) {
    return uiHandlers.bulk({ ids: [id], action: read ? 'markRead' : 'markUnread' });
  },

  async markAllRead() {
    const ids = Object.keys(await getWatches());
    return uiHandlers.bulk({ ids, action: 'markRead' });
  },

  // Applies one action to several watches.
  async bulk({ ids, action, label }) {
    if (!Array.isArray(ids)) throw new Error('No watches selected');
    const idSet = new Set(ids.filter((id) => typeof id === 'string'));
    const cleanLabel = typeof label === 'string' ? label.trim().replace(/\s+/g, ' ').slice(0, 40) : '';
    if ((action === 'addLabel' || action === 'removeLabel') && !cleanLabel) throw new Error('Enter a label');
    if (action === 'checkNow') {
      for (const id of idSet) checkWatch(id);
      return {};
    }
    const removed = [];
    await updateWatches((all) => {
      for (const id of idSet) {
        if (!Object.hasOwn(all, id)) continue;
        const w = all[id];
        switch (action) {
          case 'pause': w.paused = true; break;
          case 'resume':
            w.paused = false;
            w.signInHandled = false; // if it still asks for a sign-in, act on it again
            break;
          case 'markRead': w.unread = false; break;
          case 'markUnread': w.unread = true; break;
          case 'addLabel':
            if (!w.labels.some((l) => l.toLowerCase() === cleanLabel.toLowerCase()) && w.labels.length < 20) w.labels.push(cleanLabel);
            break;
          case 'removeLabel':
            w.labels = w.labels.filter((l) => l.toLowerCase() !== cleanLabel.toLowerCase());
            break;
          case 'delete':
            removed.push(w.url);
            delete all[id];
            break;
          default:
            throw new Error('Unknown action');
        }
      }
    });
    if (action === 'delete') {
      for (const id of idSet) await deleteHistory(id);
      await releaseUnusedOrigins(removed);
      await releaseScreenshotAccess();
    }
    await updateBadge();
    await broadcast({ type: 'changed' });
    return {};
  },

  async saveSettings({ settings }) {
    await chrome.storage.local.set({ settings: sanitizeSettings(settings) });
    await flushAlerts(); // e.g. quiet hours were just turned off
    return {};
  },

  // Saved versions are added by the inbox, which reads them from storage
  // itself: with them the file can be larger than a message may be.
  async exportAll() {
    const watches = Object.values(await getWatches()).map(exportableWatch);
    return { data: { format: 'open-page-watcher', version: 4, watches, settings: await getSettings() } };
  },

  async importAll({ data, includeSettings = false }) {
    if (data?.format !== 'open-page-watcher' || !Array.isArray(data.watches)) {
      throw new Error('This is not an Open Page Watcher export file');
    }
    const existing = await getWatches();
    const imported = [];
    const skipped = [];
    // The id each imported watch had in the file, so the inbox can send its
    // saved versions afterwards.
    const fileIds = new Map();
    for (const raw of data.watches.slice(0, 1000)) {
      try {
        const taken = typeof raw?.id === 'string' && Object.hasOwn(existing, raw.id);
        const w = await enforcePolicy(sanitizeWatch({ ...raw, id: taken ? undefined : raw?.id }));
        if (typeof raw.id === 'string') fileIds.set(w, raw.id);
        imported.push(w);
      } catch (e) {
        skipped.push(`${raw?.name || raw?.url || 'unknown'}: ${e.message}`);
      }
    }
    const { maxWatches } = await getPolicy();
    await updateWatches((all) => {
      const room = maxWatches ? Math.max(0, maxWatches - Object.keys(all).length) : Infinity;
      for (const w of imported.splice(room)) skipped.push(`${w.name}: Your organization allows at most ${maxWatches} watches`);
      for (const w of imported) {
        // Two watches in one file with the same id: the second gets a new one.
        if (Object.hasOwn(all, w.id)) w.id = crypto.randomUUID();
        all[w.id] = w;
      }
    });
    const ids = imported.filter((w) => fileIds.has(w)).map((w) => [fileIds.get(w), w.id]);
    if (includeSettings === true && data.settings && typeof data.settings === 'object') {
      await chrome.storage.local.set({ settings: sanitizeSettings(data.settings) });
    }
    await broadcast({ type: 'changed' });
    const origins = [...new Set(imported.map((w) => originPattern(w.url)))];
    return { imported: imported.length, skipped, origins, ids };
  },

  // Saved versions from a backup file, for a watch just imported from it. The
  // inbox sends them a few at a time; each batch is checked and merged in time
  // order with what the watch already has.
  async importHistory({ id, entries }) {
    if (!Array.isArray(entries) || entries.length > IMPORT_BATCH) throw new Error('Send at most ' + IMPORT_BATCH + ' versions at a time');
    const watch = await getWatch(id);
    if (!watch) throw new Error('That watch no longer exists');
    const { disableScreenshots } = await getPolicy();
    const clean = cleanHistory(entries, { shots: !disableScreenshots });
    if (!clean.length) return { added: 0 };
    const { added, merged } = await serialize(async () => {
      const key = `history:${id}`;
      const before = (await chrome.storage.local.get(key))[key] || [];
      const after = mergeHistory(before, clean, watch.historyLimit);
      await chrome.storage.local.set({ [key]: after });
      return { added: Math.max(0, after.length - before.length), merged: after };
    });
    // The newest version after the first one is the last change.
    const newest = merged.length > 1 ? merged[merged.length - 1].t : 0;
    await updateWatches((all) => {
      const w = all[id];
      if (w && newest > (w.lastChangedAt || 0)) w.lastChangedAt = newest;
    });
    return { added };
  },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !message || typeof message !== 'object') return false;
  if (message.target === 'offscreen' || message.target === 'ui') return false;

  let handler;
  if (message.type === 'picker:start' && sender.tab?.url?.startsWith('http')) {
    handler = () => startPickerSession(sender.tab, sender.documentId, message.token);
  } else if (message.type === 'picker:cancel' && sender.tab) {
    handler = () => cancelPicker(sender.tab);
  } else if (message.type === 'picker:save' && sender.tab) {
    handler = () => savePickerWatch(message, sender);
  } else if (message.type === 'live:changed' && sender.tab?.url) {
    handler = () => onLiveChanged(sender.tab);
  } else if (sender.url?.startsWith(EXTENSION_ORIGIN) && !sender.tab?.url?.startsWith('http')
    && Object.hasOwn(uiHandlers, message.type)) {
    handler = () => uiHandlers[message.type](message, sender);
  } else {
    return false;
  }

  handler().then(
    (result) => sendResponse({ ok: true, ...result }),
    (e) => sendResponse({ ok: false, error: e?.message || String(e) }),
  );
  return true;
});

// Picker sessions, kept in session storage so they survive the service worker
// restarting while the user picks. A save is accepted only from the document
// the picker was started in, and uses the address it had at that moment: the
// page can change its own URL with pushState, but not this.
async function pickerSessions() {
  return (await chrome.storage.session.get('pickerSessions')).pickerSessions || {};
}

// A picker opened from the watch editor brings the token it was given; that
// session's picks go back to the editor instead of making a new watch.
async function startPickerSession(tab, documentId, token) {
  await serialize(async () => {
    const { formPicks = {} } = await chrome.storage.session.get('formPicks');
    const pending = formPicks[tab.id];
    delete formPicks[tab.id];
    const sessions = await pickerSessions();
    sessions[tab.id] = { url: tab.url, documentId };
    if (pending && typeof token === 'string' && token === pending.token) sessions[tab.id].form = pending;
    await chrome.storage.session.set({ pickerSessions: sessions, formPicks });
  });
  return {};
}

async function endPickerSession(tabId) {
  return serialize(async () => {
    const sessions = await pickerSessions();
    const session = sessions[tabId];
    delete sessions[tabId];
    await chrome.storage.session.set({ pickerSessions: sessions });
    return session;
  });
}

// Gives back site access that was granted just for this picker. A picker
// started from the editor leaves that to the editor, which may still save.
async function cancelPicker(tab) {
  const session = await endPickerSession(tab.id);
  if (session?.form) {
    await broadcast({ type: 'pickCancelled', token: session.form.token });
    await backToEditor(session.form, tab.id);
  } else if (session) {
    await releaseUnusedOrigins([session.url]);
  }
  return {};
}

// Picking parts for the watch editor in the inbox. The editor asks for site
// access on the click, then the page opens in a new tab with the picker
// showing the parts already chosen. The picks only fill in the editor's
// fields; nothing is saved until the user clicks Save there.
async function pickForForm({ url, token, selectors, excludes }, sender) {
  if (typeof url !== 'string' || !isHttpUrl(url)) throw new Error('Enter a full http:// or https:// address.');
  if (typeof token !== 'string' || !/^[\w-]{16,64}$/.test(token)) throw new Error('Bad request');
  checkSiteAllowed(await getPolicy(), url);
  if (!(await hasSiteAccess(url))) throw new Error('Allow access to this site to pick parts on it.');
  const tab = await chrome.tabs.create({ url, active: true });
  await serialize(async () => {
    const { formPicks = {} } = await chrome.storage.session.get('formPicks');
    formPicks[tab.id] = { token, editorTabId: sender.tab?.id ?? null, pickerTabId: tab.id };
    await chrome.storage.session.set({ formPicks });
  });
  try {
    await waitForTabComplete(tab.id);
    const target = { tabId: tab.id };
    const config = { token, selectors: pickLines(selectors), excludes: pickLines(excludes) };
    // Both run in the extension's isolated world, out of the page's reach.
    await chrome.scripting.executeScript({ target, func: (c) => { window.__openPageWatcherPickerConfig = c; }, args: [config] });
    await chrome.scripting.executeScript({ target, files: ['src/picker.js'] });
  } catch (e) {
    await forgetFormPick(tab.id);
    throw new Error(`Couldn't start picking on the page: ${e?.message || e}`);
  }
  return {};
}

// Selector lines as the editor writes them ("css", "xpath:expr", "... @attr").
function pickLines(list) {
  return (Array.isArray(list) ? list : [])
    .filter((l) => typeof l === 'string')
    .flatMap((l) => l.split('\n'))
    .map((l) => l.trim())
    .filter((l) => l && l.length <= 2000)
    .slice(0, 200);
}

async function forgetFormPick(tabId) {
  return serialize(async () => {
    const { formPicks = {} } = await chrome.storage.session.get('formPicks');
    const pending = formPicks[tabId];
    delete formPicks[tabId];
    await chrome.storage.session.set({ formPicks });
    return pending;
  });
}

// Switches back to the editor and closes the tab that was opened for picking.
async function backToEditor(form, pickerTabId) {
  if (form.editorTabId != null) {
    const editor = await chrome.tabs.update(form.editorTabId, { active: true }).catch(() => null);
    if (editor) await chrome.windows.update(editor.windowId, { focused: true }).catch(() => {});
  }
  if (pickerTabId === form.pickerTabId) setTimeout(() => chrome.tabs.remove(pickerTabId).catch(() => {}), 600);
}

// Closing the picking tab by hand counts as cancelling.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const pending = await forgetFormPick(tabId);
  const session = (await pickerSessions())[tabId] ? await endPickerSession(tabId) : null;
  const form = session?.form || pending;
  if (form) await broadcast({ type: 'pickCancelled', token: form.token });
  else if (session) await releaseUnusedOrigins([session.url]);
});

// The picker runs inside a web page; trust only its selectors, and take the
// URL and title from Chrome, not from the message.
async function savePickerWatch(message, sender) {
  const { tab } = sender;
  const session = (await pickerSessions())[tab.id];
  if (!session || session.documentId !== sender.documentId) throw new Error('Start the picker again on this page');
  if (session.form) {
    await endPickerSession(tab.id);
    await broadcast({ type: 'picked', token: session.form.token, selectors: pickLines(message.selectors), excludes: pickLines(message.excludes) });
    await backToEditor(session.form, tab.id);
    return { form: true };
  }
  const { url } = session;
  const toSelectors = (list) => (Array.isArray(list) ? list : [])
    .filter((expr) => typeof expr === 'string')
    .map((expr) => ({ type: 'css', expr }));
  const selectors = toSelectors(message.selectors);
  if (!selectors.length) throw new Error('Select at least one element');
  const watch = await enforcePolicy(sanitizeWatch({
    url,
    name: typeof tab.title === 'string' ? tab.title.slice(0, 200) : '',
    selectors,
    excludes: toSelectors(message.excludes),
  }));
  // If site access hasn't been granted yet, the watch is still saved; its first
  // check reports the missing access and the inbox offers to grant it.
  await addWatches([watch]);
  await endPickerSession(tab.id);
  checkWatch(watch.id);
  if (!(await hasSiteAccess(watch.url))) openInbox(watch.id);
  return { id: watch.id };
}
