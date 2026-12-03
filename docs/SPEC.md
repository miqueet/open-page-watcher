# Open Page Watcher: feature and security spec

This is a clean-room implementation, written from scratch from the public
store listings, public documentation and observable behaviour of popular page
monitors. No code from any other extension was copied, decompiled or consulted.

For how to use each feature, with examples, see the
[documentation](README.md).

## Core features

| Feature | Open Page Watcher |
| --- | --- |
| Watch a whole page | Yes, "Watch whole page" in the popup or the right-click menu |
| Visual selector to watch parts of a page | Yes, click-to-select picker (multiple elements), with click-inside to exclude parts; reselect from the watch editor with current parts highlighted |
| CSS / XPath selection, exclusions | Yes, editable per watch, plus attributes (`a @href`) |
| Regex to extract matches | Yes, optional "keep only text matching" regex |
| Check schedule | Every 1 minute to every 7 days (slider or exact value), or random within a range, optionally only during set hours and days |
| Pages that need JavaScript to render | "Render in tab" mode opens the page in a hidden window, waits, extracts, closes it; can include frames |
| Live monitoring of an open tab | Yes, opt-in live mode re-reads the tab when its content changes |
| Conditions before alerting | Rule lists with all/any: text, regex, length, empty, never seen, number thresholds (once on crossing, or whenever past), changes by amount or percent, with an optional regex for which number, on new / added / removed / previous text |
| Ignore noise | Ignore dates, numbers, letter case or spacing when comparing |
| Inbox / watchlist with unread state | Yes, with filters, search, labels, bulk actions and keyboard shortcuts |
| Highlighted changes and history | Text, side-by-side, visual (sandboxed snapshot) and source views between any two saved versions |
| Pop-up, sound and spoken alerts | Desktop notification with a plain summary of the change, a choice of six built-in sounds (made locally, nothing downloaded), read aloud (on-device voices only), toolbar badge |
| Error alerts and check log | Alert after N failed checks in a row, and a log of the last 50 checks per watch |
| No internet and Wi-Fi sign-in pages | Checks pause while Chrome is offline or no watched site answers; a captive portal's page is never saved as a change over http; nothing is counted as failed, and due checks catch up once the connection is back. Detected with Chrome's online state and HEAD requests to up to 3 other https sites the user watches, never a third party (src/lib/network.js) |
| Feeds, PDFs, JSON | RSS/Atom and sitemaps one entry per line, PDF text, pretty-printed JSON |
| Pause, check now, edit, duplicate, delete | Yes |
| Import / export | JSON, optionally password protected, optionally with saved versions (history) |

More features found in other popular monitors (Visualping, Page Monitor,
changedetection.io), from their public listings and documentation:

| Feature | Seen in | Open Page Watcher |
| --- | --- | --- |
| Only alert when enough changed | Visualping (sensitivity), changedetection.io | "Lines changed is more than" a count or a percentage, as alert rules |
| Watch values in a JSON API | changedetection.io (JSONPath) | `json:` paths: names, `[n]`, `[*]` and `['key']`. No filters or scripts |
| Ignore lines containing text | changedetection.io | Plain text (any case) or `/regex/`, per watch |
| Ignore line order | changedetection.io (sort lines) | Yes |
| Stop after a change | Visualping | "Pause after the first alert" |
| Add many pages at once | Visualping, changedetection.io | "Add several": a list of addresses with shared labels and schedule |
| Export change history | Visualping | Download a watch's versions as CSV (cells that a spreadsheet would run as formulas are escaped) |
| Highlighted, visual and text comparisons | All of them | Yes (see above) |

Additions that common monitors don't offer as local features:

- Quiet hours, and combining alerts into one summary notification
- Spotting pages that ask you to sign in, turning on cookies for the watch once
  that gets past the sign-in page, and a choice of what to do (notify, open a
  tab to sign in, pause, or nothing)
