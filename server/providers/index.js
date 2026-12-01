// The AI providers a turn can run on. Each adapter runs one turn and reports it as the
// app's events; the contract is in docs/providers.md. Claude runs everything; ChatGPT
// (OpenAI's Codex) runs the small jobs without tools when Settings → General says so.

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

// Which provider a turn runs on: the one it names, else ChatGPT for the small jobs
// without tools when `background` (state.js) says 'codex', else Claude.
export function chooseProvider({ provider, mode, background = DEFAULT_PROVIDER }) {
  if (provider) return { name: provider, chosen: false };
  if (background && background !== DEFAULT_PROVIDER && (registry()[background]?.MODES || []).includes(mode)) return { name: background, chosen: true };
  return { name: DEFAULT_PROVIDER, chosen: false };
}

// The AI a thread's turn runs on (runner.js): what its quick select button says, except
// where only Claude may run: a brain update files into the vault, and a stack's subthreads
// (`stackOf`) are built on Claude. Florian's yes, 01-12-2026: ChatGPT per thread.
export function threadProvider(tier, thread) {
  if (tier?.provider !== 'codex') return DEFAULT_PROVIDER;
  if (thread?.filesItself || thread?.stackOf || thread?.kind === 'brain-update') return DEFAULT_PROVIDER;
  return 'codex';
}
