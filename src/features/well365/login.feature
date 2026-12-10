Feature: Well365 Login and Site Selection
  As a registered provider
  I want to log into Well365 and select a site
  So that I can access site-specific content

  Background:
    Given I navigate to the Well365 login page
    When I enter my thread email
    And I click Continue
    And I enter password "swsdemotest"
    And I click Continue
    Then I should reach the site selection screen

  Scenario: Login and select QA Standard Site
    When I select site "QA Standard Site"
    And I select all visits
    Then I should be logged into the dashboard

  Scenario: Login and select QA Plus Site
    When I select site "QA Plus Site"
    And I select all visits
    Then I should be logged into the dashboard

  Scenario: Login and select QA Commercial Site
    When I select site "QA Commercial Site"
    And I select all visits
    Then I should be logged into the dashboard

  Scenario: Login and select QA Medicare Site
    When I select site "QA (Medicare+Commercial+Medicaid) Site"
    And I select all visits
    Then I should be logged into the dashboard