import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isNetworkError, connectionUnrelated, probeOrigins, anyReachable, connectionState, connectionMessage,
  OFFLINE_MESSAGE, PORTAL_MESSAGE,
} from '../src/lib/network.js';

test('spots errors where the request never got an answer', () => {
  assert.equal(isNetworkError(new TypeError('Failed to fetch')), true);
  assert.equal(isNetworkError(new Error('Frame with ID 0 is showing error page')), true);
  assert.equal(isNetworkError(new Error('net::ERR_INTERNET_DISCONNECTED')), true);
  assert.equal(isNetworkError(new Error('The site took longer than 30 seconds to respond')), true);
  assert.equal(isNetworkError(new Error('The page took longer than 45 seconds to load')), true);
  assert.equal(isNetworkError(Object.assign(new Error('x'), { network: true })), true);
  assert.equal(isNetworkError(new Error('The site answered with HTTP 503')), false);
  assert.equal(isNetworkError(new Error('Nothing matched the selected parts')), false);
  assert.equal(isNetworkError(new TypeError('x is not a function')), false);
  assert.equal(isNetworkError(null), false);
});

test('errors about settings or policy never ask about the connection', () => {
  assert.equal(connectionUnrelated('Access to this site has not been granted. Open the watch and click Allow.'), true);
  assert.equal(connectionUnrelated("Your organization doesn't allow watching example.com"), true);
  assert.equal(connectionUnrelated('The watched text is over 2 million characters. Select part of the page instead.'), true);
  // A Wi-Fi sign-in page can look like any of these.
  assert.equal(connectionUnrelated('Failed to fetch'), false);
  assert.equal(connectionUnrelated('The page asked you to sign in'), false);
  assert.equal(connectionUnrelated("The page isn't JSON, so the JSON paths can't be used"), false);
  assert.equal(connectionUnrelated("This page only shows its content once its scripts run. Your organization doesn't allow reading pages in a hidden tab."), false);
});

test('asks other https sites the user watches, never the failing one or http ones', () => {
  const urls = [
    'https://shop.example.com/a', 'https://shop.example.com/b', 'http://intranet.local/status',
    'https://news.example.org/', 'https://api.example.net/v1', 'not a url', 'https://b.example.com/',
  ];
  assert.deepEqual(probeOrigins(urls, { exclude: 'https://shop.example.com/c' }),
    ['https://api.example.net', 'https://b.example.com', 'https://news.example.org']);
  assert.deepEqual(probeOrigins(urls, { limit: 2 }), ['https://api.example.net', 'https://b.example.com']);
  // Starts after the last site asked, so one site that is down doesn't decide every time.
  assert.deepEqual(probeOrigins(urls, { after: 'https://b.example.com', limit: 2 }),
    ['https://news.example.org', 'https://shop.example.com']);
  assert.deepEqual(probeOrigins(['http://intranet.local/']), []);
});

test('the connection works if any site answers, even with an error status', async () => {
  const asked = [];
  const fetchImpl = async (url, options) => {
    asked.push([url, options.method, options.credentials, options.redirect]);
    if (url.startsWith('https://down')) throw new TypeError('Failed to fetch');
    return { status: 503 };
  };
  assert.equal(await anyReachable(['https://down.example', 'https://up.example'], fetchImpl), true);
  assert.deepEqual(asked.find(([u]) => u === 'https://up.example/'), ['https://up.example/', 'HEAD', 'omit', 'manual']);
  assert.equal(await anyReachable(['https://down.example', 'https://down2.example'], fetchImpl), false);
  assert.equal(await anyReachable([], fetchImpl), null);
});

test('a site that never answers counts as unreachable', async () => {
  const hang = (url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
  assert.equal(await anyReachable(['https://slow.example'], hang, 20), false);
});

test('connection state is read defensively', () => {
  assert.deepEqual(connectionState(undefined), { offline: false });
  assert.deepEqual(connectionState({ offline: 'yes' }), { offline: false });
  assert.deepEqual(connectionState({ offline: true, reason: 'portal', since: 5 }), { offline: true, reason: 'portal', since: 5 });
  assert.deepEqual(connectionState({ offline: true, reason: 'other' }), { offline: true, reason: 'offline', since: 0 });
  assert.equal(connectionMessage({ offline: false }), '');
  assert.equal(connectionMessage({ offline: true, reason: 'portal' }), PORTAL_MESSAGE);
  assert.equal(connectionMessage({ offline: true }), OFFLINE_MESSAGE);
});
