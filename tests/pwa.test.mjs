import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { startServer } from '../src/server/app.js';
import { createPwa, editorAssetUrls } from '../src/server/pwa.js';
import { loadedAssetUrls } from '../public/js/pwa.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const quiet = { error() {}, warn() {}, info() {}, log() {} };

function pngSize(buffer) {
  assert.equal(buffer.subarray(1, 4).toString('latin1'), 'PNG', 'icon must be a PNG');
  return `${buffer.readUInt32BE(16)}x${buffer.readUInt32BE(20)}`;
}

function precacheList(source) {
  const match = source.match(/const PRECACHE = (\[[^\n]*\]);/);
  assert.ok(match, 'service worker must carry a precache list');
  return JSON.parse(match[1]);
}

async function closeNow(server) {
  server.server.closeAllConnections?.();
  await server.close();
}

test('manifest makes the editor installable with real PNG icons', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.start_url, '/editor');
  assert.equal(manifest.id, '/editor');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.lang, 'fa');
  assert.equal(manifest.dir, 'rtl');
  assert.ok(manifest.short_name && manifest.name);

  const pngs = manifest.icons.filter((icon) => icon.type === 'image/png');
  for (const icon of pngs) {
    const bytes = await fs.readFile(path.join(PUBLIC_DIR, icon.src));
    assert.equal(pngSize(bytes), icon.sizes, `${icon.src} must really be ${icon.sizes}`);
  }
  const any = pngs.filter((icon) => icon.purpose.split(' ').includes('any')).map((icon) => icon.sizes);
  assert.ok(any.includes('192x192') && any.includes('512x512'), 'needs 192 and 512 icons for install');
  assert.ok(pngs.some((icon) => icon.purpose.includes('maskable') && icon.sizes === '512x512'), 'needs a maskable icon');
  assert.equal(pngSize(await fs.readFile(path.join(PUBLIC_DIR, 'icons', 'apple-touch-icon.png'))), '180x180');
});

test('editor page registers the worker and offers a hidden install button', async () => {
  const html = await fs.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/icons\/apple-touch-icon\.png"/);
  assert.match(html, /<script type="module" src="\/js\/pwa\.js\?v=%V%"><\/script>/);
  assert.match(html, /<button id="btn-install"[^>]*\bhidden\b[^>]*>نصب برنامه<\/button>/);
});

test('/sw.js is served fresh with a precache list that the server can fully answer', async (t) => {
  const server = await startServer({ port: 0, environment: {}, logger: quiet });
  t.after(() => closeNow(server));

  const response = await fetch(`${server.url}/sw.js`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /javascript/);
  assert.match(response.headers.get('cache-control'), /no-cache/);
  assert.equal(response.headers.get('service-worker-allowed'), '/');
  const source = await response.text();
  assert.doesNotMatch(source, /%PWA_VERSION%|%PWA_PRECACHE%/);
  assert.match(source, /const VERSION = "1\.\d+\.\d+-[0-9a-f]{12}";/);

  const urls = precacheList(source);
  for (const required of [
    '/editor',
    '/api/meta',
    '/vendor/iconify/logos/icons.json',
    '/vendor/iconify/mdi/icons.json',
    '/vendor/iconify/fa6-solid/icons.json',
    '/vendor/iconify/fa6-brands/icons.json',
    '/manifest.webmanifest',
    '/icons/icon-512.png',
    '/js/app.js?v=',
    '/js/pwa.js?v=',
    '/js/exporter.js?v=',
    '/vendor/mermaid/mermaid.esm.min.mjs?v=',
    '/vendor-build/layout-elk.mjs?v=',
    '/vendor/codemirror/lib/codemirror.js',
    '/vendor/fontsource/vazirmatn/files/',
  ]) {
    assert.ok(urls.some((url) => url.startsWith(required)), `precache should include ${required}`);
  }
  assert.ok(urls.filter((url) => url.includes('/chunks/mermaid.esm.min/')).length > 20, 'all Mermaid diagram chunks are kept offline');
  assert.equal(new Set(urls).size, urls.length, 'no duplicates');
  for (const url of urls) {
    if (url !== '/api/meta') assert.doesNotMatch(url, /^\/(api|admin|ads|headless)\b/, `${url} must never be cached`);
    assert.doesNotMatch(url, /\.map(\?|$)/);
    assert.doesNotMatch(url, /%V%|%MERMAID_V%/);
  }
  // cache.addAll fails as a whole if one file is missing, so every entry must load.
  const failures = [];
  for (const url of urls) {
    const asset = await fetch(server.url + url);
    if (asset.status !== 200) failures.push(`${url} → ${asset.status}`);
    await asset.arrayBuffer();
  }
  assert.deepEqual(failures, []);

  const second = await (await fetch(`${server.url}/sw.js`)).text();
  assert.equal(second, source, 'the worker is byte-identical while nothing changes');
});

