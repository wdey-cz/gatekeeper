/**
 * Test data for the standalone Planner, Generator and Healer agents (owner decision 2026-12-15).
 *
 * The owner confirmed that the supplied test data is synthetic and may be read by these three agents, so they can open the records the tests need
 * (for example a visit ID) while they explore the application. The backend writes the supplied values into `input/supplied-data.json` of the agent's
 * temporary workspace, which is deleted at the end; the guard already lets the agent type exactly the supplied values. Nothing else changes:
 *   - values never go to an environment variable, a command line or an artifact: logs, traces and reports are redacted by the services, a Planner
 *     plan has every value replaced by its placeholder, and a spec file or omission that contains a value is refused (tests read test data by
 *     environment variable name only);
 *   - credentials, the PAT and reviewer lists are not test data and are never passed this way;
 *   - the execution gateway sessions are unchanged: they still receive only `<supplied:NAME>` tokens.
 * Values shorter than four characters are not matched in output, as everywhere else in the product.
 */

export interface AgentDatum { name: string; value: string }

const MIN_LENGTH = 4;
const usable = (d: readonly AgentDatum[] | undefined): AgentDatum[] => (d ?? []).filter((x) => x.value.trim().length > 0);

/** The content of `input/supplied-data.json`, or null when there is nothing to supply. */
export function testDataInput(list: readonly AgentDatum[] | undefined): unknown {
  const d = usable(list);
  return d.length === 0 ? null : {
    note: 'Synthetic test data of this story. Type these values into the application only to explore it. In test code never write a value: read it by its environment variable name.',
    data: d.map((x) => ({ name: x.name, value: x.value })),
  };
}

/** The sentence added to the agent's first prompt. Empty when there is no data. */
export function testDataPrompt(list: readonly AgentDatum[] | undefined): string {
  return usable(list).length === 0 ? '' : 'The synthetic test data of this story is in input/supplied-data.json. Use it only to open the records you need while exploring the application. Never copy a value into a plan, a test file, a report or a comment: tests read test data by environment variable name.';
}

/** The names of the supplied values that occur in any of the texts. */
export function leaksData(list: readonly AgentDatum[] | undefined, ...texts: ReadonlyArray<string | null | undefined>): string[] {
  const hits = new Set<string>();
  for (const d of usable(list)) {
    if (d.value.length < MIN_LENGTH) continue;
    if (texts.some((t) => typeof t === 'string' && t.includes(d.value))) hits.add(d.name);
  }
  return [...hits];
}

/** The text with every supplied value replaced by `<name>`, longest first. */
export function redactData(text: string, list: readonly AgentDatum[] | undefined): string {
  let out = text;
  for (const d of usable(list).filter((x) => x.value.length >= MIN_LENGTH).sort((a, b) => b.value.length - a.value.length)) out = out.split(d.value).join(`<${d.name}>`);
  return out;
}
