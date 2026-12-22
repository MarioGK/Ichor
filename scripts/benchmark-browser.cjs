#!/usr/bin/env node
// Start a seeded server with: dotnet noe.dll up --demo --foreground --no-pid-file
// Run with: PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chromium node scripts/benchmark-browser.cjs
// Arguments: loopback URL, Playwright package directory, measured iterations.
const path = require('node:path');
const [baseUrl = 'http://127.0.0.1:18400',
  playwright = 'artifacts/bin/Noe.E2E/release/.playwright/package',
  rawIterations = '20'] = process.argv.slice(2);
const iterations = Number(rawIterations);
if (!Number.isSafeInteger(iterations) || iterations < 1) {
  throw new Error('Iterations must be a positive integer');
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(baseUrl).hostname)) {
  throw new Error('Use a loopback Noe demo server');
}
const { chromium } = require(path.resolve(playwright));
const samples = {};
const warmup = 5;

async function measure(page, name, { trigger, ready, pathname, key }) {
  await page.locator(trigger).waitFor({ state: 'visible' });
  await page.evaluate(({ trigger, ready, pathname, key }) => {
    const type = key ? 'keydown' : 'click';
    window.noeBenchmark = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        document.removeEventListener(type, start, true);
        reject(new Error('Timed out waiting for rendered ' + ready));
      }, 5000);
      function start(event) {
        if (!event.isTrusted || !event.target.closest(trigger) || (key && event.key !== key)) return;
        document.removeEventListener(type, start, true);
        const began = event.timeStamp;
        function check() {
          const rendered = document.querySelector(ready);
          if ((!pathname || location.pathname === pathname) &&
              rendered?.getClientRects().length && getComputedStyle(rendered).visibility === 'visible') {
            clearTimeout(timeout);
            resolve(performance.now() - began);
          } else {
            requestAnimationFrame(check);
          }
        }
        requestAnimationFrame(check);
      }
      document.addEventListener(type, start, true);
    });
    window.noeBenchmark.catch(() => {});
  }, { trigger, ready, pathname, key });
  if (key) {
    await page.locator(trigger).press(key);
  } else {
    await page.locator(trigger).click();
  }
  (samples[name] ??= []).push(await page.evaluate(() => window.noeBenchmark));
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5000);
    await Promise.all([
      page.waitForEvent('websocket', socket => new URL(socket.url()).pathname === '/_blazor'),
      page.goto(baseUrl)
    ]);
    // A websocket can open before the first interactive render installs navigation.
    await page.locator('body[data-noe-interactive]').waitFor();
    const project = 'a.noe-rail-row[href="/p/noe"]';
    const composer = 'textarea[aria-label="Message the Project Bot"]';
    // The original picker was a menu. The new one is a dialog with search and radio groups.
    const modelPicker = ':is([role="menu"],[role="dialog"])[aria-label="Model and reasoning effort"]';
    const home = 'a.noe-rail-row[href="/"]';
    const inbox = '.noe-needscard[data-kind="decision"]';
    for (let iteration = 0; iteration < warmup + iterations; iteration++) {
      await measure(page, 'Open Noe project', { trigger: project, ready: composer, pathname: '/p/noe' });
      // The prerendered textarea may be replaced during initial hydration.
      await page.locator(composer + '[data-composer-ready]').waitFor();
      await measure(page, 'Open model picker', {
        trigger: '.noe-vcomposer__modelbtn', ready: modelPicker
      });
      await page.getByRole('button', { name: 'Close model picker' }).click();
      await page.locator(modelPicker).waitFor({ state: 'hidden' });
      await measure(page, 'Composer input enables Send', {
        trigger: composer, key: 'a', ready: 'button[data-action="send"]:enabled'
      });
      await page.locator(composer).fill('');
      await page.locator('button[data-action="send"]:disabled').waitFor();
      await measure(page, 'Return to Inbox', { trigger: home, ready: inbox, pathname: '/' });
      await measure(page, 'Open Settings', {
        trigger: 'a.noe-rail-settings[href="/settings"]',
        ready: '.noe-settings__content h2', pathname: '/settings'
      });
      await measure(page, 'Open Analytics', {
        trigger: 'a[href="/settings/analytics"]', ready: '.noe-cost', pathname: '/settings/analytics'
      });
      const close = page.locator('a.noe-settings__close[href="/"]');
      await (await close.isVisible() ? close : page.locator(home)).click();
      await page.waitForURL(new URL('/', baseUrl).href);
      await page.locator(inbox).first().waitFor();
    }
    console.log(JSON.stringify({
      browser: browser.version(), warmupIterations: warmup, iterations,
      results: Object.entries(samples).map(([interaction, all]) => {
        const ms = all.slice(warmup);
        const sorted = [...ms].sort((a, b) => a - b);
        const p50 = (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
        const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
        return { interaction, p50, p95, ms };
      })
    }, null, 2));
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
