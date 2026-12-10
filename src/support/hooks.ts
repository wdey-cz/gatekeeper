import { Before, After, AfterAll, BeforeAll, Status } from '@cucumber/cucumber';
import { chromium, firefox, webkit, Browser } from '@playwright/test';
import { PlaywrightWorld } from './world';

let browser: Browser;

const browserName = (process.env.BROWSER ?? 'chromium').toLowerCase();
const headless = process.env.HEADLESS !== 'false';

BeforeAll({ timeout: 60000 }, async () => {
  if (browserName === 'firefox') {
    browser = await firefox.launch({ headless });
  } else if (browserName === 'webkit') {
    browser = await webkit.launch({ headless });
  } else {
    browser = await chromium.launch({ headless });
  }
});

Before(async function (this: PlaywrightWorld) {
  this.browser = browser;
  this.context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    ignoreHTTPSErrors: true,
  });
  this.page = await this.context.newPage();
});

After(async function (this: PlaywrightWorld, scenario) {
  if (scenario.result?.status === Status.FAILED) {
    const screenshot = await this.page.screenshot({ fullPage: true });
    this.attach(screenshot, 'image/png');
  }

  await this.page.waitForTimeout(20000);
  await this.page.close();
  await this.context.close();
});

AfterAll({ timeout: 60000 }, async () => {
  await browser.close();
});
