// Headless Chromium helper. Prefers Playwright's headless shell, falls back to /usr/bin/chromium.
import { chromium } from 'playwright-core';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function findChromium() {
  if (process.env.VIZ_CHROMIUM) return process.env.VIZ_CHROMIUM;
  const base = join(homedir(), '.cache/ms-playwright');
  if (existsSync(base)) {
    for (const d of readdirSync(base).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse()) {
      // x86-64 and ARM builds lay the shell out differently
      for (const rel of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell', 'chrome-linux/chrome-headless-shell']) {
        const p = join(base, d, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  return '/usr/bin/chromium';
}

export async function withPage(fn, { scale = 2 } = {}) {
  const browser = await chromium.launch({ executablePath: findChromium(), args: ['--allow-file-access-from-files', '--disable-gpu', '--font-render-hinting=none'] });
  try {
    const page = await browser.newPage({ deviceScaleFactor: scale, viewport: { width: 1200, height: 800 } });
    page.on('pageerror', (e) => console.error('page error:', e.message));
    return await fn(page);
  } finally {
    await browser.close();
  }
}
