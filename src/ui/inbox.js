import {
  call, getWatches, getHistory, hasAccess, requestAccess, onChanged, timeAgo, formatInterval, el,
} from './api.js';
import { diffText } from '../lib/diff.js';
import { formatMarks } from '../lib/formatting.js';
import { markupLines, markupKey } from '../lib/markup.js';
import { changedCells, sameShape } from '../lib/shots.js';
import { RULE_TYPES, RULE_SOURCES, normalizeCondition, numberFocus } from '../lib/conditions.js';
import {
  DEFAULT_INTERVAL_MINUTES, DEFAULT_HISTORY, SIGN_IN_ACTIONS, isHttpUrl, originPattern,
} from '../lib/watch.js';
import { getLog, getSettings, getKeptSites, DIGEST_CHOICES } from '../lib/storage.js';
import { visualDocument, sourceLines } from './visual.js';
import { numberSeries, numberChart } from './chart.js';
import { encryptBackup, decryptBackup, isEncrypted } from '../lib/backup.js';
import { getPolicy, isManaged, checkSiteAllowed } from '../lib/policy.js';
import { historyCsv } from '../lib/csv.js';
import { exportHistory, historyInFile, IMPORT_BATCH } from '../lib/history.js';
import { SIGN_IN_MESSAGE } from '../lib/signin.js';
import { SOUNDS, soundName, playSound } from '../lib/sounds.js';
import { connectionState } from '../lib/network.js';
import { siteRows, siteUrl } from '../lib/sites.js';

const $ = (id) => document.getElementById(id);
const state = {
  watches: [],
  filter: 'all',
  label: null,
  search: '',
  checked: new Set(), // watches ticked for bulk actions
  view: 'text', // text | side | format | visual | source | html | shot
  showDeleted: false,
  policy: null, // organization policy from managed storage
  picking: null, // token of a "Pick on page" the open form is waiting for
};

try {
  state.view = localStorage.getItem('opw:view') || 'text';
} catch {
  // storage unavailable; keep the default
}

// ---------------------------------------------------------------------------
// Routing: #/w/<id>, #/w/<id>/edit, #/new, #/new-many, #/settings, #/sites

function route() {
  const m = /^#\/(?:w\/([^/]+)(\/edit)?|(new)|(settings)|(new-many)|(sites))$/.exec(location.hash);
  if (!m) return { id: null, edit: false, isNew: false, settings: false, isNewMany: false, sites: false };
  return {
    id: m[1] ? decodeURIComponent(m[1]) : null, edit: !!m[2], isNew: !!m[3], settings: !!m[4], isNewMany: !!m[5], sites: !!m[6],
  };
}

