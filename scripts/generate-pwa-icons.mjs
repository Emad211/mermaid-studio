#!/usr/bin/env node
/**
 * Renders the PNG icons that the web app manifest and iOS need from
 * public/logo.svg. Run it again whenever the logo changes:
 *
 *   node scripts/generate-pwa-icons.mjs
 *
 * "any" icons keep the logo's own rounded tile on a transparent canvas.
 * "maskable" and Apple touch icons fill the whole canvas with the tile colour
 * and keep the mark inside the 80% safe zone, because launchers crop them.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGO = path.join(ROOT, 'public', 'logo.svg');
const OUT = path.join(ROOT, 'public', 'icons');
const TILE = '#111411';

const ICONS = [
  { file: 'icon-192.png', size: 192, fullBleed: false },
  { file: 'icon-512.png', size: 512, fullBleed: false },
  { file: 'maskable-512.png', size: 512, fullBleed: true },
  { file: 'apple-touch-icon.png', size: 180, fullBleed: true },
];

function pageFor(svg, { size, fullBleed }) {
  const mark = fullBleed ? Math.round(size * 0.72) : size;
  const background = fullBleed ? TILE : 'transparent';
  return `<!doctype html><html><head><style>
    html,body{margin:0;width:${size}px;height:${size}px;background:${background};overflow:hidden}
    body{display:grid;place-items:center}
    svg{width:${mark}px;height:${mark}px;display:block}
  </style></head><body>${svg}</body></html>`;
}

const svg = await fs.readFile(LOGO, 'utf8');
await fs.mkdir(OUT, { recursive: true });
const browser = await puppeteer.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
});
try {
  const page = await browser.newPage();
  for (const icon of ICONS) {
    await page.setViewport({ width: icon.size, height: icon.size, deviceScaleFactor: 1 });
    await page.setContent(pageFor(svg, icon), { waitUntil: 'load' });
    await page.screenshot({
      path: path.join(OUT, icon.file),
      type: 'png',
      omitBackground: !icon.fullBleed,
      clip: { x: 0, y: 0, width: icon.size, height: icon.size },
    });
    console.log(`  ✔ public/icons/${icon.file} (${icon.size}×${icon.size})`);
  }
} finally {
  await browser.close();
}
