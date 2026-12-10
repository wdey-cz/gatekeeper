/**
 * Milestone R.5: run identifiers. Generic Gatekeeper core; the format is unchanged, because stored
 * artifact folder names and manifests use it (an existing run ID must stay readable and sortable).
 */

/** A run ID: compact UTC timestamp plus six random hex characters (for example 20260101T000000Z-ab12cd). */
export const newRunId = (d = new Date()): string => `${d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${Math.random().toString(16).slice(2, 8)}`;