function go(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

window.addEventListener('hashchange', () => {
  state.picking = null; // a form waiting for picks is gone
  render();
});

// ---------------------------------------------------------------------------
// List

function matchesFilter(w) {
  if (state.filter === 'unread' && !w.unread) return false;
  if (state.filter === 'errors' && !w.lastError) return false;
  if (state.filter === 'paused' && !w.paused) return false;
  if (state.label && !w.labels?.includes(state.label)) return false;
  const q = state.search.trim().toLowerCase();
  return !q || w.name.toLowerCase().includes(q) || w.url.toLowerCase().includes(q)
    || (w.labels || []).some((l) => l.toLowerCase().includes(q));
}

function subtitle(w) {
  if (w.paused) return el('span', { class: 'sub muted' }, 'Paused');
  if (w.lastError) return el('span', { class: 'sub error' }, w.lastError);
  if (w.lastChangedAt) {
    return el('span', { class: 'sub muted', title: w.lastSummary || '' },
      `Changed ${timeAgo(w.lastChangedAt)}${w.lastSummary ? ` · ${w.lastSummary}` : ''}`);
  }
  return el('span', { class: 'sub muted' }, `Checked ${timeAgo(w.lastCheckedAt)}`);
}

function visibleWatches() {
  return state.watches
    .filter(matchesFilter)
    // Most recently changed first. Not unread-first: reading a watch would
    // move it and make j/k skip around.
    .sort((a, b) => (b.lastChangedAt - a.lastChangedAt) || a.name.localeCompare(b.name));
}

function renderList() {
  const { id } = route();
  const items = visibleWatches();
  const known = new Set(state.watches.map((w) => w.id));
  for (const x of state.checked) if (!known.has(x)) state.checked.delete(x);

  $('list').replaceChildren(...items.map((w) => el('li', {},
    el('input', {
      type: 'checkbox',
      checked: state.checked.has(w.id),
      'aria-label': `Select ${w.name}`,
      onchange: (e) => {
        if (e.target.checked) state.checked.add(w.id);
        else state.checked.delete(w.id);
        renderBulk();
      },
    }),
    el('button', {
      class: [w.unread ? 'unread' : '', w.id === id ? 'selected' : ''].join(' '),
      onclick: () => go(`#/w/${encodeURIComponent(w.id)}`),
      title: w.url,
    }, el('span', { class: 'dot' }), el('span', { class: 'name' }, w.name), subtitle(w)))));

  const empty = $('list-empty');
  empty.hidden = items.length > 0;
  empty.textContent = state.watches.length
    ? 'Nothing matches.'
    : 'No watches yet. Open a page and click the extension icon, or use "Add watch".';
  for (const b of document.querySelectorAll('.filters button')) {
    b.classList.toggle('active', b.dataset.filter === state.filter);
  }

  const labels = [...new Set(state.watches.flatMap((w) => w.labels || []))].sort((a, b) => a.localeCompare(b));
  if (state.label && !labels.includes(state.label)) state.label = null;
  $('labels').replaceChildren(...labels.map((l) => el('button', {
    class: `chip ${state.label === l ? 'active' : ''}`,
    onclick: () => {
      state.label = state.label === l ? null : l;
      renderList();
    },
  }, l)));
  renderBulk();
}

function renderBulk() {
  const visible = visibleWatches().map((w) => w.id);
  $('bulk').hidden = state.watches.length === 0;
  const n = state.checked.size;
  $('bulk-count').textContent = n ? `${n} selected` : 'Select all';
  $('select-all').checked = visible.length > 0 && visible.every((x) => state.checked.has(x));
  $('bulk-action').disabled = n === 0;
}

$('select-all').addEventListener('change', (e) => {
  for (const w of visibleWatches()) {
    if (e.target.checked) state.checked.add(w.id);
    else state.checked.delete(w.id);
  }
  renderList();
});

$('bulk-action').addEventListener('change', async (e) => {
  const action = e.target.value;
  e.target.value = '';
  const ids = [...state.checked];
  if (!action || !ids.length) return;
  let label;
  if (action === 'addLabel' || action === 'removeLabel') {
    label = prompt(action === 'addLabel' ? 'Label to add' : 'Label to remove');
    if (!label) return;
  }
  if (action === 'delete' && !confirm(`Delete ${ids.length} watch${ids.length > 1 ? 'es' : ''} and their history?`)) return;
  try {
    await call('bulk', { ids, action, label });
    if (action === 'delete') state.checked.clear();
    toast('Done.');
  } catch (err) {
    toast(err.message);
  }
});

// ---------------------------------------------------------------------------
// Detail

// The downloaded page was too big to read (src/lib/readlimit.js). A hidden
// tab reads the page where Chrome already has it, so offers that.
const TOO_LARGE = /^The page is larger than /;

function tooLargeBanner(watch) {
  const { id } = watch;
  const policy = state.policy;
  const renderOk = !policy?.disableRenderInTab && !policy?.disableCookies;
  return el('div', { class: 'banner' },
    el('span', {},
      el('div', {}, watch.lastError),
      el('div', { class: 'hint' }, renderOk
        ? 'Reading it in a hidden tab has no size limit and lets its scripts run. That tab uses your Chrome sign-in for this site, and is closed right after each check.'
        : 'Your organization doesn’t allow reading pages in a hidden tab.')),
    renderOk ? el('button', {
      class: 'primary',
      onclick: async (e) => {
        e.target.disabled = true;
        try {
          await call('changeLoading', { id, how: 'tab' });
          toast('This watch now reads the page in a hidden tab.');
        } catch (err) {
          toast(err.message);
          e.target.disabled = false;
        }
      },
    }, 'Read it in a hidden tab') : null);
}

// Downloading the page only gave a placeholder: offers the ways to read it,
// each one only for this watch.
function scriptsNeededBanner(watch) {
  const { id } = watch;
  const policy = state.policy;
  const renderOk = !policy?.disableRenderInTab && !policy?.disableCookies;
  const cookiesOk = !watch.sendCookies && !policy?.disableCookies;
  const choose = (how, done) => async (e) => {
    for (const b of e.target.parentElement.querySelectorAll('button')) b.disabled = true;
    try {
      await call('changeLoading', { id, how });
      toast(done);
    } catch (err) {
      toast(err.message);
    }
  };
  return el('div', { class: 'banner' },
    el('span', {},
      el('div', {}, watch.lastError || 'This page only shows its content once its scripts run.'),
      el('div', { class: 'hint' }, renderOk
        ? 'Reading it in a hidden tab lets its scripts run. That tab uses your Chrome sign-in for this site, and is closed right after each check. Nothing was saved as a version.'
        : 'Your organization doesn’t allow reading pages in a hidden tab. Nothing was saved as a version.')),
    renderOk ? el('button', {
      class: 'primary',
      onclick: choose('tab', 'This watch now reads the page in a hidden tab.'),
    }, 'Read it in a hidden tab') : null,
    cookiesOk ? el('button', {
      title: 'Some sites send the real page to signed-in users. Your cookies only ever go to this site.',
      onclick: choose('cookies', 'Tried again with your cookies.'),
    }, 'Try with my cookies') : null,
    el('button', {
      title: 'Save what downloading gives, and stop asking for this watch',
      onclick: choose('asis', 'Saved the page as it downloads.'),
    }, 'Keep it as downloaded'));
}

async function renderDetail() {
  const { id, edit, isNew, settings, isNewMany, sites } = route();
  const detail = $('detail');
  if (settings) return detail.replaceChildren(await settingsForm(), aboutSection());
  if (sites) {
    const page = await sitesPage();
    if (route().sites) detail.replaceChildren(page);
    return;
  }
  if (isNew) return detail.replaceChildren(watchForm(null));
  if (isNewMany) return detail.replaceChildren(addManyForm());
  const watch = state.watches.find((w) => w.id === id);
  if (!watch) {
    return detail.replaceChildren(el('p', { class: 'empty-detail' },
      state.watches.length ? 'Select a watch to see its changes.' : 'Add your first watch to get started.'));
  }
  if (edit) return detail.replaceChildren(watchForm(watch));

  if (watch.unread) call('setRead', { id, read: true }).catch(() => {});

  const [history, access, log] = await Promise.all([getHistory(id), hasAccess(watch.url), getLog(id)]);
  const r = route();
  if (r.id !== id || r.edit) return; // navigated away meanwhile

  const banner = access ? null : el('div', { class: 'banner' },
    el('span', {}, `Open Page Watcher needs your permission to read ${new URL(watch.url).hostname}.`),
    el('button', {
      class: 'primary',
      onclick: async () => {
        if (await requestAccess([watch.url])) {
          toast('Access granted. Checking now.');
          await call('checkNow', { id }).catch((e) => toast(e.message));
        }
      },
    }, 'Allow'));

  // The sign-in error carries advice (e.g. turn on cookies), so the banner shows it.
  const signInText = watch.lastError.startsWith(SIGN_IN_MESSAGE) ? watch.lastError : '';
  const signInBanner = watch.signInNeeded ? el('div', { class: 'banner' },
    el('span', {}, watch.paused
      ? `Paused because ${new URL(watch.url).hostname} asked you to sign in. Sign in, then click Resume.`
      : signInText || `${new URL(watch.url).hostname} asked you to sign in, so this page can't be checked. Sign in, then check again.`),
    el('button', {
      class: 'primary',
      title: 'Opens the page in a new tab. Once you’re signed in and back on the page, it’s checked again.',
      onclick: () => call('openSignIn', { id }).catch((e) => toast(e.message)),
    }, 'Open page to sign in'),
    // A hidden tab loads the page the way Chrome does, signed in, which gets
    // past single sign-on pages that downloading can't follow.
    watch.mode !== 'tab' && !watch.paused && !state.policy?.disableRenderInTab && !state.policy?.disableCookies ? el('button', {
      title: 'Reads the page in a hidden tab that uses your Chrome sign-in for this site, closed right after each check.',
      onclick: async (e) => {
        e.target.disabled = true;
        try {
          await call('changeLoading', { id, how: 'tab' });
          toast('This watch now reads the page in a hidden tab.');
        } catch (err) {
          toast(err.message);
        }
      },
    }, 'Read it in a hidden tab') : null) : null;

  const scriptsBanner = watch.scriptsNeeded && watch.mode !== 'tab' ? scriptsNeededBanner(watch) : null;
  const sizeBanner = !scriptsBanner && watch.mode !== 'tab' && TOO_LARGE.test(watch.lastError || '') ? tooLargeBanner(watch) : null;

  const schedule = watch.schedule?.type === 'random'
    ? `randomly every ${watch.intervalMinutes}–${watch.schedule.randomMaxMinutes} min`
    : formatInterval(watch.intervalMinutes);
  const meta = [
    `Checked ${timeAgo(watch.lastCheckedAt)}`,
    watch.lastChangedAt ? `changed ${timeAgo(watch.lastChangedAt)}` : 'no changes yet',
    schedule + (watch.schedule?.window?.enabled ? ` (${watch.schedule.window.start}–${watch.schedule.window.end})` : ''),
    watch.mode === 'tab' ? 'renders in a tab' : 'fetched without running scripts',
    watch.mode !== 'tab' && watch.sendCookies ? 'sends your cookies' : null,
    watch.live ? 'live while open' : null,
    watch.selectors.length ? `${watch.selectors.length} selected part${watch.selectors.length > 1 ? 's' : ''}` : 'whole page',
    watch.context?.expr && watch.lastCheckedAt ? `last showed “${watch.lastContext || 'nothing'}”` : null,
    watch.context?.only ? `only when it shows “${watch.context.only}”` : null,
  ].filter(Boolean).join(' · ');

  detail.replaceChildren(...[
    el('h1', {}, watch.name, ...(watch.labels || []).map((l) => el('span', { class: 'label-tag' }, l))),
    el('a', { class: 'url', href: watch.url, target: '_blank', rel: 'noopener noreferrer' }, watch.url),
    el('div', { class: 'meta muted' }, meta),
    watch.lastSummary ? el('p', { class: 'summary' }, `Latest change: ${watch.lastSummary}`) : null,
    banner,
    signInBanner,
    scriptsBanner,
    sizeBanner,
    watch.lastError && !(signInBanner && signInText && !watch.paused) && !scriptsBanner && !sizeBanner ? el('p', { class: 'error' }, watch.lastError) : null,
    el('div', { class: 'row' },
      el('button', {
        class: 'primary',
        onclick: async (e) => {
          e.target.disabled = true;
          e.target.textContent = 'Checking…';
          await call('checkNow', { id }).catch((err) => toast(err.message));
        },
      }, 'Check now'),
      el('button', {
        title: 'Opens the page and highlights what the latest change added',
        onclick: () => call('openPage', { id }).catch((err) => toast(err.message)),
      }, 'Open page'),
      el('button', { onclick: () => go(`#/w/${encodeURIComponent(id)}/edit`) }, 'Edit'),
      el('button', {
        title: 'Make a copy of this watch, e.g. to watch a similar page',
        onclick: async () => {
          const res = await call('duplicateWatch', { id }).catch((err) => toast(err.message));
          if (res) go(`#/w/${encodeURIComponent(res.id)}/edit`);
        },
      }, 'Duplicate'),
      el('button', { onclick: () => call('bulk', { ids: [id], action: watch.paused ? 'resume' : 'pause' }) }, watch.paused ? 'Resume' : 'Pause'),
      el('button', { onclick: () => call('setRead', { id, read: false }) }, 'Mark unread'),
      el('button', {
        title: 'Save every kept version to a spreadsheet file (CSV), with the first number in each',
        disabled: history.length === 0,
        onclick: () => {
          const day = new Date().toISOString().slice(0, 10);
          const name = `${watch.name.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'watch'}-${day}.csv`;
          saveFile(new Blob([historyCsv(history)], { type: 'text/csv' }), name);
        },
      }, 'Download CSV'),
      el('button', {
        title: 'Check the page now without saving anything, and download a file that explains what the extension sees there, to share when a watch misses something',
        onclick: (e) => downloadDiagnostics(watch, e.currentTarget),
      }, 'Diagnostics'),
      el('button', {
        class: 'danger',
        onclick: async () => {
          if (!confirm(`Delete "${watch.name}" and its history?`)) return;
          await call('deleteWatch', { id });
          go('#/');
        },
      }, 'Delete')),
    numberView(watch, history),
    historyView(history, watch),
    logView(log),
  ].filter(Boolean));
}

function numberView(watch, history) {
  if (watch.ignore?.numbers) return null;
  const focus = numberFocus(watch.condition);
  const points = numberSeries(history, { numericRule: focus.numeric, find: focus.find });
  return points ? numberChart(points) : null;
}

function versionLabel(entry, i) {
  const context = typeof entry.context === 'string' ? ` · ${entry.context || '(nothing found)'}` : '';
  return `Version ${i + 1} · ${new Date(entry.t).toLocaleString()}${context}`;
}

const VIEWS = {
  text: 'Text', side: 'Side by side', format: 'Formatting', html: 'HTML', shot: 'Screenshot', visual: 'Visual', source: 'Source',
};

// How to read the marks in the formatting view.
const FORMAT_KEY = 'Formatting is shown with marks: # heading, - list item, > quote, | table cell, **bold**, _italic_, ~~struck through~~, `code`, [link text](address), and {color: red}…{/color} style marks for colors, sizes, underlines, highlights and hidden text.';

// Before and after screenshots, with the parts that changed outlined on the after one.
function screenshotView(a, b) {
  const before = el('img', { class: 'shot', alt: 'Screenshot of the older version', src: a.shot });
  const after = el('canvas', { class: 'shot', role: 'img', 'aria-label': 'Screenshot of the newer version, with changes outlined' });
  const note = el('p', { class: 'hint' }, 'Changed areas are outlined in red on the newer screenshot.');
  const img = new Image();
  img.onload = () => {
    after.width = img.naturalWidth;
    after.height = img.naturalHeight;
    const ctx = after.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    if (!before.complete || !sameShape(
      { width: before.naturalWidth, height: before.naturalHeight }, { width: img.naturalWidth, height: img.naturalHeight },
    )) {
      note.textContent = 'The watched area changed size, so the two screenshots are shown without outlines.';
      return;
    }
    const c = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
    const cctx = c.getContext('2d', { willReadFrequently: true });
    cctx.drawImage(before, 0, 0);
    const old = cctx.getImageData(0, 0, c.width, c.height).data;
    const now = ctx.getImageData(0, 0, after.width, after.height).data;
    const boxes = changedCells(old, now, after.width, after.height);
    ctx.lineWidth = Math.max(2, Math.round(after.width / 400));
    ctx.strokeStyle = '#e5484d';
    for (const r of boxes) ctx.strokeRect(r.x, r.y, r.w, r.h);
    if (!boxes.length) note.textContent = 'No visible difference between these two screenshots.';
  };
  const draw = () => {
    img.src = b.shot;
  };
  if (before.complete) draw();
  else before.addEventListener('load', draw, { once: true });
  before.addEventListener('error', draw, { once: true });
  return [note, el('div', { class: 'side' },
    el('figure', {}, el('figcaption', { class: 'muted' }, 'Older'), before),
    el('figure', {}, el('figcaption', { class: 'muted' }, 'Newer'), after))];
}

function historyView(history, watch = {}) {
  const wrap = el('section');
  if (history.length === 0) {
    wrap.append(el('p', { class: 'muted' }, 'No content captured yet.'));
    return wrap;
  }
  if (history.length === 1) {
    wrap.append(
      el('p', { class: 'muted' }, `Baseline captured ${new Date(history[0].t).toLocaleString()}. Changes will appear here.`),
      el('div', { class: 'diff' }, ...history[0].text.split('\n').map((line) => el('div', {}, line))),
    );
    return wrap;
  }

  const options = () => history.map((h, i) => el('option', { value: String(i) }, versionLabel(h, i)));
  const from = el('select', { 'aria-label': 'Older version' }, options());
  const to = el('select', { 'aria-label': 'Newer version' }, options());
  // Compare the newest version with the one before it that showed the same
  // context (e.g. the same cluster), when versions are told apart.
  const newest = history[history.length - 1];
  let before = history.length - 2;
  if (typeof newest.context === 'string') {
    for (let i = history.length - 2; i >= 0; i--) {
      if (history[i].context === newest.context) {
        before = i;
        break;
      }
    }
  }
  from.value = String(before);
  to.value = String(history.length - 1);
  const onlyChanges = el('input', { type: 'checkbox', checked: true });
  const showDeleted = el('input', { type: 'checkbox', checked: state.showDeleted });
  const output = el('div');
  const tabs = el('div', { class: 'tabs', role: 'tablist' });
  let current = -1;

  const step = (dir) => {
    const changes = [...output.querySelectorAll('[data-change]')];
    if (!changes.length) return;
    changes[current]?.classList.remove('current');
    current = (current + dir + changes.length) % changes.length;
    changes[current].classList.add('current');
    changes[current].scrollIntoView({ block: 'center', behavior: 'smooth' });
  };

  const hasFormats = history.some((h) => typeof h.format === 'string');
  const hasShots = history.some((h) => h.shot);
  const ignoreAttributes = watch.ignoreAttributes || [];
  const draw = () => {
    current = -1;
    const view = (state.view === 'format' && !hasFormats) || (state.view === 'shot' && !hasShots) ? 'text' : state.view;
    const a = history[Number(from.value)];
    const b = history[Number(to.value)];
    for (const t of tabs.children) t.classList.toggle('active', t.dataset.view === view);
    onlyChanges.parentElement.hidden = view === 'visual';
    showDeleted.parentElement.hidden = view !== 'visual';
    if (view === 'visual') {
      if (!b.html) {
        output.replaceChildren(el('p', { class: 'muted' },
          'The visual view is available for the most recent versions only, and for pages read as HTML.'));
        return;
      }
      const frame = el('iframe', { class: 'visual-frame', sandbox: '', title: 'Visual comparison', referrerpolicy: 'no-referrer' });
      frame.srcdoc = visualDocument(a.text, b.html, { showDeleted: state.showDeleted });
      output.replaceChildren(frame);
      return;
    }
    if (view === 'shot') {
      if (!a.shot || !b.shot) {
        output.replaceChildren(el('p', { class: 'muted' },
          'Screenshots are kept for the 10 most recent versions saved while “Also compare screenshots” is on.'));
        return;
      }
      output.replaceChildren(...screenshotView(a, b));
      return;
    }
    if (view === 'html') {
      if (!a.html || !b.html) {
        output.replaceChildren(el('p', { class: 'muted' },
          'The HTML view is available for the most recent versions only, and for pages read as HTML.'));
        return;
      }
      output.replaceChildren(
        el('p', { class: 'hint' }, 'One line per element with its attributes in a fixed order, and the text inside it indented below. Scripts, styles and event handlers are never kept.'),
        el('div', { class: 'diff' }, ...diffNodes(diffText(markupLines(a.html, { ignoreAttributes }), markupLines(b.html, { ignoreAttributes })), onlyChanges.checked)),
      );
      return;
    }
    if (view === 'source') {
      if (!a.html || !b.html) {
        output.replaceChildren(el('p', { class: 'muted' },
          'The source view is available for the most recent versions only, and for pages read as HTML.'));
        return;
      }
      output.replaceChildren(el('div', { class: 'diff' },
        ...diffNodes(diffText(sourceLines(a.html), sourceLines(b.html)), onlyChanges.checked)));
      return;
    }
    const formats = typeof a.format === 'string' && typeof b.format === 'string';
    if (view === 'format') {
      if (!formats) {
        output.replaceChildren(el('p', { class: 'muted' },
          'Formatting is compared for versions saved while “Also watch formatting” is on, for pages read as HTML.'));
        return;
      }
      output.replaceChildren(el('p', { class: 'hint' }, FORMAT_KEY),
        el('div', { class: 'diff' }, ...diffNodes(diffText(a.format, b.format), onlyChanges.checked)));
      return;
    }
    const lines = diffText(a.text, b.text);
    // When only the formatting changed, the text view shows that instead of
    // two identical texts.
    if (view === 'text' && formats && a.text === b.text && a.format !== b.format) {
      output.replaceChildren(el('p', { class: 'muted' }, 'The text is the same. Only the formatting changed:'),
        el('p', { class: 'hint' }, FORMAT_KEY),
        el('div', { class: 'diff' }, ...diffNodes(diffText(a.format, b.format), onlyChanges.checked)));
      return;
    }
    const notes = [];
    if (formats && formatMarks(a.format) !== formatMarks(b.format)) notes.push('the formatting (see the Formatting tab)');
    if (a.html && b.html && markupKey(a.html, ignoreAttributes) !== markupKey(b.html, ignoreAttributes)) notes.push('the HTML (see the HTML tab)');
    if (a.shot && b.shot && a.shot !== b.shot) notes.push('the screenshot (see the Screenshot tab)');
    const same = a.text === b.text;
    const formatNote = notes.length
      ? el('p', { class: 'hint' }, `${same ? 'The text is the same, but' : 'Also changed:'} ${notes.join(', ')}${same ? ' changed' : ''}.`) : null;
    if (view === 'side') {
      output.replaceChildren(...[formatNote, el('div', { class: 'side' },
        el('div', { class: 'diff' }, ...sideNodes(lines, 'old', onlyChanges.checked)),
        el('div', { class: 'diff' }, ...sideNodes(lines, 'new', onlyChanges.checked)))].filter(Boolean));
      return;
    }
    output.replaceChildren(...[formatNote, el('div', { class: 'diff' }, ...diffNodes(lines, onlyChanges.checked))].filter(Boolean));
  };

  for (const [key, label] of Object.entries(VIEWS)) {
    if (key === 'format' && !hasFormats) continue;
    if (key === 'shot' && !hasShots) continue;
    tabs.append(el('button', {
      dataset: { view: key },
      onclick: () => {
        state.view = key;
        try {
          localStorage.setItem('opw:view', key);
        } catch {
          // not persisted
        }
        draw();
      },
    }, label));
  }
  from.addEventListener('change', draw);
  to.addEventListener('change', draw);
  onlyChanges.addEventListener('change', draw);
  showDeleted.addEventListener('change', () => {
    state.showDeleted = showDeleted.checked;
    draw();
  });

  wrap.append(
    el('div', { class: 'versions' }, 'Compare', from, 'with', to),
    el('div', { class: 'versions' }, tabs,
      el('label', { class: 'inline' }, onlyChanges, 'Only show changed lines'),
      el('label', { class: 'inline' }, showDeleted, 'Show deleted text'),
      el('button', { onclick: () => step(-1), title: 'Previous change' }, '↑ Previous'),
      el('button', { onclick: () => step(1), title: 'Next change' }, '↓ Next')),
    output,
  );
  draw();
  return wrap;
}

// Lines to show when "only changed lines" is on: changes plus 2 lines of context.
function keepMask(lines, onlyChanges) {
  const CONTEXT = 2;
  return lines.map((_, i) => {
    if (!onlyChanges) return true;
    for (let j = Math.max(0, i - CONTEXT); j <= Math.min(lines.length - 1, i + CONTEXT); j++) {
      if (lines[j].type !== 'eq') return true;
    }
    return false;
  });
}

function withGaps(lines, onlyChanges, render) {
  const keep = keepMask(lines, onlyChanges);
  const nodes = [];
  let skipped = 0;
  const flush = () => {
    if (skipped) nodes.push(el('div', { class: 'gap' }, `… ${skipped} unchanged line${skipped > 1 ? 's' : ''}`));
    skipped = 0;
  };
  lines.forEach((line, i) => {
    if (!keep[i]) {
      skipped++;
      return;
    }
    flush();
    const node = render(line);
    if (node) nodes.push(node);
  });
  flush();
  if (!lines.some((l) => l.type !== 'eq')) nodes.push(el('div', { class: 'gap' }, 'These versions are identical.'));
  return nodes;
}

function diffNodes(lines, onlyChanges) {
  return withGaps(lines, onlyChanges, (line) => {
    if (line.type === 'mod') {
      return el('div', { dataset: { change: '' } }, ...line.parts.map((p) => {
        if (p.op === 'add') return el('ins', {}, p.value);
        if (p.op === 'del') return el('del', {}, p.value);
        return p.value;
      }));
    }
    if (line.type === 'eq') return el('div', {}, line.text);
    return el('div', { class: line.type, dataset: { change: '' } }, line.text);
  });
}

// One side of the side-by-side view. Lines missing on this side render as
// blank rows so both columns stay aligned.
function sideNodes(lines, side, onlyChanges) {
  return withGaps(lines, onlyChanges, (line) => {
    if (line.type === 'eq') return el('div', {}, line.text);
    if (line.type === 'mod') {
      return el('div', { dataset: { change: '' } }, ...line.parts
        .filter((p) => p.op === 'eq' || (side === 'old' ? p.op === 'del' : p.op === 'add'))
        .map((p) => (p.op === 'eq' ? p.value : el(p.op === 'add' ? 'ins' : 'del', {}, p.value))));
    }
    const mine = (side === 'old' && line.type === 'del') || (side === 'new' && line.type === 'add');
    return mine ? el('div', { class: line.type, dataset: { change: '' } }, line.text) : el('div', {}, '');
  });
}

function logView(log) {
  if (!log.length) return null;
  const rows = log.slice().reverse().map((e) => el('tr', {},
    el('td', {}, new Date(e.t).toLocaleString()),
    el('td', { class: e.ok ? '' : (e.offline ? 'offline' : 'error') }, e.ok ? (e.changed ? (e.alerted ? 'Changed, alerted' : 'Changed') : 'No change') : e.error,
      e.note ? el('div', { class: 'hint' }, e.note) : null),
    el('td', { class: 'muted' }, e.via === 'live' ? 'live' : ''),
    el('td', { class: 'muted' }, `${(e.ms / 1000).toFixed(1)} s`)));
  return el('details', { class: 'log' },
    el('summary', {}, `Check log (last ${log.length})`),
    el('table', { class: 'log' }, el('tbody', {}, ...rows)));
}

// ---------------------------------------------------------------------------
// Add / edit form

function intervalParts(minutes) {
  if (minutes % 1440 === 0) return [minutes / 1440, 1440];
  if (minutes % 60 === 0) return [minutes / 60, 60];
  return [minutes, 1];
}

// Stops on the "how often" slider, in minutes: 1 minute up to 1 week.
const INTERVAL_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 4320, 10080];