test('worker version changes with the release and the editor files', () => {
  const options = {
    publicDir: PUBLIC_DIR,
    nodeModules: path.join(ROOT, 'node_modules'),
    mermaidVersion: '11.0.0',
    editorHtmlPath: path.join(PUBLIC_DIR, 'index.html'),
    environment: {},
  };
  const versionOf = (source) => source.match(/const VERSION = "([^"]+)";/)[1];
  const a = versionOf(createPwa({ ...options, build: '1.0.0' }).serviceWorkerSource());
  const b = versionOf(createPwa({ ...options, build: '1.0.1' }).serviceWorkerSource());
  assert.notEqual(a, b);
  assert.ok(a.startsWith('1.0.0-'));
  assert.ok(b.startsWith('1.0.1-'));
});

test('PWA_ENABLED=false removes registration and ships a self-removing worker', async (t) => {
  const server = await startServer({ port: 0, environment: { PWA_ENABLED: 'false' }, logger: quiet });
  t.after(() => closeNow(server));

  const editor = await (await fetch(`${server.url}/editor`)).text();
  assert.doesNotMatch(editor, /\/js\/pwa\.js/);
  assert.match(editor, /rel="manifest"/);

  const source = await (await fetch(`${server.url}/sw.js`)).text();
  assert.match(source, /registration\.unregister\(\)/);
  assert.match(source, /caches\.delete/);
  assert.doesNotMatch(source, /addEventListener\('fetch'/);
  assert.doesNotMatch(source, /PRECACHE/);
});

test('asset helpers only pick same-origin editor files', () => {
  const html = `
    <link rel="stylesheet" href="/css/a.css?v=1" />
    <link rel="icon" href="/logo.svg" />
    <a href="/privacy#ads">x</a><a href="/">home</a>
    <script src="//cdn.example.com/x.js"></script>
    <script src="https://cdn.example.com/y.js"></script>
    <script src="/js/b.js?v=1"></script>
    <script type="importmap">{"imports":{"/js/c.js":"/js/c.js?v=1"}}</script>`;
  assert.deepEqual(editorAssetUrls(html).sort(), ['/css/a.css?v=1', '/js/b.js?v=1', '/js/c.js?v=1', '/logo.svg']);

  const origin = 'https://nemodara.ir';
  const entries = [
    `${origin}/js/app.js?v=1`,
    `${origin}/vendor/mermaid/chunks/mermaid.esm.min/x.mjs`,
    `${origin}/vendor/mermaid/x.mjs.map`,
    `${origin}/api/meta`,
    `${origin}/api/analytics/event`,
    `${origin}/editor`,
    'https://ads.example.com/js/ad.js',
    'not a url',
  ].map((name) => ({ name }));
  assert.deepEqual(loadedAssetUrls(entries, origin), ['/js/app.js?v=1', '/vendor/mermaid/chunks/mermaid.esm.min/x.mjs']);
});

test('installed editor opens and renders diagrams with the server gone', { timeout: 120_000 }, async (t) => {
  let server = await startServer({ port: 0, host: '127.0.0.1', environment: {}, logger: quiet });
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) await closeNow(server);
  });

  browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });

  await page.goto(`${server.url}/editor`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.documentElement.dataset.offlineReady === 'true', { timeout: 60_000 });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), { timeout: 30_000 });
  assert.equal(await page.$eval('#toast', (element) => element.textContent), 'ادیتور برای کار بدون اینترنت آماده شد.');

  // The install button appears when the browser offers installation (headless
  // Chrome may already have offered it for real) and asks the browser on click.
  const install = await page.evaluate(async () => {
    const button = document.getElementById('btn-install');
    const event = new Event('beforeinstallprompt', { cancelable: true });
    let prompted = 0;
    event.prompt = async () => { prompted += 1; };
    event.userChoice = Promise.resolve({ outcome: 'accepted' });
    window.dispatchEvent(event);
    const shown = !button.hidden && getComputedStyle(button).display !== 'none';
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { prevented: event.defaultPrevented, shown, prompted, hiddenAfter: button.hidden };
  });
  assert.deepEqual(install, { prevented: true, shown: true, prompted: 1, hiddenAfter: true });

  // Take the server away completely, then reopen the editor.
  await closeNow(server);
  server = null;
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.CodeMirror', { timeout: 30_000 });
  await page.waitForFunction(() => Boolean(document.querySelector('#stage')?.shadowRoot?.querySelector('svg')), { timeout: 30_000 });
  assert.match(await page.$eval('#type-chip', (element) => element.textContent), /فلوچارت/);
  // Samples come from /api/meta, cached when the worker installed on the first visit.
  await page.waitForFunction(() => document.querySelectorAll('#examples-select option').length > 3, { timeout: 30_000 });

  // A diagram type that was never opened online still renders: its chunk was precached.
  await page.evaluate(() => {
    document.querySelector('.CodeMirror').CodeMirror.setValue('pie title سهم\n  "الف" : 60\n  "ب" : 40');
  });
  await page.waitForFunction(() => {
    const svg = document.querySelector('#stage')?.shadowRoot?.querySelector('svg');
    return Boolean(svg && svg.textContent.includes('سهم'));
  }, { timeout: 30_000 });

  // Icon packs load lazily on first use, so an icon diagram never rendered
  // online still finds its pack offline.
  const iconWarnings = [];
  page.on('console', (message) => {
    if (/icon pack/i.test(message.text())) iconWarnings.push(message.text());
  });
  assert.equal(await page.evaluate(async () => (await fetch('/vendor/iconify/logos/icons.json')).ok), true);
  await page.evaluate(() => {
    document.querySelector('.CodeMirror').CodeMirror.setValue(
      'architecture-beta\n  group cloud(logos:aws)[Cloud]\n  service api(logos:aws-lambda)[API] in cloud'
    );
  });
  await page.waitForFunction(() => {
    const svg = document.querySelector('#stage')?.shadowRoot?.querySelector('svg');
    return Boolean(svg && svg.textContent.includes('API'));
  }, { timeout: 30_000 });
  assert.deepEqual(iconWarnings, []);

  const offline = await page.evaluate(async () => {
    const { serverRender, OFFLINE_EXPORT_MESSAGE, serializeSvg } = await import('/js/exporter.js');
    const svg = serializeSvg(document.querySelector('#stage').shadowRoot.querySelector('svg'));
    let message = '';
    try {
      await serverRender({ code: 'flowchart TD; A-->B', format: 'pdf' });
    } catch (error) {
      message = error.message;
    }
    return { pdfMessage: message, expected: OFFLINE_EXPORT_MESSAGE, svgExport: svg.includes('<svg') };
  });
  assert.equal(offline.pdfMessage, offline.expected);
  assert.equal(offline.svgExport, true);
  assert.equal(await page.evaluate(() => document.fonts.check('16px "Vazirmatn Variable"')), true);
  assert.deepEqual(pageErrors, []);
});
