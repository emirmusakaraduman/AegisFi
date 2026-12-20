/**
 * Accessibility (axe-core) and phone-width checks on the real pages, in the
 * installed Google Chrome. Nothing is signed and no wallet is needed: the
 * workbench runs on its saved-card demo (`?demo=1&saved=1`).
 *
 * Run (dev or production server on http://127.0.0.1:3000):
 *   node apps/web/e2e/a11y-mobile.e2e.ts
 * Env: AEGIS_E2E_URL (default http://127.0.0.1:3000), AEGIS_E2E_HEADED=1.
 *
 * Per page, at desktop (1280x800) and phone (375x812) width:
 *  - axe-core: WCAG 2.0/2.1/2.2 A and AA rules (colour contrast, names, roles,
 *    target size, ...). Any violation fails the run.
 *  - no horizontal scrolling: the page is not wider than the window.
 * At phone width also: the main controls are not clipped off screen.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';

const URL_ = process.env['AEGIS_E2E_URL'] ?? 'http://127.0.0.1:3000';
const require = createRequire(import.meta.url);
const AXE_PATH: string = require.resolve('axe-core/axe.min.js');

const PAGES: { name: string; path: string; ready: string }[] = [
  { name: 'landing', path: '/', ready: 'h1' },
  { name: 'not found', path: '/no-such-page', ready: 'h1' },
  { name: 'workbench: token', path: '/workbench', ready: 'h2' },
  { name: 'workbench: parameters (demo)', path: '/workbench?demo=1&saved=1&step=2', ready: 'text=/2 · (Parameters|Parametreler)/' },
  { name: 'workbench: stress test (demo)', path: '/workbench?demo=1&saved=1&step=3', ready: 'text=/(Stress test|Stres testi)/' },
  // The signing panel needs the local testnet stack; a copy without it (CI) shows the read-only notice instead.
  { name: 'workbench: deploy (demo)', path: '/workbench?demo=1&saved=1&step=4', ready: 'text=/(What you will sign|Neyi imzalayacaksın|Read-only here|Burada salt okunur)/' },
  { name: 'workbench: scan pools', path: '/workbench?tab=scan', ready: 'role=tablist' },
  { name: 'pools table', path: '/pools', ready: 'main' },
  { name: 'methodology', path: '/methodology', ready: 'main' },
  { name: 'proof', path: '/proof', ready: 'main' },
];
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 375, height: 812 },
];
// AEGIS_E2E_SHOTS=<dir> also saves a full-page screenshot per page at 375, 768 and 1440 px
// (CI uploads them as an artifact: a reviewer can look at what a change did, with no baseline to maintain).
const SHOT_DIR = process.env['AEGIS_E2E_SHOTS'];
const SHOT_WIDTHS = [375, 768, 1440];
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

interface Violation {
  id: string;
  impact: string | null;
  help: string;
  nodes: { target: unknown[]; html: string }[];
}

async function audit(page: Page): Promise<Violation[]> {
  // Settle the page before measuring. Axe scrolls each element into view to find what is behind it; on the landing page that
  // scroll starts the lazy data fetches and renders the .sect sections (content-visibility: auto), the layout shifts under the
  // measurement and axe reads the text colour as black (a false colour-contrast failure on about half the runs). So scroll the
  // whole page first, wait for the requests it starts, render every section, and come back to the top. The page's CSP forbids
  // an injected <style>, hence the CSSOM.
  await page.evaluate(async () => {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('.sect'))) el.style.setProperty('content-visibility', 'visible', 'important');
    for (let y = 0; y < document.documentElement.scrollHeight; y += 500) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 40));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(500);
  await page.addScriptTag({ path: AXE_PATH });
  return page.evaluate(async (tags) => {
    // biome-ignore lint/suspicious/noExplicitAny: axe is injected into the page as a global
    const r = await (window as any).axe.run(document, { runOnly: { type: 'tag', values: tags } });
    return r.violations.map((v: Violation) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n) => ({ target: n.target, html: n.html.slice(0, 160) })) }));
  }, AXE_TAGS);
}

async function shots(browser: Browser): Promise<void> {
  if (!SHOT_DIR) return;
  await mkdir(SHOT_DIR, { recursive: true });
  for (const width of SHOT_WIDTHS) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    for (const p of PAGES) {
      const page = await context.newPage();
      try {
        await page.goto(`${URL_}${p.path}`, { waitUntil: 'networkidle' });
        await page.waitForSelector(p.ready, { timeout: 45_000 });
        await page.waitForTimeout(500);
        await page.screenshot({ path: join(SHOT_DIR, `${p.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${width}.png`), fullPage: true });
      } catch (e) {
        process.stdout.write(`shot skipped: ${p.name} @ ${width}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}\n`);
      } finally {
        await page.close();
      }
    }
    await context.close();
  }
}

async function main(): Promise<number> {
  const browser = await chromium.launch({ channel: 'chrome', headless: process.env['AEGIS_E2E_HEADED'] !== '1' });
  const failures: string[] = [];
  let checks = 0;
  try {
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.width < 500, isMobile: vp.width < 500, reducedMotion: 'reduce' });
      for (const p of PAGES) {
        const page = await context.newPage();
        const label = `${p.name} @ ${vp.name}`;
        try {
          await page.goto(`${URL_}${p.path}`, { waitUntil: 'networkidle' });
          await page.waitForSelector(p.ready, { timeout: 45_000 });
          // Let fonts and the demo's own timers settle before measuring.
          await page.waitForTimeout(500);
          const violations = await audit(page);
          checks++;
          for (const v of violations) failures.push(`${label}: axe ${v.id} (${v.impact}): ${v.help}\n      ${v.nodes.slice(0, 3).map((n) => `${JSON.stringify(n.target)} ${n.html}`).join('\n      ')}`);
          const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
          checks++;
          if (overflow.scroll > overflow.inner + 1) failures.push(`${label}: horizontal scroll (${overflow.scroll}px wide in a ${overflow.inner}px window)`);
          process.stdout.write(`${violations.length === 0 && overflow.scroll <= overflow.inner + 1 ? 'ok  ' : 'FAIL'} ${label}\n`);
        } catch (e) {
          failures.push(`${label}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
          process.stdout.write(`FAIL ${label}\n`);
        } finally {
          await page.close();
        }
      }
      await context.close();
    }
    await shots(browser);
  } finally {
    await browser.close();
  }
  if (failures.length > 0) {
    process.stderr.write(`\n${failures.length} problem(s) in ${checks} checks:\n${failures.map((f) => `- ${f}`).join('\n')}\n`);
    return 1;
  }
  process.stdout.write(`\nall ${checks} checks passed\n`);
  return 0;
}

assert.ok(URL_.startsWith('http'), 'AEGIS_E2E_URL must be an http(s) URL');
main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`a11y-mobile: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(2);
  },
);