// A range slider that moves through INTERVAL_STEPS and stays in sync with the
// number and unit fields, which still accept any value.
function intervalSlider(every, unit, minMinutes) {
  const allowed = INTERVAL_STEPS.filter((m) => m >= minMinutes);
  const steps = allowed.length ? allowed : INTERVAL_STEPS.slice(-1);
  const label = (m) => { const s = formatInterval(m); return s[0].toUpperCase() + s.slice(1); };
  const slider = el('input', { type: 'range', min: 0, max: steps.length - 1, step: 1, 'aria-label': 'How often to check' });
  const fromFields = () => {
    const minutes = Number(every.value) * Number(unit.value);
    if (!(minutes > 0)) return;
    let best = 0;
    steps.forEach((m, i) => {
      if (Math.abs(Math.log(m / minutes)) < Math.abs(Math.log(steps[best] / minutes))) best = i;
    });
    slider.value = String(best);
    slider.setAttribute('aria-valuetext', label(minutes));
  };
  slider.addEventListener('input', () => {
    const minutes = steps[Number(slider.value)];
    const [n, u] = intervalParts(minutes);
    every.value = String(n);
    unit.value = String(u);
    slider.setAttribute('aria-valuetext', label(minutes));
  });
  every.addEventListener('input', fromFields);
  unit.addEventListener('change', fromFields);
  fromFields();
  return el('div', { class: 'interval-slider' }, slider,
    el('div', { class: 'slider-ends hint' }, el('span', {}, label(steps[0])), el('span', {}, label(steps[steps.length - 1]))));
}

// Selector lines: "css selector", "xpath://expr" or "json:$.path", optionally
// ending in " @attr".
function selectorsToText(selectors) {
  const prefix = { xpath: 'xpath:', json: 'json:' };
  return selectors.map((s) => (prefix[s.type] || '') + s.expr + (s.attr ? ` @${s.attr}` : '')).join('\n');
}

function textToSelectors(text) {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    if (line.startsWith('json:')) return { type: 'json', expr: line.slice(5).trim() };
    let attr;
    const m = /\s@([A-Za-z_:][\w:.-]*)$/.exec(line);
    if (m) {
      attr = m[1];
      line = line.slice(0, m.index).trim();
    }
    const sel = line.startsWith('xpath:') ? { type: 'xpath', expr: line.slice(6).trim() } : { type: 'css', expr: line };
    if (attr) sel.attr = attr;
    return sel;
  });
}

