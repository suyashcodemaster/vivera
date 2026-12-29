import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test.describe('axe accessibility checks', () => {
  for (const route of ['/', '/night', '/entry', '/help', '/seats', '/login']) {
    test(`zero serious/critical axe violations on ${route}`, async ({ page }) => {
      await page.goto(route);
      await page.waitForLoadState('networkidle');
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
      const serious = results.violations.filter(
        (v) => v.impact === 'serious' || v.impact === 'critical',
      );
      expect(
        serious.map((v) => `${v.id}: ${v.help}`),
        `Axe issues on ${route}`,
      ).toEqual([]);
    });
  }
});
