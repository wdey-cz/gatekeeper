import { Page } from '@playwright/test';
import { Actions } from '../../support/helpers/actions';

export class LoginPage {
  private readonly emailInput = 'input[name="username"]';
  private readonly passwordInput = 'input[name="password"]';
  private readonly continueButton = 'button[type="submit"]';
  private readonly errorText = 'text=Username and/or password is incorrect';

  private readonly actions: Actions;

  constructor(private readonly page: Page) {
    this.actions = new Actions(page);
  }

  async navigate(): Promise<void> {
    await this.actions.goto('https://qa.vaticahealth-labs.com/well365/#/');
    await this.actions.waitForSelector(this.emailInput, 15000);
  }

  async enterEmail(email: string): Promise<void> {
    await this.actions.waitForSelectorAndFill(this.emailInput, email);
  }

  async enterPassword(password: string): Promise<void> {
    await this.actions.waitForSelectorAndFill(this.passwordInput, password);
  }

  async clickContinue(): Promise<void> {
    await this.actions.waitForSelectorAndClick(this.continueButton);
  }

  async waitForPasswordStep(): Promise<void> {
    await this.actions.waitForSelector(this.passwordInput, 10000);
  }

  async hasLoginError(): Promise<boolean> {
    try {
      await this.actions.waitForSelector(this.errorText, 8000);
      return true;
    } catch {
      return false;
    }
  }
}
