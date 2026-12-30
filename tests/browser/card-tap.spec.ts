// On the phone the whole card of a class opens it, not only its button. The button used to move 1px
// when pressed, which shrank the tap area of the card between the finger going down and up.
import { test, expect } from '@playwright/test';
import { MOBILE, harnessState, signedIn } from './qa-helpers';
import { settle } from './layout-walk';

for (const [role, name] of [['admin', 'painel'], ['student', 'aluno']] as const) {
  test(`celular: tocar em qualquer parte do cartão abre a aula (${name})`, async ({ browser }) => {
    test.setTimeout(120000); const { sessionId } = await harnessState(); const base = role === 'admin' ? '/admin' : '/aluno';
    const person = await signedIn(browser, role, MOBILE, { hasTouch: true, isMobile: true }); const { page } = person;
    for (const [where, across, down] of [['the name', .3, .3], ['a corner', .06, .15], ['the middle', .5, .5], ['the button', .9, .5]] as const) {
      await page.goto(`${base}/agenda`); await settle(page);
      const card = page.locator('main article:visible', { has: page.locator(`a[href="${base}/aulas/${sessionId}"]`) }).first(); await card.scrollIntoViewIfNeeded(); await settle(page);
      const box = (await card.boundingBox())!; await page.touchscreen.tap(box.x + box.width * across, box.y + box.height * down);
      await expect(page, where).toHaveURL(new RegExp(`${base}/aulas/${sessionId}$`));
    }
    expect(person.issues).toEqual([]); await person.close();
  });
}