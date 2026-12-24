'use strict';

// sw.js in a stand-in for the browser's worker scope: what it answers a page
// with while the server is up, failing, and unreachable.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function worker() {
  const handlers = {};
  const stored = new Map();
  const net = { respond: null };
  const keyOf = (r) => (typeof r === 'string' ? r : r.url.replace('https://chat.test', ''));
  const cache = {
    match: async (r) => stored.get(keyOf(r))?.clone(),
    put: async (r, res) => { stored.set(keyOf(r), res); },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../site/sw.js'), 'utf8'), {
    self: { addEventListener: (type, fn) => { handlers[type] = fn; }, location: { origin: 'https://chat.test' } },
    caches: { open: async () => cache },
    fetch: async () => net.respond(),
    setTimeout: (fn, ms) => setTimeout(fn, ms / 100),
    URL,
  });
  const get = async (pathname, mode = 'no-cors') => {
    let answer;
    handlers.fetch({
      request: { url: `https://chat.test${pathname}`, method: 'GET', mode },
      respondWith: (p) => { answer = p; },
    });
    return (await answer).text();
  };
  return { net, get };
}

const page = (text) => new Response(text, { headers: { 'content-type': 'text/html; charset=utf-8' } });

test('sw: page and scripts come from the network, and from the cache when it fails', { timeout: 5000 }, async () => {
  const { net, get } = worker();
  for (const build of ['old', 'new']) {
    net.respond = () => page(build);
    assert.equal(await get('/somechannel', 'navigate'), build);
    assert.equal(await get('/app.js'), build, 'never the old script under the new page');
  }

  const failures = [
    () => new Response('bad gateway', { status: 502 }),
    () => { throw new TypeError('Failed to fetch'); },
    () => new Promise(() => {}), // accepted, and never answered
  ];
  for (const fail of failures) {
    net.respond = fail;
    assert.equal(await get('/otherchannel', 'navigate'), 'new');
    assert.equal(await get('/app.js'), 'new');
  }
  net.respond = failures[1];
  assert.equal(await get('/app.js?v=abc'), 'new', 'the copy is found whatever build the page names');
  await assert.rejects(get('/never-seen.js'), TypeError);
});

test('sw: opening something that is not a page does not replace the offline page', async () => {
  const { net, get } = worker();
  net.respond = () => page('chat');
  await get('/somechannel', 'navigate');
  net.respond = () => Response.json({ status: 'ok' });
  assert.equal(await get('/health', 'navigate'), '{"status":"ok"}');
  net.respond = () => { throw new TypeError('Failed to fetch'); };
  assert.equal(await get('/somechannel', 'navigate'), 'chat');
});
