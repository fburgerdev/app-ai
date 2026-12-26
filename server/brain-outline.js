import fs from 'node:fs';
import path from 'node:path';
import * as brain from './brain.js';

export const OUTLINE_PLUGIN = 'brain-outline';

// Existing writable connections keep their outline until the plugin is installed
// or the user explicitly turns it off. Context-only connections never use this profile.
const legacy = {
  projectIndex: 'Projects/Projects Index.md',
  projects: 'Projects',
  areas: 'Areas',
  people: 'People',
  peopleExcluded: ['People Index', 'PBU Community Members'],
  someday: 'Someday.md',
  ranks: 'Horizons/30,000 ft Goals.md',
  actions: 'Next Actions.md',
  wakePrompt: fs.readFileSync(new URL('../prompts/next-action.md', import.meta.url), 'utf8'),
};

let selection = () => legacy;
export function initOutline(select) { selection = select; }

export function selectOutline(setting, profile) {
  return setting ? setting.enabled && profile || null : legacy;
}

export function outline() {
  return brain.vaultWritable() ? selection() : null;
}

export function outlinePath(field) {
  const rel = outline()?.[field];
  return rel ? brain.corePath(rel) : '';
}

export function schemaKey() {
  return JSON.stringify([brain.brainDir(), brain.brainStatus().head, outline()]);
}

export function directory(field) {
  const rel = outlinePath(field);
  return rel ? path.join(brain.brainDir(), rel) : '';
}
