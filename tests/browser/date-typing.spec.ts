// On a computer the date is typed: the year 2027 passes through 2, 20 and 202. The screen must
// survive every key and end on the day that was typed.
import { test, expect } from '@playwright/test';
import { DESKTOP, SAFARI, signedIn } from './qa-helpers';

for (const [role, path] of [['student', '/aluno/agenda'], ['admin', '/admin/agenda']] as const) {
  test(`${role}: digitar a data na agenda não derruba a tela`, async ({ browser }) => {
    const { page, issues, close } = await signedIn(browser, role, DESKTOP);
    try {
      await page.goto(path); const date = page.getByLabel('Escolha a data'); await expect(date).not.toHaveValue(''); const before = await date.inputValue();
      if (!SAFARI) { // WebKit for Windows has no date control, only a text box.
        await date.focus(); const box = (await date.boundingBox())!; await page.mouse.click(box.x + 18, box.y + box.height / 2);
        for (const digit of '12122027') { await page.keyboard.type(digit); await page.waitForTimeout(120); await expect(page.locator('main h1')).toHaveText(role === 'admin' ? 'Agenda do Studio' : 'Reservar uma aula'); }
        await expect(date).toHaveValue('2027-12-12');
        // Half a date is given up when the person leaves the field.
        await page.mouse.click(box.x + 18, box.y + box.height / 2); await page.keyboard.press('Delete'); await page.getByRole('button', { name: 'Hoje', exact: true }).focus(); await expect(date).toHaveValue('2027-12-12');
      } else {
        for (const value of ['2026-02-31', '0002-12-12', 'x', '']) { await date.fill(value); await expect(page.locator('main h1')).toBeVisible(); }
        await date.blur(); await expect(date).toHaveValue(before); await date.fill('2027-12-12'); await expect(date).toHaveValue('2027-12-12');
      }
      await page.getByRole('button', { name: 'Hoje', exact: true }).click(); await expect(date).not.toHaveValue('2027-12-12'); expect(issues).toEqual([]);
    } finally { await close(); }
  });
}
