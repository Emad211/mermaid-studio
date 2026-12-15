/**
 * Installable, offline-capable editor (PWA).
 *
 * The service worker template lives in public/sw.js. This module fills in its
 * release version and the list of files it keeps offline, so the worker knows
 * exactly which editor shell, scripts, styles, fonts and Mermaid chunks to
 * fetch when it installs. The version is a fingerprint of those files, so any
 * change to them (a release, a dependency update, or a local edit) makes the
 * browser pick up a new worker and drop the old cache.
 *
 * Set PWA_ENABLED=false to switch it off: the editor stops registering the
 * worker and /sw.js serves a worker that deletes its caches and unregisters
 * itself, so browsers that installed it earlier are cleaned up.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const SERVICE_WORKER_PATH = '/sw.js';
export const PWA_SCRIPT_PATTERN = /[ \t]*<script\b[^>]*\bsrc="\/js\/pwa\.js[^"]*"[^>]*><\/script>\n?/g;

const STATIC_PREFIXES = ['/js/', '/css/', '/vendor/', '/vendor-build/', '/icons/'];
const ALWAYS = [
  '/editor',
  // Samples and options for the editor's pickers; fetched before the worker
  // controls the first visit, so it has to be cached at install time.
  '/api/meta',
  '/manifest.webmanifest',
  '/logo.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/icons/apple-touch-icon.png',
];
const MERMAID_CHUNKS = 'chunks/mermaid.esm.min';
// Keep in step with ICON_PACKS in public/js/mermaid-runtime.js.
export const ICON_PACKS = ['logos', 'mdi', 'fa6-solid', 'fa6-brands'];
const MAX_CSS_DEPTH = 4;

const CLEANUP_WORKER = `// Offline support is switched off on this server (PWA_ENABLED=false).
// This worker removes the editor's offline cache and unregisters itself.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith('nemodara-')).map((name) => caches.delete(name)));
    await self.registration.unregister();
  })());
});
`;

function envEnabled(environment) {
  const value = environment.PWA_ENABLED;
  if (value === undefined || value === '') return true;
  return !['0', 'false', 'no', 'off'].includes(String(value).toLowerCase());
}

function isStaticUrl(pathname) {
  if (pathname.endsWith('.map')) return false;
  return STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix)) || pathname === '/logo.svg';
}

/** Same-origin, root-relative asset paths referenced by an HTML document. */
export function editorAssetUrls(html) {
  const urls = new Set();
  for (const match of html.matchAll(/\b(?:src|href)="(\/[^"/][^"]*)"/g)) urls.add(match[1]);
  const importMap = html.match(/<script type="importmap">([\s\S]*?)<\/script>/);
  if (importMap) {
    try {
      const imports = JSON.parse(importMap[1]).imports || {};
      for (const target of Object.values(imports)) urls.add(String(target));
    } catch {
      // A broken import map is caught by the browser tests; skip it here.
    }
  }
  return [...urls].filter((url) => isStaticUrl(new URL(url, 'http://local').pathname));
}

