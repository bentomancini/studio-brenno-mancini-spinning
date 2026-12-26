import { test, expect } from '@playwright/test';
import { openDateTools } from './qa-helpers';

test('mobile date navigation keeps date, arrows and Today separated', async ({ page }, info) => {
  await page.goto('/entrar');
  await page.getByLabel('E-mail', { exact: true }).fill('admin-ui@example.invalid');
  await page.getByLabel('Senha', { exact: true }).fill('test-browser-password-123');
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
  for (const width of [320, 360, 390, 699]) {
    await page.setViewportSize({ width, height: 850 });
    for (const area of ['aluno', 'admin']) {
      await page.goto(`/${area}/agenda`);
      const date = page.getByLabel('Escolha a data');
      await expect(date).not.toHaveValue(''); await openDateTools(page);
      const previous = page.getByRole('button', { name: 'Dia anterior', exact: true });
      const next = page.getByRole('button', { name: 'Próximo dia', exact: true });
      const today = page.getByRole('button', { name: 'Hoje', exact: true });
      // One snapshot for the four boxes: the terms notice loads late and pushes the page down in between.
      const handles = await Promise.all([previous, page.locator('.date-input-shell'), next, today].map(item => item.elementHandle()));
      const [a, b, c, d] = await page.evaluate(elements => elements.map(element => { const r = (element as Element).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }), handles);
      expect(a!.y - b!.y - b!.height).toBeGreaterThanOrEqual(11);
      expect(c!.y - b!.y - b!.height).toBeGreaterThanOrEqual(11);
      expect(d!.x - a!.x - a!.width).toBeGreaterThanOrEqual(11);
      expect(c!.x - d!.x - d!.width).toBeGreaterThanOrEqual(11);
      expect(d!.y - b!.y - b!.height).toBeGreaterThanOrEqual(11);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      // With a single instructor the filter is hidden; the mode toggle aligns with the date.
      await expect(page.getByLabel('Professor nesta semana')).toHaveCount(0);
      const dayMode = await page.getByRole('button', { name: 'Dia', exact: true }).boundingBox();
      const weekMode = await page.getByRole('button', { name: 'Semana', exact: true }).boundingBox();
      expect(Math.abs(dayMode!.x - b!.x)).toBeLessThan(1);
      expect(Math.abs(dayMode!.width - weekMode!.width)).toBeLessThan(1);
      const days = page.locator('[aria-label="Dias da semana"] button');
      // Measure all days in ONE snapshot (page coordinates): the agenda may scroll to the next class meanwhile.
      const boxes = await days.evaluateAll(elements => elements.map(element => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y + window.scrollY, width: r.width, height: r.height }; }));
      const [first, , , fourth, fifth] = boxes; const last = boxes[boxes.length - 1];
      expect(Math.abs(first!.x - b!.x)).toBeLessThan(1);
      if (width >= 376) {
        // The whole week fits in one row, aligned with the date field.
        expect(Math.abs(first!.y - last!.y)).toBeLessThan(3);
        expect(Math.abs(last!.x + last!.width - b!.x - b!.width)).toBeLessThan(1);
      } else {
        // Narrow phones: four days, then three, so each day keeps a 44px touch target.
        expect(Math.abs(fourth!.x + fourth!.width - b!.x - b!.width)).toBeLessThan(1);
        expect(Math.abs(first!.y - fourth!.y)).toBeLessThan(3);
        expect(fifth!.y).toBeGreaterThan(first!.y + first!.height);
      }
      expect(last!.x + last!.width).toBeLessThanOrEqual(b!.x + b!.width + 1);
      // Same single snapshot: measuring button by button races with the agenda's auto-jump re-render.
      for (const day of boxes) expect(day.width).toBeGreaterThanOrEqual(44);
      // Phones open on the next day with a class; "Hoje" always returns to today.
      await today.click();
      const original = await date.inputValue();
      await next.click(); await expect(date).not.toHaveValue(original);
      await today.click(); await expect(date).toHaveValue(original);
      await page.screenshot({ path: info.outputPath(`${area}-date-${width}.png`), fullPage: true });
    }
  }
});
