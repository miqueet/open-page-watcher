// End-to-end check: loads the unpacked extension in Chromium and drives it
// against a local test server.
//
//   PLAYWRIGHT=/path/to/playwright node test/e2e.mjs
//
// The test copy of the extension pre-grants http://127.0.0.1/* because the
// real permission prompt can't be clicked in an automated browser.
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opw-ext-'));
for (const item of ['manifest.json', 'managed_schema.json', 'src', 'icons']) fs.cpSync(path.join(root, item), path.join(extDir, item), { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json')));
// https://localhost stands in for another site the user watches, which the
// extension asks to tell a missing connection from a broken page.
manifest.host_permissions = ['http://127.0.0.1/*', 'https://localhost/*'];
fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest));

let price = '$10';
let stock = 'In stock';
let cookieSeen = null;
let trackerHits = 0;
let ssoHits = 0;
let feedItems = ['Hello world', 'Second post'];
let styled = '<p>Sale ends <span>Friday</span></p>';
let buyButton = '<button class="buy" data-ts="1">Add to cart</button>';
let shotColor = 'green';
// What the network does to /hotspot: 'site' (the real page), 'portal' (a
// Wi-Fi sign-in page answers instead) or 'down' (the connection drops).
let hotspot = 'site';
// A made-up config for the code editor pages: indentation and blank lines
// matter, and only its first lines are drawn, like real editors do.
const editorConfig = ['global', '  daemon', '  maxconn 2000', '', 'defaults web', '  mode http', '',
  ...Array.from({ length: 30 }, (_, i) => [`backend be-${i + 1}`, `  server s${i + 1} 192.0.2.${i + 1}:443 check`, '']).flat(),
  '# end'].join('\n');
let editorExtra = '';
// An app that shows one of several clusters at the same address, with a
// different config for each.
let cluster = 'Test Cluster';
const clusterConfig = { 'Test Cluster': 'server a 192.0.2.10', 'Production Cluster': 'server b 192.0.2.20' };
const shownLines = (n) => editorConfig.split('\n').slice(0, n);
// Like CodeMirror 6: line numbers first, then the drawn lines; the whole text
// is only in the editor's data, which page scripts keep on the element.
const fakeCodeMirror = () => `<div class="cm-editor"><div class="cm-scroller">
  <div class="cm-gutters">${shownLines(5).map((_, i) => `<div class="cm-gutterElement">${i + 1}</div>`).join('')}</div>
  <div class="cm-content" contenteditable="true">${shownLines(5).map((l) => `<div class="cm-line">${l || '<br>'}</div>`).join('')}</div></div></div>
  <script>const full = ${JSON.stringify(editorConfig)} + ${JSON.stringify(editorExtra)};
    document.querySelector('.cm-content').cmTile = { root: { view: { state: { doc: { toString: () => full } } } } };</script>`;
// A page as big as some real marketing pages: megabytes of tab indentation
// around a few lines of content, sent in chunks without a declared size.
function sendBigPage(res, bytes) {
  res.setHeader('content-type', 'text/html; charset=UTF-8');
  const filler = `<div class="row">${'\t'.repeat(200)}<span>filler</span>${'\t'.repeat(200)}</div>\n`;
  res.write('<!doctype html><title>Big</title><div id="panel"><div><div>Release 7.1 is out</div></div></div>');
  let sent = 0;
  const more = () => {
    while (sent < bytes) {
      sent += filler.length;
      if (!res.write(filler)) return res.once('drain', more);
    }
    res.end('</body>');
  };
  more();
}

