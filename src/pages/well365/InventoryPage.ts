import { Page } from '@playwright/test';
import { Actions } from '../../support/helpers/actions';

export class DashboardPage {
  private readonly selectSiteDialog = 'h4:has-text("Select Site")';
  private readonly selectSiteDropdown = '[role="combobox"]';
  private readonly selectSiteOption = '[role="option"]';
  private readonly selectSiteButton = 'button:has-text("Select")';
  private readonly anyPostLoginState =
    'h4:has-text("User already logged in"), h4:has-text("Select Site"), nav, [class*="nav"], [class*="dashboard"], main';

  private readonly actions: Actions;

  constructor(private readonly page: Page) {
    this.actions = new Actions(page);
  }

  async handlePostLoginDialogs(): Promise<void> {
    await this.actions.waitForURL(/qa\.vaticahealth-labs\.com\/well365/, 20000);
    await this.actions.waitForSelector(this.anyPostLoginState, 15000);

    // Handle duplicate login warning if present — click visible OK via JS
    const dupDialogText = await this.actions.getByText('Possible duplicate login detected');
    if (await dupDialogText.isVisible()) {
      await this.actions.evaluate(() => {
        const btn = Array.from(document.querySelectorAll<HTMLElement>('button'))
          .find(el => /^ok$/i.test(el.textContent?.trim() ?? '') && el.offsetParent !== null);
        btn?.click();
      });
      await this.actions.waitForSelector(this.anyPostLoginState, 10000);
    }
  }

  async isSiteSelectionVisible(): Promise<boolean> {
    return this.actions.isVisible(this.selectSiteDialog);
  }

  async selectSite(siteName: string): Promise<void> {
    await this.actions.waitForSelector(this.selectSiteDialog, 15000);

    // Open and filter the searchable combobox
    await this.actions.waitForSelectorAndClick(this.selectSiteDropdown);
    await this.actions.waitForSelectorAndFill(this.selectSiteDropdown, siteName);

    // Wait for the matching option and click it
    const option = (await this.actions.locator(this.selectSiteOption)).filter({ hasText: siteName }).first();
    await this.actions.clickLocator(option);

    // Confirm selection
    await this.actions.waitForSelectorAndClick(this.selectSiteButton);
  }

  async isLoggedIn(): Promise<boolean> {
    return (await this.actions.getCurrentUrl()).includes('qa.vaticahealth-labs.com/well365');
  }

  async selectAllVisits(): Promise<void> {
    const viewDropdown = await this.actions.locator('select:has(option#view-1)');
    await this.actions.waitForLocator(viewDropdown, 'visible', 15000);
    await this.actions.selectOptionByLabel('select:has(option#view-1)', 'All Visits');

    const goControlsSelector = 'button:has-text("Go"), [role="button"]:has-text("Go"), input[value="Go"]';
    const goControls = await this.actions.locator(goControlsSelector);
    await this.actions.waitForLocator(goControls, 'attached', 15000);

    const count = await this.actions.getLocatorCount(goControls);
    for (let index = 0; index < count; index += 1) {
      const goControl = await this.actions.getLocatorByIndex(goControls, index);
      if (await this.actions.isLocatorVisible(goControl)) {
        await this.actions.clickLocator(goControl);
        return;
      }
    }

    throw new Error('Visible Go control was not found after selecting All Visits');
  }

  async getCurrentUrl(): Promise<string> {
    return this.actions.getCurrentUrl();
  }
}

