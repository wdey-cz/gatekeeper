Feature: Orion Login
  As an Orion user
  I want to log into Orion
  So that I can access the Orion application

  Scenario: Login to Orion
    Given I navigate to the Orion login page
    When I log into Orion with username "vmazharau-vcc@vaticahealth-labs.com" and valid password
    Then I should be logged into Orion
