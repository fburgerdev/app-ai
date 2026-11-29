// Code Kit (repo fburgerdev/app-code-kit) runs alongside the app: started with it on
// http://localhost:4600, started again if it stops, and kept on GitHub's main like Video Kit.
//
// It shows every repo of Florian's here that has an architecture folder: its documents, and its app
// played at main or at any thread's branch, with his comments written into the session's log for the
// next thread to read. It reads the copies in the repos folder only to see which repos there are;
// everything else comes from a mirror of its own, so it never gets in a thread's way.
//
// Florian, 29-11-2026: "in another app, the cruise game can be opened (as any repository) where i can
// observe the state of the repo, as with the video kit", and "make it a button i can click and open
// the app (change in app-ai) like for the video kit".

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA_DIR, log } from './config.js';
import { git } from './git.js';
import { isAway } from './repair.js';

const KIT = 'app-code-kit';
const CHECK_MS = 3 * 60_000;

let config;
let child = null;
let stopped = false;
let restarts = 0;
let restartNow = false;   // a new version is there: start again at once, not after a pause

// Code Kit runs from a copy of its own on GitHub's main, never from the copy threads work in.
const RUN_DIR = () => config.codeKit?.dir || path.join(DATA_DIR, 'codekit');
const owner = () => config.github?.owner || 'fburgerdev';
const kitPort = () => Number(config.codeKit?.port) || 4600;
export const codeKitUrl = () => `http://localhost:${kitPort()}`;

export function initCodeKit(cfg) {
  config = cfg;
  if (config.fake || config.codeKit?.enabled === false) return;
  setTimeout(() => { start().catch((err) => log(`code kit: could not start: ${err.message}`)); }, 4000).unref?.();
  setInterval(() => { updateKit().catch((err) => { if (!isAway(err)) log(`code kit: could not look for a new version: ${err.message}`); }); }, CHECK_MS).unref?.();
  process.on('exit', () => { stopped = true; child?.kill(); });
}

// For the tests: the settings, without starting anything.
export function _configure(cfg) { config = cfg; }

async function alreadyRunning() {
  try {
    const r = await fetch(`http://127.0.0.1:${kitPort()}/api/repos`, { signal: AbortSignal.timeout(5000) });
    return r.ok;
  } catch { return false; }
}

// The copy Code Kit runs from, cloned if missing and set to GitHub's main. True when it changed.
let updating = null;
export function updateKit() {
  updating ||= (async () => {
    const dir = RUN_DIR();
    const url = `${config.repoBase.replace(/\/$/, '')}/${owner()}/${KIT}.git`;
    if (!fs.existsSync(path.join(dir, '.git'))) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await git(path.dirname(dir), ['clone', '--quiet', url, dir], { timeout: 300_000 });
      log(`code kit: cloned into ${dir}`);
      return true;
    }
    await git(dir, ['fetch', '--quiet', '--prune', 'origin'], { timeout: 120_000 });
    await git(dir, ['remote', 'set-head', 'origin', '--auto']).catch(() => {});
    const base = (await git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => 'origin/main')).trim();
    const want = (await git(dir, ['rev-parse', base])).trim();
    const have = (await git(dir, ['rev-parse', 'HEAD']).catch(() => '')).trim();
    if (want === have) return false;
    await git(dir, ['checkout', '--quiet', '--force', '-B', base.replace(/^origin\//, ''), base]);
    await git(dir, ['clean', '-fdq']).catch(() => {});
    log(`code kit: updated to ${want.slice(0, 7)}`);
    if (child) { restartNow = true; child.kill(); }
    // Not running, because the version before could not start (no server.mjs yet): this one may.
    else if (!stopped && !starting && config.codeKit?.enabled !== false && !config.fake) setTimeout(() => start().catch((e) => log(`code kit: could not start: ${e.message}`)), 500).unref?.();
    return true;
  })().finally(() => { updating = null; });
  return updating;
}

let starting = false;
async function start() {
  if (stopped || child || starting) return;
  starting = true;
  try { await launch(); } finally { starting = false; }
}

async function launch() {
  await updateKit().catch((err) => log(`code kit: could not update its copy: ${err.message}`));
  const dir = RUN_DIR();
  if (await alreadyRunning()) {
    // Started by hand (start.cmd): left alone, and looked at again later in case it is closed.
    setTimeout(() => start().catch(() => {}), 5 * 60_000).unref?.();
    return;
  }
  if (!fs.existsSync(path.join(dir, 'server.mjs'))) throw new Error(`${owner()}/${KIT} has no server.mjs`);
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: dir,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      PORT: String(kitPort()),
      CODEKIT_ROOTS: path.join(config.reposDir, owner()),
      CODEKIT_DATA: path.join(DATA_DIR, 'codekit-data'),
    },
  });
  let err = '';
  child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  const at = Date.now();
  log(`code kit: running at ${codeKitUrl()}`);
  child.on('exit', (code) => {
    child = null;
    if (stopped) return;
    if (restartNow) {
      restartNow = false;
      log('code kit: starting again on the new version');
      setTimeout(() => start().catch((e) => log(`code kit: could not start: ${e.message}`)), 500).unref?.();
      return;
    }
    if (Date.now() - at > 10 * 60_000) restarts = 0;
    restarts += 1;
    const wait = Math.min(10 * 60_000, 5000 * 2 ** Math.min(restarts, 7));
    log(`code kit: stopped (${code})${err ? `: ${err.trim().split('\n').at(-1)}` : ''}; starting again in ${Math.round(wait / 1000)} s`);
    setTimeout(() => start().catch((e) => log(`code kit: could not start: ${e.message}`)), wait).unref?.();
  });
}