function unitSelect(value) {
  const s = el('select', {},
    el('option', { value: '1' }, 'minutes'), el('option', { value: '60' }, 'hours'), el('option', { value: '1440' }, 'days'));
  s.value = String(value);
  return s;
}

function ruleRow(rule, onRemove) {
  const on = el('select', { 'aria-label': 'Which text' }, Object.entries(RULE_SOURCES).map(([k, v]) => el('option', { value: k }, v)));
  const type = el('select', { 'aria-label': 'Rule' }, Object.entries(RULE_TYPES).filter(([k]) => k !== 'any').map(([k, v]) => el('option', { value: k }, v.label)));
  const value = el('input', { value: rule.value || '', 'aria-label': 'Value' });
  // Number rules can say which number to read, as a regex whose first group
  // (or whole match) holds it. Empty means the first number in the text.
  const find = el('input', {
    class: 'find',
    value: rule.find || '',
    'aria-label': 'Which number',
    placeholder: 'Which number: leave empty for the first, or a regex like Price:\\s*(\\S+)',
    spellcheck: 'false',
  });
  on.value = rule.on || 'text';
  type.value = rule.type || 'contains';
  const sync = () => {
    const spec = RULE_TYPES[type.value];
    const kind = spec.value;
    value.hidden = !kind;
    value.type = 'text';
    value.inputMode = kind === 'number' ? 'decimal' : 'text';
    value.placeholder = kind === 'regex' ? 'regular expression'
      : kind === 'number' ? (spec.numeric ? 'e.g. 1200 or $1,200' : 'number') : 'text';
    on.disabled = spec.compares === true || type.value === 'neverSeen' || spec.size === true;
    find.hidden = !spec.numeric;
  };
  type.addEventListener('change', sync);
  sync();
  const row = el('div', { class: 'rule' }, on, type, value,
    el('button', { type: 'button', 'aria-label': 'Remove rule', onclick: () => onRemove(row) }, '✕'),
    find);
  row.read = () => {
    const r = { on: on.value, type: type.value, value: value.hidden ? '' : value.value };
    if (!find.hidden && find.value.trim()) r.find = find.value.trim();
    return r;
  };
  return row;
}

const PRESETS = [
  ['Whole page', '', 'All the text on the page'],
  ['All links', 'a[href] @href', 'The address of every link, so new or removed links show up as changes'],
  ['Page title', 'title', 'The title shown in the browser tab'],
  ['Headings', 'h1, h2, h3', 'The page’s headings'],
  ['Description', 'meta[name="description"] @content', 'The page description that search engines show'],
];

