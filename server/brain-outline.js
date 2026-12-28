import fs from 'node:fs';
import path from 'node:path';
import * as brain from './brain.js';
import * as legacyParsers from './outline-parsers.js';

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
  const profile = outline();
  // Older personal outline plugins already use this vault layout.
  const rel = profile?.[field] ?? (field === 'causes' && profile?.areas === 'Areas' ? 'Causes' : '');
  return rel ? brain.corePath(rel) : '';
}

// Hooks are synchronous and take the source text. They return the project groups,
// project status/repo, person fields, ranks, or action rows consumed by the host.
// Someday rows also return a zero-based lineIndex for Git blame. An action's text
// keeps its original markup for filing, and show is used for display and labels.
export function parseOutline(hook, text) {
  const parse = outline()?.parsers?.[hook];
  return (typeof parse === 'function' ? parse : legacyParsers[hook])(text);
}

const parserVersions = new WeakMap();
let nextParserVersion = 0;

export function schemaKey() {
  const profile = outline();
  // JSON omits functions. A new plugin revision can keep all the same paths while
  // changing how they are interpreted, so include the loaded parser bundle's identity.
  const parsers = profile?.parsers;
  if (parsers && typeof parsers === 'object' && !parserVersions.has(parsers)) parserVersions.set(parsers, ++nextParserVersion);
  return JSON.stringify([brain.brainDir(), brain.brainStatus().head, profile, parserVersions.get(parsers)]);
}

export function directory(field) {
  const rel = outlinePath(field);
  return rel ? path.join(brain.brainDir(), rel) : '';
}
