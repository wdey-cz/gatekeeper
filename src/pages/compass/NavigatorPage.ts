import { Page } from '@playwright/test';
import { Actions } from '../../support/helpers/actions';

/** The URL the existing Cucumber steps have always used (QAstage); kept as the default for compatibility. */
export const DEFAULT_NAVIGATOR_URL = 'https://qastage.cozeva.com/compass/ui/main';

export class NavigatorPage {
  private readonly actions: Actions;

  /**
   * @param navigatorUrl Compass navigator URL of the environment under test. Callers that pass nothing
   * (the existing Cucumber steps) keep the QAstage default; environment-aware callers pass their own
   * configured Compass URL (for example from DEVTEST_COMPASS or QASTAGE_COMPASS).
   */
  constructor(private readonly page: Page, private readonly navigatorUrl: string = DEFAULT_NAVIGATOR_URL) {
    this.actions = new Actions(page);
  }

  async navigate(): Promise<void> {
    await this.actions.goto(this.navigatorUrl);
    await this.actions.waitForURL(/\/compass\/ui\/main/, 20000);
  }

  async isOnPage(): Promise<boolean> {
    return (await this.actions.getCurrentUrl()).includes('/compass/ui/main');
  }
}