const server = http.createServer((req, res) => {
  if (req.url === '/big') return sendBigPage(res, 18 * 1024 * 1024);
  if (req.url === '/too-big') return sendBigPage(res, 27 * 1024 * 1024);
  if (req.url === '/tabs') {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    return res.end(`<!doctype html><title>Tabs</title>
      <button id="toggle" onclick="a.hidden = !a.hidden; b.hidden = !b.hidden">Individual product</button>
      <div id="a"><p>Platform 11.6.5</p></div>
      <div id="b" hidden><p>Artifactory 7.1</p><p class="xray">Xray 3.2</p></div>`);
  }
  if (req.url === '/product') {
    cookieSeen = req.headers.cookie || '';
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('set-cookie', 'session=secret; Path=/');
    return res.end(`<!doctype html><title>Product</title>
      <script>window.ran = true; document.title = 'scripts ran';</script>
      <style>.x{}</style>
      <h1>Widget</h1><p id="price">${price}</p><p class="stock">${stock}</p>
      <img src="/tracker.png" alt="photo">`);
  }
  if (req.url === '/dynamic') {
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Dyn</title><div id="out">loading</div>
      <script src="/dyn.js"></script>`);
  }
  if (req.url === '/dyn.js') {
    res.setHeader('content-type', 'text/javascript');
    return res.end(`document.getElementById('out').textContent = 'rendered ${price}';`);
  }
  if (req.url === '/app') {
    // Like a single-page app: a placeholder for old browsers, and the real
    // content only once its script runs.
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>App</title>
      <div id="ie">Internet Explorer is not supported. Please use another browser such as Edge, Chrome, Firefox, Safari, or Opera.</div>
      <div id="app"></div>
      <script>document.getElementById('ie').remove(); document.getElementById('app').textContent = 'Array load ${price}';</script>`);
  }
  if (req.url === '/shell') {
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Shell</title><div id="root"></div>
      <script>document.getElementById('root').innerHTML = '<p class="value">Value ${price}</p>';</script>`);
  }
  if (req.url === '/data.json') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ price, ok: true }));
  }
  if (req.url === '/feed.xml') {
    res.setHeader('content-type', 'application/rss+xml');
    return res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>News</title>
      ${feedItems.map((t, i) => `<item><title>${t}</title><link>${base}/post/${i}</link><pubDate>${new Date().toUTCString()}</pubDate></item>`).join('')}
      </channel></rss>`);
  }
  if (req.url === '/atom.xml') {
    res.setHeader('content-type', 'application/atom+xml');
    return res.end(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>A</title>
      <entry><title>First</title><link rel="alternate" href="${base}/a/1"/><updated>2026-01-01T00:00:00Z</updated></entry></feed>`);
  }
  if (req.url === '/sitemap.xml') {
    res.setHeader('content-type', 'application/xml');
    return res.end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>${base}/one</loc><lastmod>2026-01-01</lastmod></url><url><loc>${base}/two</loc></url></urlset>`);
  }
  if (req.url === '/links') {
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Links</title><div id="box"><p class="keep">Keep ${price}</p>
      <p class="ad">Ad ${Date.now()}</p><a id="dl" href="/files/v${price.replace(/\D/g, '')}.zip" onclick="steal()">Download</a>
      <img src="/tracker.png" onerror="steal()"><form action="https://evil.example/"><input name="q"></form>
      <script>steal()</script></div>`);
  }
  if (req.url === '/styled') {
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Styled</title><div id="box">${styled}</div>`);
  }
  if (req.url === '/markup') {
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Markup</title><div id="box"><p>Widget</p>${buyButton}</div>`);
  }
  if (req.url === '/look') {
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Look</title><style>body{margin:0}#box{width:300px;height:120px;background:${shotColor}}</style>
      <div id="box">Same text</div>`);
  }
  if (req.url === '/editor') {
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Editor</title><h1>Config   editor</h1>${fakeCodeMirror()}<p>  Footer  </p>`);
  }
  if (req.url === '/editor-framed') {
    res.setHeader('content-type', 'text/html');
    return res.end('<!doctype html><title>Framed</title><p>Outside</p><iframe src="/editor"></iframe>');
  }
  if (req.url === '/editor-screen') {
    // Like Monaco: lines placed by their top offset, not in order, indented
    // with no-break spaces, and no editor data the extension can reach.
    const lines = shownLines(6).map((l, i) => [i, l]).reverse();
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Screen</title><div class="monaco-editor"><div class="margin">${lines.map(([i]) => `<div>${i + 1}</div>`).join('')}</div>
      <div class="view-lines">${lines.map(([i, l]) => `<div class="view-line" style="top:${i * 19}px"><span>${l.replace(/ /g, '&nbsp;')}</span></div>`).join('')}</div></div>`);
  }
  if (req.url === '/cluster') {
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><header><span>Cluster</span><div class="cluster">${cluster}</div></header>
      <pre>${clusterConfig[cluster]}</pre>`);
  }
  if (req.url === '/editor-copy') {
    // Like Monaco bundled into an app: no data a script can reach, but "select
    // all" then copy puts the whole text into the copy event.
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Copy</title><div class="monaco-editor"><textarea class="inputarea"></textarea>
      <div class="view-lines">${shownLines(6).map((l, i) => `<div class="view-line" style="top:${i * 19}px"><span>${l.replace(/ /g, '&nbsp;')}</span></div>`).join('')}</div></div>
      <script>const full = ${JSON.stringify(editorConfig)}; let all = false; const ta = document.querySelector('.inputarea');
        ta.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'a') { all = true; e.preventDefault(); } });
        ta.addEventListener('copy', (e) => { e.clipboardData.setData('text/plain', all ? full : full.split('\\n')[0]); e.preventDefault(); });</script>`);
  }
  if (req.url === '/broken') {
    res.statusCode = 500;
    return res.end('down');
  }
  if (req.url === '/live') {
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Live</title><p id="n">0</p>
      <input id="q" value="default"><input id="pw" type="password" value="server-secret">
      <div id="draft" contenteditable>draft</div>`);
  }
  if (req.url === '/doc.pdf' || req.url === '/download?id=7') {
    // The second address serves the PDF with a generic type, like many download links.
    res.setHeader('content-type', req.url === '/doc.pdf' ? 'application/pdf' : 'application/octet-stream');
    return res.end(fs.readFileSync(path.join(root, 'test/fixtures/standard.pdf')));
  }
  if (req.url === '/redirect-in') {
    res.writeHead(302, { location: '/product' });
    return res.end();
  }
  if (req.url === '/redirect-out') {
    res.writeHead(302, { location: `http://localhost:${server.address().port}/public` });
    return res.end();
  }
  if (req.url === '/public') {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('content-type', 'text/plain');
    return res.end('another site');
  }
  if (req.url === '/members') {
    // Behind a sign-in: without the member cookie, sends you to the login page.
    if (!/(^|; )member=1/.test(req.headers.cookie || '')) {
      res.writeHead(302, { location: '/login?next=/members' });
      return res.end();
    }
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Members</title><p id="secret">Members only ${price}</p>`);
  }
  if (req.url === '/case') {
    // Like a single sign-on site: signed out, it sends you to a sign-in page
    // on another host, which the extension has no access to.
    if (!/(^|; )member=1/.test(req.headers.cookie || '')) {
      res.writeHead(302, { location: `http://localhost:${server.address().port}/sso/auth?state=${Math.random()}` });
      return res.end();
    }
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><title>Case</title><p id="status">Case open ${price}</p>`);
  }
  if (req.url.startsWith('/sso/auth')) {
    ssoHits += 1;
    res.setHeader('content-type', 'text/html');
    return res.end('<!doctype html><title>Sign in</title><form><input name="user"><input type="password" name="pw"></form>');
  }
  if (req.url.startsWith('/login')) {
    res.setHeader('content-type', 'text/html');
    return res.end('<!doctype html><title>Log in</title><form><input name="user"><input type="password" name="pw"></form>');
  }
  if (req.url === '/nested.json') {
    res.setHeader('content-type', 'application/json');
    return res.end(`${'['.repeat(3000)}${'1,'.repeat(5000)}1${']'.repeat(3000)}`);
  }
  if (req.url === '/hotspot') {
    if (hotspot === 'down') return req.socket.destroy();
    res.setHeader('content-type', 'text/html');
    return res.end(hotspot === 'portal'
      ? '<!doctype html><title>Guest Wi-Fi</title><h1>Welcome</h1><p id="status">Accept the terms to get online</p>'
      : `<!doctype html><title>Status</title><h1>Status</h1><p id="status">All systems normal</p>`);
  }
  if (req.url === '/tracker.png') trackerHits++;
  res.statusCode = 404;
  res.end('nope');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// Another https site: down at first (the connection is gone), then up.
const tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opw-tls-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-keyout', path.join(tlsDir, 'key.pem'), '-out', path.join(tlsDir, 'cert.pem')], { stdio: 'ignore' });
const otherSite = https.createServer({
  key: fs.readFileSync(path.join(tlsDir, 'key.pem')), cert: fs.readFileSync(path.join(tlsDir, 'cert.pem')),
}, (req, res) => res.end('ok'));
await new Promise((r) => otherSite.listen(0, '127.0.0.1', r));
const otherPort = otherSite.address().port;
await new Promise((r) => otherSite.close(r));

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'opw-profile-'));
const context = await chromium.launchPersistentContext(userData, {
  headless: true,
  channel: 'chromium', // full Chromium; the headless shell can't load extensions
  executablePath: process.env.CHROMIUM || undefined,
  // The other https site has a made-up certificate.
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--ignore-certificate-errors'],
});

let failed = false;
const step = async (name, fn) => {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (e) {
    failed = true;
    console.log(`not ok - ${name}\n  ${e.stack || e}`);
  }
};

try {
  let [sw] = context.serviceWorkers();
  sw ||= await context.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  page.on('pageerror', (e) => { failed = true; console.log('page error:', e.message); });
  await page.goto(`chrome-extension://${extId}/src/ui/inbox.html`);

  const send = (msg) => page.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const history = (id) => page.evaluate(async (k) => (await chrome.storage.local.get(k))[k] || [], `history:${id}`);
  const watchOf = (id) => page.evaluate(async (i) => (await chrome.storage.local.get('watches')).watches[i], id);
  const waitFor = async (fn, ms = 15000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  await step('checks started together all succeed while the page reader starts', async () => {
    const results = await page.evaluate((b) => Promise.all([1, 2, 3, 4, 5].map(() => chrome.runtime.sendMessage(
      { type: 'createWatch', watch: { url: `${b}/product`, selectors: [{ type: 'css', expr: 'h1' }] } }))), base);
    const ids = results.map((r) => r.id);
    const errors = async () => (await Promise.all(ids.map(watchOf))).map((w) => w.lastError);
    await waitFor(async () => (await Promise.all(ids.map(watchOf))).every((w) => w.lastCheckedAt));
    assert.deepEqual(await errors(), ['', '', '', '', '']);
    // Close the offscreen document and race several checks against its restart.
    for (let round = 0; round < 5; round++) {
      await sw.evaluate(() => chrome.offscreen.closeDocument().catch(() => {}));
      await Promise.all(ids.map((id) => send({ type: 'checkNow', id })));
      assert.deepEqual(await errors(), ['', '', '', '', ''], `round ${round}`);
    }
    for (const id of ids) await send({ type: 'deleteWatch', id });
  });

  let wholeId;
  let linksId;
  await step('whole-page watch captures text without running scripts', async () => {
    const res = await send({ type: 'createWatch', watch: { url: `${base}/product` } });
    assert.equal(res.ok, true, res.error);
    wholeId = res.id;
    const h = await waitFor(async () => (await history(wholeId))[0]);
    assert.match(h.text, /Widget\n\$10\nIn stock/);
    assert.doesNotMatch(h.text, /window\.ran|\.x\{\}/);
    assert.match(h.text, /photo/);
  });

  await step('pages up to 25 MB are read; bigger ones point to a hidden tab', async () => {
    const big = await send({ type: 'createWatch', watch: { url: `${base}/big`, selectors: [{ type: 'css', expr: '#panel > div > div:nth-of-type(1)' }] } });
    assert.equal(big.ok, true, big.error);
    const h = await waitFor(async () => (await history(big.id))[0], 60_000);
    assert.equal(h.text, 'Release 7.1 is out');
    // Only the selected part is kept, not the page.
    assert.ok(JSON.stringify(h).length < 2000);

    const tooBig = await send({ type: 'createWatch', watch: { url: `${base}/too-big`, selectors: [{ type: 'css', expr: '#panel' }] } });
    const w = await waitFor(async () => { const x = await watchOf(tooBig.id); return x.lastError && x; }, 60_000);
    assert.match(w.lastError, /^The page is larger than 25 MB\. A hidden tab can read it/);
    assert.equal(w.mode, 'fetch');
    await page.evaluate((i) => { location.hash = `#/w/${i}`; }, tooBig.id);
    await page.waitForSelector('.banner:has-text("larger than 25 MB") button:has-text("Read it in a hidden tab")');
    await page.evaluate(() => { location.hash = '#/'; });
    await send({ type: 'deleteWatch', id: big.id });
    await send({ type: 'deleteWatch', id: tooBig.id });
  });

  await step('cookies are not sent by default', async () => {
    await page.evaluate(async (u) => { await fetch(u, { credentials: 'include' }); }, `${base}/product`);
    await send({ type: 'checkNow', id: wholeId });
    assert.equal(cookieSeen, '');
  });

  await step('cookies are sent when the watch opts in', async () => {
    const res = await send({ type: 'createWatch', watch: { url: `${base}/product`, sendCookies: true } });
    await waitFor(async () => (await history(res.id))[0]);
    assert.match(cookieSeen, /session=secret/);
    await send({ type: 'deleteWatch', id: res.id });
  });

  let priceId;
  await step('selector watch, change detection, condition, unread and badge', async () => {
    const res = await send({
      type: 'createWatch',
      watch: { url: `${base}/product`, selectors: [{ type: 'css', expr: '#price' }], condition: { type: 'numberDecreased' } },
    });
    priceId = res.id;
    await waitFor(async () => (await history(priceId)).length === 1);
    assert.equal((await history(priceId))[0].text, '$10');

    price = '$12'; // increase: recorded but no alert
    await send({ type: 'checkNow', id: priceId });
    assert.equal((await history(priceId)).length, 2);
    assert.equal((await watchOf(priceId)).unread, false);

    price = '$8'; // decrease: alert
    await send({ type: 'checkNow', id: priceId });
    assert.equal((await history(priceId)).length, 3);
    assert.equal((await watchOf(priceId)).unread, true);
    const badge = await sw.evaluate(() => chrome.action.getBadgeText({}));
    assert.equal(badge, '1');
  });

  await step('inbox shows a word-level diff and marks the watch read', async () => {
    await page.evaluate((id) => { location.hash = `#/w/${id}`; }, priceId);
    await page.waitForSelector('.diff ins');
    assert.equal(await page.textContent('.diff ins'), '$8');
    assert.equal(await page.textContent('.diff del'), '$12');
    await waitFor(async () => (await watchOf(priceId)).unread === false);
  });

  await step('missing elements are reported as an error', async () => {
    const res = await send({ type: 'createWatch', watch: { url: `${base}/product`, selectors: [{ type: 'css', expr: '#nope' }] } });
    const w = await waitFor(async () => { const x = await watchOf(res.id); return x.lastError && x; });
    assert.match(w.lastError, /None of the selected elements/);
  });

  await step('xpath and regex filter', async () => {
    const res = await send({
      type: 'createWatch',
      watch: { url: `${base}/product`, selectors: [{ type: 'xpath', expr: '//p' }], regexFilter: '\\$(\\d+)' },
    });
    const h = await waitFor(async () => (await history(res.id))[0]);
    assert.equal(h.text, '8');
  });

  await step('redirects must stay on sites the watch can access', async () => {
    const inside = await send({ type: 'createWatch', watch: { url: `${base}/redirect-in`, selectors: [{ type: 'css', expr: 'h1' }] } });
    const h = await waitFor(async () => (await history(inside.id))[0]);
    assert.equal(h.text, 'Widget');
    const outside = await send({ type: 'createWatch', watch: { url: `${base}/redirect-out` } });
    const w = await waitFor(async () => { const x = await watchOf(outside.id); return x.lastError && x; });
    assert.match(w.lastError, /redirected to localhost/);
    assert.equal((await history(outside.id)).length, 0);
    await send({ type: 'bulk', ids: [inside.id, outside.id], action: 'delete' });
  });

  await step('deeply nested JSON is kept as sent instead of blowing up', async () => {
    const res = await send({ type: 'createWatch', watch: { url: `${base}/nested.json` } });
    const h = await waitFor(async () => (await history(res.id))[0]);
    assert.ok(h.text.length < 100_000, `stored ${h.text.length} characters`);
    await send({ type: 'deleteWatch', id: res.id });
  });

  await step('JSON responses are pretty-printed', async () => {
    const res = await send({ type: 'createWatch', watch: { url: `${base}/data.json` } });
    const h = await waitFor(async () => (await history(res.id))[0]);
    assert.equal(h.text, JSON.stringify({ price, ok: true }, null, 2));
  });

  await step('JSON paths watch only the chosen values', async () => {
    const res = await send({ type: 'createWatch', watch: { url: `${base}/data.json`, selectors: [{ type: 'json', expr: '$.price' }] } });
    const h = await waitFor(async () => (await history(res.id))[0]);
    assert.equal(h.text, price);
    const html = await send({ type: 'createWatch', watch: { url: `${base}/product`, selectors: [{ type: 'json', expr: '$.price' }] } });
    await waitFor(async () => (await watchOf(html.id)).lastCheckedAt);
    assert.match((await watchOf(html.id)).lastError, /isn't JSON/);
    await send({ type: 'bulk', ids: [res.id, html.id], action: 'delete' });
  });

  await step('ignored lines are not changes, and pause after the first alert', async () => {
    const oldPrice = price;
    const id = (await send({
      type: 'createWatch',
      watch: { url: `${base}/product`, selectors: [{ type: 'css', expr: '#price' }, { type: 'css', expr: '.stock' }], ignore: { lines: ['/^In stock|Only \\d+ left$/'] }, pauseAfterAlert: true },
    })).id;
    await waitFor(async () => (await history(id)).length === 1);
    const oldStock = stock;
    stock = 'Only 2 left';
    await send({ type: 'checkNow', id });
    assert.equal((await history(id)).length, 1, 'only an ignored line changed');
    assert.equal((await watchOf(id)).paused, false);
    price = `${oldPrice}1`;
    await send({ type: 'checkNow', id });
    assert.equal((await history(id)).length, 2);
    assert.equal((await watchOf(id)).paused, true);
    stock = oldStock;
    price = oldPrice;
    await send({ type: 'deleteWatch', id });
  });

  await step('formatting changes count only when the watch asks for them', async () => {
    const plain = (await send({ type: 'createWatch', watch: { url: `${base}/styled`, selectors: [{ type: 'css', expr: '#box' }] } })).id;
    const id = (await send({ type: 'createWatch', watch: { url: `${base}/styled`, selectors: [{ type: 'css', expr: '#box' }], watchFormatting: true } })).id;
    assert.equal((await watchOf(plain)).watchFormatting, false, 'off by default');
    await waitFor(async () => (await history(id)).length === 1 && (await history(plain)).length === 1);
    assert.equal((await history(plain))[0].format, undefined, 'formatting is not saved when it is off');
    assert.equal((await history(id))[0].format, 'Sale ends Friday');
    styled = '<h2>Sale ends <b style="color: Red">Friday</b></h2>';
    await send({ type: 'checkNow', id: plain });
    await send({ type: 'checkNow', id });
    assert.equal((await history(plain)).length, 1, 'the text is the same');
    const h = await history(id);
    assert.equal(h.length, 2);
    assert.equal(h[1].text, h[0].text);
    assert.equal(h[1].format, '## Sale ends **{color: red}Friday{/color}**');
    const w = await watchOf(id);
    assert.equal(w.unread, true);
    assert.equal(w.lastSummary, 'Formatting changed: heading, bold, color');
    await page.evaluate((watchId) => { location.hash = `#/w/${watchId}`; }, id);
    await page.waitForSelector('text=Only the formatting changed');
    assert.match(await page.textContent('.diff'), /\*\*\{color: red\}Friday/);
    await page.click('.tabs button[data-view="format"]');
    await page.waitForSelector('.diff ins');
    await page.click('.tabs button[data-view="text"]');
    await page.evaluate((watchId) => { location.hash = `#/w/${watchId}/edit`; }, id);
    await page.waitForSelector('text=Also watch formatting');
    assert.equal(await page.isChecked('label.check:has-text("Also watch formatting") input'), true);
    styled = '<p>Sale ends <span>Friday</span></p>';
    await send({ type: 'deleteWatch', id });
    await send({ type: 'deleteWatch', id: plain });
  });

  await step('HTML changes count only when the watch asks for them', async () => {
    const watch = { url: `${base}/markup`, selectors: [{ type: 'css', expr: '#box' }] };
    const plain = (await send({ type: 'createWatch', watch })).id;
    const id = (await send({ type: 'createWatch', watch: { ...watch, watchHtml: true, ignoreAttributes: 'data-*' } })).id;
    assert.equal((await watchOf(plain)).watchHtml, false, 'off by default');
    assert.deepEqual((await watchOf(id)).ignoreAttributes, ['data-*']);
    await waitFor(async () => (await history(id)).length === 1 && (await history(plain)).length === 1);
    // Only an ignored attribute changes: nothing to report.
    buyButton = '<button class="buy" data-ts="2">Add to cart</button>';
    await send({ type: 'checkNow', id });
    assert.equal((await history(id)).length, 1, 'ignored attributes are not changes');
    buyButton = '<button class="buy sold-out" disabled data-ts="3">Add to cart</button>';
    await send({ type: 'checkNow', id: plain });
    await send({ type: 'checkNow', id });
    assert.equal((await history(plain)).length, 1, 'the text is the same');
    const h = await history(id);
    assert.equal(h.length, 2);
    assert.equal(h[1].text, h[0].text);
    const w = await watchOf(id);
    assert.equal(w.unread, true);
    assert.equal(w.lastSummary, 'HTML changed: <button> gained disabled and class changed');
    await page.evaluate((watchId) => { location.hash = `#/w/${watchId}`; }, id);
    await page.waitForSelector('text=The text is the same, but the HTML');
    await page.click('.tabs button[data-view="html"]');
    await page.waitForSelector('.diff ins');
    assert.match(await page.textContent('.diff'), /<button class="buy/);
    assert.match(await page.textContent('.diff ins'), /sold-out|disabled/);
    await page.click('.tabs button[data-view="text"]');
    await page.evaluate((watchId) => { location.hash = `#/w/${watchId}/edit`; }, id);
    await page.waitForSelector('text=Also watch the HTML');
    assert.equal(await page.isChecked('label.check:has-text("Also watch the HTML") input'), true);
    assert.equal(await page.inputValue('label.field:has-text("Attributes to ignore") input'), 'data-*');
    buyButton = '<button class="buy" data-ts="1">Add to cart</button>';
    await send({ type: 'deleteWatch', id });
    await send({ type: 'deleteWatch', id: plain });
  });

  await step('screenshots need the hidden-window mode', async () => {
    const res = await send({ type: 'createWatch', watch: { url: `${base}/look`, watchScreenshot: true } });
    assert.equal(res.ok, false);
    assert.match(res.error, /hidden window/);
  });

  await step('several pages can be added at once and history downloads as CSV', async () => {
    await page.evaluate(() => { location.hash = '#/new-many'; });
    await page.fill('form textarea', `${base}/product\n${base}/links\n${base}/product`);
    await page.fill('form input[placeholder^="e.g."]', 'bulk-added');
    await page.click('form button[type=submit]');
    const added = await waitFor(async () => {
      const all = Object.values((await page.evaluate(() => chrome.storage.local.get('watches'))).watches);
      const list = all.filter((w) => w.labels.includes('bulk-added'));
      return list.length === 2 && list.every((w) => w.lastCheckedAt) && list;
    });
    assert.deepEqual(added.map((w) => w.url).sort(), [`${base}/links`, `${base}/product`]);
    await page.evaluate((i) => { location.hash = `#/w/${i}`; }, added[0].id);
    const button = page.locator('button', { hasText: 'Download CSV' });
    await waitFor(async () => !(await button.isDisabled()));
    const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
    const csv = fs.readFileSync(await download.path(), 'utf8');
    assert.match(csv, /^﻿Saved at,First number,Text\r\n\d{4}-/);
    await page.evaluate(() => { location.hash = '#/'; });
    await send({ type: 'bulk', ids: added.map((w) => w.id), action: 'delete' });
  });

  await step('fetched pages never load subresources', async () => {
    assert.equal(trackerHits, 0);
  });

  await step('render-in-tab mode runs page scripts', async () => {
    const res = await send({ type: 'createWatch', watch: { url: `${base}/dynamic`, mode: 'tab', renderDelaySeconds: 0, selectors: [{ type: 'css', expr: '#out' }] } });
    const h = await waitFor(async () => (await history(res.id))[0], 30000);
    assert.equal(h.text, 'rendered $8');
  });

  await step('rejects unsafe URLs and messages from web pages', async () => {
    const bad = await send({ type: 'createWatch', watch: { url: 'file:///etc/passwd' } });
    assert.equal(bad.ok, false);
    // A content script context can only use picker:save; UI handlers are refused.
    const tab = await context.newPage();
    await tab.goto(`${base}/product`);
    const result = await sw.evaluate(async (url) => {
      const [t] = await chrome.tabs.query({ url });
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => chrome.runtime.sendMessage({ type: 'deleteWatch', id: 'x' }).then((v) => v ?? 'no response'),
      });
      return r.result;
    }, `${base}/product`);
    assert.equal(result, 'no response');
    await tab.close();
  });

  await step('picker saves a watch for the clicked element', async () => {
    const tab = await context.newPage();
    await tab.setViewportSize({ width: 1000, height: 700 });
    await tab.goto(`${base}/product`);
    await sw.evaluate(async (url) => {
      const [t] = await chrome.tabs.query({ url });
      await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['src/picker.js'] });
    }, `${base}/product`);
    const before = Object.keys((await page.evaluate(() => chrome.storage.local.get('watches'))).watches).length;
    // The page itself can't pick or save: its synthetic events are ignored.
    await tab.evaluate(() => {
      document.querySelector('h1').click();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await tab.waitForTimeout(500);
    assert.equal(Object.keys((await page.evaluate(() => chrome.storage.local.get('watches'))).watches).length, before);

    await tab.click('p.stock');
    await tab.screenshot({ path: process.env.SHOT || path.join(os.tmpdir(), 'opw-picker.png') });
    // A page changing its address doesn't change what gets watched.
    await tab.evaluate(() => history.pushState(null, '', '/somewhere-else'));
    // The toolbar is in a closed shadow root, so save with the keyboard.
    await tab.keyboard.press('Enter');
    const saved = await waitFor(async () => {
      const n = Object.keys((await page.evaluate(() => chrome.storage.local.get('watches'))).watches).length;
      return n > before;
    }, 5000).catch(() => false);
    assert.ok(saved, 'picker save not detected');
    const all = Object.values((await page.evaluate(() => chrome.storage.local.get('watches'))).watches);
    const w = all.find((x) => x.selectors[0]?.expr === 'p.stock' || x.selectors[0]?.expr.includes('nth-of-type(2)'));
    assert.ok(w, `unexpected selectors: ${JSON.stringify(all.map((x) => x.selectors))}`);
    assert.equal(w.name, 'scripts ran'); // the live tab's title, after its scripts ran
    assert.equal(w.url, `${base}/product`);
    await tab.close();
  });

  await step('the editor reselects parts on the live page with the picker', async () => {
    const id = (await send({ type: 'createWatch', watch: {
      url: `${base}/product`,
      name: 'Reselect',
      selectors: [{ type: 'xpath', expr: '//h1' }, { type: 'css', expr: '#price' }, { type: 'css', expr: '.not-on-page' }],
    } })).id;
    await page.evaluate((h) => { location.hash = h; }, `#/w/${encodeURIComponent(id)}/edit`);
    await page.waitForSelector('button.pick:text("Reselect on page")');
    const [tab] = await Promise.all([context.waitForEvent('page'), page.click('button.pick')]);
    await tab.setViewportSize({ width: 1000, height: 700 });
    // Wait for the picker's overlay.
    await waitFor(() => tab.evaluate(() => [...document.documentElement.children].some((c) => c.tagName === 'DIV')), 15000);
    await tab.click('#price'); // shown as picked, so this removes it
    await tab.click('p.stock');
    await tab.screenshot({ path: process.env.SHOT_RESELECT || path.join(os.tmpdir(), 'opw-reselect.png') });
    await tab.keyboard.press('Enter');
    await waitFor(() => tab.isClosed(), 5000);
    const text = await waitFor(async () => {
      const v = await page.inputValue('textarea');
      return v.includes('stock') || v.includes('nth-of-type(2)') ? v : null;
    }, 5000);
    const lines = text.split('\n');
    assert.ok(lines.includes('xpath://h1'), text); // untouched parts keep their original line
    assert.ok(lines.includes('.not-on-page'), text); // parts not on the page are kept by default
    assert.ok(!lines.includes('#price'), text);
    // Nothing is saved until the form is.
    assert.equal((await watchOf(id)).selectors.length, 3);
    await page.click('form button[type=submit]');
    await waitFor(async () => !(await watchOf(id)).selectors.some((x) => x.expr === '#price'), 5000);
    assert.equal((await watchOf(id)).selectors.length, 3);
    await send({ type: 'deleteWatch', id });
  });

  await step('the picker can pause to use the page, such as switching a toggle', async () => {
    const id = (await send({ type: 'createWatch', watch: {
      url: `${base}/tabs`, name: 'Toggle', selectors: [{ type: 'css', expr: '#b > p:nth-of-type(1)' }],
    } })).id;
    // The part behind the toggle is read without anyone switching it.
    const h = await waitFor(async () => (await history(id))[0]);
    assert.equal(h.text, 'Artifactory 7.1');

    await page.evaluate((x) => { location.hash = x; }, `#/w/${encodeURIComponent(id)}/edit`);
    await page.waitForSelector('button.pick:text("Reselect on page")');
    const [tab] = await Promise.all([context.waitForEvent('page'), page.click('button.pick')]);
    await waitFor(() => tab.evaluate(() => [...document.documentElement.children].some((c) => c.tagName === 'DIV')), 15000);
    // While picking, clicks pick parts instead of using the page.
    await tab.click('#toggle');
    assert.equal(await tab.evaluate(() => document.querySelector('#b').hidden), true);
    await tab.click('#toggle'); // and a second click unpicks it
    await tab.keyboard.press('Alt+U');
    await tab.click('#toggle');
    assert.equal(await tab.evaluate(() => document.querySelector('#b').hidden), false);
    await tab.keyboard.press('Alt+U');
    await tab.click('p.xray');
    await tab.keyboard.press('Enter');
    await waitFor(() => tab.isClosed(), 5000);
    const text = await waitFor(async () => {
      const v = await page.inputValue('textarea');
      return v.includes('xray') || v.includes('nth-of-type(2)') ? v : null;
    }, 5000);
    const lines = text.split('\n');
    assert.ok(lines.includes('#b > p:nth-of-type(1)'), text); // picked again once shown, line kept
    assert.ok(!lines.some((l) => /toggle/.test(l)), text); // clicks while paused aren't picks
    assert.equal(lines.length, 2, text);
    await send({ type: 'deleteWatch', id });
  });

  await step('export and import round-trip', async () => {
    const exp = await send({ type: 'exportAll' });
    assert.equal(exp.data.format, 'open-page-watcher');
    const n = exp.data.watches.length;
    const imp = await send({ type: 'importAll', data: exp.data });
    assert.equal(imp.imported, n);
    const total = Object.keys((await page.evaluate(() => chrome.storage.local.get('watches'))).watches).length;
    assert.equal(total, n * 2);
  });

  await step('password-protected export and import', async () => {
    const before = Object.keys((await page.evaluate(() => chrome.storage.local.get('watches'))).watches);
    await page.evaluate(() => { location.hash = '#/'; });
    await page.click('#export');
    await page.check('#backup-protect');
    await page.fill('#backup-password', 'correct horse');
    await page.fill('#backup-password2', 'correct horse');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('dialog button:text("Export")')]);
    const file = path.join(userData, 'backup.json');
    await download.saveAs(file);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.format, 'open-page-watcher-encrypted');
    assert.ok(!fs.readFileSync(file, 'utf8').includes('127.0.0.1'), 'addresses are not readable');

    await page.setInputFiles('#import-file', file);
    await page.fill('#import-password', 'wrong password');
    await page.click('dialog button:text("Unlock")');
    await page.waitForSelector('#toast:text("Wrong password")');
    await page.setInputFiles('#import-file', file);
    await page.fill('#import-password', 'correct horse');
    await page.click('dialog button:text("Unlock")');
    await page.click('dialog button:text("Cancel")'); // keep current settings
    await page.waitForSelector(`#toast:text("Imported ${before.length} watches")`);
    const after = Object.keys((await page.evaluate(() => chrome.storage.local.get('watches'))).watches);
    await send({ type: 'bulk', ids: after.filter((id) => !before.includes(id)), action: 'delete' });
  });

  await step('export and import can include saved versions', async () => {
    const before = Object.keys((await page.evaluate(() => chrome.storage.local.get('watches'))).watches);
    const priceHistory = await history(priceId);
    assert.ok(priceHistory.length >= 2, 'the price watch has saved versions');
    await page.evaluate(() => { location.hash = '#/'; });
    await page.click('#export');
    assert.equal(await page.isVisible('#backup-pages'), false);
    await page.check('#backup-history');
    await page.uncheck('#backup-pages');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('dialog button:text("Export")')]);
    const file = path.join(userData, 'backup-history.json');
    await download.saveAs(file);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved.history[priceId].map((h) => h.text), priceHistory.map((h) => h.text));
    assert.ok(saved.history[priceId].every((h) => !h.html && !h.shot), 'page copies were left out');
    // A screenshot pointing at a web address is dropped on import; the text stays.
    saved.history[priceId].push({ t: Date.now() - 1, text: 'tampered', shot: 'https://tracker.example/x.png' });
    fs.writeFileSync(file, JSON.stringify(saved));

    await page.setInputFiles('#import-file', file);
    await page.click('dialog button:text("Cancel")'); // keep current settings
    await page.waitForSelector(`#toast:text("Imported ${before.length} watches with")`);
    const all = (await page.evaluate(() => chrome.storage.local.get('watches'))).watches;
    // Imported watches are checked right away, so other copies get versions
    // too; the copy of the price watch is the one with the tampered version.
    let copy;
    let copied;
    for (const w of Object.values(all)) {
      if (before.includes(w.id) || w.url !== all[priceId].url) continue;
      const h = await history(w.id);
      if (h.some((v) => v.text === 'tampered')) [copy, copied] = [w, h];
    }
    assert.ok(copy, 'the price watch was imported with its versions');
    // A check right after importing may add the page as it is now at the end.
    assert.deepEqual(copied.map((h) => h.text).slice(0, priceHistory.length + 1), [...priceHistory.map((h) => h.text), 'tampered']);
    assert.ok(copied.every((h) => !h.shot));
    assert.ok(copy.lastChangedAt > 0);
    await send({ type: 'bulk', ids: Object.keys(all).filter((id) => !before.includes(id)), action: 'delete' });
  });

  await step('keyboard shortcut is registered', async () => {
    const commands = await sw.evaluate(() => chrome.commands.getAll());
    assert.ok(commands.some((c) => c.name === 'watch-part'));
  });

  await step('delete removes the watch and its history', async () => {
    await send({ type: 'deleteWatch', id: priceId });
    assert.equal(await watchOf(priceId), undefined);
    assert.equal((await history(priceId)).length, 0);
  });

  await step('excludes leave out parts; attributes resolve to absolute URLs', async () => {
    const res = await send({
      type: 'createWatch',
      watch: {
        url: `${base}/links`,
        selectors: [{ type: 'css', expr: '#box' }, { type: 'css', expr: '#dl', attr: 'href' }],
        excludes: [{ type: 'css', expr: '.ad' }],
      },
    });
    const h = await waitFor(async () => (await history(res.id))[0]);
    assert.doesNotMatch(h.text, /Ad \d/);
    assert.match(h.text, /Keep \$8/);
    assert.match(h.text, new RegExp(`${base}/files/v8\\.zip$`));
    assert.ok(h.html.includes('class="keep"'));
    assert.ok(!h.html.includes('class="ad"'));
    assert.ok(!/onclick|onerror|<script/i.test(h.html), 'event handlers and scripts are not captured');
    linksId = res.id;
  });

  await step('visual view renders captured HTML inertly with highlights', async () => {
    price = '$7';
    await send({ type: 'checkNow', id: linksId });
    await page.evaluate(() => localStorage.setItem('opw:view', 'visual'));
    await page.evaluate((id) => { location.hash = '#/'; location.hash = `#/w/${id}`; }, linksId);
    await page.reload();
    const frame = await page.waitForSelector('iframe.visual-frame');
    assert.equal(await frame.getAttribute('sandbox'), '');
    const srcdoc = await frame.getAttribute('srcdoc');
    assert.match(srcdoc, /Content-Security-Policy/);
    assert.match(srcdoc, /<mark class="opw-add">\$7<\/mark>/);
    assert.ok(!/<script|onclick|onerror|href=|src=|<form|<input/i.test(srcdoc.split('</style>')[1]), 'active content stripped');
    const hitsBefore = trackerHits;
    await page.waitForTimeout(500);
    assert.equal(trackerHits, hitsBefore, 'visual view loads nothing from the network');
    for (const view of ['Side by side', 'Source', 'Text']) {
      await page.click(`.tabs button:text("${view}")`);
      await page.waitForSelector('.diff');
    }
    assert.ok(await page.$('.diff ins'));
    await page.click('summary:text-matches("Check log")');
    assert.ok((await page.textContent('table.log')).includes('Changed'));
  });

  await step('PDF files are read as text', async () => {
    for (const url of [`${base}/doc.pdf`, `${base}/download?id=7`]) {
      const res = await send({ type: 'createWatch', watch: { url } });
      const h = await waitFor(async () => (await history(res.id))[0]);
      assert.match(h.text, /^Quarterly Report\nThe quick brown fox jumps over the lazy dog\./);
      assert.match(h.text, /Café, naïve façade/);
      await send({ type: 'deleteWatch', id: res.id });
    }
  });

  await step('RSS, Atom and sitemaps become one line per entry', async () => {
    const rss = await send({ type: 'createWatch', watch: { url: `${base}/feed.xml`, condition: { rules: [{ type: 'contains', on: 'added', value: 'third' }] } } });
    const atom = await send({ type: 'createWatch', watch: { url: `${base}/atom.xml` } });
    const map = await send({ type: 'createWatch', watch: { url: `${base}/sitemap.xml` } });
    const h = await waitFor(async () => (await history(rss.id))[0]);
    assert.equal(h.text, `Hello world — ${base}/post/0\nSecond post — ${base}/post/1`);
    assert.equal((await waitFor(async () => (await history(atom.id))[0])).text, `First — ${base}/a/1`);
    assert.equal((await waitFor(async () => (await history(map.id))[0])).text, `${base}/one\n${base}/two`);
    feedItems = [...feedItems, 'Third post'];
    await send({ type: 'checkNow', id: rss.id });
    assert.equal((await watchOf(rss.id)).unread, true);
  });

  await step('labels and bulk actions', async () => {
    const all = Object.keys((await page.evaluate(() => chrome.storage.local.get('watches'))).watches).slice(0, 3);
    assert.equal((await send({ type: 'bulk', ids: all, action: 'addLabel', label: ' Work ' })).ok, true);
    assert.deepEqual((await watchOf(all[0])).labels, ['Work']);
    await send({ type: 'bulk', ids: all, action: 'pause' });
    assert.equal((await watchOf(all[1])).paused, true);
    await send({ type: 'bulk', ids: all, action: 'resume' });
    await send({ type: 'bulk', ids: all, action: 'removeLabel', label: 'work' });
    assert.deepEqual((await watchOf(all[0])).labels, []);
    assert.equal((await send({ type: 'bulk', ids: all, action: 'bogus' })).ok, false);
  });

  await step('repeated failures raise an error alert and are logged', async () => {
    await send({ type: 'saveSettings', settings: { errorAlerts: { enabled: true, after: 2, minIntervalMinutes: 15 } } });
    const res = await send({ type: 'createWatch', watch: { url: `${base}/broken` } });
    await waitFor(async () => (await watchOf(res.id)).errorCount === 1);
    await send({ type: 'checkNow', id: res.id });
    const w = await watchOf(res.id);
    assert.equal(w.errorCount, 2);
    assert.match(w.lastError, /HTTP 500/);
    const times = await sw.evaluate(() => chrome.storage.session.get('errorAlertTimes'));
    assert.ok(times.errorAlertTimes[res.id] > 0, 'error alert was sent');
    const log = await page.evaluate(async (k) => (await chrome.storage.local.get(k))[k], `log:${res.id}`);
    assert.equal(log.length, 2);
    assert.equal(log[1].ok, false);
  });

  await step('time windows skip checks outside the allowed hours', async () => {
    const now = new Date();
    const otherDay = (now.getDay() + 3) % 7;
    const res = await send({
      type: 'createWatch',
      watch: { url: `${base}/product`, schedule: { window: { enabled: true, days: [otherDay], start: '00:00', end: '23:59' } } },
    });
    const due = await page.evaluate(async (id) => {
      const { isDue } = await import('/src/lib/watch.js');
      const { watches } = await chrome.storage.local.get('watches');
      return isDue({ ...watches[id], lastCheckedAt: 0, nextCheckAt: 0 }, Date.now());
    }, res.id);
    assert.equal(due, false);
  });

  await step('ignoring numbers stops false alerts from counters', async () => {
    const watch = (ignore) => ({ url: `${base}/links`, selectors: [{ type: 'css', expr: '.ad' }], ignore });
    const noisy = (await send({ type: 'createWatch', watch: watch({}) })).id;
    const quiet = (await send({ type: 'createWatch', watch: watch({ numbers: true }) })).id;
    await waitFor(async () => (await history(noisy)).length === 1 && (await history(quiet)).length === 1);
    await new Promise((r) => setTimeout(r, 5));
    await send({ type: 'checkNow', id: noisy });
    await send({ type: 'checkNow', id: quiet });
    assert.equal((await history(noisy)).length, 2);
    assert.equal((await history(quiet)).length, 1);
    await send({ type: 'bulk', ids: [noisy, quiet], action: 'delete' });
  });

  await step('changes get a plain summary and number history chart', async () => {
    price = '$10';
    const id = (await send({ type: 'createWatch', watch: { url: `${base}/product`, selectors: [{ type: 'css', expr: '#price' }] } })).id;
    await waitFor(async () => (await history(id)).length === 1);
    for (const p of ['$12', '$8']) {
      price = p;
      await send({ type: 'checkNow', id });
    }
    assert.equal((await watchOf(id)).lastSummary, 'Went down from $12 to $8 (−33.3%)');
    await page.evaluate(() => { location.hash = '#/'; });
    await page.evaluate((i) => { location.hash = `#/w/${i}`; }, id);
    await waitFor(async () => (await watchOf(id)).unread === false);
    await page.waitForTimeout(300); // let the re-render after marking it read settle
    await waitFor(async () => (await page.locator('.num-chart .dot').count()) === 3);
    assert.match(await page.textContent('.summary'), /Went down from \$12 to \$8/);
    assert.equal(await page.locator('.num-table tbody tr').count(), 3);
    await page.focus('.num-chart');
    await page.keyboard.press('ArrowLeft'); // starts at the latest version
    await page.keyboard.press('ArrowLeft');
    assert.match(await page.textContent('.num-tip'), /^12 \(\+2\)/);
    await page.evaluate(() => { location.hash = '#/'; });
    await send({ type: 'deleteWatch', id });
  });

  await step('a number limit alerts once when crossed and says so', async () => {
    price = '$1,299';
    const id = (await send({ type: 'createWatch', watch: { url: `${base}/product`, selectors: [{ type: 'css', expr: '#price' }] } })).id;
    await waitFor(async () => (await history(id)).length === 1);

    // Set the rule up in the editor, the way a person would.
    await page.evaluate((x) => { location.hash = `#/w/${encodeURIComponent(x)}/edit`; }, id);
    await page.locator('button:text("+ Add rule")').waitFor();
    await page.click('button:text("+ Add rule")');
    const row = page.locator('.rule').last();
    await row.locator('select[aria-label="Rule"]').selectOption('numberCrossedBelow');
    assert.equal(await row.locator('input[aria-label="Which number"]').isVisible(), true);
    await row.locator('input[aria-label="Value"]').fill('1200 dollars');
    await row.locator('input[aria-label="Which number"]').fill('\\$(\\S+)');
    await page.click('button.primary:text("Save")');
    await waitFor(async () => (await watchOf(id)).condition.rules[0]?.type === 'numberCrossedBelow');
    assert.deepEqual((await watchOf(id)).condition.rules[0], { type: 'numberCrossedBelow', value: '1200 dollars', on: 'text', find: '\\$(\\S+)' });
    await page.evaluate(() => { location.hash = '#/'; });

    price = '$1,250'; // still above: no alert
    await send({ type: 'checkNow', id });
    assert.equal((await watchOf(id)).unread, false);
    price = '$1,199'; // crossed: alert
    await send({ type: 'checkNow', id });
    assert.equal((await watchOf(id)).unread, true);
    assert.equal((await watchOf(id)).lastSummary, 'Went down from $1,250 to $1,199 (−4.1%), now below 1200 dollars');
    await send({ type: 'deleteWatch', id });
  });

  await step('opening the page highlights what changed', async () => {
    const id = (await send({ type: 'createWatch', watch: { url: `${base}/product`, selectors: [{ type: 'css', expr: '.stock' }] } })).id;
    await waitFor(async () => (await history(id)).length === 1);
    stock = 'Only 3 left';
    await send({ type: 'checkNow', id });
    const opened = context.waitForEvent('page');
    const res = await send({ type: 'openPage', id });
    assert.equal(res.highlighted, 1);
    const tab = await opened;
    const highlighted = await tab.evaluate(() => {
      const h = CSS.highlights.get('open-page-watcher-change');
      return h ? [...h].map((r) => r.toString()) : null;
    }).catch(() => 'isolated');
    // The highlight lives in the extension's isolated world; the page sees the
    // same registry because highlights belong to the document.
    assert.deepEqual(highlighted, ['Only 3 left']);
    await tab.close();
    stock = 'In stock';
    await send({ type: 'deleteWatch', id });
  });

  const notificationIds = async () => Object.keys(await sw.evaluate(() => new Promise((r) => chrome.notifications.getAll(r))));
  const clearNotifications = () => sw.evaluate(async () => {
    const all = await new Promise((r) => chrome.notifications.getAll(r));
    await Promise.all(Object.keys(all).map((id) => chrome.notifications.clear(id)));
  });
  const pending = () => page.evaluate(async () => (await chrome.storage.local.get('pendingAlerts')).pendingAlerts || []);

  await step('quiet hours hold alerts and send them when they end', async () => {
    await page.evaluate(() => { location.hash = '#/'; });
    const allDays = [0, 1, 2, 3, 4, 5, 6];
    await send({ type: 'saveSettings', settings: { quietHours: { enabled: true, days: allDays, start: '00:00', end: '00:00' } } });
    price = '$20';
    const id = (await send({ type: 'createWatch', watch: { url: `${base}/product`, name: 'Quiet', selectors: [{ type: 'css', expr: '#price' }] } })).id;
    await waitFor(async () => (await history(id)).length === 1);
    await clearNotifications();
    price = '$15';
    await send({ type: 'checkNow', id });
    assert.equal((await watchOf(id)).unread, true, 'change is still recorded');
    const held = await pending();
    assert.equal(held.length, 1);
    assert.equal(held[0].summary, 'Went down from $20 to $15 (−25.0%)');
    assert.equal((await notificationIds()).some((n) => n.includes(id)), false, 'no notification during quiet hours');

    await send({ type: 'saveSettings', settings: {} }); // quiet hours off
    assert.equal((await pending()).length, 0);
    assert.ok((await notificationIds()).some((n) => n.startsWith(`watch:${id}:`)), 'held alert sent afterwards');
    await send({ type: 'deleteWatch', id });
  });

  await step('combined alerts bundle several changes into one notification', async () => {
    await send({ type: 'saveSettings', settings: { delivery: { mode: 'digest', digestEveryMinutes: 30 } } });
    await page.evaluate(() => chrome.storage.local.set({ lastDigestAt: Date.now() }));
    price = '$30';
    const ids = [];
    for (const name of ['One', 'Two']) {
      ids.push((await send({ type: 'createWatch', watch: { url: `${base}/product`, name, selectors: [{ type: 'css', expr: '#price' }] } })).id);
    }
    await waitFor(async () => (await history(ids[0])).length === 1 && (await history(ids[1])).length === 1);
    await clearNotifications();
    price = '$25';
    for (const id of ids) await send({ type: 'checkNow', id });
    assert.deepEqual((await pending()).map((p) => p.name).sort(), ['One', 'Two']);
    assert.equal((await notificationIds()).length, 0, 'nothing sent before the summary is due');

    await page.evaluate(() => chrome.storage.local.set({ lastDigestAt: 0 }));
    await send({ type: 'saveSettings', settings: { delivery: { mode: 'digest', digestEveryMinutes: 30 } } });
    const sent = await notificationIds();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^digest:/);
    await send({ type: 'saveSettings', settings: {} });
    await send({ type: 'bulk', ids, action: 'delete' });
  });

  await step('spoken alerts read the change aloud', async () => {
    await sw.evaluate(() => {
      self.spoken = [];
      chrome.tts.getVoices = async () => [
        { voiceName: 'Online voice', lang: 'en-US', remote: true },
        { voiceName: 'Another extension', lang: 'en-US', remote: false, extensionId: 'abc' },
        { voiceName: 'Local voice', lang: 'en-US', remote: false },
      ];
      chrome.tts.speak = (text, options) => self.spoken.push(`${options.voiceName}: ${text}`);
    });
    price = '$40';
    const id = (await send({ type: 'createWatch', watch: { url: `${base}/product`, name: 'Spoken', notify: false, speak: true, selectors: [{ type: 'css', expr: '#price' }] } })).id;
    await waitFor(async () => (await history(id)).length === 1);
    price = '$45';
    await send({ type: 'checkNow', id });
    assert.deepEqual(await sw.evaluate(() => self.spoken), ['Local voice: Spoken changed. Went up from $40 to $45 (+12.5%)']);
    await send({ type: 'deleteWatch', id });
  });

  await step('alert sound can be chosen, previewed and is played', async () => {
    price = '$50';
    const id = (await send({ type: 'createWatch', watch: { url: `${base}/product`, name: 'Sound', notify: false, sound: true, selectors: [{ type: 'css', expr: '#price' }] } })).id;
    await waitFor(async () => (await history(id)).length === 1);
    assert.equal((await watchOf(id)).soundName, 'chime');

    await page.evaluate((x) => { location.hash = `#/w/${encodeURIComponent(x)}/edit`; }, id);
    const choice = page.locator('select[aria-label="Sound"]');
    await choice.waitFor();
    await choice.selectOption('doorbell');
    await page.click('button:text("Preview")');
    await page.waitForTimeout(1300);
    await page.click('button.primary:text("Save")');
    await waitFor(async () => (await watchOf(id)).soundName === 'doorbell');

    await sw.evaluate(() => {
      self.beeps = [];
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (m, ...rest) => {
        if (m?.type === 'beep') self.beeps.push(m.sound);
        return send(m, ...rest);
      };
    });
    price = '$55';
    await send({ type: 'checkNow', id });
    assert.deepEqual(await waitFor(() => sw.evaluate(() => self.beeps.length && self.beeps)), ['doorbell']);
    await page.evaluate(() => { location.hash = '#/'; });
    await send({ type: 'deleteWatch', id });
  });

  await step('quick-fill presets, duplicate and keyboard navigation', async () => {
    await page.evaluate(() => { location.hash = '#/new'; });
    await page.click('.presets button:text("All links")');
    assert.equal(await page.inputValue('textarea'), 'a[href] @href');

    const id = (await send({ type: 'createWatch', watch: { url: `${base}/links`, name: 'Links', selectors: [{ type: 'css', expr: 'a[href]', attr: 'href' }] } })).id;
    const h = await waitFor(async () => (await history(id))[0]);
    assert.match(h.text, new RegExp(`^${base}/files/v\\d+\\.zip$`));
    const copy = await send({ type: 'duplicateWatch', id });
    const dup = await watchOf(copy.id);
    assert.equal(dup.name, 'Links (copy)');
    assert.deepEqual(dup.selectors, [{ type: 'css', expr: 'a[href]', attr: 'href' }]);

    await page.evaluate(() => { location.hash = '#/'; });
    await page.waitForTimeout(200);
    await page.locator('body').click({ position: { x: 600, y: 400 } });
    await page.keyboard.press('j');
    await waitFor(() => page.evaluate(() => location.hash.startsWith('#/w/')));
    await page.keyboard.press('e');
    await waitFor(() => page.evaluate(() => location.hash.endsWith('/edit')));
    await page.evaluate(() => { location.hash = '#/'; });
    await send({ type: 'bulk', ids: [id, copy.id], action: 'delete' });
  });

  await step('live mode re-reads an open tab when it changes', async () => {
    const res = await send({ type: 'createWatch', watch: { url: `${base}/live`, live: true, selectors: [{ type: 'css', expr: '#n' }] } });
    await waitFor(async () => (await history(res.id))[0]);
    const tab = await context.newPage();
    await tab.goto(`${base}/live`);
    await tab.waitForTimeout(500);
    await tab.evaluate(() => { document.getElementById('n').textContent = '42'; });
    const h = await waitFor(async () => { const x = await history(res.id); return x.length >= 2 && x; }, 20000);
    assert.equal(h[h.length - 1].text, '42');

    // A whole-page live watch never records what the user types, or passwords.
    const whole = await send({ type: 'createWatch', watch: { url: `${base}/live`, live: true } });
    await waitFor(async () => (await history(whole.id))[0]);
    await tab.fill('#q', 'typed by me');
    await tab.fill('#pw', 'hunter2');
    await tab.fill('#draft', 'my private email draft');
    await tab.evaluate(() => {
      // Some pages copy what you type into the value attribute.
      const q = document.getElementById('q');
      q.setAttribute('value', q.value);
      document.cookie = 'session=s3cr3t';
      document.getElementById('n').textContent = '43';
    });
    const w = await waitFor(async () => { const x = await history(whole.id); return x.length >= 2 && x; }, 20000);
    const last = w[w.length - 1];
    assert.match(last.text, /43/);
    assert.ok(!/typed by me|hunter2|server-secret|private email/.test(last.text + (last.html || '')),
      'typed values, drafts and passwords are not recorded');

    // Watches can only read element attributes and a few safe properties.
    const cookieWatch = await send({ type: 'createWatch', watch: { url: `${base}/live`, live: true, selectors: [{ type: 'xpath', expr: '/', attr: 'cookie' }] } });
    await waitFor(async () => (await history(cookieWatch.id))[0] || (await watchOf(cookieWatch.id)).lastError);
    await tab.evaluate(() => { document.getElementById('n').textContent = '44'; });
    await tab.waitForTimeout(3000);
    const seen = (await history(cookieWatch.id)).map((x) => x.text).join(' ');
    assert.ok(!seen.includes('s3cr3t'), 'document.cookie is not readable');
    const log = await page.evaluate(async (k) => (await chrome.storage.local.get(k))[k], `log:${res.id}`);
    assert.ok(log.some((e) => e.via === 'live'));
    await tab.close();
  });

  const members = { url: `${base}/members`, selectors: [{ type: 'css', expr: '#secret' }] };
  const signedIn = (on) => (on ? context.addCookies([{ name: 'member', value: '1', url: base }]) : context.clearCookies({ name: 'member' }));

  await step('a page behind a sign-in turns on cookies by itself once you are signed in', async () => {
    await signedIn(false);
    await clearNotifications();
    const { id } = await send({ type: 'createWatch', watch: { ...members, name: 'Members' } });
    let w = await waitFor(async () => { const x = await watchOf(id); return x.signInHandled && x; });
    assert.match(w.lastError, /asked you to sign in/);
    assert.equal(w.signInNeeded, true);
    assert.equal(w.sendCookies, false);
    assert.equal((await history(id)).length, 0, 'the login page is not saved as a version');
    assert.ok((await notificationIds()).some((n) => n.startsWith(`signin:${id}:`)), 'sign-in notification shown');

    // Asked once, not on every check.
    await clearNotifications();
    await send({ type: 'checkNow', id });
    assert.equal((await notificationIds()).length, 0);

    await signedIn(true);
    await send({ type: 'checkNow', id });
    w = await watchOf(id);
    assert.equal(w.lastError, '');
    assert.equal(w.sendCookies, true, 'cookies turned on');
    assert.equal(w.signInNeeded, false);
    assert.match((await history(id))[0].text, /Members only/);
    const log = await page.evaluate(async (k) => (await chrome.storage.local.get(k))[k], `log:${id}`);
    assert.match(log[log.length - 1].note, /Send my cookies/);
    await send({ type: 'deleteWatch', id });
  });

  await step('cookies are not turned on by themselves when that option is off; render mode', async () => {
    await signedIn(true);
    const { id } = await send({ type: 'createWatch', watch: { ...members, autoCookies: false, onSignIn: 'nothing' } });
    const w = await waitFor(async () => { const x = await watchOf(id); return x.lastError && x; });
    assert.match(w.lastError, /turn on “Send my cookies”/);
    assert.equal(w.sendCookies, false);
    assert.equal(w.signInHandled, false, 'do nothing takes no action');
    await send({ type: 'deleteWatch', id });

    // Render-in-tab mode spots the sign-in page too.
    await signedIn(false);
    const rendered = (await send({ type: 'createWatch', watch: { ...members, mode: 'tab', renderDelaySeconds: 0, onSignIn: 'nothing' } })).id;
    const r = await waitFor(async () => { const x = await watchOf(rendered); return x.lastError && x; }, 30000);
    assert.match(r.lastError, /asked you to sign in/);
    await send({ type: 'deleteWatch', id: rendered });
  });

  await step('sign-in actions: open a tab once and check again after signing in, or pause', async () => {
    await signedIn(false);
    const opened = context.waitForEvent('page');
    const { id } = await send({ type: 'createWatch', watch: { ...members, sendCookies: true, onSignIn: 'tab' } });
    const tab = await opened;
    await waitFor(async () => (await watchOf(id)).signInHandled);
    await tab.waitForLoadState();
    assert.match(tab.url(), /\/login\?next=/);
    const pagesBefore = context.pages().length;
    await send({ type: 'checkNow', id });
    assert.equal(context.pages().length, pagesBefore, 'no second tab');

    // Signing in and landing back on the page checks it right away.
    await signedIn(true);
    await tab.goto(`${base}/members`);
    await waitFor(async () => !(await watchOf(id)).signInNeeded);
    assert.match((await history(id))[0].text, /Members only/);
    await tab.close();
    await send({ type: 'deleteWatch', id });

    await signedIn(false);
    const paused = (await send({ type: 'createWatch', watch: { ...members, sendCookies: true, onSignIn: 'pause' } })).id;
    await waitFor(async () => (await watchOf(paused)).paused);
    await page.evaluate((i) => { location.hash = `#/w/${i}`; }, paused);
    await page.waitForSelector('.banner:has-text("Paused because")');
    // Once signed in, a check that gets through resumes it.
    await signedIn(true);
    await send({ type: 'checkNow', id: paused });
    assert.equal((await watchOf(paused)).paused, false);
    await page.evaluate(() => { location.hash = '#/'; });
    await send({ type: 'deleteWatch', id: paused });
    await signedIn(false);
  });

  await step('a redirect to a sign-on site without access is reported as sign in needed, not retried', async () => {
    await signedIn(false);
    await clearNotifications();
    ssoHits = 0;
    const { id } = await send({ type: 'createWatch', watch: { url: `${base}/case`, selectors: [{ type: 'css', expr: '#status' }] } });
    let w = await waitFor(async () => { const x = await watchOf(id); return x.signInHandled && x; });
    assert.match(w.lastError, /asked you to sign in \(it sent the check on to another site/);
    assert.equal(w.signInNeeded, true);
    assert.equal(w.redirectBlocked, true);
    assert.equal((await history(id)).length, 0);
    assert.ok((await notificationIds()).some((n) => n.startsWith(`signin:${id}:`)), 'sign-in notification shown');
    const hits = ssoHits;
    assert.ok(hits >= 1 && hits <= 2, `followed the redirect ${hits} times`);

    // Timer checks don't follow the redirect again while it still redirects.
    const ran = async () => {
      const before = (await watchOf(id)).lastCheckedAt;
      await page.evaluate(async (i) => {
        const k = 'watches';
        const all = (await chrome.storage.local.get(k))[k];
        all[i].nextCheckAt = 1;
        await chrome.storage.local.set({ [k]: all });
        await chrome.alarms.create('tick', { when: Date.now(), periodInMinutes: 1 });
      }, id);
      await waitFor(async () => (await watchOf(id)).lastCheckedAt > before);
    };
    await ran();
    assert.equal(ssoHits, hits, 'the sign-on page was not requested again');
    assert.equal((await watchOf(id)).signInNeeded, true);

    // The sign-in banner offers a hidden tab; once signed in, a check gets through.
    await page.evaluate((i) => { location.hash = `#/w/${i}`; }, id);
    await page.waitForSelector('.banner:has-text("another site") button:has-text("Read it in a hidden tab")');
    await page.evaluate(() => { location.hash = '#/'; });
    await signedIn(true);
    await ran();
    w = await watchOf(id);
    assert.equal(w.lastError, '');
    assert.equal(w.signInNeeded, false);
    assert.equal(w.redirectBlocked, false);
    assert.equal(w.sendCookies, true, 'cookies turned on');
    assert.match((await history(id))[0].text, /Case open/);
    await send({ type: 'deleteWatch', id });
    await signedIn(false);
  });

  await step('a page that needs its scripts asks before using a hidden tab', async () => {
    await clearNotifications();
    const { id } = await send({ type: 'createWatch', watch: { url: `${base}/app` } });
    const w = await waitFor(async () => { const x = await watchOf(id); return x.scriptsAsked && x; });
    assert.equal(w.scriptsNeeded, 'placeholder');
    assert.match(w.lastError, /needs its scripts to run to show its content: downloading it only gave “Internet Explorer is not supported/);
    assert.equal(w.mode, 'fetch', 'nothing changes without asking');
    assert.equal((await history(id)).length, 0, 'the placeholder is not saved as a version');
    assert.ok((await notificationIds()).some((n) => n.startsWith(`scripts:${id}:`)), 'asked with a notification');

    // Asked once, not on every check.
    await clearNotifications();
    await send({ type: 'checkNow', id });
    assert.equal((await notificationIds()).length, 0);

    await page.evaluate((i) => { location.hash = `#/w/${i}`; }, id);
    await page.click('.banner button:has-text("Read it in a hidden tab")');
    const h = await waitFor(async () => (await history(id))[0], 30000);
    assert.equal(h.text, `Array load ${price}`);
    const after = await watchOf(id);
    assert.equal(after.mode, 'tab');
    assert.equal(after.scriptsNeeded, '');
    assert.equal(after.lastError, '');
    await page.evaluate(() => { location.hash = '#/'; });
    await send({ type: 'deleteWatch', id });
  });

  await step('a placeholder saved before is replaced by the rendered page without an alert', async () => {
    // A watch made before placeholders were spotted, with one as its baseline.
    const { id } = await send({ type: 'createWatch', watch: { url: `${base}/app`, askToRender: false } });
    const [old] = await waitFor(async () => { const x = await history(id); return x.length && x; });
    assert.match(old.text, /Internet Explorer is not supported/);
    await send({ type: 'updateWatch', watch: { ...(await watchOf(id)), askToRender: true } });
    await send({ type: 'checkNow', id });
    assert.equal((await watchOf(id)).scriptsNeeded, 'placeholder');
    assert.equal((await history(id)).length, 1);

    await send({ type: 'changeLoading', id, how: 'tab' });
    const h = await history(id);
    assert.equal(h.length, 2);
    assert.equal(h[1].text, `Array load ${price}`);
    const w = await watchOf(id);
    assert.equal(w.unread, false, 'no alert');
    assert.equal(w.lastChangedAt, 0, 'not counted as a change');
    assert.equal(w.rebaseline, false);
    const log = await page.evaluate(async (k) => (await chrome.storage.local.get(k))[k], `log:${id}`);
    assert.match(log[log.length - 1].note, /New starting point/);

    // Later changes alert as usual.
    const before = price;
    price = '$7';
    await send({ type: 'checkNow', id });
    assert.equal((await watchOf(id)).unread, true);
    price = before;
    await send({ type: 'deleteWatch', id });
  });

  await step('selected parts that only appear with scripts: try cookies, or keep it as downloaded', async () => {
    const { id } = await send({ type: 'createWatch', watch: { url: `${base}/shell`, selectors: [{ type: 'css', expr: '.value' }] } });
    let w = await waitFor(async () => { const x = await watchOf(id); return x.scriptsNeeded && x; });
    assert.equal(w.scriptsNeeded, 'missing');
    assert.match(w.lastError, /selected parts only appear once they run/);

    // Cookies don't help this page: it still asks, and nothing is saved.
    await send({ type: 'changeLoading', id, how: 'cookies' });
    w = await watchOf(id);
    assert.equal(w.sendCookies, true);
    assert.equal(w.scriptsNeeded, 'missing');
    assert.equal(w.mode, 'fetch');

    await send({ type: 'changeLoading', id, how: 'asis' });
    w = await watchOf(id);
    assert.equal(w.askToRender, false);
    assert.equal(w.scriptsNeeded, '');
    assert.match(w.lastError, /None of the selected elements/);
    assert.equal((await send({ type: 'changeLoading', id, how: 'sideways' })).ok, false);
    await send({ type: 'deleteWatch', id });
  });

  await step('code editors are read in full, with indentation and blank lines', async () => {
    const res = await send({ type: 'createWatch', watch: { url: `${base}/editor`, mode: 'tab', renderDelaySeconds: 0 } });
    const h = await waitFor(async () => (await history(res.id))[0], 30000);
    assert.equal(h.text, `Config editor\n${editorConfig}\nFooter`);
    assert.equal(h.reader, 2);
    // Picking the editor's text area watches the whole editor too.
    const picked = await send({ type: 'createWatch', watch: { url: `${base}/editor`, mode: 'tab', renderDelaySeconds: 0, selectors: [{ type: 'css', expr: '.cm-content' }] } });
    assert.equal((await waitFor(async () => (await history(picked.id))[0], 30000)).text, editorConfig);
    // Downloaded without scripts, only the drawn lines exist, still indented.
    const fetched = await send({ type: 'createWatch', watch: { url: `${base}/editor` } });
    assert.equal((await waitFor(async () => (await history(fetched.id))[0])).text, `Config editor\n${shownLines(5).join('\n')}\nFooter`);
    // Editors in frames are read when the watch includes frames.
    const framed = await send({ type: 'createWatch', watch: { url: `${base}/editor-framed`, mode: 'tab', renderDelaySeconds: 0, includeFrames: true } });
    assert.equal((await waitFor(async () => (await history(framed.id))[0], 30000)).text, `Outside\nConfig editor\n${editorConfig}\nFooter`);
    const screen = await send({ type: 'createWatch', watch: { url: `${base}/editor-screen`, mode: 'tab', renderDelaySeconds: 0 } });
    const s = await waitFor(async () => (await history(screen.id))[0], 30000);
    assert.equal(s.text, shownLines(6).join('\n'));
    assert.equal(s.reader, undefined);
    const copied = await send({ type: 'createWatch', watch: { url: `${base}/editor-copy`, mode: 'tab', renderDelaySeconds: 0 } });
    const c = await waitFor(async () => (await history(copied.id))[0], 30000);
    assert.equal(c.text, editorConfig);
    assert.equal(c.reader, 2);
    for (const id of [picked.id, fetched.id, framed.id, screen.id, copied.id]) await send({ type: 'deleteWatch', id });

    // Diagnostics: a test check that saves nothing, with no text or addresses
    // unless asked for.
    editorExtra = '\nbackend be-new';
    const { report } = await send({ type: 'diagnoseWatch', id: res.id });
    const json = JSON.stringify(report);
    assert.equal(report.format, 'open-page-watcher-diagnostics');
    assert.equal(report.contentIncluded, false);
    assert.doesNotMatch(json, /127\.0\.0\.1|192\.0\.2|daemon|Config editor/);
    assert.match(report.watch.url, /^http:\/\/site-1:\d+\/\(path hidden\)$/);
    assert.equal(report.watch.name, '(hidden)');
    assert.equal(report.testCheck.ok, true, report.testCheck.error);
    assert.equal(report.testCheck.captured.sameAsLatestVersion, false);
    assert.equal(report.testCheck.captured.lines, editorConfig.split('\n').length + 3);
    const [ed] = report.testCheck.frames[0].editors;
    assert.deepEqual({ kind: ed.kind, source: ed.source, lines: ed.lines, chars: ed.chars }, { kind: 'codemirror6', source: 'model', lines: editorConfig.split('\n').length + 1, chars: editorConfig.length + editorExtra.length });
    assert.deepEqual(ed.attempts, [{ way: 'model', result: 'read' }]);
    assert.equal(ed.hints.drawnLines, 5);
    assert.match(report.testCheck.findings.join(' '), /codemirror6 code editor was read in full/);
    assert.equal(report.savedVersions.count, 1);
    assert.equal((await history(res.id)).length, 1, 'diagnostics saved nothing');
    const full = (await send({ type: 'diagnoseWatch', id: res.id, includeContent: true, includeAddresses: true })).report;
    assert.match(full.testCheck.captured.text, /backend be-new\nFooter$/);
    assert.equal(full.watch.url, `${base}/editor`);
    editorExtra = '';

    // The inbox offers it per watch.
    await page.evaluate((id) => { location.hash = `#/w/${id}`; }, res.id);
    await page.getByRole('button', { name: 'Diagnostics' }).click();
    await page.getByRole('button', { name: 'Download', exact: true }).waitFor();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download', exact: true }).click();
    const file = await download;
    assert.match(file.suggestedFilename(), /^open-page-watcher-diagnostics-\d{4}-\d{2}-\d{2}\.json$/);
    const saved = JSON.parse(fs.readFileSync(await file.path(), 'utf8'));
    assert.equal(saved.contentIncluded, false);
    await send({ type: 'deleteWatch', id: res.id });
  });

  await step('versions are told apart by what the page shows, and other ones can be skipped', async () => {
    cluster = 'Test Cluster';
    const res = await send({ type: 'createWatch', watch: { url: `${base}/cluster`, context: { expr: '/Cluster\\n(.+)/' } } });
    await waitFor(async () => (await history(res.id)).length === 1);
    assert.equal((await history(res.id))[0].context, 'Test Cluster');
    assert.equal((await watchOf(res.id)).lastContext, 'Test Cluster');
    // Switching cluster is a first version for it, not a change.
    cluster = 'Production Cluster';
    await send({ type: 'checkNow', id: res.id });
    let h = await history(res.id);
    assert.equal(h.length, 2);
    assert.equal(h[1].context, 'Production Cluster');
    assert.equal((await watchOf(res.id)).unread, false);
    // Back to the first cluster, unchanged: nothing new.
    cluster = 'Test Cluster';
    await send({ type: 'checkNow', id: res.id });
    assert.equal((await history(res.id)).length, 2);
    // A real change in it is compared with that cluster's last version.
    clusterConfig['Test Cluster'] = 'server a 192.0.2.11';
    await send({ type: 'checkNow', id: res.id });
    h = await history(res.id);
    assert.equal(h.length, 3);
    assert.equal((await watchOf(res.id)).unread, true);
    const log = await page.evaluate(async (k) => (await chrome.storage.local.get(k))[k] || [], `log:${res.id}`);
    assert.ok(log.some((e) => /First version for “Production Cluster”/.test(e.note || '')));

    // "Only check when it shows" skips other clusters without saving them.
    const only = await send({ type: 'createWatch', watch: { url: `${base}/cluster`, selectors: [{ type: 'css', expr: 'pre' }], context: { expr: '.cluster', only: 'test' } } });
    await waitFor(async () => (await history(only.id)).length === 1);
    cluster = 'Production Cluster';
    await send({ type: 'checkNow', id: only.id });
    assert.equal((await history(only.id)).length, 1);
    const w = await watchOf(only.id);
    assert.equal(w.lastContext, 'Production Cluster');
    assert.equal(w.lastError, '');
    const { report } = await send({ type: 'diagnoseWatch', id: only.id });
    assert.match(report.testCheck.findings.join(' '), /not “test”, so a check would be skipped/);
    await page.evaluate((id) => { location.hash = `#/w/${id}`; }, only.id);
    await page.getByText('last showed “Production Cluster” · only when it shows “test”').waitFor();
    await page.getByRole('button', { name: 'Edit' }).click();
    assert.equal(await page.getByLabel('Only check when it shows').inputValue(), 'test');
    cluster = 'Test Cluster';
    for (const id of [res.id, only.id]) await send({ type: 'deleteWatch', id });
  });

  await step('site access page lists sites, the watches on each, and sites that need access', async () => {
    const local = `http://localhost:${server.address().port}`;
    const mine = await send({ type: 'createWatch', watch: { url: `${base}/product`, name: 'Site page product' } });
    const other = await send({ type: 'createWatch', watch: { url: `${local}/public`, name: 'Needs localhost', paused: true } });
    await page.evaluate(() => { location.hash = '#/sites'; });
    await page.waitForSelector('h1:text("Site access")');
    const row = (pattern) => page.locator(`tr[data-pattern="${pattern}"]`);
    await row('http://127.0.0.1/*').locator('a', { hasText: 'Site page product' }).waitFor({ state: 'attached' }); // may be folded under "and N more"
    assert.equal(await row('http://127.0.0.1/*').locator('.site-status').textContent(), 'Allowed for watches');
    assert.equal(await row('http://localhost/*').locator('.site-status').textContent(), 'Needs access');
    assert.equal(await row('http://localhost/*').locator('button').textContent(), 'Allow');
    // Bad input never reaches Chrome's prompt.
    await page.fill('#site-input', 'ftp://example.com');
    await page.click('.site-add button[type=submit]');
    await page.waitForSelector('.site-add .error:text("Only http")');
    // Sites are only remembered once Chrome has granted them, and only single sites.
    assert.match((await send({ type: 'keepSite', pattern: 'https://not-granted.example/*' })).error, /did not allow/);
    assert.match((await send({ type: 'keepSite', pattern: '<all_urls>' })).error, /one site/);
    assert.match((await send({ type: 'revokeSite', pattern: 'javascript:alert(1)' })).error, /Unknown site/);
    // Revoking asks first and lists the watches that depend on the site.
    await row('http://127.0.0.1/*').locator('button', { hasText: 'Revoke' }).click();
    await page.waitForSelector('dialog h2:text("Revoke access to http://127.0.0.1?")');
    await page.locator('dialog a', { hasText: 'Site page product' }).waitFor({ state: 'attached' });
    await page.click('dialog button:text("Cancel")');
    assert.equal((await watchOf(mine.id)).paused, false);
    if (process.env.SHOT_DIR) {
      await page.setViewportSize({ width: 1200, height: 800 });
      await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'sites.png'), fullPage: true });
    }
    await send({ type: 'deleteWatch', id: mine.id });
    await send({ type: 'deleteWatch', id: other.id });
    await page.evaluate(() => { location.hash = '#/'; });
  });

  await step('no internet or a Wi-Fi sign-in page: nothing saved, no errors, checks catch up', async () => {
    const connection = () => page.evaluate(async () => (await chrome.storage.local.get('connection')).connection);
    const logOf = (id) => page.evaluate(async (k) => (await chrome.storage.local.get(k))[k] || [], `log:${id}`);
    hotspot = 'site';
    const site = await send({ type: 'createWatch', watch: { url: `${base}/hotspot`, selectors: [{ type: 'css', expr: '#status' }] } });
    await waitFor(async () => (await history(site.id)).length === 1);
    // The only other site can't be asked yet, so its own failure counts.
    const other = await send({ type: 'createWatch', watch: { url: `https://localhost:${otherPort}/`, name: 'Other site' } });
    await waitFor(async () => (await watchOf(other.id)).errorCount === 1);
    assert.match((await watchOf(other.id)).lastError, /^Couldn't connect to localhost\./);

    // A Wi-Fi sign-in page answers instead of the site, and the other site
    // can't be reached: not a change.
    hotspot = 'portal';
    await send({ type: 'checkNow', id: site.id });
    assert.equal((await history(site.id)).length, 1, 'the sign-in page was not saved');
    let w = await watchOf(site.id);
    assert.equal(w.errorCount, 0);
    assert.equal(w.lastError, '');
    assert.equal(w.unread, false);
    let last = (await logOf(site.id)).at(-1);
    assert.equal(last.offline, true);
    assert.match(last.error, /Wi-Fi sign-in/);
    assert.equal((await connection()).reason, 'portal');
    await page.evaluate(() => { location.hash = '#/'; });
    await page.waitForSelector('#connection:not([hidden])');
    assert.match(await page.textContent('#connection'), /showing its own page instead of websites/);

    // The connection drops altogether.
    hotspot = 'down';
    await send({ type: 'checkNow', id: site.id });
    w = await watchOf(site.id);
    assert.equal(w.errorCount, 0);
    assert.equal(w.lastError, '');
    last = (await logOf(site.id)).at(-1);
    assert.equal(last.offline, true);
    assert.match(last.error, /^No internet connection/);
    assert.equal((await connection()).reason, 'offline');
    await page.waitForFunction(() => /No internet connection/.test(document.getElementById('connection').textContent));
    const retry = await send({ type: 'retryConnection' });
    assert.equal(retry.offline, true);

    // Back online: the other site answers again, the banner goes and checks
    // work as before.
    hotspot = 'site';
    await new Promise((r) => otherSite.listen(otherPort, '127.0.0.1', r));
    try {
      assert.equal((await send({ type: 'retryConnection' })).offline, false);
      assert.equal((await connection()).offline, false);
      await page.waitForSelector('#connection', { state: 'hidden' });
      await send({ type: 'checkNow', id: other.id });
      assert.equal((await watchOf(other.id)).errorCount, 0);
      // A real change over http is saved once another site confirms the connection.
      hotspot = 'portal';
      await send({ type: 'checkNow', id: site.id });
      assert.equal((await history(site.id)).length, 2);
      assert.equal((await watchOf(site.id)).unread, true);
      // A site that's down while others answer is a real failure.
      hotspot = 'down';
      await send({ type: 'checkNow', id: site.id });
      w = await watchOf(site.id);
      assert.equal(w.errorCount, 1);
      assert.match(w.lastError, /^Couldn't connect to 127\.0\.0\.1\./);
    } finally {
      hotspot = 'site';
      await new Promise((r) => otherSite.close(r));
      await send({ type: 'deleteWatch', id: site.id });
      await send({ type: 'deleteWatch', id: other.id });
    }
  });

  await step('popup renders', async () => {
    const p = await context.newPage();
    await p.goto(`chrome-extension://${extId}/src/ui/popup.html`);
    await p.waitForSelector('#watch-page');
  });

  // Screenshots need access to all sites, which the main test copy doesn't
  // have, so they run in a second copy that has it.
  await step('screenshots are compared and shown with the changes outlined', async () => {
    const shotExt = fs.mkdtempSync(path.join(os.tmpdir(), 'opw-ext-shots-'));
    fs.cpSync(extDir, shotExt, { recursive: true });
    fs.writeFileSync(path.join(shotExt, 'manifest.json'), JSON.stringify({ ...manifest, host_permissions: ['http://127.0.0.1/*', '<all_urls>'] }));
    const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'opw-profile-shots-')), {
      headless: true,
      channel: 'chromium',
      executablePath: process.env.CHROMIUM || undefined,
      args: [`--disable-extensions-except=${shotExt}`, `--load-extension=${shotExt}`],
    });
    try {
      let [worker] = ctx.serviceWorkers();
      worker ||= await ctx.waitForEvent('serviceworker');
      const p = await ctx.newPage();
      p.on('pageerror', (e) => { failed = true; console.log('page error:', e.message); });
      await p.goto(`chrome-extension://${new URL(worker.url()).host}/src/ui/inbox.html`);
      const sendTo = (msg) => p.evaluate((m) => chrome.runtime.sendMessage(m), msg);
      const historyOf = (id) => p.evaluate(async (k) => (await chrome.storage.local.get(k))[k] || [], `history:${id}`);
      const watchIn = (id) => p.evaluate(async (i) => (await chrome.storage.local.get('watches')).watches[i], id);
      shotColor = 'green';
      const res = await sendTo({
        type: 'createWatch',
        watch: { url: `${base}/look`, selectors: [{ type: 'css', expr: '#box' }], mode: 'tab', renderDelaySeconds: 0, watchScreenshot: true },
      });
      assert.equal(res.ok, true, res.error);
      const { id } = res;
      await waitFor(async () => (await historyOf(id)).length === 1, 30000);
      const first = (await historyOf(id))[0];
      assert.match(first.shot || '', /^data:image\/webp;base64,/, (await p.evaluate(async (k) => JSON.stringify((await chrome.storage.local.get(k))[k]), `log:${id}`)));
      const size = await p.evaluate((src) => new Promise((ok) => {
        const img = new Image();
        img.onload = () => ok([img.naturalWidth, img.naturalHeight]);
        img.src = src;
      }), first.shot);
      assert.ok(size[0] >= 300 && size[0] <= 340 && size[1] >= 120 && size[1] <= 160, `cropped to the watched part: ${size}`);
      // Several checks, since Chrome doesn't capture a hidden window the same
      // way every time; none of them may count as a change.
      for (let i = 0; i < 5; i++) {
        await sendTo({ type: 'checkNow', id });
        assert.equal((await historyOf(id)).length, 1, `the same picture is not a change (check ${i + 2}): ${(await watchIn(id)).lastSummary}`);
      }
      shotColor = 'red';
      await sendTo({ type: 'checkNow', id });
      const h = await historyOf(id);
      assert.equal(h.length, 2, 'a different picture is a change');
      assert.equal(h[1].text, h[0].text);
      const w = await watchIn(id);
      assert.equal(w.unread, true);
      assert.match(w.lastSummary, /^Looks different: \d+% of the screenshot changed\.$/);
      await p.evaluate((watchId) => { location.hash = `#/w/${watchId}`; }, id);
      await p.waitForSelector('text=The text is the same, but the screenshot');
      await p.click('.tabs button[data-view="shot"]');
      await p.waitForSelector('canvas.shot');
      await p.waitForSelector('text=Changed areas are outlined');
      // Turning screenshots off gives access to all sites back (here it is
      // part of the test manifest, so Chrome keeps it; the call must not fail).
      const off = await sendTo({ type: 'updateWatch', watch: { ...w, watchScreenshot: false } });
      assert.equal(off.ok, true, off.error);
      assert.equal((await watchIn(id)).watchScreenshot, false);
    } finally {
      shotColor = 'green';
      await ctx.close();
    }
  });

  if (process.env.SHOT_DIR) {
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.evaluate((id) => { location.hash = `#/w/${id}`; }, wholeId);
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'inbox.png') });
    await page.evaluate((id) => { location.hash = `#/w/${id}/edit`; }, wholeId);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'edit.png'), fullPage: true });
  }
} finally {
  await context.close();
  server.close();
}
if (failed) process.exit(1);
