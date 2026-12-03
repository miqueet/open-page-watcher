# Troubleshooting

Start with the watch's **check log** (bottom of the watch page). It says, for
every check, whether it worked, whether the page changed and whether it
alerted.

## Error messages

| Message | What it means | What to do |
| --- | --- | --- |
| Access to this site has not been granted. Open the watch and click Allow. | Chrome hasn't given the extension access to this site (or it was removed) | Click **Allow** on the watch, or on its site in [Site access](site-access.md) |
| None of the selected elements were found on the page | Your selectors don't match anything any more, usually after a redesign; or the content only appears once scripts run | Use **Reselect on page** in the editor. If the element exists in the browser but not in "View page source", use a [hidden tab](loading-pages.md#hidden-tab) |
| Selector error: … | A CSS selector or XPath expression isn't valid, or the XPath returns something other than elements, text or attributes (like `count()`) | Fix it in the editor; test it in the console as shown in [Selectors](selectors.md#testing-a-selector-before-you-save) |
| None of the JSON paths matched anything | The `json:` paths point at keys that aren't in the response | Open the address in a tab to see the JSON and check the path, including case |
| JSON path "…": … | The path isn't in the supported subset | See [JSON paths](selectors.md#json-paths) |
| JSON paths only work when the page is downloaded, not opened in a tab | `json:` paths with hidden-tab or live mode | Switch to **Download** and turn live mode off |
| The page asked you to sign in… | The check landed on a sign-in page | Sign in to the site in Chrome, then **Check now**. See [Pages behind a sign-in](loading-pages.md#pages-behind-a-sign-in) |
| The page needs its scripts to run to show its content: … | Downloading gave a placeholder or an empty app shell | Answer the question on the watch: hidden tab, cookies, or keep as downloaded |
| The site answered with HTTP 403 / 404 / 500… | The server refused or failed. 404: the page moved. 403: the site blocks automated visits or needs a sign-in. 429: too many requests | 404: update the address. 403: try **Send my cookies** or a hidden tab. 429 or 5xx: check less often |
| No internet connection. Nothing was saved… | In the check log, in grey. The computer had no working connection when this check ran | Nothing. The check runs again once the connection is back. See [No internet or a Wi-Fi sign-in page](#no-internet-or-a-wi-fi-sign-in-page) |
| The network showed its own page instead… | In the check log, in grey. The network answered with its own page, usually a Wi-Fi sign-in or captcha page | Open any website in a tab, sign in to the network, then click **Try again** on the inbox banner |
| Couldn't connect to example.com… | This site couldn't be reached while other sites could | If the site is only reachable at work or over a VPN, connect to it. Otherwise the site may be down; it usually comes back |
| The site took longer than 30 seconds to respond | The site is slow or down | Usually temporary. If it keeps happening, check less often |
| The page took longer than 45 seconds to load | Hidden-tab mode: the page never finished loading | Try Download mode, or a shorter wait |
| The page is larger than 25 MB | Too big to download and read safely | Click **Read it in a hidden tab** on the watch: a hidden tab has no size limit. Or watch a feed or API of the site instead |
| The PDF is larger than 20 MB | Too big to read safely | Watch a smaller file, or the page that links to it |
| The watched text is over 2 million characters | The selection is enormous | Select part of the page |
| The page redirected to …, which this watch doesn't have access to | The page sends visitors to another site, often a sign-in site | Usually a sign-in; see above. If the page really moved, change the address |
| The page redirected to a different site | Hidden-tab mode ended up on another site | Same as above |
| The tab no longer shows this page | Live mode: you navigated away while the check ran | Nothing; the next check works |
| Your organization doesn't allow watching … | Your IT policy blocks this site | Ask your IT team; see [For IT teams](enterprise.md) |
| Your organization allows at most N watches | IT policy limit | Delete watches you don't need |
| Invalid regular expression: … | The regex filter, a rule or an ignore entry isn't valid | Fix it; see [Regular expressions](regex.md) |
| No screenshot: The page kept moving or resizing while the screenshot was taken | In the watch's log. The page or the hidden window was still changing size during four tries | Nothing if it's rare; the text was still checked. If it's every check, the page animates: raise **Wait after load (seconds)**, or pick a part that holds still. See [When a screenshot is skipped](html-and-visual-changes.md#when-a-screenshot-is-skipped) |
| No screenshot: The screenshot didn't hold the whole watched area | In the watch's log. Chrome captured only part of the page, and the watched parts weren't all in it | Pick a smaller part, nearer the top of the page |
| Wrong password, or the file is damaged | Importing a protected backup | Check the password; it can't be recovered |
| That file is too large | Importing a file over 300 MB | Export again without **Include page copies and screenshots** |
| Some saved versions couldn't be imported | Importing a file with history. Usually a watch was deleted while its versions were still being imported | The watches themselves were imported. If you need every version, delete the new copies and import the file again |

## "It changed but I wasn't alerted"

1. **Is it paused?** Paused watches show in the Paused filter.
2. **Did the check see a change?** In the check log, "changed" means a new
   version was saved.
   - Not changed: the [ignore options](ignoring-noise.md) or the
     [regex filter](regex.md#1-keep-only-text-matching) may be hiding it, or
     the change is outside your selected parts.
3. **Changed but not alerted:** your [alert rules](alerts.md) weren't met.
   Remember "all" needs every rule to hold. Number rules read the **first**
   number in the text.
4. **Alerted but no notification appeared:**
   - Quiet hours or "Combine alerts into one summary" are on (Settings).
   - **Desktop notification** is off for the watch.
   - Chrome isn't allowed to show notifications: check your operating
     system's notification settings for Chrome, and Do not disturb/Focus.
5. **The check hasn't run yet:** it may be outside its "only check during
   certain hours" window, or the computer was asleep. Chrome must be running
   for checks to happen.

## "I get alerts for changes I don't care about"

- Select less of the page, or [leave out](selectors.md#leave-out) the noisy
  part.
- Tick **Dates and times** or **Numbers** under "Don't count it as a change".
- Add the noisy lines to [Ignore lines containing](ignoring-noise.md#ignore-lines-containing).
- Add a rule like **Lines changed is more than** `2`.
- If the page alternates between a few versions, use
  ["Doesn't match any earlier version"](alerts.md#doesnt-match-any-earlier-version).
- If the page shows things in a random order, tick **Order of lines**.

## "The text I see in the browser isn't in the watch"

By default pages are read without running their scripts. Press **Ctrl+U** on the
page (View source) and search for the text. If it isn't there, the page builds it
with JavaScript: switch to **Open it in a hidden window** under "How to load the
page".

## "Only part of a config or code file is captured, without its indentation"

The file is shown in a code editor, which draws only the lines on screen. Use
**Open it in a hidden window** so the editor's whole text can be read; see
[Code editors](loading-pages.md#code-editors-config-files-scripts-queries). If
the editor sits inside a frame, also tick **Include content inside frames on
the page**. Still short? Download the diagnostics file (below) and look at
`testCheck.frames[].editors`: `"source": "model"`, `"page-data"` or `"copy"`
means the whole text was read, `"screen"` means only the drawn lines were.

## "I switched the app to another cluster (or account) and got an alert for everything"

The page's address didn't change, but what it shows did. Set **Tell versions
apart by** to something on the page that names what it shows, so each version
is compared with the last one that showed the same. Add **Only check when it
shows** to watch only one of them. See
[Examples: test or production at the same address](examples.md#23-an-app-that-shows-test-or-production-at-the-same-address).
The diagnostics file's findings say what the page showed for it.

## "The number alert reads the wrong number"

Number rules and the chart use the first number in the watched text unless the
rule's **Which number** box says otherwise. Type a regex there that finds the
number, such as `Price:\s*(\S+)`, or select just the number on the page.
See [Which number](alerts.md#which-number).

## No internet or a Wi-Fi sign-in page

When the connection drops, the inbox shows **No internet connection** at the
top, and checks pause instead of failing: nothing is saved, nothing alerts and
the "keeps failing" count doesn't go up. Once the connection is back (Chrome
reconnects, or another site you watch answers again), the checks that came due
meanwhile run within a minute. **Try again** checks right away.

On a hotspot, hotel or airport Wi-Fi that wants you to sign in or accept terms
first, the banner says **This network is showing its own page instead of
websites**. That page isn't saved as a change to your watches. Open any website
in a tab, sign in to the network, then click **Try again**.

The extension tells these apart from a broken page by asking up to 3 other
https sites you watch whether they answer; see
[How it works](how-it-works.md#no-internet-or-a-wi-fi-sign-in-page). With only
one site watched there's nobody else to ask, so a failure counts as usual
unless Chrome itself says it's offline.

## "Checks stopped while my computer was asleep"

Checks run inside Chrome. When the computer sleeps or Chrome is closed, no
checks run; due checks run soon after Chrome is back.

## Download diagnostics

Open the watch in the inbox and click **Diagnostics**. The extension checks the
page right away, the way the watch does, but saves nothing and sends no alert.
Then it downloads a JSON file describing:

- the extension and Chrome versions, and any organization policy in effect;
- the watch's settings (how the page is loaded, selectors, frames, filters,
  ignore options, alert rules) and its current state (last check, last error);
- `testCheck.findings`: a few plain sentences on what the test check found,
  to read first (for example "A monaco code editor's full text couldn't be
  read, so only the 56 lines it drew were kept (it scrolls further, so it
  holds more)", or "The page has 2 frame(s) that aren't read");
- the test check: whether the site is allowed, the HTTP status and content
  type (downloads) or load time (hidden tab), every frame that was read with
  its own frames, the code editors found and whether their whole text was
  read, how much was captured, and how long it took;
- for each code editor: every way the extension tried to read it and what
  happened (`attempts`, such as `"no monaco global"` or `"failed: …"`), how
  many lines it drew against how many it holds (`hints.drawnLines`,
  `hints.estimatedLines`, `hints.scrollsFurther`) and its input type; and for
  the page, whether the hidden window had focus, and which editor globals and
  frameworks (React, Angular, Vue, webpack) it uses, by name only;
- the last three saved versions and the last 15 checks.

It is built to be safe to share:

- **Captured text is left out** unless you tick **Include the captured text**.
  Without it the file only has sizes, line counts (blank and indented lines
  too) and a SHA-256 fingerprint, which is enough to tell whether two captures
  are the same.
- **Addresses are hidden** unless you tick **Include page addresses and the
  watch name**: every host becomes `site-1`, `site-2`… (the same host keeps the
  same name, so you can still tell frames from other sites apart), paths become
  `(path hidden)`, and the watch's name and labels are left out. Selectors,
  filters and rules are included as you wrote them.
- Cookies, request headers and anything typed into a page are never part of
  it.

Read it before you send it; it is plain JSON.

**Example:** a watch on a config page keeps only 57 lines. The diagnostics file
shows `"includeFrames": false`, one frame with `"editors": [{ "kind":
"monaco", "source": "screen", "lines": 57 }]` and `"captured": { "lines": 57,
"indentedLines": 0 }`: the editor was found but its full text couldn't be
reached, which is what to report.

## Still stuck?

[Open an issue](https://github.com/miqueet/open-page-watcher/issues/new) and
attach the [diagnostics file](#download-diagnostics), or the watch's settings
(Edit, then copy the fields; leave out private addresses), the error from the
check log, and your Chrome version from `chrome://version`. Security problems
go through [SECURITY.md](../SECURITY.md) instead.
