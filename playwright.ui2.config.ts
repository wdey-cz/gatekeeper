import { defineConfig, devices } from '@playwright/test';

// GateKeeper V2 frontend tests (npm run sm1:ui2:test). Separate from the V1 suite (playwright.ui.config.ts) and from
// playwright.config.ts (application automation). Fully synthetic fixture server: no live ADO, Claude or external service.
const PORT = Number(process.env.SM1_E2E_PORT ?? 5320);

export default defineConfig({
  testDir: './ui-v2/e2e',
  timeout: 30000,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  outputDir: 'test-results/sm1-ui2',
  use: { baseURL: `http://127.0.0.1:${PORT}`, headless: true, viewport: { width: 1440, height: 900 }, screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } }],
  webServer: {
    command: 'npm run sm1:ui2:build && npx tsx ui-v2/e2e/fixtureServer.ts',
    url: `http://127.0.0.1:${PORT}/api/settings`,
    reuseExistingServer: false,
    timeout: 120000,
    env: { SM1_E2E_PORT: String(PORT) },
  },
  reporter: [['list'], ['html', { outputFolder: 'reports/sm1-ui2-html', open: 'never' }]],
});