- A chart of the first number on the page over time
- Telling versions apart by what the page shows ("Tell versions apart by"): for
  apps that show a different cluster, account or region at the same address.
  A selector, XPath or regex (first group) reads a short label; each version
  is compared only with the last version with the same label, the first one
  for a label is saved without an alert, and "Only check when it shows" skips
  (and logs) checks that show something else
- Opening the page with what changed highlighted (CSS Custom Highlight API)
- Formatting changes, per watch and off by default ("Also watch formatting").
  The extractor writes the text a second time with plain marks for headings,
  list items, quotes, table cells, bold, italic, strikethrough, code, links
  (with their address), underline, highlight, superscript/subscript, small/big,
  hidden (`hidden`, `display:none`, `visibility:hidden`) and inline-style or
  `<font>` colors, background colors and sizes. Stylesheets, class names and
  computed styles are left out on purpose: sites rename classes and retheme
  constantly, and a downloaded page has no styles applied, so they would mean
  false alerts. Not used with the regex filter, attribute selectors (their
  value is compared as is), PDFs, JSON or feeds. Versions saved before it was
  turned on have no formatting and are never a formatting change
- HTML changes, per watch and off by default ("Also watch the HTML"). It
  compares the elements and attributes of the snapshot already kept for the
  visual view (scripts, styles, event handlers and private form fields are
  never in it), with attributes sorted so their order doesn't count, and text
  left to the text comparison so its ignore options still hold. `nonce` is
  always ignored, and the user can ignore more by name or prefix (`data-*`).
  Summaries name what changed: "HTML changed: <button> gained disabled"
