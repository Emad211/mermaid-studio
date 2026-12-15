/**
 * Nemodara service worker: lets the editor be installed as an app and keep
 * working offline (live preview, SVG / PNG / JPG / WebP export, open and save).
 * PDF export and anything under /api still need the server.
 *
 * The app serves this file at /sw.js and fills in the two placeholders below
 * with the release version and the list of editor files to keep offline
 * (see src/server/pwa.js). Served as a plain file it still parses, with an
 * empty precache list.
 *
 * Strategies:
 *   • Page loads: network first; the last good /editor page is kept as the
 *     offline fallback for every public page.
 *   • Editor files (/js, /css, /vendor, /vendor-build, /icons, logo,
 *     manifest): cache first. Their URLs carry the release version, so a new
 *     release fetches new copies and the old cache is deleted on activate.
 *   • /api/meta: precached, then network first with a cached copy, so the
 *     sample picker is filled offline even after a single online visit.
 *   • Everything else (other /api routes, /admin, /ads, other origins,
 *     non-GET requests) is left to the browser untouched.
 */
const VERSION = '%PWA_VERSION%';
const PRECACHE = /*%PWA_PRECACHE%*/ [];
const CACHE_PREFIX = 'nemodara-';
const CACHE = `${CACHE_PREFIX}${VERSION}`;
const EDITOR_URL = '/editor';
const STATIC_PREFIXES = ['/vendor/', '/vendor-build/', '/js/', '/css/', '/icons/'];
const STATIC_FILES = new Set(['/logo.svg', '/manifest.webmanifest']);
const NETWORK_FIRST = new Set(['/api/meta']);
const PRIVATE_PREFIXES = ['/api/', '/admin', '/ads/', '/headless'];
const MAX_WARM_URLS = 400;
const MATCH = { ignoreVary: true };

function sameOrigin(url) {
  return url.origin === self.location.origin;
}

function isStaticAsset(url) {
  if (!sameOrigin(url) || url.pathname.endsWith('.map')) return false;
  return STATIC_FILES.has(url.pathname) || STATIC_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
}

function isPrivatePage(url) {
  return PRIVATE_PREFIXES.some((prefix) => url.pathname === prefix.replace(/\/$/, '') || url.pathname.startsWith(prefix));
}

function storable(response) {
  return Boolean(response && response.ok && response.status === 200 && response.type === 'basic' && !response.redirected);
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request, MATCH);
  if (cached) return cached;
  const response = await fetch(request);
  if (storable(response)) await cache.put(request, response.clone());
  return response;
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (storable(response)) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(request, MATCH);
    if (cached) return cached;
    throw error;
  }
}

async function page(request) {
  const cache = await caches.open(CACHE);
  const url = new URL(request.url);
  try {
    const response = await fetch(request);
    if (url.pathname === EDITOR_URL && storable(response)) await cache.put(EDITOR_URL, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(EDITOR_URL, MATCH);
    if (cached) return cached;
    throw error;
  }
}

async function warm(urls) {
  const cache = await caches.open(CACHE);
  for (const value of urls.slice(0, MAX_WARM_URLS)) {
    let url;
    try {
      url = new URL(String(value), self.location.origin);
    } catch {
      continue;
    }
    if (!isStaticAsset(url) || await cache.match(url.href, MATCH)) continue;
    try {
      const response = await fetch(url.href, { credentials: 'same-origin' });
      if (storable(response)) await cache.put(url.href, response);
    } catch {
      // Offline or the file is gone; the next visit tries again.
    }
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload', credentials: 'same-origin' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'nemodara:cache-urls' || !Array.isArray(data.urls)) return;
  event.waitUntil(warm(data.urls));
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (!sameOrigin(url)) return;
  if (request.mode === 'navigate') {
    if (!isPrivatePage(url)) event.respondWith(page(request));
    return;
  }
  if (NETWORK_FIRST.has(url.pathname)) {
    event.respondWith(networkFirst(request));
    return;
  }
  if (isStaticAsset(url)) event.respondWith(cacheFirst(request));
});
