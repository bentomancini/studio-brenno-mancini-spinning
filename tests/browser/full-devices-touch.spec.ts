// Every screen on what full-layout leaves out: newer phones, folding phones, Android tablets, an iPad sharing the
// screen with another app, and one pixel before and after each point where the layout changes.
import { test, expect } from '@playwright/test';
import { everyScreen, lines } from './layout-devices';
import { inspect, settle, type Device } from './layout-walk';

const HANDHELDS: Device[] = [
  { name: 'iphone se', width: 375, height: 667 }, { name: 'iphone 17', width: 402, height: 874 }, { name: 'iphone air', width: 420, height: 912 }, { name: 'iphone pro max', width: 440, height: 956 },
  { name: 'iphone se deitado', width: 667, height: 375 }, { name: 'iphone 17 deitado', width: 874, height: 402 }, { name: 'iphone pro max deitado', width: 956, height: 440 },
  { name: 'galaxy', width: 384, height: 832 }, { name: 'pixel', width: 412, height: 915 }, { name: 'fold fechado', width: 344, height: 882 }, { name: 'fold aberto', width: 768, height: 884 }, { name: 'fold aberto deitado', width: 884, height: 768 },
  { name: 'galaxy tab', width: 800, height: 1280 }, { name: 'galaxy tab deitado', width: 1280, height: 800 }, { name: 'tab ultra deitado', width: 1480, height: 924 },
  { name: 'ipad dividido 1/3', width: 375, height: 1024 }, { name: 'ipad dividido 1/2', width: 507, height: 768 }, { name: 'ipad dividido 2/3', width: 694, height: 834 }, { name: 'ipad pro dividido', width: 678, height: 1024 },
];
const EDGES: Device[] = [340, 341, 350, 351, 359, 360, 375, 376, 380, 381, 480, 481, 559, 560, 600, 601, 699, 700, 767, 768, 1023, 1024].map(width => ({ name: `${width}px`, width, height: 800 }));
// Longer than the rest of the suite allows on GitHub (60 minutes for everything): runs on the developer's computer.
test.skip(!!process.env.CI, 'npm run test:browser:all -- full-devices-touch');

test('celulares novos, dobráveis, tablets Android e iPad dividido', async ({ browser }, info) => {
  test.setTimeout(60 * 60000); const report = new Map<string, string[]>();
  await everyScreen(browser, info, report, { hasTouch: true, isMobile: true }, { width: 402, height: 874 }, () => async ({ page }, who, path, name) => {
    await page.setViewportSize({ width: 402, height: 874 }); await page.goto(path); await settle(page); await inspect(page, `${who} ${name}`, report, info, [...HANDHELDS, ...EDGES], { width: 402, height: 874 });
  });
  expect(lines(report)).toEqual([]);
});