- Screenshot comparison, per watch and off by default ("Also compare
  screenshots"), for watches read in the hidden window. The watched parts are
  scrolled into view and captured with `chrome.tabs.captureVisibleTab`,
  cropped, scaled to at most 1000×2000 and kept as WebP for the ten most
  recent versions. A change is counted when at least the chosen percentage of
  pixels (default 1%) differs, or the area changes size. The Screenshot tab
  outlines the changed areas. See the security model for the permission it
  needs
- Organization policy through Chrome managed storage ([enterprise.md](enterprise.md))

## Deliberately left out

These features, common in other monitors, need data to leave your machine or a
vendor account, so they are not included:

- Cloud monitors, account login and cross-device sync
- Email, SMS, mobile push, Slack, Discord, Teams and webhook alerts
- AI summaries of changes
- Remote configuration, analytics, telemetry and crash reporting

These run on the device but were left out as security trade-offs:

- Macros (scripted clicks and typing before a check), because they act as the
  signed-in user on the page
- Custom JavaScript selectors and conditions, because they would mean running
  user-supplied code with the extension's privileges
- Proxies, custom request headers and POST requests: headers would mean
  storing tokens next to the watches, and proxies send pages through a third
  party
- Crawling a whole site for new pages: it would need access to more than the
  pages the user picked

## Security model

1. **No servers.** The extension talks only to the pages you choose to watch.
   There is no backend, account, analytics, or update channel other than the
   Chrome Web Store / your own install.
2. **Least privilege.** Install-time permissions are `storage`,
   `unlimitedStorage`, `alarms`, `notifications`, `offscreen`, `activeTab`,
   `scripting`, `contextMenus` and `tts`. There are **no install-time host
   permissions**. Access to a site is requested per origin, when you add a watch
   for it (after checking organization policy), and released when you delete
   the last watch on that origin, cancel the picker, or a save fails. Access no
   watch uses is also cleaned up when the browser starts. The exception is a
   site the user allowed on the Site access page (stored as `keptSites`): it
   stays until revoked there or on `chrome://extensions`, and is dropped at
   browser start if organization policy now blocks it. The Site access page
   lists every grant with the watches that depend on it and can revoke any of
   them.
   The one exception is screenshot comparison: `captureVisibleTab` only works
   with `<all_urls>` (or `activeTab`, which a timer can't have). It is optional,
   asked for in the same prompt as the site when the user turns screenshots on
   for a watch, released as soon as no watch uses screenshots (and at browser
   start), and can be ruled out by organization policy (`disableScreenshots`).
   While it is held it never counts as access to a site: checks, redirects and
   frames still need the site's own grant or a watch the user added for it, and
   only the hidden window the extension opened for the watched page is
   captured.
3. **No remote code.** Manifest V3, no `eval`, no CDN scripts, no build step and
   no third-party dependencies (the PDF reader is written from scratch). Every
   file in `src/` is the code that runs.
4. **Strict CSP** on extension pages: `script-src 'self'; object-src 'none';
   base-uri 'none'`.
5. **Fetched pages never execute.** In the default mode pages are downloaded
   with `fetch` and parsed with `DOMParser` in an offscreen document. Parsed
   documents do not run scripts or load subresources. Text is shown with
   `textContent` only.
   In a hidden tab, code editors (CodeMirror, Monaco, Ace) keep their text in
   their own data, which only page scripts can reach, so `readEditors`
   (`src/lib/editors.js`) runs in the page's world (`world: 'MAIN'`) to read
   it. It takes nothing but a size limit and calls only the editors' read
   methods. For Monaco bundled with no reachable data, it selects all in the
   editor and dispatches a synthetic `copy` event carrying its own
   `DataTransfer`, reading what the editor's copy handler writes there (the
   system clipboard is never touched; hidden window only; the text must
   contain the drawn lines in order). Its result is treated as untrusted text (capped, never run,
   only stored and compared). The extractor itself still runs in the
   extension's isolated world. It never runs in live mode, never in frames the
   user hasn't allowed, and organization policy can turn it off
   (`disableEditorReading`).
6. **Snapshots are inert.** The visual view shows a captured snapshot that has
   been stripped of scripts, event handlers, forms, frames, media, styles and
   every attribute except a short safe list, inside an `<iframe sandbox="">`
   (no scripts, no same-origin access) with a CSP that blocks all network loads.
7. **Cookies only where needed, and only to the watched site.** Each watch has
   a "send my cookies" switch for pages behind a sign-in. It starts off, and
   while it is off requests use `credentials: "omit"`. When a check without
   cookies lands on a sign-in page (an HTTP 401, a redirect to a sign-in
   address, or a password or username field where the watched content should
   be), it is tried once more with cookies, and the switch is turned on only if
   that gets past the sign-in page. That is logged, shown on the watch, and can
   be turned off per watch. Cookies only go to the watched page's own site.
   Sign-in pages are never saved as versions; instead the watch does what the
   user chose (notify, open the page in a tab, pause, or nothing), once until a
   check gets through again. Render-in-tab mode always loads the page as the
   signed-in user, so the organization setting that forces cookies off also
   turns render-in-tab and the automatic switch off.
   Downloads ask without following redirects first. A redirect that leads to
   a site the extension has no access to (typically a single sign-on host)
   can't be followed, so it counts as a sign-in page; timer checks then don't
   follow it again until the page stops redirecting, which keeps Chrome from
   logging a blocked request on every check. Checks the user starts still
   follow it. The sign-in banner also offers reading the page in a hidden tab.
   A downloaded page that only works with scripts (a "browser not supported"
   or "enable JavaScript" placeholder, an empty app mount point such as
   `#root`, or selected parts missing from a near-empty page with scripts) is
   never saved as a version. The user is asked once, per watch, whether to read
   it in a hidden tab, try again with cookies, or keep it as downloaded; nothing
   is escalated without that answer. The first version read the new way is a
   new starting point and doesn't alert.
8. **Bounded work.** Requests time out after 30 seconds, downloaded pages over
   25 MB and PDFs over 20 MB are rejected (stopped as soon as they pass the
   limit, or before downloading when the server announces a bigger size), watched text over 2 million characters is
   refused, snapshots are capped at 300 KB, history and logs are capped per
   watch, and only `http:` / `https:` URLs are accepted. PDF decompression and
   interpretation stop at fixed caps, and JSON that would balloon when
   pretty-printed is kept as sent. A redirect must stay on the same host or a
   site the user has allowed, and on a site the organization allows.
9. **Validated messages.** The service worker accepts UI requests only from its
   own extension pages. From a web page, only the extension's own injected
   scripts can send anything: the picker's selectors and a "something changed"
   ping in live mode. A picker save is accepted only from the document the
   picker was started in, for the address it had then (the page can't swap it
   with `pushState`), and the picker ignores synthetic clicks and key presses,
   so the page can't pick or save for the user. A picker opened from the watch
   editor ("Pick on page") gets its starting selectors and a one-time token in
   the extension's isolated world; its picks only fill in the editor's fields
   and are saved by the editor's own Save. Every field is validated.
10. **Scripts injected into pages are small and passive.** The picker runs only
    when you start it; the live-mode observer only reports that the page
    changed; the highlighter only adds a CSS highlight. When a watch reads a
    page, it can read element text and attributes plus a short list of safe
    properties (such as an image's `currentSrc`), never `document.cookie` or
    storage. Password, hidden and file inputs are always skipped, and in live
    mode (the user's own tab) no form field or editable area is read at all,
    incognito tabs are never read, and a check is dropped if the tab has moved
    to another page.
11. **Local data only.** Watches, history and logs live in
    `chrome.storage.local`. Backups are files you save yourself, and can be
    encrypted with AES-256-GCM using a key derived from your password with
    PBKDF2-SHA-256 (600,000 iterations). Imported encrypted files with
    unreasonable key-derivation settings are refused.
12. **Spoken alerts stay on the device.** Only Chrome's own voices with
    `remote: false` are used (not voices supplied by other extensions), so
    change text is never sent to an online speech service.
13. **Organization policy wins.** Settings from Chrome managed storage (allowed
    and blocked sites, no cookies, no render-in-tab, no live mode, minimum
    interval, maximum watches) are applied when a watch is saved, when it is
    scheduled, and again at every check. Site entries are matched the way the
    browser writes host names (punycode, no trailing dot), and an entry that
    can't be read matches nothing.

## Architecture

- `src/background.js`: service worker. Schedules checks with one `alarms` tick
  per minute, runs due checks, compares, evaluates rules, records history and
  logs, and delivers or holds alerts.
- `src/offscreen.*`: parses fetched HTML and XML with `DOMParser` and plays
  alert sounds.
- `src/lib/extract.js`: self-contained extraction function used both in the
  offscreen document and inside a rendered tab.
- `src/lib/editors.js`: reads code editors' full text in hidden tabs.
- `src/lib/diagnostics.js`: the per-watch diagnostics file (redacted by default).
- `src/lib/network.js`: telling a missing connection or a Wi-Fi sign-in page from a broken page.
- `src/lib/pdf.js`: dependency-free PDF text extraction.
- `src/lib/feeds.js`: RSS, Atom and sitemap reading.
- `src/lib/diff.js`: Myers diff (lines, then words).
- `src/lib/formatting.js`, `src/lib/markup.js`, `src/lib/shots.js`: formatting,
  HTML and screenshot comparison.
- `src/lib/conditions.js`: alert rules.
- `src/lib/jsonpath.js`: the JSON path subset (parsed, never evaluated).
- `src/lib/csv.js`: CSV export of saved versions.
- `src/lib/history.js`: saved versions in backup files (export, validation on import, merging).
- `src/lib/alerts.js`: change summaries, quiet hours and combined alerts.
- `src/lib/policy.js`: organization policy.
- `src/lib/sites.js`: the Site access list (which sites are allowed, kept, or
  needed, and by which watches).
- `src/lib/signin.js`: spotting sign-in pages.
- `src/lib/backup.js`: password-protected backups.
- `src/lib/highlight.js`: highlights changes on an opened page.
- `src/picker.js`: injected on demand via `activeTab` to select elements.
- `src/live.js`: live-mode observer, injected only into tabs showing a watched
  page with live mode on.
- `src/ui/`: popup and inbox pages, including the sandboxed visual view and the
  number chart.