export function createPwa({ publicDir, nodeModules, build, mermaidVersion, editorHtmlPath, environment = process.env }) {
  const enabled = envEnabled(environment);
  const mounts = [
    ['/vendor/mermaid/', path.join(nodeModules, 'mermaid', 'dist')],
    ['/vendor/codemirror/', path.join(nodeModules, 'codemirror')],
    ['/vendor/katex/', path.join(nodeModules, 'katex', 'dist')],
    ['/vendor/pako/', path.join(nodeModules, 'pako', 'dist')],
    ['/vendor/iconify/', path.join(nodeModules, '@iconify-json')],
    ['/vendor/fontsource/vazirmatn/', path.join(nodeModules, '@fontsource-variable', 'vazirmatn')],
    ['/vendor/fontsource/jetbrains-mono/', path.join(nodeModules, '@fontsource-variable', 'jetbrains-mono')],
    ['/', publicDir],
  ];

  const fill = (text) => text.split('%V%').join(build).split('%MERMAID_V%').join(mermaidVersion);

  /** Maps a served URL to the file behind it, or '' when there is none. */
  function fileFor(url) {
    const pathname = decodeURIComponent(new URL(url, 'http://local').pathname);
    for (const [prefix, directory] of mounts) {
      if (!pathname.startsWith(prefix)) continue;
      const file = path.resolve(directory, `.${pathname.slice(prefix.length - 1)}`);
      if (!file.startsWith(directory + path.sep)) return '';
      try {
        return fs.statSync(file).isFile() ? file : '';
      } catch {
        return '';
      }
    }
    return '';
  }

  /** Fonts and stylesheets that a cached stylesheet pulls in. */
  function cssDependencies(cssUrl, depth, seen) {
    if (depth > MAX_CSS_DEPTH || seen.has(cssUrl)) return [];
    seen.add(cssUrl);
    const file = fileFor(cssUrl);
    if (!file) return [];
    const base = new URL(cssUrl, 'http://local');
    const found = [];
    const css = fs.readFileSync(file, 'utf8');
    for (const match of css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) {
      const raw = match[1].trim();
      if (/^(data:|https?:|\/\/|#)/i.test(raw)) continue;
      const resolved = new URL(raw, base);
      const url = `${resolved.pathname}${resolved.search}`;
      if (!isStaticUrl(resolved.pathname) || !fileFor(url)) continue;
      // Only the Persian UI and code fonts are needed offline; KaTeX and other
      // optional fonts are cached the first time a diagram uses them.
      if (/\.(woff2?|ttf|otf)$/i.test(resolved.pathname) && !resolved.pathname.startsWith('/vendor/fontsource/')) continue;
      if (/\.woff$/i.test(resolved.pathname)) continue;
      found.push(url);
      if (resolved.pathname.endsWith('.css')) found.push(...cssDependencies(url, depth + 1, seen));
    }
    return found;
  }

  function precacheUrls() {
    const html = fill(fs.readFileSync(editorHtmlPath, 'utf8'));
    const urls = new Set(ALWAYS);
    for (const url of editorAssetUrls(html)) urls.add(url);
    const seen = new Set();
    for (const url of [...urls]) {
      if (new URL(url, 'http://local').pathname.endsWith('.css')) {
        for (const dependency of cssDependencies(url, 0, seen)) urls.add(dependency);
      }
    }
    const chunkDirectory = path.join(nodeModules, 'mermaid', 'dist', MERMAID_CHUNKS);
    try {
      for (const name of fs.readdirSync(chunkDirectory).sort()) {
        if (name.endsWith('.mjs')) urls.add(`/vendor/mermaid/${MERMAID_CHUNKS}/${name}`);
      }
    } catch {
      // Without Mermaid's chunks the editor cannot render anyway.
    }
    // Icon packs load lazily when a diagram first uses an icon, which may be
    // offline, so every pack the editor registers is cached at install time.
    for (const name of ICON_PACKS) urls.add(`/vendor/iconify/${name}/icons.json`);
    return [...urls].filter((url) => url === '/editor' || url === '/api/meta' || fileFor(url));
  }

  function serviceWorkerSource() {
    if (!enabled) return CLEANUP_WORKER;
    const template = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
    const urls = precacheUrls();
    const hash = crypto.createHash('sha256');
    hash.update(template).update(build).update(mermaidVersion).update(fs.readFileSync(editorHtmlPath));
    for (const url of urls) {
      hash.update(url);
      const file = fileFor(url);
      if (!file) continue;
      const stats = fs.statSync(file);
      hash.update(`:${stats.size}:${stats.mtimeMs}`);
    }
    const version = `${build}-${hash.digest('hex').slice(0, 12)}`.replace(/[^A-Za-z0-9._-]/g, '');
    return template
      .replace("'%PWA_VERSION%'", JSON.stringify(version))
      .replace('/*%PWA_PRECACHE%*/ []', JSON.stringify(urls));
  }

  /** The editor page without its worker registration when PWA is switched off. */
  function editorSource(html) {
    return enabled ? html : html.replace(PWA_SCRIPT_PATTERN, '');
  }

  return { enabled, precacheUrls, serviceWorkerSource, editorSource };
}
