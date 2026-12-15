/**
 * Installs the editor as an app (PWA) and keeps it working offline.
 *
 *   • Registers /sw.js, which keeps the editor's files on the device.
 *   • Hands the worker the files this page already loaded, so the first
 *     visit is enough to work offline afterwards.
 *   • Shows an "install" button when the browser offers installation.
 *
 * Every step is optional: without service worker support the editor works
 * exactly as before.
 */
const READY_KEY = 'mstudio:pwa-offline-ready';
const STATIC_PREFIXES = ['/js/', '/css/', '/vendor/', '/vendor-build/', '/icons/'];

let toastTimer;
let deferredPrompt = null;

function toast(message) {
  const element = document.getElementById('toast');
  if (!element) return;
  element.textContent = message;
  element.className = 'toast show ok';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (element.className = 'toast'), 4000);
}

function remember(key) {
  try {
    if (localStorage.getItem(key)) return false;
    localStorage.setItem(key, '1');
    return true;
  } catch {
    return false;
  }
}

/** Same-origin editor files this page has already loaded. */
export function loadedAssetUrls(entries = performance.getEntriesByType('resource'), origin = location.origin) {
  const urls = new Set();
  for (const entry of entries) {
    let url;
    try {
      url = new URL(entry.name);
    } catch {
      continue;
    }
    if (url.origin !== origin || url.pathname.endsWith('.map')) continue;
    if (url.pathname === '/logo.svg' || STATIC_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
      urls.add(`${url.pathname}${url.search}`);
    }
  }
  return [...urls];
}

export function isStandalone() {
  return window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
}

async function registerWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  const firstInstall = !navigator.serviceWorker.controller;
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
    const registration = await navigator.serviceWorker.ready;
    registration.active?.postMessage({ type: 'nemodara:cache-urls', urls: loadedAssetUrls() });
    document.documentElement.dataset.offlineReady = 'true';
    if (firstInstall && remember(READY_KEY)) toast('ادیتور برای کار بدون اینترنت آماده شد.');
  } catch {
    // Offline support is a bonus; the editor keeps working online.
  }
}

function setupInstallButton() {
  const button = document.getElementById('btn-install');
  if (!button) return;
  if (isStandalone()) {
    button.hidden = true;
    return;
  }
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
    button.hidden = false;
  });
  button.addEventListener('click', async () => {
    if (!deferredPrompt) return;
    const prompt = deferredPrompt;
    deferredPrompt = null;
    button.hidden = true;
    try {
      await prompt.prompt();
      await prompt.userChoice;
    } catch {
      // The browser declined to show its dialog; nothing else to do.
    }
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    button.hidden = true;
    toast('نمودارا نصب شد و از فهرست برنامه‌ها باز می‌شود.');
  });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  setupInstallButton();
  if (document.readyState === 'complete') {
    registerWorker();
  } else {
    window.addEventListener('load', () => registerWorker(), { once: true });
  }
}
