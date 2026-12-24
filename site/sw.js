// BetterChat's service worker: keeps the chat usable when betterchat.tech
// isn't.
//
// kick.js talks to kick.com directly for the REST API, so once the shell is
// cached, this origin going down costs the heartbeats, which already fail
// silently, and the live feed, which comes through this origin's /realtime
// relay (Kick's realtime server takes connections from kick.com alone).
// History still loads; the page reconnects to the feed when the origin is back.
// Inside the KickPlus extension the feed comes from the extension instead, and
// chat keeps rendering either way.
//
// The site has no build step, so filenames never change and a long max-age
// from the server would risk pinning viewers to stale JS forever. Instead the
// cache is named after a hash of the site's files, which the server writes
// into this script as it serves it (the /sw.js route in betterchat/main.py).
//
// Change any file under site/ and the hash changes. That changes this
// script's bytes, which is what makes the browser install the new worker; the
// new worker fills a cache under the new name, and activate drops the old
// one. Nothing to bump by hand.
//
// Served by anything other than that server - a plain static host - the
// placeholder stays as written. The worker still works; it just never
// retires its cache on its own.
const BUILD = '__BETTERCHAT_BUILD__';
const CACHE = `betterchat-${BUILD}`;

// The chat page is served for every unknown path (/somechannel, /otherchannel, ...) and
// reads its channel from location.pathname, so one copy under a fixed key
// answers a navigation to any channel.
const SHELL = '/';
const NETWORK_WAIT_MS = 5000;
const ASSETS = [SHELL, '/app.js', '/settings.js', '/defaults.json', '/kick.js', '/core.js', '/embed.js', '/config.js', '/favicon.ico'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // Past the HTTP cache: what goes in under this build's name has to be
      // the files this build is made of, not a copy the browser kept.
      .then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Try the network, so a deploy is picked up immediately, and fall back to the
// copy cached under `key` when the origin can't be reached, takes too long, or
// a proxy answers for it with a 5xx. The page and its scripts alike: a new
// page run by the old scripts breaks wherever the two changed together.
async function networkFirst(request, key) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(key);
  const fetched = fetch(request).then((res) => {
    // Any address opened in a tab is a navigation, /health and /app.js too;
    // only a page may take the page's place.
    const fits = key !== SHELL || (res.headers.get('content-type') || '').startsWith('text/html');
    if (res.ok && fits) cache.put(key, res.clone());
    return res;
  });
  if (!cached) return fetched;
  const late = new Promise((resolve) => setTimeout(resolve, NETWORK_WAIT_MS));
  const res = await Promise.race([fetched, late]).catch(() => null);
  return res && res.status < 500 ? res : cached;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Kick's API and its emote images are cross-origin and must never be
  // touched here. (The /realtime feed is a WebSocket, which a worker never
  // sees.)
  if (url.origin !== self.location.origin) return;
  // Heartbeats and the admin board are live data, never cached. The privacy
  // policy is skipped for a subtler reason: navigations are cached under the
  // fixed SHELL key, so letting it through here would overwrite the cached
  // chat page with the policy and serve that to an offline viewer.
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/admin') ||
    url.pathname === '/privacy' ||
    url.pathname === '/privacy.html'
  ) {
    return;
  }

  // Kept by path: the page asks for its scripts as /app.js?v=<build>.
  event.respondWith(networkFirst(request, request.mode === 'navigate' ? SHELL : url.pathname));
});
