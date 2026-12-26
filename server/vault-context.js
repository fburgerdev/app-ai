import { createHash } from 'node:crypto';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { libraryName } from './plugin-libraries.js';

export const VAULT_PLUGIN = 'vault-context';

export function legacyVault(config) {
  const { brainRepo, brainBranch, brainDir, preload, hiddenPaths, protectedPaths } = config;
  return { brainRepo, brainBranch, brainDir, preload, hiddenPaths, protectedPaths, vaultReadOnly: false };
}

export function vaultProfile(legacy, setting, installed) {
  // Keep config.json connections working until they are adopted by the plugin.
  if (!setting) return legacy;
  if (!installed || !setting.enabled) return { ...legacy, brainRepo: '' };
  const data = setting.data;
  if (!data?.repo) return { ...legacy, preload: data?.preload ?? legacy.preload };
  let repo;
  try { repo = libraryName(data.repo); } catch { return { ...legacy, brainRepo: '' }; }
  const branch = data.branch || 'main';
  const identity = createHash('sha256').update(JSON.stringify([repo, branch])).digest('hex');
  return {
    brainRepo: `https://github.com/${repo}.git`,
    brainBranch: branch,
    brainDir: path.join(DATA_DIR, 'vault-checkouts', identity),
    preload: data.preload || [],
    hiddenPaths: ['.obsidian'],
    protectedPaths: [],
    vaultReadOnly: true,
  };
}
