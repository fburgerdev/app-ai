// The AI providers a turn can run on. Each adapter runs one turn and reports it as the
// app's events. The contract is in docs/providers.md.

import * as claude from './claude.js';
import * as codex from './codex.js';

export const DEFAULT_PROVIDER = 'claude';

// Looked up at call time, so a provider module may import from the app freely.
// `standIns` lets a test put a provider of its own in place of a real one.
const standIns = {};
const registry = () => ({ claude, codex, ...standIns });
export function setStandIn(name, impl) {
  if (impl) standIns[name] = impl;
  else delete standIns[name];
}

export const providerNames = () => Object.keys(registry());

export function getProvider(name = DEFAULT_PROVIDER) {
  const all = registry();
  const p = all[name || DEFAULT_PROVIDER];
  if (!p) throw new Error(`Unknown AI provider "${name}". Known: ${Object.keys(all).join(', ')}.`);
  return p;
}

// An explicit provider wins. Automatic jobs can use any mode the configured adapter supports.
export function chooseProvider({ provider, mode, background = DEFAULT_PROVIDER }) {
  if (provider) return { name: provider, chosen: false };
  const adapter = registry()[background];
  if (background !== DEFAULT_PROVIDER && (adapter?.MODES?.includes(mode) || adapter?.THREAD_MODES?.includes(mode))) return { name: background, chosen: true };
  return { name: DEFAULT_PROVIDER, chosen: false };
}

// Both Quick select and Auto provide the tier for the turn.
export function threadProvider(tier) {
  return tier?.provider || DEFAULT_PROVIDER;
}