function watchForm(watch) {
  const w = watch || {
    name: '', url: '', selectors: [], excludes: [], regexFilter: '', context: { expr: '', only: '' }, mode: 'fetch', renderDelaySeconds: 3,
    includeFrames: false, live: false, sendCookies: false, autoCookies: true, askToRender: true, onSignIn: 'notify', intervalMinutes: DEFAULT_INTERVAL_MINUTES,
    schedule: { type: 'interval', randomMaxMinutes: DEFAULT_INTERVAL_MINUTES * 2, window: { enabled: false, days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' } },
    historyLimit: DEFAULT_HISTORY, condition: { match: 'all', rules: [] }, notify: true, sound: false, labels: [],
  };
  const schedule = w.schedule || { type: 'interval', randomMaxMinutes: w.intervalMinutes * 2, window: { enabled: false, days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' } };
  const condition = normalizeCondition(w.condition);
  const [n, unit] = intervalParts(w.intervalMinutes);
  const [rn, runit] = intervalParts(schedule.randomMaxMinutes);

  const f = {
    name: el('input', { value: w.name, placeholder: 'Defaults to the site name' }),
    url: el('input', { type: 'url', value: w.url, required: true, placeholder: 'https://example.com/page' }),
    labels: el('input', { value: (w.labels || []).join(', '), placeholder: 'e.g. work, prices' }),
    selectors: el('textarea', { rows: 3, placeholder: '#price\n.status-banner\na.download @href\nxpath://table[1]//tr[2]' }),
    excludes: el('textarea', { rows: 2, placeholder: '.ad-banner\n.timestamp' }),
    regexFilter: el('input', { value: w.regexFilter, placeholder: 'Optional, e.g. \\$[\\d,.]+' }),
    contextExpr: el('input', { value: w.context?.expr || '', placeholder: 'Optional, e.g. /Cluster\\n(.+)/ or #account-name' }),
    contextOnly: el('input', { value: w.context?.only || '', placeholder: 'Optional, e.g. Test Cluster' }),
    scheduleType: el('select', {},
      el('option', { value: 'interval' }, 'Every'), el('option', { value: 'random' }, 'Randomly between')),
    every: el('input', { type: 'number', min: 1, value: String(n), required: true }),
    unit: unitSelect(unit),
    randomMax: el('input', { type: 'number', min: 1, value: String(rn) }),
    randomUnit: unitSelect(runit),
    windowOn: el('input', { type: 'checkbox', checked: schedule.window.enabled }),
    windowStart: el('input', { type: 'time', value: schedule.window.start }),
    windowEnd: el('input', { type: 'time', value: schedule.window.end }),
    days: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d, i) => el('input', { type: 'checkbox', value: String(i), checked: schedule.window.days.includes(i), 'aria-label': d })),
    mode: el('select', {},
      el('option', { value: 'fetch' }, 'Download the page without running its scripts (safer, faster)'),
      el('option', { value: 'tab' }, 'Open it in a hidden window so its scripts run (for dynamic pages)')),
    renderDelaySeconds: el('input', { type: 'number', min: 0, max: 60, value: String(w.renderDelaySeconds) }),
    includeFrames: el('input', { type: 'checkbox', checked: w.includeFrames }),
    live: el('input', { type: 'checkbox', checked: w.live }),
    sendCookies: el('input', { type: 'checkbox', checked: w.sendCookies }),
    autoCookies: el('input', { type: 'checkbox', checked: w.autoCookies !== false }),
    askToRender: el('input', { type: 'checkbox', checked: w.askToRender !== false }),
    onSignIn: el('select', {},
      el('option', { value: 'notify' }, 'Send me a notification'),
      el('option', { value: 'tab' }, 'Open the page in a new tab so I can sign in'),
      el('option', { value: 'pause' }, 'Pause the watch until I sign in'),
      el('option', { value: 'nothing' }, 'Do nothing (it still shows in the inbox)')),
    match: el('select', {}, el('option', { value: 'all' }, 'all'), el('option', { value: 'any' }, 'any')),
    notify: el('input', { type: 'checkbox', checked: w.notify }),
    sound: el('input', { type: 'checkbox', checked: w.sound }),
    soundName: el('select', { 'aria-label': 'Sound' },
      ...Object.entries(SOUNDS).map(([id, s]) => el('option', { value: id }, s.label))),
    speak: el('input', { type: 'checkbox', checked: w.speak === true }),
    historyLimit: el('input', { type: 'number', min: 2, max: 200, value: String(w.historyLimit) }),
    ignore: Object.fromEntries(['dates', 'numbers', 'case', 'whitespace', 'order'].map((k) => [k, el('input', { type: 'checkbox', checked: w.ignore?.[k] === true })])),
    ignoreLines: el('textarea', { rows: 2, placeholder: 'Last updated\n/^Visitors: \\d+$/' }),
    pauseAfterAlert: el('input', { type: 'checkbox', checked: w.pauseAfterAlert === true }),
    watchFormatting: el('input', { type: 'checkbox', checked: w.watchFormatting === true }),
    watchHtml: el('input', { type: 'checkbox', checked: w.watchHtml === true }),
    ignoreAttributes: el('input', { value: (w.ignoreAttributes || []).join(', '), placeholder: 'e.g. style, data-*, aria-*' }),
    watchScreenshot: el('input', { type: 'checkbox', checked: w.watchScreenshot === true }),
    screenshotThreshold: el('input', {
      type: 'number', min: 0.1, max: 50, step: 0.1, value: String(w.screenshotThreshold ?? 1),
    }),
  };
  f.ignoreLines.value = (w.ignore?.lines || []).join('\n');
  const policy = state.policy;
  if (policy?.disableRenderInTab || policy?.disableCookies) f.mode.querySelector('option[value="tab"]').disabled = true;
  if (policy?.disableLiveMode) f.live.disabled = true;
  const screenshotsBlocked = Boolean(policy?.disableScreenshots || policy?.disableRenderInTab || policy?.disableCookies);
  if (screenshotsBlocked) {
    f.watchScreenshot.checked = false;
    f.watchScreenshot.disabled = true;
  }
  if (policy?.disableCookies) {
    f.sendCookies.disabled = true;
    f.autoCookies.disabled = true;
  }
  if (policy?.minIntervalMinutes) f.every.title = `Your organization requires at least ${policy.minIntervalMinutes} minutes between checks`;
  f.selectors.value = selectorsToText(w.selectors);
  f.excludes.value = selectorsToText(w.excludes || []);
  f.mode.value = w.mode;
  f.scheduleType.value = schedule.type;
  f.onSignIn.value = SIGN_IN_ACTIONS.includes(w.onSignIn) ? w.onSignIn : 'notify';
  f.match.value = condition.match;
  f.soundName.value = soundName(w.soundName);

  const rules = el('div', { class: 'rules' });
  const addRule = (rule) => rules.append(ruleRow(rule, (row) => {
    row.remove();
    sync();
  }));
  condition.rules.forEach(addRule);

  async function previewSound() {
    const ctx = new AudioContext();
    try {
      await playSound(ctx, f.soundName.value);
    } finally {
      ctx.close();
    }
  }
  const soundRow = el('div', { class: 'inline sound-choice' }, f.soundName,
    el('button', { type: 'button', onclick: previewSound }, '▶ Preview'));
  const delayRow = el('label', { class: 'field' }, el('span', {}, 'Wait after load (seconds)'), f.renderDelaySeconds);
  const framesRow = el('label', { class: 'check' }, f.includeFrames,
    el('span', {}, 'Include content inside frames on the page',
      el('div', { class: 'hint' }, 'Only frames from sites you have allowed are read.')));
  const cookieRow = el('label', { class: 'check' }, f.sendCookies,
    el('span', {}, 'Send my cookies for this site',
      el('div', { class: 'hint' }, 'Needed for pages behind a login. Cookies only ever go to this site.')));
  const autoCookiesRow = el('label', { class: 'check' }, f.autoCookies,
    el('span', {}, 'Turn this on by itself if the page asks me to sign in',
      el('div', { class: 'hint' }, 'The check is tried once more with your cookies, and they stay on only if that gets past the sign-in page.')));
  const askToRenderRow = el('label', { class: 'check' }, f.askToRender,
    el('span', {}, 'Ask me before using a hidden tab if the page needs its scripts',
      el('div', { class: 'hint' }, 'When downloading gives only a placeholder like “your browser is not supported” or an empty page, it isn’t saved, and you’re asked what to do.')));
  const signInRow = el('label', { class: 'field' }, el('span', {}, 'If the page asks me to sign in'), f.onSignIn,
    el('span', { class: 'hint' }, 'This happens once, not on every check. After you sign in, checks pick up again by themselves.'));
  const ignoreAttributesRow = el('label', { class: 'field' }, el('span', {}, 'Attributes to ignore'), f.ignoreAttributes,
    el('span', { class: 'hint' }, 'Separate with commas. End a name with * to cover every attribute starting with it, like data-*. Use this for attributes that change on every visit.'));
  const thresholdRow = el('label', { class: 'field' }, el('span', {}, 'Count it as a change when at least this much of the picture differs (%)'), f.screenshotThreshold,
    el('span', { class: 'hint' }, '1% catches a changed price or button; raise it for pages with small moving parts like clocks or ads.'));
  const randomRow = el('span', { class: 'inline' }, 'and', f.randomMax, f.randomUnit);
  const sliderRow = intervalSlider(f.every, f.unit, policy?.minIntervalMinutes || 0);
  const windowRow = el('div', { class: 'field' },
    el('div', { class: 'inline' }, 'Between', f.windowStart, 'and', f.windowEnd),
    el('div', { class: 'days' }, ...f.days.map((d) => el('label', {}, d, d.getAttribute('aria-label')))));
  const matchRow = el('div', { class: 'inline' }, 'Alert when', f.match, 'of these are true:');
  const noRules = el('p', { class: 'hint' }, 'No rules: every change alerts you.');
  function sync() {
    delayRow.hidden = f.mode.value !== 'tab';
    framesRow.hidden = f.mode.value !== 'tab';
    cookieRow.hidden = f.mode.value === 'tab';
    autoCookiesRow.hidden = f.mode.value === 'tab' || f.sendCookies.checked || Boolean(policy?.disableCookies);
    askToRenderRow.hidden = f.mode.value === 'tab';
    randomRow.hidden = f.scheduleType.value !== 'random';
    windowRow.hidden = !f.windowOn.checked;
    soundRow.hidden = !f.sound.checked;
    ignoreAttributesRow.hidden = !f.watchHtml.checked;
    thresholdRow.hidden = !f.watchScreenshot.checked;
    matchRow.hidden = rules.children.length < 2;
    noRules.hidden = rules.children.length > 0;
  }
  f.mode.addEventListener('change', sync);
  f.scheduleType.addEventListener('change', sync);
  f.windowOn.addEventListener('change', sync);
  f.sendCookies.addEventListener('change', sync);
  f.sound.addEventListener('change', sync);
  f.watchHtml.addEventListener('change', sync);
  // Screenshots are taken of the hidden window, so turning them on picks it.
  f.watchScreenshot.addEventListener('change', () => {
    if (f.watchScreenshot.checked) f.mode.value = 'tab';
    sync();
  });
  f.mode.addEventListener('change', () => {
    if (f.mode.value !== 'tab') f.watchScreenshot.checked = false;
    sync();
  });
  sync();

  const error = el('p', { class: 'error', hidden: true });
  const showError = (text) => {
    error.hidden = false;
    error.textContent = text;
  };

  // "Pick on page": opens the page in a new tab with the same picker used to
  // create watches, showing the parts already chosen. What's picked there
  // fills in the two fields below; it's saved with the form's Save button.
  const pickLabel = watch?.selectors?.length ? 'Reselect on page' : 'Pick on page';
  const pickBtn = el('button', {
    type: 'button',
    class: 'pick',
    title: 'Opens the page so you can click the parts to watch, with the parts chosen now highlighted',
    onclick: async () => {
      if (state.picking) return stopPicking();
      error.hidden = true;
      const url = f.url.value.trim();
      try {
        if (!isHttpUrl(url)) throw new Error('Enter the page address first, starting with http:// or https://.');
        if (policy) checkSiteAllowed(policy, url);
      } catch (err) {
        return showError(err.message);
      }
      // Asked here, while there's still the click's user gesture.
      const granted = await requestAccess([url]).catch(() => false);
      if (!granted) return showError('Allow access to the site to pick parts on it.');
      const token = crypto.randomUUID();
      state.picking = token;
      pickBtn.textContent = 'Waiting for your picks… (click to stop)';
      try {
        await call('pickForForm', { url, token, selectors: f.selectors.value.split('\n'), excludes: f.excludes.value.split('\n') });
      } catch (err) {
        stopPicking();
        showError(err.message);
      }
    },
  }, pickLabel);
  function stopPicking() {
    state.picking = null;
    pickBtn.textContent = pickLabel;
  }
  const onPick = (message, sender) => {
    if (!form.isConnected) {
      chrome.runtime.onMessage.removeListener(onPick);
      return;
    }
    if (sender.id !== chrome.runtime.id || message?.target !== 'ui' || !state.picking || message.token !== state.picking) return;
    stopPicking();
    if (message.type !== 'picked') return;
    f.selectors.value = message.selectors.join('\n');
    f.excludes.value = message.excludes.join('\n');
    f.selectors.focus();
    f.selectors.scrollIntoView({ block: 'center' });
    const n = message.selectors.length;
    toast(`${n ? `Picked ${n} part${n > 1 ? 's' : ''}` : 'Watching the whole page'}. Click ${watch ? 'Save' : 'Add watch'} to keep it.`);
  };
  chrome.runtime.onMessage.addListener(onPick);

  const form = el('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      stopPicking();
      error.hidden = true;
      const url = f.url.value.trim();
      // Check the organization's rules before asking Chrome for access, so
      // access is never granted to a site that can't be watched.
      try {
        if (!isHttpUrl(url)) throw new Error('Enter a full http:// or https:// address.');
        if (policy) checkSiteAllowed(policy, url);
      } catch (err) {
        error.hidden = false;
        error.textContent = err.message;
        return;
      }
      // Ask for site access first, while we still have the click's user gesture.
      let granted = false;
      const screenshots = f.watchScreenshot.checked
        && !(await chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(() => false));
      try {
        granted = await requestAccess([url], { screenshots });
        if (!granted && screenshots) {
          showError('Screenshots need access to all sites, which Chrome only allows for screenshots of a tab. Allow it, or turn screenshots off.');
          return;
        }
      } catch {
        error.hidden = false;
        error.textContent = 'Enter a full http:// or https:// address.';
        return;
      }
      const data = {
        ...(watch || {}),
        name: f.name.value,
        url,
        labels: f.labels.value.split(',').map((l) => l.trim()).filter(Boolean),
        selectors: textToSelectors(f.selectors.value),
        excludes: textToSelectors(f.excludes.value).map(({ type, expr }) => ({ type, expr })),
        regexFilter: f.regexFilter.value,
        context: { expr: f.contextExpr.value, only: f.contextOnly.value },
        intervalMinutes: Number(f.every.value) * Number(f.unit.value),
        schedule: {
          type: f.scheduleType.value,
          randomMaxMinutes: Number(f.randomMax.value) * Number(f.randomUnit.value),
          window: {
            enabled: f.windowOn.checked,
            days: f.days.filter((d) => d.checked).map((d) => Number(d.value)),
            start: f.windowStart.value || '09:00',
            end: f.windowEnd.value || '17:00',
          },
        },
        mode: f.mode.value,
        renderDelaySeconds: Number(f.renderDelaySeconds.value),
        includeFrames: f.includeFrames.checked,
        live: f.live.checked,
        sendCookies: f.sendCookies.checked,
        autoCookies: f.autoCookies.checked,
        askToRender: f.askToRender.checked,
        onSignIn: f.onSignIn.value,
        condition: { match: f.match.value, rules: [...rules.children].map((r) => r.read()) },
        notify: f.notify.checked,
        sound: f.sound.checked,
        soundName: f.soundName.value,
        speak: f.speak.checked,
        historyLimit: Number(f.historyLimit.value),
        ignore: {
          ...Object.fromEntries(Object.entries(f.ignore).map(([k, box]) => [k, box.checked])),
          lines: f.ignoreLines.value.split('\n').map((l) => l.trim()).filter(Boolean),
        },
        pauseAfterAlert: f.pauseAfterAlert.checked,
        watchFormatting: f.watchFormatting.checked,
        watchHtml: f.watchHtml.checked,
        ignoreAttributes: f.ignoreAttributes.value,
        watchScreenshot: f.watchScreenshot.checked,
        screenshotThreshold: Number(f.screenshotThreshold.value),
      };
      try {
        const { id } = await call(watch ? 'updateWatch' : 'createWatch', { watch: data });
        if (!granted) toast('Saved. Site access was not granted, so checks will fail until you allow it.');
        else toast('Saved.');
        go(`#/w/${encodeURIComponent(id)}`);
      } catch (err) {
        error.hidden = false;
        error.textContent = err.message;
        if (granted) call('releaseUnusedAccess').catch(() => {});
      }
    },
  },
  el('h1', {}, watch ? `Edit ${watch.name}` : 'Add a watch'),
  policy && isManaged(policy) ? el('p', { class: 'banner' }, 'Some options are set by your organization and can’t be changed here.') : null,
  el('label', { class: 'field' }, el('span', {}, 'Page address'), f.url,
    el('span', { class: 'hint' }, 'Web pages, JSON, plain text, PDF files, RSS/Atom feeds and XML sitemaps are supported.')),
  el('label', { class: 'field' }, el('span', {}, 'Name'), f.name),
  el('label', { class: 'field' }, el('span', {}, 'Labels'), f.labels, el('span', { class: 'hint' }, 'Separate labels with commas.')),
  el('fieldset', {}, el('legend', {}, 'What to watch'),
    el('div', { class: 'pick-row' }, pickBtn,
      el('span', { class: 'hint' }, 'Click the parts on the live page, with the same highlighter used when adding a watch.')),
    el('div', { class: 'presets' }, el('span', { class: 'hint' }, 'Quick fill:'),
      ...PRESETS.map(([label, text, hint]) => el('button', {
        type: 'button',
        title: hint,
        onclick: () => {
          f.selectors.value = text;
          f.selectors.focus();
        },
      }, label))),
    el('label', { class: 'field' }, el('span', {}, 'Parts of the page (leave empty for the whole page)'), f.selectors,
      el('span', { class: 'hint' }, 'One CSS selector per line. Start a line with xpath: for XPath, or json: for a path in a JSON response such as json:$.items[*].price. End a line with @href, @src or another attribute name to watch that attribute instead of the text. Pick on page fills this in for you.')),
    el('label', { class: 'field' }, el('span', {}, 'Leave out'), f.excludes,
      el('span', { class: 'hint' }, 'Selectors for parts to ignore, such as ads or timestamps.')),
    el('label', { class: 'field' }, el('span', {}, 'Keep only text matching this regular expression'), f.regexFilter),
    el('label', { class: 'field' }, el('span', {}, 'Tell versions apart by'), f.contextExpr,
      el('span', { class: 'hint' }, 'For pages that show different things at the same address, like the cluster, account or region you last picked in the app. '
        + 'A CSS selector, xpath:…, or /regular expression/ over the page’s text (its first group is used). Each version is compared only with earlier ones that showed the same.')),
    el('label', { class: 'field' }, el('span', {}, 'Only check when it shows'), f.contextOnly,
      el('span', { class: 'hint' }, 'Optional. Checks where the text above doesn’t contain this are skipped and logged, not saved.')),
    el('div', { class: 'field' }, el('span', {}, 'Don’t count it as a change when only these differ'),
      el('div', { class: 'days' },
        el('label', {}, f.ignore.dates, 'Dates and times'),
        el('label', {}, f.ignore.numbers, 'Numbers'),
        el('label', {}, f.ignore.case, 'Upper/lower case'),
        el('label', {}, f.ignore.whitespace, 'Spacing'),
        el('label', {}, f.ignore.order, 'Order of lines'))),
    el('label', { class: 'field' }, el('span', {}, 'Ignore lines containing'), f.ignoreLines,
      el('span', { class: 'hint' }, 'One per line, any case. Write /pattern/ for a regular expression. Matching lines still show in the history but never count as a change on their own.')),
    el('label', { class: 'check' }, f.watchFormatting, el('span', {}, 'Also watch formatting',
      el('div', { class: 'hint' }, 'Counts a change when text turns bold or italic, becomes a heading, list or table, or its links, colors or sizes change, even if the words stay the same. Only formatting written into the page counts, not its stylesheets. Not used with the regular expression filter, or for PDFs, JSON and feeds.'))),
    el('label', { class: 'check' }, f.watchHtml, el('span', {}, 'Also watch the HTML',
      el('div', { class: 'hint' }, 'Counts a change when elements or their attributes change, even if the text doesn’t: a button becomes disabled, a class or image changes, a link points somewhere new, an element is added or removed.'))),
    ignoreAttributesRow,
    el('label', { class: 'check' }, f.watchScreenshot, el('span', {}, 'Also compare screenshots',
      el('div', { class: 'hint' }, screenshotsBlocked
        ? 'Your organization doesn’t allow screenshots.'
        : 'Takes a picture of the watched parts in the hidden window and counts a change when it looks different. Chrome only allows screenshots with access to all sites, so it asks for that once; it’s given back when no watch takes screenshots. Checks still only load the pages you chose.'))),
    thresholdRow),
  el('fieldset', {}, el('legend', {}, 'When to check'),
    el('div', { class: 'inline' }, f.scheduleType, f.every, f.unit, randomRow),
    sliderRow,
    el('label', { class: 'check' }, f.windowOn, el('span', {}, 'Only check during certain hours')),
    windowRow,
    el('label', { class: 'check' }, f.live,
      el('span', {}, 'Also check instantly while the page is open in a tab',
        el('div', { class: 'hint' }, 'Watches the open tab for changes and re-reads it right away.')))),
  el('fieldset', {}, el('legend', {}, 'How to load the page'),
    el('label', { class: 'field' }, f.mode),
    delayRow,
    framesRow,
    cookieRow,
    autoCookiesRow,
    askToRenderRow,
    signInRow),
  el('fieldset', {}, el('legend', {}, 'Alerts'),
    matchRow,
    rules,
    noRules,
    el('div', {}, el('button', {
      type: 'button',
      onclick: () => {
        addRule({ type: 'contains', on: 'text', value: '' });
        sync();
      },
    }, '+ Add rule')),
    el('label', { class: 'check' }, f.notify, el('span', {}, 'Desktop notification')),
    el('label', { class: 'check' }, f.sound, el('span', {}, 'Play a sound')),
    soundRow,
    el('label', { class: 'check' }, f.pauseAfterAlert, el('span', {}, 'Pause after the first alert',
      el('div', { class: 'hint' }, 'For one-off events, like a restock or a results page going up. Resume it any time.'))),
    el('label', { class: 'check' }, f.speak, el('span', {}, 'Read the change aloud',
      el('div', { class: 'hint' }, 'Only voices installed on this computer are used, never online voices.'))),
    el('label', { class: 'field' }, el('span', {}, 'Versions to keep'), f.historyLimit)),
  error,
  el('div', { class: 'row' },
    el('button', { class: 'primary', type: 'submit' }, watch ? 'Save' : 'Add watch'),
    el('button', {
      type: 'button',
      onclick: () => {
        stopPicking();
        // Gives back access asked for by "Pick on page" if nothing ends up using it.
        call('releaseUnusedAccess').catch(() => {});
        go(watch ? `#/w/${encodeURIComponent(watch.id)}` : '#/');
      },
    }, 'Cancel')));
  return form;
}

