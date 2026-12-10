import { defineConfig, devices } from '@playwright/test';

// SM1 QA Workspace UI tests (npm run sm1:ui:test). Separate from the existing playwright.config.ts
// (application automation under src/features), which is unchanged. The fixture server is fully
// synthetic: mocked Azure DevOps, fake Claude runtime, fake guarded writer; no live writes, no usage.
const PORT = Number(process.env.SM1_E2E_PORT ?? 5310);

export default defineConfig({
  testDir: './ui/e2e',
  timeout: 30000,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  outputDir: 'test-results/sm1-ui',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    headless: true,
    viewport: { width: 1440, height: 900 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } }],
  webServer: {
    command: 'npm run sm1:ui:build && npx tsx src/gatekeeper/core/server/__tests__/e2eFixtureServer.ts',
    url: `http://127.0.0.1:${PORT}/api/settings`,
    reuseExistingServer: false,
    timeout: 120000,
    env: { SM1_E2E_PORT: String(PORT) },
  },
  reporter: [['list'], ['html', { outputFolder: 'reports/sm1-ui-html', open: 'never' }]],
});
