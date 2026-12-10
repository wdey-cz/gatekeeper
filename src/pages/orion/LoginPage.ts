import { Page } from '@playwright/test';
import { Actions } from '../../support/helpers/actions';

export class LoginPage {
  private readonly usernameInput = 'input[name="username"], input.auth0-lock-input[type="email"]';
  private readonly passwordInput = 'input[name="password"], input[type="password"]';
  private readonly submitButton = 'button.auth0-lock-submit';
  private readonly actions: Actions;

  constructor(private readonly page: Page) {
    this.actions = new Actions(page);
  }

  async navigate(): Promise<void> {
    await this.actions.goto((await this.actions.getEnviromentData())['orionUrl']);
    await this.actions.waitForSelector(this.usernameInput, 15000);
  }

  async login(username: string, password: string): Promise<void> {
    await this.actions.waitForSelectorAndFill(this.usernameInput, username);
    await this.actions.waitForSelectorAndFill(this.passwordInput, password);
    await this.actions.waitForSelectorAndClick(this.submitButton);
    await this.actions.waitForURL(/\/orion\/queue/, 20000);
  }

  async isLoggedIn(): Promise<boolean> {
    return (await this.actions.getCurrentUrl()).includes('/orion/queue');
  }
}