// Adds a list of addresses at once, all watched as whole pages with the same
// schedule. Each can be edited afterwards.
function addManyForm() {
  const policy = state.policy;
  const [n, unit] = intervalParts(Math.max(DEFAULT_INTERVAL_MINUTES, policy?.minIntervalMinutes || 0));
  const f = {
    urls: el('textarea', { rows: 8, required: true, placeholder: 'https://example.com/pricing\nhttps://example.org/status' }),
    labels: el('input', { placeholder: 'e.g. work, prices' }),
    every: el('input', { type: 'number', min: 1, value: String(n), required: true }),
    unit: unitSelect(unit),
    notify: el('input', { type: 'checkbox', checked: true }),
  };
  const error = el('p', { class: 'error', hidden: true });
  const fail = (text) => {
    error.hidden = false;
    error.textContent = text;
  };
  return el('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      const urls = [...new Set(f.urls.value.split('\n').map((l) => l.trim()).filter(Boolean))];
      if (!urls.length) return fail('Enter at least one address.');
      if (urls.length > 200) return fail('Add at most 200 pages at a time.');
      // Check every address and the organization's rules before asking
      // Chrome for access, so access is never granted to a site that can't be watched.
      for (const url of urls) {
        if (!isHttpUrl(url)) return fail(`“${url}” isn’t a full http:// or https:// address.`);
        try {
          if (policy) checkSiteAllowed(policy, url);
        } catch (err) {
          return fail(`${url}: ${err.message}`);
        }
      }
      // One prompt for all the sites, while we still have the click's user gesture.
      const granted = await requestAccess(urls).catch(() => false);
      const labels = f.labels.value.split(',').map((l) => l.trim()).filter(Boolean);
      const intervalMinutes = Number(f.every.value) * Number(f.unit.value);
      try {
        const { ids } = await call('createWatches', {
          watches: urls.map((url) => ({ url, labels, intervalMinutes, notify: f.notify.checked })),
        });
        toast(granted ? `Added ${ids.length} watch${ids.length === 1 ? '' : 'es'}.`
          : `Added ${ids.length}. Site access was not granted, so checks will fail until you allow it.`);
        go('#/');
      } catch (err) {
        fail(err.message);
        if (granted) call('releaseUnusedAccess').catch(() => {});
      }
    },
  },
  el('h1', {}, 'Add several pages'),
  el('label', { class: 'field' }, el('span', {}, 'Page addresses, one per line'), f.urls,
    el('span', { class: 'hint' }, 'Each page is watched in full. Open a watch afterwards to pick parts of the page or add alert rules.')),
  el('label', { class: 'field' }, el('span', {}, 'Labels'), f.labels, el('span', { class: 'hint' }, 'Separate labels with commas.')),
  el('div', { class: 'field' }, el('span', {}, 'Check every'), el('div', { class: 'inline' }, f.every, f.unit)),
  el('label', { class: 'check' }, f.notify, el('span', {}, 'Desktop notification')),
  error,
  el('div', { class: 'row' },
    el('button', { class: 'primary', type: 'submit' }, 'Add watches'),
    el('button', { type: 'button', onclick: () => go('#/') }, 'Cancel')));
}

// ---------------------------------------------------------------------------
// Settings

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function formatEvery(minutes) {
  if (minutes < 60) return `${minutes} minutes`;
  if (minutes === 60) return 'hour';
  if (minutes === 1440) return 'day';
  return `${minutes / 60} hours`;
}

async function settingsForm() {
  const s = await getSettings();
  const enabled = el('input', { type: 'checkbox', checked: s.errorAlerts.enabled });
  const after = el('input', { type: 'number', min: 1, max: 100, value: String(s.errorAlerts.after) });
  const every = el('input', { type: 'number', min: 1, max: 1440, value: String(s.errorAlerts.minIntervalMinutes) });
  const digest = el('input', { type: 'checkbox', checked: s.delivery.mode === 'digest' });
  const digestEvery = el('select', { 'aria-label': 'How often' },
    DIGEST_CHOICES.map((m) => el('option', { value: String(m) }, formatEvery(m))));
  digestEvery.value = String(s.delivery.digestEveryMinutes);
  const quietOn = el('input', { type: 'checkbox', checked: s.quietHours.enabled });
  const quietStart = el('input', { type: 'time', value: s.quietHours.start, 'aria-label': 'Quiet hours start' });
  const quietEnd = el('input', { type: 'time', value: s.quietHours.end, 'aria-label': 'Quiet hours end' });
  const quietDays = DAY_NAMES.map((d, i) => el('input', { type: 'checkbox', value: String(i), checked: s.quietHours.days.includes(i), 'aria-label': d }));
  const digestRow = el('div', { class: 'inline' }, 'At most one notification every', digestEvery);
  const quietRow = el('div', { class: 'field' },
    el('div', { class: 'inline' }, 'From', quietStart, 'to', quietEnd),
    el('div', { class: 'days' }, ...quietDays.map((d) => el('label', {}, d, d.getAttribute('aria-label')))));
  const sync = () => {
    digestRow.hidden = !digest.checked;
    quietRow.hidden = !quietOn.checked;
  };
  digest.addEventListener('change', sync);
  quietOn.addEventListener('change', sync);
  sync();

  return el('form', {
    id: 'settings-form',
    onsubmit: async (e) => {
      e.preventDefault();
      await call('saveSettings', {
        settings: {
          errorAlerts: { enabled: enabled.checked, after: Number(after.value), minIntervalMinutes: Number(every.value) },
          delivery: { mode: digest.checked ? 'digest' : 'instant', digestEveryMinutes: Number(digestEvery.value) },
          quietHours: {
            enabled: quietOn.checked,
            start: quietStart.value || '22:00',
            end: quietEnd.value || '07:00',
            days: quietDays.filter((d) => d.checked).map((d) => Number(d.value)),
          },
        },
      });
      toast('Settings saved.');
    },
  },
  el('h1', {}, 'Settings'),
  el('fieldset', {}, el('legend', {}, 'Change alerts'),
    el('label', { class: 'check' }, digest, el('span', {}, 'Combine alerts into one summary',
      el('div', { class: 'hint' }, 'Changes are still recorded right away. Only the notifications are bundled.'))),
    digestRow),
  el('fieldset', {}, el('legend', {}, 'Quiet hours'),
    el('label', { class: 'check' }, quietOn, el('span', {}, 'No notifications or sounds during these hours',
      el('div', { class: 'hint' }, 'Watches keep checking. What changed is sent as one summary when quiet hours end.'))),
    quietRow),
  el('fieldset', {}, el('legend', {}, 'Keyboard shortcuts'),
    el('table', { class: 'log shortcuts' }, el('tbody', {},
      ...[['j / k', 'Next / previous watch'], ['e', 'Edit'], ['c', 'Check now'], ['u', 'Mark read or unread'],
        ['n', 'Add a watch'], ['/', 'Search'], ['Alt+Shift+W', 'Pick parts of the current page to watch (any tab)']]
        .map(([k, v]) => el('tr', {}, el('td', {}, el('kbd', {}, k)), el('td', {}, v))))),
    el('p', { class: 'hint' }, 'Change the Alt+Shift+W shortcut at chrome://extensions/shortcuts.')),
  el('fieldset', {}, el('legend', {}, 'Error alerts'),
    el('label', { class: 'check' }, enabled, el('span', {}, 'Notify me when a watch keeps failing')),
    el('div', { class: 'inline' }, 'After', after, 'failed checks in a row, at most every', every, 'minutes')),
  el('div', { class: 'row' }, el('button', { class: 'primary', type: 'submit' }, 'Save')));
}

