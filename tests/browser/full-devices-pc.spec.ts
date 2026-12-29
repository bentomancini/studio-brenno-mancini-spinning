// The same walk as full-layout, on computers: with a mouse, small and huge screens, half a screen and browser zoom.
import { test, expect } from '@playwright/test';
import { everyScreen, lines } from './layout-devices';
import { walk, type Device } from './layout-walk';

const LAPTOP = { width: 1366, height: 641 };
const COMPUTERS: Device[] = [
  { name: 'notebook', width: 1366, height: 641 }, { name: 'notebook 125%', width: 1536, height: 730 }, { name: 'monitor', width: 1920, height: 953 }, { name: 'monitor grande', width: 2560, height: 1297 },
  { name: 'PC antigo', width: 1024, height: 641 }, { name: 'meia tela', width: 960, height: 953 }, { name: 'zoom 150%', width: 911, height: 427 }, { name: 'zoom 200%', width: 683, height: 320 },
];
// Longer than the rest of the suite allows on GitHub (60 minutes for everything): runs on the developer's computer.
test.skip(!!process.env.CI, 'npm run test:browser:all -- full-devices-pc');
/** Mouse targets may be smaller than a fingertip. */
const forMouse = (problem: string) => !/toque pequeno/.test(problem);

test('computador: nada colado, cortado, sobreposto nem fora da tela', async ({ browser }, info) => {
  test.setTimeout(60 * 60000); const report = new Map<string, string[]>();
  await everyScreen(browser, info, report, {}, LAPTOP, () => (actor, who, path, name) => walk(actor, who, path, name, report, info, COMPUTERS, LAPTOP));
  expect(lines(report).filter(forMouse)).toEqual([]);
});
