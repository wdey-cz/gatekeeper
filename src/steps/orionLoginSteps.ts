import { Given, When, Then } from '@cucumber/cucumber';
import { expect } from '@playwright/test';
import { PlaywrightWorld } from '../support/world';
import { LoginPage } from '../pages/orion/LoginPage';
import { Actions } from '../support/helpers/actions';

Given('I navigate to the Orion login page', async function (this: PlaywrightWorld) {
  const loginPage = new LoginPage(this.page);
  await loginPage.navigate();
});

When('I log into Orion with username {string} and valid password', async function (
  this: PlaywrightWorld,
  username: string,
) {
  const loginPage = new LoginPage(this.page);
  const valid = process.env.ORION_VALID_PASSWORD ?? process.env.PASSWORD ?? '';
  const password = new Actions(this.page).decript(valid);
  await loginPage.login(username, password);
});

Then('I should be logged into Orion', async function (this: PlaywrightWorld) {
  const loginPage = new LoginPage(this.page);
  expect(await loginPage.isLoggedIn()).toBe(true);
});