// ---------------------------------------------------------------------------
// Site access: the sites Chrome lets the extension read, which watches use
// each one, and buttons to allow or revoke access.

const ALL_SITES = '<all_urls>';

// Lists watches as links; past the first few, the rest fold away.
function watchLinks(watches, shown = 5) {
  if (!watches.length) return el('span', { class: 'muted' }, 'No watches');
  const item = (w) => el('li', {},
    el('a', { href: `#/w/${encodeURIComponent(w.id)}` }, w.name),
    w.paused ? el('span', { class: 'muted' }, ' (paused)') : null);
  const cut = watches.length > shown + 1 ? shown : watches.length;
  return el('div', {},
    el('ul', { class: 'site-watches' }, ...watches.slice(0, cut).map(item)),
    cut < watches.length ? el('details', { class: 'site-more' },
      el('summary', {}, `and ${watches.length - cut} more`),
      el('ul', { class: 'site-watches' }, ...watches.slice(cut).map(item))) : null);
}

function siteAllowedByPolicy(pattern) {
  try {
    if (state.policy) checkSiteAllowed(state.policy, pattern.replace(/\*$/, ''));
    return true;
  } catch {
    return false;
  }
}

// Asks Chrome for access. Must run straight from a click, before any other
// await, or Chrome refuses to show its prompt.
function askChrome(patterns) {
  return chrome.permissions.request({ origins: patterns }).catch((e) => {
    toast(e.message);
    return false;
  });
}

async function revokeSite(row) {
  const active = row.watches.filter((w) => !w.paused);
  const pause = el('input', { type: 'checkbox', checked: active.length > 0 });
  const body = row.watches.length ? [
    el('p', {}, `${row.watches.length === 1 ? 'This watch uses' : `These ${row.watches.length} watches use`} ${row.label}. They stay saved, with their history, but can't be checked until you allow the site again:`),
    watchLinks(row.watches),
    active.length ? el('label', { class: 'check' }, pause, el('span', {}, 'Pause them too',
      el('div', { class: 'hint' }, 'Otherwise each check fails and, after a few, you get an error alert.'))) : null,
  ] : [el('p', {}, `No watch uses ${row.label}. You can allow it again here at any time.`)];
  if (!await dialog(`Revoke access to ${row.label}?`, body.filter(Boolean), 'Revoke access')) return;
  try {
    if (active.length && pause.checked) await call('bulk', { ids: active.map((w) => w.id), action: 'pause' });
    await call('revokeSite', { pattern: row.pattern });
    toast(`Access to ${row.label} revoked.`);
  } catch (err) {
    toast(err.message);
  }
  renderDetail();
}

async function revokeAllSites(screenshotWatches) {
  const body = [
    el('p', {}, 'Chrome only lets an extension take screenshots of a page with access to all sites, so it was asked for when you turned on screenshots for a watch. It is given back by itself once no watch takes screenshots.'),
    screenshotWatches.length
      ? el('p', {}, `Revoking it now stops screenshots for ${screenshotWatches.length === 1 ? 'this watch' : `these ${screenshotWatches.length} watches`}:`)
      : null,
    screenshotWatches.length ? watchLinks(screenshotWatches) : null,
    el('p', { class: 'hint' }, "Sites you allowed while this was on may show up below as needing access afterwards, because Chrome didn't record them separately. Allow them again from this page."),
  ];
  if (!await dialog('Revoke access to all sites?', body.filter(Boolean), 'Revoke access')) return;
  try {
    await call('revokeSite', { pattern: ALL_SITES });
    toast('Access to all sites revoked.');
  } catch (err) {
    toast(err.message);
  }
  renderDetail();
}

async function sitesPage() {
  const [{ origins = [] }, kept] = await Promise.all([chrome.permissions.getAll(), getKeptSites()]);
  const { broad, rows } = siteRows({ origins, watches: state.watches, kept });
  const missing = rows.filter((r) => !r.granted);

  const input = el('input', {
    type: 'text', id: 'site-input', placeholder: 'example.com or https://example.com/page',
    autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Site to allow',
  });
  const error = el('p', { class: 'error', hidden: true });
  const addForm = el('form', {
    class: 'site-add',
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      let pattern;
      // Check the address and the organization's rules first, so Chrome is
      // never asked about a site that can't be watched.
      try {
        const url = siteUrl(input.value);
        if (state.policy) checkSiteAllowed(state.policy, url);
        pattern = originPattern(url);
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
        return;
      }
      if (!await askChrome([pattern])) return;
      try {
        await call('keepSite', { pattern });
        input.value = '';
        toast('Access allowed. It stays until you revoke it here.');
        renderDetail();
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      }
    },
  },
  el('h2', {}, 'Allow a new site'),
  el('p', { class: 'hint' }, 'Grant access before you add watches for a site, e.g. to sign in and pick parts of its pages later. The whole site is allowed (every page on that address), but not its subdomains.'),
  el('div', { class: 'inline' }, input, el('button', { class: 'primary', type: 'submit' }, 'Allow')),
  error);

  const screenshotWatches = state.watches.filter((w) => w.watchScreenshot)
    .map((w) => ({ id: w.id, name: w.name || w.url, paused: !!w.paused }));
  const broadSection = broad.length ? el('div', { class: 'banner site-broad' },
    el('span', {},
      el('strong', {}, 'Access to all sites is on. '),
      broad.includes(ALL_SITES)
        ? `It's held for watches that compare screenshots (${screenshotWatches.length || 'none left'}). While it's on, Chrome counts every site as allowed, so sites can't be revoked one by one; the extension still only reads the sites listed below.`
        : 'It was granted on chrome://extensions. While it is on, sites can\'t be revoked one by one; the extension still only reads the sites listed below.'),
    broad.includes(ALL_SITES)
      ? el('button', { class: 'danger', onclick: () => revokeAllSites(screenshotWatches) }, 'Revoke')
      : null) : null;

  const allowMissing = missing.length > 1 ? el('button', {
    onclick: async () => {
      const allowed = missing.filter((r) => siteAllowedByPolicy(r.pattern));
      if (!allowed.length) {
        toast("Your organization doesn't allow these sites.");
        return;
      }
      if (!await askChrome(allowed.map((r) => r.pattern))) return;
      toast('Access allowed. Checking those watches now.');
      const ids = allowed.flatMap((r) => r.watches.filter((w) => !w.paused).map((w) => w.id));
      await call('bulk', { ids, action: 'checkNow' }).catch(() => {});
      renderDetail();
    },
  }, `Allow all ${missing.length} sites that need access`) : null;

  const status = (r) => {
    if (!r.granted) return el('span', { class: 'site-status need' }, 'Needs access');
    if (r.kept) return el('span', { class: 'site-status' }, 'Allowed by you');
    if (r.watches.length) return el('span', { class: 'site-status' }, 'Allowed for watches');
    return el('span', { class: 'site-status muted', title: 'No watch uses it, so it is given back the next time Chrome starts.' }, 'Not used');
  };
  const action = (r) => {
    if (!r.granted) {
      return el('button', {
        class: 'primary',
        onclick: async () => {
          if (!siteAllowedByPolicy(r.pattern)) {
            toast(`Your organization doesn't allow ${r.label}.`);
            return;
          }
          if (!await askChrome([r.pattern])) return;
          toast(`Access to ${r.label} allowed.`);
          for (const w of r.watches) if (!w.paused) call('checkNow', { id: w.id }).catch(() => {});
          renderDetail();
        },
      }, 'Allow');
    }
    // An all-sites grant covers this site anyway, so revoking it alone would
    // change nothing for its watches.
    const covered = broad.length > 0 && r.watches.length > 0;
    return el('button', {
      class: 'danger',
      disabled: covered,
      title: covered ? 'Access to all sites is on, which covers this site. Revoke that first.' : `Take away access to ${r.label}`,
      onclick: () => revokeSite(r),
    }, 'Revoke');
  };

  const table = rows.length ? el('table', { class: 'log sites-table' },
    el('thead', {}, el('tr', {}, el('th', {}, 'Site'), el('th', {}, 'Access'), el('th', {}, 'Watches that use it'), el('th', {}, ''))),
    el('tbody', {}, ...rows.map((r) => el('tr', { dataset: { pattern: r.pattern } },
      el('td', { class: 'site-name' }, r.label),
      el('td', {}, status(r)),
      el('td', {}, watchLinks(r.watches)),
      el('td', {}, action(r)))))) : el('p', { class: 'muted' }, "The extension can't read any site yet. Sites show up here as you add watches or allow them above.");

  return el('section', { class: 'sites' },
    el('h1', {}, 'Site access'),
    el('p', { class: 'hint' }, 'Open Page Watcher can only read the sites you allow. Access for a watch is asked for when you add it and given back when no watch uses the site any more. Sites you allow on this page stay allowed until you revoke them. Revoking never deletes a watch.'),
    broadSection,
    addForm,
    el('div', { class: 'row' }, el('h2', {}, `Sites (${rows.length})`), allowMissing),
    table);
}

// About

const DONATION_BTC = 'bc1qgkla5xl804l78dmukx80zerepgkxndmtk0pach';
const ISSUES_URL = 'https://github.com/miqueet/open-page-watcher/issues';

function externalLink(href, text) {
  return el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
}

function aboutSection() {
  const address = el('input', {
    type: 'text', readOnly: true, value: DONATION_BTC, class: 'btc-address',
    spellcheck: 'false', 'aria-label': 'Bitcoin address',
    onfocus: (e) => e.target.select(),
  });
  const copy = el('button', {
    type: 'button',
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(DONATION_BTC);
        toast('Bitcoin address copied.');
      } catch {
        address.focus();
        address.select();
        toast('Press Ctrl+C (or Cmd+C) to copy the selected address.');
      }
    },
  }, 'Copy');
  return el('section', { id: 'about', class: 'about' },
    el('h2', {}, 'About'),
    el('p', {}, `Open Page Watcher ${chrome.runtime.getManifest().version}. Free and open source under the MIT license.`),
    el('p', { class: 'about-links' },
      'Have an idea or found a problem? ',
      externalLink(`${ISSUES_URL}/new?template=feature_request.yml`, 'Request a feature'),
      ' · ',
      externalLink(`${ISSUES_URL}/new?template=bug_report.yml`, 'Report a bug'),
      ' · ',
      externalLink(ISSUES_URL, 'See all issues on GitHub')),
    el('p', {}, 'If you would like to support the developer, please feel free to donate here:'),
    el('div', { class: 'inline' }, el('span', {}, 'Bitcoin (BTC)'), address, copy));
}

// ---------------------------------------------------------------------------
// Toolbar

