import fs from 'node:fs/promises';
import path from 'node:path';
import { git } from './git.js';

const REPO = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const REVISION = /^[a-f0-9]{40}$/;

export function libraryName(input) {
  const name = String(input ?? '').trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '').toLowerCase();
  if (!REPO.test(name) || /\/\.{1,2}$/.test(name)) throw new Error('Enter a GitHub repository as owner/name or an HTTPS GitHub link.');
  return name;
}

export function librarySettings(input) {
  if (!Array.isArray(input)) return [];
  return input.filter(entry => {
    try { return libraryName(entry?.repo) === entry.repo && REVISION.test(entry.revision); }
    catch { return false; }
  });
}

export function libraryCheckouts(root, runGit = git) {
  return async (repo, pinned = '') => {
    const parent = path.join(root, libraryName(repo));
    const cached = pinned && path.join(parent, pinned);
    if (pinned && !REVISION.test(pinned)) throw new Error('Invalid library revision.');
    if (cached && (await fs.lstat(cached).catch(() => null))?.isDirectory()) return { dir: cached, revision: pinned };
    await fs.mkdir(parent, { recursive: true });
    const temp = await fs.mkdtemp(path.join(parent, '.install-'));
    const run = (args) => runGit(temp, ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', ...args], { timeout: 25_000 });
    try {
      await run(['clone', '--quiet', '--no-checkout', '--no-recurse-submodules', `https://github.com/${repo}.git`, '.']);
      if (pinned) {
        try { await run(['cat-file', '-e', `${pinned}^{commit}`]); }
        catch { await run(['fetch', '--quiet', '--no-recurse-submodules', 'origin', pinned]); }
      }
      const revision = pinned || (await run(['rev-parse', 'HEAD'])).trim();
      if (!REVISION.test(revision)) throw new Error('The library did not return a Git commit.');
      await run(['checkout', '--quiet', '--detach', revision]);
      const dir = path.join(parent, revision);
      try { await fs.rename(temp, dir); }
      catch (error) {
        if (!(await fs.lstat(dir).catch(() => null))?.isDirectory()) throw error;
      }
      return { dir, revision };
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  };
}
