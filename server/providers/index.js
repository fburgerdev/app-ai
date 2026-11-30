// The AI providers a turn can run on. Each adapter runs one turn and reports it as the
// app's events; the contract is in docs/providers.md. Today there is one, Claude; a
// second (OpenAI's Codex, for ChatGPT) goes in beside it.

import * as claude from './claude.js';

export const DEFAULT_PROVIDER = 'claude';

// Looked up at call time, so a provider module may import from the app freely.
const registry = () => ({ claude });

export const providerNames = () => Object.keys(registry());

export function getProvider(name = DEFAULT_PROVIDER) {
  const all = registry();
  const p = all[name || DEFAULT_PROVIDER];
  if (!p) throw new Error(`Unknown AI provider "${name}". Known: ${Object.keys(all).join(', ')}.`);
  return p;
}
