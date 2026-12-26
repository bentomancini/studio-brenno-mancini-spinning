import { defineConfig } from '@playwright/test';
// PLAYWRIGHT_BROWSER=webkit runs the same specs on the engine of iPhone and iPad (Safari).
// Without service worker there: WebKit for Windows has no push service and the whole page freezes on
// pushManager.getSubscription(), even in an empty page. Real iPhones have it.
const browserName = process.env.PLAYWRIGHT_BROWSER === 'webkit' ? 'webkit' as const : 'chromium' as const;
export default defineConfig({
  testDir: './tests/browser', fullyParallel: false, workers: 1, retries: 0, timeout: 45000,
  expect: { timeout: 12000 }, reporter: [['list'], ['html', { open: 'never' }]],
  use: { browserName, ...(browserName === 'webkit' ? { serviceWorkers: 'block' as const } : {}), headless: true, launchOptions: { executablePath: browserName === 'chromium' ? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined : undefined }, trace: 'retain-on-failure', screenshot: 'only-on-failure', locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce' },
  projects: [
    { name: 'runtime-no-provider', testMatch: /unconfigured\.spec\.ts/, use: { baseURL: 'http://127.0.0.1:3212' } },
    { name: 'controlled-auth-real-sql', testMatch: /(?:product|qa-regressions|billing)\.spec\.ts/, use: { baseURL: 'http://127.0.0.1:3210' } },
  ],
  webServer: [
    { command: 'node --import tsx tests/browser/harness.mts', url: 'http://127.0.0.1:3210', timeout: 120000, reuseExistingServer: false },
    { command: 'node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3212', url: 'http://127.0.0.1:3212', env: { APP_ENV: 'test', APP_ORIGIN: 'http://127.0.0.1:3212', SUPABASE_URL: '', SUPABASE_PUBLISHABLE_KEY: '', SUPABASE_SERVICE_ROLE_KEY: '', RATE_LIMIT_SECRET: '' }, timeout: 60000, reuseExistingServer: false },
  ],
});
