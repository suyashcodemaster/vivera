import { expect, test } from '@playwright/test';

test.beforeEach(async ({ request }) => {
  await request.post('/__local/reset');
});

test('show guide, gate directions and calendar work without tracking visitors', async ({
  page,
  request,
}) => {
  await page.goto('/');
  await page.getByRole('link', { name: /First chord/i }).click();
  await expect(page.locator('#opening')).toContainText('Opening set');
  const calendar = await request.get('/vivera.ics');
  expect(calendar.ok()).toBe(true);
  const source = await calendar.text();
  expect(source).toContain('DTSTART:20270220T120000Z');
  expect(source).toContain('DTEND:20270220T150000Z');
  await page.getByRole('link', { name: 'Find your gate' }).click();
  await page.getByRole('link', { name: 'Row F', exact: true }).click();
  await expect(page.locator('article:target')).toContainText('GATE 2');
  await page.goto('/help#payment');
  await expect(page.locator('#payment')).toHaveJSProperty('open', true);
});

test('phone seat choice survives sign-in and sharing, with no automatic reservation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const holds: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/holds')) holds.push(r.method());
  });
  await page.goto('/seats');
  await page.getByRole('button', { name: /Row B,/ }).click();
  const button = page.getByRole('button', { name: 'B07, available, Gate 1' });
  await button.click();
  await expect(page).toHaveURL(/seats\?seat=B07$/);
  await expect(page.locator('.stub-location')).toHaveText(/Row B · 2 of 10 from stage · Right/);
  await page.reload();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: /Sign in to hold B07/ }).click();
  await page.getByRole('button', { name: /VIT Student A/ }).click();
  await expect(page.getByRole('button', { name: /Hold B07 for 5 min/ })).toBeEnabled();
  expect(holds).toEqual([]);
});

test('public map never fabricates availability before a snapshot', async ({ page }) => {
  await page.routeWebSocket('**/api/live', () => {});
  await page.route('**/api/availability', (route) => route.abort());
  await page.goto('/seats');
  await expect(page.getByRole('alert')).toContainText(/connection/i);
  await expect(page.locator('.seat-btn')).toHaveCount(0);
  await page.unroute('**/api/availability');
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('100 of 100 free')).toBeVisible();
});

test('a pending order resolves on the same idempotency key', async ({ page }) => {
  await page.goto('/login?next=/seats');
  await page.getByRole('button', { name: /VIT Student A/ }).click();
  await page.waitForURL((u) => u.pathname === '/seats');
  const keys: string[] = [];
  await page.route('**/api/orders', async (route) => {
    keys.push(route.request().headers()['idempotency-key']);
    if (keys.length === 1)
      await route.fulfill({
        status: 202,
        json: { data: { status: 'CREATING' }, rev: 1, nowMs: Date.now() },
      });
    else await route.continue();
  });
  await page.getByRole('button', { name: /Suggest best/ }).click();
  await page.getByRole('button', { name: /Hold E05 for 5 min/ }).click();
  await expect(page.getByRole('button', { name: /Pay ₹199/ })).toBeEnabled();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
});

test('reduced motion and small screens keep public and booking controls usable', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const width of [320, 768, 1040]) {
    await page.setViewportSize({ width, height: 812 });
    for (const path of ['/', '/night', '/entry', '/help', '/seats?seat=F04']) {
      await page.goto(path);
      if (path.startsWith('/seats'))
        await expect(page.locator('.selected-readout')).toHaveText('F04');
      if (path === '/')
        await expect(page.locator('.tape-track')).toHaveCSS('animation-name', 'none');
      const problems = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('main a,main button,main h1,main h2')]
          .filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width && (rect.right > innerWidth + 1 || rect.left < -1);
          })
          .map((el) => el.textContent?.trim().slice(0, 40)),
      );
      expect(problems, path + ' at ' + width).toEqual([]);
    }
  }
});

test('a slow cached response cannot undo a newer live seat update', async ({ page, request }) => {
  const { data } = await (await request.get('/api/availability')).json();
  const nowMs = Date.now();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/availability', async (route) => {
    await release.promise;
    await route.fulfill({ json: { data, rev: 7, nowMs } });
  });
  await page.routeWebSocket('**/api/live', (socket) =>
    socket.send(
      JSON.stringify({
        type: 'snapshot',
        nowMs,
        rev: 8,
        data: {
          ...data,
          asOfMs: nowMs,
          sales: 'PREVIEW',
          free: 99,
          held: 1,
          map: 'h' + '.'.repeat(99),
        },
      }),
    ),
  );
  await page.goto('/seats?seat=A01');
  await expect(page.getByText('99 of 100 free')).toBeVisible();
  const response = page.waitForResponse('**/api/availability');
  release.resolve();
  await (await response).finished();
  await expect(page.getByRole('link', { name: 'Sign in early' })).toBeVisible();
  await expect(page.getByText('99 of 100 free')).toBeVisible();
  await expect(page.getByText('A01 is no longer available.', { exact: false })).toBeVisible();
});

test('poster motion pauses and pointer lighting leaves seat targets in place', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 1360, height: 960 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Pause scrolling banner' }).click();
  await expect(page.locator('.tape-track')).toHaveCSS('animation-play-state', 'paused');
  await page.getByRole('button', { name: 'Play scrolling banner' }).click();
  await page.mouse.move(20, 20);
  await expect(page.locator('.tape-track')).toHaveCSS('animation-play-state', 'running');
  await page.goto('/seats');
  const seat = page.getByRole('button', { name: 'F04, available, Gate 2' });
  await seat.scrollIntoViewIfNeeded();
  const before = await seat.boundingBox();
  await seat.hover();
  await expect(page.locator('.seat-glow')).not.toHaveCSS('transform', 'none');
  expect(await seat.boundingBox()).toEqual(before);
  await seat.click();
  await expect(page.locator('.selected-readout')).toHaveText('F04');
});

test('a failed seat script has a working retry that keeps the chosen seat', async ({ page }) => {
  const pattern = /\/_astro\/seats\..*\.js$/;
  await page.route(pattern, (route) => route.abort());
  await page.goto('/seats?seat=F04');
  await page.getByText('Taking too long?').click();
  await expect(page.getByText(/Selecting a seat/)).toBeVisible();
  await expect(page.getByRole('button', { name: /Hold F04/ })).toHaveCount(0);
  await page.unroute(pattern);
  await page.getByRole('link', { name: 'Reload this page' }).click();
  await expect(page.locator('.selected-readout')).toHaveText('F04');
  await expect(page.getByText('Taking too long?')).toHaveCount(0);
});

test('poster gives feedback on contact and clears it after cancelled touch', async ({ page }) => {
  await page.goto('/');
  const link = page.locator('.poster-actions a[href="/seats"]');
  await expect(page.getByRole('button', { name: 'Pause scrolling banner' })).toBeVisible();
  await link.dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true, button: 0 });
  await expect(link).toHaveAttribute('data-pressed', '');
  await expect(link).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 2)');
  await link.dispatchEvent('pointercancel', { pointerType: 'touch', isPrimary: true });
  await expect(link).not.toHaveAttribute('data-pressed', '');
  await link.focus();
  await link.press('Enter');
  await expect(page).toHaveURL(/\/seats$/);
});
