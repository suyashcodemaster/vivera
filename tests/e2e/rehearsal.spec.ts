import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { readFile } from 'node:fs/promises';
import { book, signIn, write, present } from './gate-tools.ts';

test.beforeEach(async ({ request }) => {
  await request.post('/__local/reset');
});

test('native list selects a seat by keyboard and map search carries the configured venue', async ({
  page,
}) => {
  await page.goto('/seats');
  await page.getByRole('button', { name: 'Choose from a list' }).click();
  const list = page.getByRole('combobox', { name: 'Available seats by row and gate' });
  await list.focus();
  await list.selectOption('F04');
  await expect(page).toHaveURL(/seat=F04/);
  await expect(page.locator('.stub-location')).toContainText('Row F');
  await expect(list).toHaveValue('F04');
  await expect(page.getByRole('button', { name: 'Show seat map' })).toBeVisible();
  await page.goto('/entry');
  const href = await page.getByRole('link', { name: /Find the venue/ }).getAttribute('href');
  expect(new URL(href!).searchParams.get('query')).toContain('Main Auditorium');
});

test('desk checks, repeat rejection, dispute reporting and usable CSV export', async ({ page }) => {
  const pass = await book(page);
  await signIn(page, 'u-admin');
  await page.goto('/ops');
  await page.locator('#desk-ref').fill(pass.ref);
  await page.locator('#desk-gate').selectOption('2');
  await page.locator('#desk-reason').fill('Verified account in person');
  await page.getByText('ID verified').click();
  await page.getByText('Redeem at desk').click();
  await expect(page.getByText(/Desk decision · ADMIT/)).toBeVisible();
  await page.locator('#dispute-ref').fill(pass.ref);
  await page.locator('#dispute-note').fill('Reported duplicate at Gate 2');
  await page.getByText('Open dispute').click();
  await expect(page.getByText('ENTRY_DISPUTE')).toBeVisible();
  await expect(page.getByText('Reported duplicate at Gate 2', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Transactions' }).click();
  const download = page.waitForEvent('download');
  await page.getByText('Export CSV').click();
  const csv = await readFile(await (await download).path(), 'utf8');
  expect(csv).toContain('F04');
  expect(csv).not.toContain(pass.qr);
  await signIn(page, 'u-gate2');
  await page.goto('/scan');
  await present(page, pass.qr, 'ALREADY USED');
});

test('desk and gate race ends in exactly one admission', async ({ page, browser }) => {
  const pass = await book(page);
  await signIn(page, 'u-admin');
  const other = await browser.newPage();
  await other.goto('/');
  await signIn(other, 'u-gate2');
  const results = await Promise.all([
    write(page, '/api/admin/desk', {
      ref: pass.ref,
      gate: 2,
      checked: true,
      eid: crypto.randomUUID(),
      reason: 'Account verified',
    }),
    write(other, '/api/scans', { gate: 2, qr: pass.qr, eid: crypto.randomUUID() }),
  ]);
  expect(results.map((r) => r.result).sort()).toEqual(['ADMIT', 'ALREADY']);
  expect((await (await page.request.get('/api/admin/overview')).json()).data.admitted).toBe(1);
  await other.close();
});

test('camera denied, then generated pass PNG decoded through the camera worker', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Chromium canvas camera');
  await book(page);
  await page.goto('/ticket');
  const download = page.waitForEvent('download');
  await page.getByText('Save pass PNG').click();
  const png = await readFile(await (await download).path());
  await signIn(page, 'u-gate2');
  await page.goto('/scan');
  await page.evaluate(
    (src) => {
      Object.defineProperty(window, 'BarcodeDetector', { value: undefined });
      let denied = true;
      navigator.mediaDevices.getUserMedia = async () => {
        if (denied) {
          denied = false;
          throw new DOMException('Denied', 'NotAllowedError');
        }
        const img = new Image();
        img.src = src;
        await img.decode();
        const frame = document.createElement('canvas');
        frame.width = img.width;
        frame.height = img.height;
        const stream = frame.captureStream(10);
        const repaint = () => {
          if (stream.active) {
            frame.getContext('2d')!.drawImage(img, 0, 0);
            requestAnimationFrame(repaint);
          }
        };
        repaint();
        return stream;
      };
    },
    'data:image/png;base64,' + png.toString('base64'),
  );
  await page.getByText('Start rear camera').click();
  await expect(page.getByText(/Camera access denied/)).toBeVisible();
  await page.getByText('Start rear camera').click();
  await expect(page.locator('.scan-verdict')).toContainText('ADMIT');
  await page.getByText('Stop camera').click();
});

for (const route of ['/checkout', '/ticket', '/ops', '/scan']) {
  test('signed-in accessibility ' + route, async ({ page }) => {
    if (route === '/ticket') await book(page);
    if (route === '/checkout') {
      await page.goto('/');
      await signIn(page, 'u-student-1');
      await write(page, '/api/holds', { seat: 'F04' });
    }
    if (route === '/ops' || route === '/scan')
      await signIn(page, route === '/ops' ? 'u-admin' : 'u-gate2');
    await page.goto(route);
    await expect(
      page
        .locator(
          (
            {
              '/ticket': 'canvas',
              '/scan': '#manual-qr',
              '/ops': '#desk-ref',
              '/checkout': '.receipt-shell button',
            } as Record<string, string>
          )[route],
        )
        .first(),
    ).toBeVisible();
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    expect(
      results.violations
        .filter((v) => ['serious', 'critical'].includes(v.impact ?? ''))
        .map((v) => [v.id, v.nodes.slice(0, 4).map((n) => [n.target, n.failureSummary])]),
    ).toEqual([]);
  });
}
