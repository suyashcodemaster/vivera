import { chromium } from 'playwright';

// Opt-in, read-only, cold phone profile of the public production homepage.
// No login, booking, API writes or navigation to third-party checkout.
const browser = await chromium.launch();
try {
  for (let run = 1; run <= 3; run++) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 400,
      downloadThroughput: 50000,
      uploadThroughput: 25000,
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.addInitScript(() => {
      const stats = (window.profileStats = { cls: 0, lcp: 0 });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) if (!entry.hadRecentInput) stats.cls += entry.value;
      }).observe({ type: 'layout-shift', buffered: true });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) stats.lcp = entry.startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
      function measure() {
        const link = document.querySelector('.poster-actions a[href="/seats"]');
        if (
          link &&
          document.querySelector('h1')?.getBoundingClientRect().width &&
          link.getBoundingClientRect().height >= 44
        ) {
          const box = link.getBoundingClientRect();
          if (
            link.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
          ) {
            stats.action = performance.now();
            return;
          }
        }
        requestAnimationFrame(measure);
      }
      requestAnimationFrame(measure);
    });
    await page.goto('https://vivera.pages.dev/', { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => window.profileStats.action > 0);
    await page.waitForTimeout(600);
    const link = page.locator('.poster-actions .btn-primary');
    const box = await link.boundingBox();
    await link.evaluate((el) => {
      const stats = window.profileStats;
      const initial = getComputedStyle(el).transform;
      el.addEventListener(
        'pointerdown',
        () => {
          const start = performance.now();
          function frame() {
            if (getComputedStyle(el).transform !== initial)
              stats.feedback = performance.now() - start;
            else if (performance.now() - start < 600) requestAnimationFrame(frame);
          }
          requestAnimationFrame(frame);
        },
        { once: true },
      );
      el.addEventListener('click', (event) => event.preventDefault(), { once: true });
    });
    // A mouse on a mobile viewport does not exercise deferred touch activation.
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
    });
    await page.waitForTimeout(400);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const stats = await page.evaluate(() => {
      const img = document.querySelector('.vocalist');
      return {
        ...window.profileStats,
        ttfb: performance.getEntriesByType('navigation')[0].responseStart,
        requestStart: performance.getEntriesByType('navigation')[0].requestStart,
        connectEnd: performance.getEntriesByType('navigation')[0].connectEnd,
        paint: performance.getEntriesByName('first-contentful-paint')[0]?.startTime,
        art: performance.getEntriesByName(img.currentSrc)[0]?.responseEnd,
      };
    });
    const usable = Math.max(stats.paint, stats.action);
    const pass = usable <= 3000 && usable < stats.art && stats.feedback <= 100;
    console.log({ run, ...stats, usable, pass });
    if (!pass) process.exitCode = 1;
    await context.close();
  }
} finally {
  await browser.close();
}
