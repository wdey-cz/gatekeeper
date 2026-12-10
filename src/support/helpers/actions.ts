import { Page, Locator } from '@playwright/test';

export class Actions {
  constructor(private readonly page: Page) {}

  decript(value: string): string {
    return Buffer.from(value, 'base64').toString('utf8');
  }

  async click(selector: string): Promise<void> {
    await this.page.click(selector);
  }

  async fill(selector: string, value: string): Promise<void> {
    await this.page.fill(selector, value);
  }

  async type(selector: string, text: string): Promise<void> {
    await this.page.locator(selector).pressSequentially(text);
  }

  async waitForSelector(selector: string, timeout = 10000): Promise<void> {
    await this.page.waitForSelector(selector, { timeout });
  }

  async waitForSelectorAndClick(selector: string, timeout = 10000): Promise<void> {
    await this.waitForSelector(selector, timeout);
    await this.click(selector);
  }

  async waitForSelectorAndFill(selector: string, value: string, timeout = 10000): Promise<void> {
    await this.waitForSelector(selector, timeout);
    await this.fill(selector, value);
  }

  async waitForSelectorAndType(selector: string, text: string, timeout = 10000): Promise<void> {
    await this.waitForSelector(selector, timeout);
    await this.type(selector, text);
  }

  async waitForURL(pattern: string | RegExp, timeout = 20000): Promise<void> {
    await this.page.waitForURL(pattern, { timeout });
  }

  async isVisible(selector: string): Promise<boolean> {
    return this.page.locator(selector).isVisible();
  }

  async getText(selector: string): Promise<string> {
    return this.page.locator(selector).innerText();
  }

  async locator(selector: string): Promise<Locator> {
    return this.page.locator(selector);
  }

  async clickLocator(locator: Locator): Promise<void> {
    await locator.click();
  }

  async evaluate<T>(fn: () => T): Promise<T> {
    return this.page.evaluate(fn);
  }

  async getByText(text: string): Promise<Locator> {
    return this.page.getByText(text);
  }

  async goto(url: string): Promise<void> {
    await this.page.goto(url);
  }

  async getCurrentUrl(): Promise<string> {
    return this.page.url();
  }

  async selectOptionByLabel(selector: string, label: string): Promise<void> {
    await this.page.locator(selector).selectOption({ label });
  }

  async waitForLocator(locator: Locator, state: 'attached' | 'detached' | 'visible' | 'hidden' = 'visible', timeout = 10000): Promise<void> {
    await locator.waitFor({ state, timeout });
  }

  async isLocatorVisible(locator: Locator): Promise<boolean> {
    return locator.isVisible();
  }

  async getLocatorCount(locator: Locator): Promise<number> {
    return locator.count();
  }

  async getLocatorByIndex(locator: Locator, index: number): Promise<Locator> {
    return locator.nth(index);
  }

  async getEnviromentData() {
    const enviroment: Record<string, string> = {};

    switch (process.env.ENV?.toLowerCase()) {
      case 'dev':
        enviroment["compassUrl"] = 'https://dev.vaticahealth-labs.com/compass/ui/';
        enviroment["orionUrl"] = 'https://qastage.cozeva.com/orion/queue';        
        enviroment["pegasusUrl"] = 'https://dev.vaticahealth-labs.com/admin/app/dashboard';
        //console.log("[" + (parseInt(process.env.CUCUMBER_WORKER_ID) + 1) + "] Open " + enviroment.urlWell365 + " Env for well365 or " + enviroment.urlTasc + " for Tasc");
        break

      case 'qa':
        enviroment["compassUrl"] = 'https://qa.vaticahealth-labs.com/compass/ui/';
        enviroment["orionUrl"] = 'https://qastage.cozeva.com/orion/queue';
        enviroment["pegasusUrl"] = 'https://qa.vaticahealth-labs.com/well365/rest/api/hra/createprovidernewhra';
        //console.log("[" + (parseInt(process.env.CUCUMBER_WORKER_ID) + 1) + "] Open " + enviroment.urlWell365 + " Env for well365 or " + enviroment.urlTasc + " for Tasc");
        break     

      default:
        enviroment["compassUrl"] = 'https://qa.vaticahealth-labs.com/compass/ui/';
        enviroment["orionUrl"] = 'https://qastage.cozeva.com/orion/queue';
        enviroment["dbServerUrlWell365"] = 'lev-sql-lowers-re1-md.0154f3fe5c7b.database.windows.net';        
        //console.log("[" + (parseInt(process.env.CUCUMBER_WORKER_ID) + 1) + "] Open " + enviroment.urlWell365 + " Env for well365 or " + enviroment.urlTasc + " for Tasc");
        break
    }return enviroment
  };

  

}



