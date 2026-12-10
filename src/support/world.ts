import { setWorldConstructor, World, IWorldOptions, setDefaultTimeout } from '@cucumber/cucumber';
import { Browser, BrowserContext, Page } from '@playwright/test';

setDefaultTimeout(60000);

export interface CustomWorld extends World {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  workerId: string;
  threadEmail: string;
}

export class PlaywrightWorld extends World implements CustomWorld {
  browser!: Browser;
  context!: BrowserContext;
  page!: Page;

  // CUCUMBER_WORKER_ID is set by Cucumber in parallel mode (0-based).
  // Falls back to '0' when running sequentially.
  // Adding 1 so email indices start from 1: providerdemoautomation1@, providerdemoautomation2@, …
  readonly workerId: string = String(Number(process.env.CUCUMBER_WORKER_ID ?? '0') + 1);
  readonly threadEmail: string = `providerdemoautomation${this.workerId}@vaticahealth-labs.com`;

  constructor(options: IWorldOptions) {
    super(options);
  }
}

setWorldConstructor(PlaywrightWorld);
