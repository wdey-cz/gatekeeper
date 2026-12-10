import 'dotenv/config';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AdoClient, AdoTestCase } from './adoClient';

/**
 * Imports Test Cases from an Azure DevOps Test Plan and scaffolds .feature files
 * under src/features/{app}/ado-imported.feature.
 *
 * Usage:
 *   npm run ado:import -- --app well365
 *
 * Required env vars (see .env.example): ADO_ORG, ADO_PROJECT, ADO_PAT, ADO_PLAN_ID
 */

function parseArgs(argv: string[]): { app: string } {
  const appIndex = argv.indexOf('--app');
  const app = appIndex !== -1 ? argv[appIndex + 1] : undefined;
  if (!app) {
    throw new Error('Usage: npm run ado:import -- --app <compass|orion|well365|pegasus>');
  }
  return { app };
}

function toScenarioSteps(testCase: AdoTestCase): string[] {
  const lines: string[] = [];
  testCase.steps.forEach((step, index) => {
    if (step.action) {
      lines.push(`    ${index === 0 ? 'Given' : 'And'} ${step.action}`);
    }
    if (step.expected) {
      lines.push(`    ${lines.some((l) => l.includes('Then')) ? 'And' : 'Then'} ${step.expected}`);
    }
  });
  return lines;
}

function toFeatureContent(suiteName: string, planId: number, testCases: AdoTestCase[]): string {
  const scenarios = testCases
    .map((testCase) => {
      const steps = toScenarioSteps(testCase);
      const stepLines = steps.length
        ? steps.join('\n')
        : '    # TODO: no steps found on this ADO test case, add them manually';
      return `  # ADO Test Case #${testCase.id} - review and map steps to existing step definitions\n  Scenario: ${testCase.title}\n${stepLines}`;
    })
    .join('\n\n');

  return `Feature: ${suiteName}\n  # Imported from Azure DevOps Test Plan ${planId}\n\n${scenarios}\n`;
}

async function main(): Promise<void> {
  const { app } = parseArgs(process.argv.slice(2));

  const { ADO_ORG, ADO_PROJECT, ADO_PAT, ADO_PLAN_ID } = process.env;
  if (!ADO_ORG || !ADO_PROJECT || !ADO_PAT || !ADO_PLAN_ID) {
    throw new Error('Missing ADO_ORG, ADO_PROJECT, ADO_PAT or ADO_PLAN_ID env vars. See .env.example.');
  }

  const planId = Number(ADO_PLAN_ID);
  const client = new AdoClient({ organization: ADO_ORG, project: ADO_PROJECT, pat: ADO_PAT });

  const suites = await client.getSuites(planId);
  const outDir = path.resolve('src/features', app);
  fs.mkdirSync(outDir, { recursive: true });

  for (const suite of suites) {
    const testCaseIds = await client.getTestCaseIds(planId, suite.id);
    if (testCaseIds.length === 0) continue;

    const testCases = await Promise.all(testCaseIds.map((id) => client.getTestCase(id)));
    const content = toFeatureContent(suite.name, planId, testCases);

    const fileName = `${suite.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')}.ado-imported.feature`;
    fs.writeFileSync(path.join(outDir, fileName), content, 'utf-8');
    console.log(`Wrote ${testCases.length} scenario(s) to src/features/${app}/${fileName}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