let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}

$('add').addEventListener('click', () => go('#/new'));
$('add-many').addEventListener('click', () => go('#/new-many'));
$('settings').addEventListener('click', () => go('#/settings'));
$('sites').addEventListener('click', () => go('#/sites'));
$('mark-all').addEventListener('click', () => call('markAllRead'));
$('search').addEventListener('input', (e) => {
  state.search = e.target.value;
  renderList();
});
for (const b of document.querySelectorAll('.filters button')) {
  b.addEventListener('click', () => {
    state.filter = b.dataset.filter;
    renderList();
  });
}

// A small modal form. Resolves to true when confirmed.
function dialog(title, body, confirmLabel) {
  return new Promise((resolve) => {
    const confirmBtn = el('button', { class: 'primary', type: 'submit' }, confirmLabel);
    const d = el('dialog', { class: 'dialog' },
      el('form', { method: 'dialog' },
        el('h2', {}, title),
        ...body,
        el('div', { class: 'row' },
          el('button', { type: 'button', onclick: () => d.close('cancel') }, 'Cancel'),
          confirmBtn)));
    d.addEventListener('close', () => {
      d.remove();
      resolve(d.returnValue === 'ok');
    });
    confirmBtn.value = 'ok';
    document.body.append(d);
    d.showModal();
  });
}

// Asks what to include, runs a test check and saves the diagnostics file.
async function downloadDiagnostics(watch, button) {
  const content = el('input', { type: 'checkbox', id: 'diag-content' });
  const addresses = el('input', { type: 'checkbox', id: 'diag-addresses' });
  const ok = await dialog('Download diagnostics', [
    el('p', { class: 'hint' }, 'Checks the page now, the way this watch does, without saving a version or alerting. '
      + 'The file lists the extension version, this watch’s settings, how the page was loaded, the frames and code editors found, '
      + 'what was captured (sizes and line counts), recent checks and errors. Cookies and anything typed into the page are never included.'),
    el('label', { class: 'check' }, content, el('span', {}, 'Include the captured text',
      el('div', { class: 'hint' }, 'Off: only its size, line counts and a fingerprint. Turn on only if the page holds nothing private.'))),
    el('label', { class: 'check' }, addresses, el('span', {}, 'Include page addresses and the watch name',
      el('div', { class: 'hint' }, 'Off: addresses become site-1, site-2… and paths are hidden.'))),
  ], 'Download');
  if (!ok) return;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Checking…';
  try {
    const { report } = await call('diagnoseWatch', {
      id: watch.id, includeContent: content.checked, includeAddresses: addresses.checked,
    });
    const day = new Date().toISOString().slice(0, 10);
    download(report, `open-page-watcher-diagnostics-${day}.json`);
    toast(report.testCheck.ok ? 'Diagnostics saved.' : `Diagnostics saved. The test check failed: ${report.testCheck.error}`);
  } catch (err) {
    toast(`Diagnostics failed: ${err.message}`);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

function saveFile(blob, name) {
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function download(data, name) {
  saveFile(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), name);
}

$('export').addEventListener('click', async () => {
  const protect = el('input', { type: 'checkbox', id: 'backup-protect' });
  const pw = el('input', { type: 'password', id: 'backup-password', autocomplete: 'new-password', minlength: 8, placeholder: 'At least 8 characters' });
  const pw2 = el('input', { type: 'password', id: 'backup-password2', autocomplete: 'new-password', placeholder: 'Type it again' });
  const fields = el('div', { class: 'field', hidden: true },
    el('label', { class: 'field' }, el('span', {}, 'Password'), pw),
    el('label', { class: 'field' }, el('span', {}, 'Confirm password'), pw2),
    el('p', { class: 'hint' }, "There's no way to recover a forgotten password."));
  const sync = () => {
    fields.hidden = !protect.checked;
    pw.required = protect.checked;
    pw2.setCustomValidity(protect.checked && pw.value !== pw2.value ? "The passwords don't match" : '');
  };
  protect.addEventListener('change', sync);
  pw.addEventListener('input', sync);
  pw2.addEventListener('input', sync);
  const withHistory = el('input', { type: 'checkbox', id: 'backup-history' });
  const withPages = el('input', { type: 'checkbox', id: 'backup-pages', checked: true });
  const pagesRow = el('label', { class: 'check', hidden: true }, withPages, el('span', {}, 'Include page copies and screenshots',
    el('div', { class: 'hint' }, 'Needed for the Visual, HTML and Screenshot views of older versions. Untick for a much smaller file with just the text.')));
  withHistory.addEventListener('change', () => { pagesRow.hidden = !withHistory.checked; });
  const ok = await dialog('Export watches', [
    el('p', { class: 'hint' }, 'Saves your watches and settings to a file on this computer.'),
    el('label', { class: 'check' }, withHistory, el('span', {}, 'Include saved versions (history)',
      el('div', { class: 'hint' }, "Each watch's saved versions, so its history and changes can be reviewed after importing. The check log is not included."))),
    pagesRow,
    el('label', { class: 'check' }, protect, el('span', {}, 'Protect the file with a password',
      el('div', { class: 'hint' }, 'Recommended if the file will leave this computer. Your watched addresses can be sensitive.'))),
    fields,
  ], 'Export');
  if (!ok) return;
  try {
    const { data } = await call('exportAll');
    if (withHistory.checked) {
      // Read here rather than in the background page: with page copies and
      // screenshots the history can be larger than one message may be.
      data.history = {};
      for (const w of data.watches) {
        const versions = exportHistory(await getHistory(w.id), { pages: withPages.checked });
        if (versions.length) data.history[w.id] = versions;
      }
    }
    const day = new Date().toISOString().slice(0, 10);
    if (protect.checked) {
      toast('Encrypting…');
      download(await encryptBackup(data, pw.value), `open-page-watcher-${day}-protected.json`);
    } else {
      download(data, `open-page-watcher-${day}.json`);
    }
    toast('Exported.');
  } catch (err) {
    toast(`Export failed: ${err.message}`);
  }
});

$('import').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    // Saved versions with page copies and screenshots make larger files.
    if (file.size > 300 * 1024 * 1024) throw new Error('That file is too large');
    let data = JSON.parse(await file.text());
    if (isEncrypted(data)) {
      const pw = el('input', { type: 'password', id: 'import-password', autocomplete: 'current-password', required: true });
      if (!await dialog('Password-protected file', [el('label', { class: 'field' }, el('span', {}, 'Password'), pw)], 'Unlock')) return;
      data = await decryptBackup(data, pw.value);
    }
    const includeSettings = Boolean(data?.settings) && await dialog('Import settings too?', [
      el('p', {}, 'This file also has settings (alerts, quiet hours). Replace your current settings with them?'),
    ], 'Replace settings');
    // Saved versions are sent separately below, so they're left out here.
    const res = await call('importAll', { data: { ...data, history: undefined }, includeSettings });
    // Saved versions go a few at a time, so no message gets too large.
    const history = historyInFile(data);
    let versions = 0;
    let historyFailed = 0;
    if (history.size) toast('Importing saved versions…');
    for (const [fileId, id] of res.ids || []) {
      const list = history.get(fileId);
      if (!list) continue;
      for (let i = 0; i < list.length; i += IMPORT_BATCH) {
        try {
          versions += (await call('importHistory', { id, entries: list.slice(i, i + IMPORT_BATCH) })).added;
        } catch {
          historyFailed++;
        }
      }
    }
    const parts = [`Imported ${res.imported} watch${res.imported === 1 ? '' : 'es'}`];
    if (versions) parts.push(` with ${versions} saved version${versions === 1 ? '' : 's'}`);
    if (res.skipped.length) parts.push(`, skipped ${res.skipped.length}`);
    if (historyFailed) parts.push(`. Some saved versions couldn't be imported`);
    toast(`${parts.join('')}. Open each one and click Allow to grant site access.`);
  } catch (err) {
    toast(`Import failed: ${err.message}`);
  }
});

// Keyboard: j/k move through the list, e edits, c checks now,
// u toggles read, / searches, n adds a watch.
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input, textarea, select, dialog, [contenteditable]')) return;
  const { id } = route();
  const list = visibleWatches();
  const at = list.findIndex((w) => w.id === id);
  const move = (dir) => {
    const next = list[Math.min(list.length - 1, Math.max(0, at < 0 ? 0 : at + dir))];
    if (next) go(`#/w/${encodeURIComponent(next.id)}`);
  };
  const current = list[at];
  const actions = {
    j: () => move(1),
    k: () => move(-1),
    e: () => current && go(`#/w/${encodeURIComponent(current.id)}/edit`),
    c: () => current && call('checkNow', { id: current.id }).catch((err) => toast(err.message)),
    u: () => current && call('setRead', { id: current.id, read: current.unread }),
    n: () => go('#/new'),
    '/': () => $('search').focus(),
  };
  if (!Object.hasOwn(actions, e.key)) return;
  e.preventDefault();
  actions[e.key]();
});

// ---------------------------------------------------------------------------

// No internet, or a Wi-Fi sign-in page answering instead of websites:
// checks wait, and this says so (src/lib/network.js).
async function renderConnection() {
  const conn = connectionState((await chrome.storage.local.get('connection')).connection);
  const box = $('connection');
  box.hidden = !conn.offline;
  if (!conn.offline) return box.replaceChildren();
  const since = conn.since ? ` (since ${timeAgo(conn.since)})` : '';
  box.replaceChildren(
    el('span', {},
      el('strong', {}, conn.reason === 'portal'
        ? `This network is showing its own page instead of websites${since}.`
        : `No internet connection${since}.`),
      ' ',
      conn.reason === 'portal'
        ? 'It’s probably a Wi-Fi sign-in or captcha page. Checks are paused so that page isn’t saved as a change. Sign in to the network in a tab, and checks resume within a minute.'
        : 'Checks are paused: nothing is saved, and no errors or alerts are counted. Checks that came due meanwhile run within a minute of the connection coming back.'),
    el('button', {
      onclick: async (e) => {
        e.target.disabled = true;
        try {
          const { offline } = await call('retryConnection');
          toast(offline ? 'Still no working connection.' : 'Connected. Checking the watches that are due.');
        } catch (err) {
          toast(err.message);
        }
        e.target.disabled = false;
      },
    }, 'Try again'));
}

let renderQueued = false;
async function refresh() {
  [state.watches, state.policy] = await Promise.all([getWatches(), getPolicy()]);
  render();
  renderConnection();
}

function render() {
  // "#/unread" (from a combined alert) opens the inbox filtered to unread.
  if (location.hash === '#/unread') {
    state.filter = 'unread';
    history.replaceState(null, '', '#/');
  }
  renderList();
  // Don't wipe a form the user is typing in.
  const { edit, isNew, settings, isNewMany, sites } = route();
  if ((edit || isNew || settings || isNewMany || sites) && $('detail').querySelector('form') && (state.picking || document.activeElement?.closest('form'))) return;
  renderDetail();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'managed') refresh();
  if (area === 'local' && changes.connection) renderConnection();
});

onChanged((message) => {
  if (message.type === 'picked' || message.type === 'pickCancelled') return; // for the open form only
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    refresh();
  }, 100);
});

refresh();
