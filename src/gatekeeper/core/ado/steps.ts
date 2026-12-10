import { XMLParser } from 'fast-xml-parser';
import { normalizeHtml } from './html';
import type { TestStep } from '../schemas/dossier';

export interface ParsedSteps {
  steps: TestStep[];
  warnings: string[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  processEntities: true,
  htmlEntities: false,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  isArray: (name) => name === 'step' || name === 'parameterizedString' || name === 'compref',
});

function textOf(node: unknown): string {
  if (node === undefined || node === null) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'object' && '#text' in (node as Record<string, unknown>)) {
    return String((node as Record<string, unknown>)['#text'] ?? '');
  }
  return '';
}

/**
 * Parses Microsoft.VSTS.TCM.Steps XML. Each <step> holds two parameterizedString children
 * (action, expected result) whose content is XML-escaped HTML. Shared steps (<compref>) are
 * reported, not expanded.
 */
export function parseTestSteps(xml: string | null | undefined): ParsedSteps {
  const warnings: string[] = [];
  if (!xml || xml.trim() === '') return { steps: [], warnings };
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(xml) as Record<string, unknown>;
  } catch (error) {
    return { steps: [], warnings: [`Steps XML could not be parsed: ${(error as Error).message}`] };
  }
  const root = doc.steps as Record<string, unknown> | undefined;
  if (!root || typeof root !== 'object') return { steps: [], warnings: ['Steps XML has no <steps> root.'] };
  if (Array.isArray(root.compref) && root.compref.length > 0) {
    warnings.push(`Steps contain ${root.compref.length} shared-step reference(s) that were not expanded.`);
  }
  const rawSteps = Array.isArray(root.step) ? (root.step as Array<Record<string, unknown>>) : [];
  const steps = rawSteps.map((step, index) => {
    const strings = Array.isArray(step.parameterizedString) ? step.parameterizedString : [];
    const id = Number(step['@_id']);
    return {
      stepId: Number.isInteger(id) ? id : index + 2,
      type: String(step['@_type'] ?? 'unknown'),
      action: normalizeHtml(textOf(strings[0])).text,
      expectedResult: normalizeHtml(textOf(strings[1])).text,
    };
  });
  return { steps, warnings };
}
