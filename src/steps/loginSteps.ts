import { Given, When, Then } from '@cucumber/cucumber';
import { expect } from '@playwright/test';
import { PlaywrightWorld } from '../support/world';
import { LoginPage } from '../pages/well365/LoginPage';
import { DashboardPage } from '../pages/well365/InventoryPage';

Given('I navigate to the Well365 login page', async function (this: PlaywrightWorld) {
  const loginPage = new LoginPage(this.page);
  await loginPage.navigate();
});

When('I enter email {string}', async function (this: PlaywrightWorld, email: string) {
  const loginPage = new LoginPage(this.page);
  await loginPage.enterEmail(email);
});

When('I enter my thread email', async function (this: PlaywrightWorld) {
  const loginPage = new LoginPage(this.page);
  this.log(`Thread ${this.workerId} using email: ${this.threadEmail}`);
  await loginPage.enterEmail(this.threadEmail);
});

When('I click Continue', async function (this: PlaywrightWorld) {
  const loginPage = new LoginPage(this.page);
  await loginPage.clickContinue();
});

When('I enter password {string}', async function (this: PlaywrightWorld, password: string) {
  const loginPage = new LoginPage(this.page);
  await loginPage.waitForPasswordStep();
  await loginPage.enterPassword(password);
});

Then('I should reach the site selection screen', async function (this: PlaywrightWorld) {
  const dashboard = new DashboardPage(this.page);
  await dashboard.handlePostLoginDialogs();
  // Site dialog may be absent if a site was already selected in a previous session;
  // in that case the user is already on the dashboard — both are valid states.
  const onSiteScreen = await dashboard.isSiteSelectionVisible();
  const alreadyLoggedIn = await dashboard.isLoggedIn();
  expect(onSiteScreen || alreadyLoggedIn).toBe(true);
});

When('I select site {string}', async function (this: PlaywrightWorld, siteName: string) {
  const dashboard = new DashboardPage(this.page);
  await dashboard.selectSite(siteName);
});

When('I select all visits', async function (this: PlaywrightWorld) {
  const dashboard = new DashboardPage(this.page);
  await dashboard.selectAllVisits();
});

Then('I should be logged into the dashboard', async function (this: PlaywrightWorld) {
  const dashboard = new DashboardPage(this.page);
  expect(await dashboard.isLoggedIn()).toBe(true);
});
