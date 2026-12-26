// The app's own clone of the brain vault.
//
// In the Claude app every session clones the vault from scratch. Here there is one clone
// that stays on disk, and the app, not Claude, keeps it current:
//
//   - before a turn starts, the clone is brought up to GitHub's state (at most once a
//     minute, a few hundred milliseconds when nothing changed);
//   - threads only read it. Several can run at once without stepping on each other;
//   - one job at a time writes it: the brain update, which commits and pushes.
//
// GitHub stays the ground truth. Nothing else may write this folder, so anything found
// changed outside a brain update is thrown away. (A thread that changes the vault's
// structure or rules does it in its own copy of the vault's repo, like any repo, and
// the app merges it on GitHub; this clone picks it up with its next refresh.)

import { isAway, report } from './repair.js';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitOk } from './git.js';
import { log, vaultRulesFolder } from './config.js';
import { containsSecret, redact, refreshSecrets, secretNames } from './secrets.js';

let config;
let chain = Promise.resolve(); // serialises every git operation on the clone
let lastRefresh = 0;
let writer = null; // name of the job that currently owns the working tree

const status = { ready: false, head: '', error: '', refreshedAt: 0, unpushed: 0 };

export function initBrain(cfg) {
  config = cfg;
}

// Runtime config always has a repo string. Direct callers can supply a local
// vault directory for read-only inspection without a remote.
export const vaultEnabled = () => config?.brainRepo !== '';
export const vaultWritable = () => vaultEnabled() && !config?.vaultReadOnly;

export function brainStatus() {
  const remote = String(config?.brainRepo || '');
  const github = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(remote);
  return {
    ...status, enabled: vaultEnabled(), writable: vaultWritable(), repo: github ? `https://github.com/${github[1]}` : '',
    notes: config?.vaultReadOnly && vaultEnabled() ? config.preload : [],
    writing: Boolean(writer),
  };
}

export const brainDir = () => vaultEnabled() ? config?.brainDir : '';

// The vault's folders. `Core/` holds the dense, current facts that are read by default
// (it was called `Brain/` until 17-11-2026; a clone that still has the old folder keeps
// working). `Threads/` holds every thread as the app exports it, and `Archive/` the
// notes of finished projects: both are only searched, never read by default.
export const THREADS_FOLDER = 'Threads';
export const ARCHIVE_FOLDER = 'Archive';
export function coreName() {
  const dir = brainDir();
  if (dir && !fs.existsSync(path.join(dir, 'Core')) && fs.existsSync(path.join(dir, 'Brain'))) return 'Brain';
  return 'Core';
}
export const corePath = (rel = '') => (rel ? `${coreName()}/${rel}` : coreName());

function serial(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

// Check again inside the Git queue: a turn or writer can start while we wait.
export function changeVault(select, busy, onChange) {
  return serial(() => {
    const next = select();
    if (Object.entries(next).every(([key, value]) => JSON.stringify(config[key]) === JSON.stringify(value))) return 'unchanged';
    if (writer || busy()) return 'busy';
    Object.assign(config, next);
    Object.assign(status, { ready: false, head: '', error: '', refreshedAt: 0, unpushed: 0 });
    clearTimeout(retryTimer);
    lastRefresh = netFails = netSince = 0;
    noteIndex = { head: null, byName: new Map(), at: 0 };
    onChange();
    return 'changed';
  });
}

async function head() {
  return (await git(config.brainDir, ['rev-parse', '--short', 'HEAD'])).trim();
}

// Paths Claude must never read (the Scratchpad) or has no use for are left out of the
// clone's working folder altogether, with git's sparse checkout. They stay in the
// repository and on GitHub untouched; they are just never written to this disk, so no
// run can read or change them.
async function applyHiddenPaths() {
  const hidden = config.hiddenPaths || [];
  if (!hidden.length) {
    await gitOk(config.brainDir, ['sparse-checkout', 'disable']);
    return;
  }
  const patterns = ['/*', ...hidden.map((p) => `!/${p.replace(/^\/+|\/+$/g, '')}`)];
  await git(config.brainDir, ['sparse-checkout', 'set', '--no-cone', '--', ...patterns]);
}

export function ensureClone() {
  if (!vaultEnabled()) return Promise.resolve(brainStatus());
  return serial(async () => {
    if (!vaultEnabled()) return brainStatus();
    try {
      if (!fs.existsSync(path.join(config.brainDir, '.git'))) {
        fs.mkdirSync(path.dirname(config.brainDir), { recursive: true });
        log(`cloning ${config.brainRepo}`);
        await git(path.dirname(config.brainDir), [
          'clone', '--no-checkout', '--branch', config.brainBranch, config.brainRepo, config.brainDir,
        ], { timeout: 600_000 });
        await applyHiddenPaths();
        await git(config.brainDir, ['checkout', '--quiet', config.brainBranch]);
      } else {
        await applyHiddenPaths();
      }
      status.head = await head();
      status.ready = true;
      status.error = '';
    } catch (err) {
      status.ready = false;
      status.error = `The brain could not be cloned: ${err.message}`;
      log(status.error);
    }
    return brainStatus();
  });
}

// Brings the clone up to GitHub's state. Skipped while a brain update owns the tree.
// Never throws: offline, the threads simply work on the last state the laptop saw.
let netFails = 0;
let netSince = 0;
let retryTimer = null;
let onRetried = null; // tells the page when a quiet retry got through
export const onBrainRetried = (fn) => { onRetried = fn; };

export function refresh({ force = false } = {}) {
  if (!vaultEnabled()) return Promise.resolve(brainStatus());
  return serial(async () => {
    if (!vaultEnabled() || !status.ready || writer) return brainStatus();
    if (!force && Date.now() - lastRefresh < 60_000) return brainStatus();
    lastRefresh = Date.now();
    const dir = config.brainDir;
    const branch = config.brainBranch;
    try {
      // Threads must not write here. Whatever did: discard it.
      const dirty = (await git(dir, ['status', '--porcelain'])).trim();
      if (dirty) {
        log(`brain clone had stray changes, discarding:\n${dirty}`);
        await git(dir, ['reset', '--hard', 'HEAD']);
        await git(dir, ['clean', '-fd']);
      }
      await git(dir, ['fetch', '--quiet', 'origin', branch]);
      const [ahead, behind] = (await git(dir, ['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`]))
        .trim().split(/\s+/).map(Number);
      if (behind > 0 && ahead === 0) {
        await git(dir, ['merge', '--ff-only', '--quiet', `origin/${branch}`]);
      } else if (ahead > 0 && !config.vaultReadOnly) {
        // A brain update committed but could not push (offline). Try again now.
        if (behind > 0) await rebaseOnto(dir, branch);
        await git(dir, ['push', '--quiet', 'origin', `HEAD:${branch}`]);
      }
      status.unpushed = 0;
      status.head = await head();
      status.refreshedAt = Date.now();
      status.error = '';
      netSince = 0;
      netFails = 0;
    } catch (err) {
      if (isAway(err)) {
        // The network is away (the laptop just woke), or the fetch was stopped by its
        // timeout because the laptop slept in the middle of it: try again by itself, with
        // growing pauses, and say nothing unless it lasts.
        netFails += 1;
        netSince ||= Date.now();
        const wait = Math.min(120_000, 10_000 * 2 ** Math.min(netFails - 1, 4));
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => refresh({ force: true }).then(() => onRetried?.()), wait);
        retryTimer.unref?.();
        if (netFails === 1) log(`brain: GitHub is not reachable; trying again by itself (${err.message.slice(-80)})`);
        if (Date.now() - netSince > 10 * 60_000) status.error = 'GitHub has not been reachable for more than ten minutes. The app keeps trying; the brain here may be behind.';
        return brainStatus();
      }
      status.error = `The brain could not be brought up to date: ${err.message}`;
      log(status.error);
      report('bringing the brain up to date', err.message);
      try {
        status.unpushed = Number((await git(dir, ['rev-list', '--count', `origin/${branch}..HEAD`])).trim());
      } catch { /* leave as is */ }
    }
    return brainStatus();
  });
}

async function rebaseOnto(dir, branch) {
  try {
    await git(dir, ['rebase', '--quiet', `origin/${branch}`]);
  } catch (err) {
    await gitOk(dir, ['rebase', '--abort']);
    throw new Error(`the app's commit conflicts with a newer one on GitHub (${err.message})`);
  }
}

// Gives one job the working tree. While it runs, refresh() leaves the clone alone.
export async function withWriter(name, fn) {
  if (!vaultWritable()) throw new Error('No writable vault is connected.');
  if (writer) throw new Error(`"${writer}" is already writing the brain`);
  writer = name;
  try {
    return await fn();
  } finally {
    writer = null;
    lastRefresh = 0;
  }
}

// Takes the working tree for `name`, waiting while someone else writes. The brain update
// and the turns of its own thread (which file Florian's answers, 23-11-2026) use this,
// so either waits for the other. Returns the function that gives the tree back.
export async function takeWriter(name, { onWait } = {}) {
  let told = false;
  while (writer) {
    if (!told) { told = true; onWait?.(writer); }
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!vaultWritable()) throw new Error('No writable vault is connected.');
  writer = name;
  return () => {
    if (writer !== name) return;
    writer = null;
    lastRefresh = 0;
  };
}

// Called by the brain update, inside withWriter: start from GitHub's current state.
export function pullForWriting() {
  return serial(async () => {
    const dir = config.brainDir;
    const branch = config.brainBranch;
    const dirty = (await git(dir, ['status', '--porcelain'])).trim();
    if (dirty) {
      log(`brain clone had stray changes before a brain update, discarding:\n${dirty}`);
      await git(dir, ['reset', '--hard', 'HEAD']);
      await git(dir, ['clean', '-fd']);
    }
    await git(dir, ['fetch', '--quiet', 'origin', branch]);
    const [ahead, behind] = (await git(dir, ['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`]))
      .trim().split(/\s+/).map(Number);
    if (behind > 0 && ahead === 0) await git(dir, ['merge', '--ff-only', '--quiet', `origin/${branch}`]);
    else if (behind > 0) await rebaseOnto(dir, branch);
    status.head = await head();
  });
}

// Commits whatever the brain update changed and pushes it. Returns null when nothing
// changed. Protected paths are put back first, whatever the run did to them.
export function commitAndPush({ subject, body }) {
  return serial(async () => {
    const dir = config.brainDir;
    const branch = config.brainBranch;
    const restored = [];
    for (const p of config.protectedPaths) {
      const spec = `:(literal)${p}`;
      const touched = (await git(dir, ['status', '--porcelain', '--', spec])).trim();
      if (!touched) continue;
      restored.push(p);
      await gitOk(dir, ['checkout', 'HEAD', '--', spec]);
      await gitOk(dir, ['clean', '-fdq', '--', spec]);
    }
    if (restored.length) log(`brain update touched protected paths, put back: ${restored.join(', ')}`);

    await git(dir, ['add', '-A']);
    if (await gitOk(dir, ['diff', '--cached', '--quiet'])) return null;

    // The last check: a secret value still in a staged text file is replaced by its
    // placeholder before it is committed, and the report names the file.
    const redacted = await redactStaged(dir);
    if (redacted.length) {
      log(`brain update: a secret value was in ${redacted.join(', ')}; replaced by its placeholder before committing`);
      await git(dir, ['add', '-A']);
    }

    const files = (await git(dir, ['diff', '--cached', '--name-status', '--no-renames', '-z']))
      .split('\0').filter(Boolean);
    const changes = [];
    for (let i = 0; i + 1 < files.length; i += 2) changes.push({ change: files[i], path: files[i + 1] });

    await git(dir, ['commit', '--quiet', '-m', subject, '-m', body]);
    const commit = await head();
    status.head = commit;

    let pushed = false;
    let pushError = '';
    for (let attempt = 0; attempt < 2 && !pushed; attempt += 1) {
      try {
        await git(dir, ['push', '--quiet', 'origin', `HEAD:${branch}`]);
        pushed = true;
      } catch (err) {
        pushError = err.message;
        try {
          await git(dir, ['fetch', '--quiet', 'origin', branch]);
          await rebaseOnto(dir, branch);
        } catch (inner) {
          pushError = inner.message;
          break;
        }
      }
    }
    status.unpushed = pushed ? 0 : 1;
    status.head = await head();
    return { commit: status.head, pushed, pushError, changes, restored, redacted };
  });
}

// Staged text files (added or changed) that held a secret value, redacted in place.
const TEXT_PATH = /\.(md|txt|csv|json|jsonl|html?|ya?ml)$/i;
export async function redactStaged(dir) {
  await refreshSecrets();
  if (!secretNames().length) return [];
  const staged = (await git(dir, ['diff', '--cached', '--name-only', '--diff-filter=AM', '--no-renames', '-z'])).split('\0').filter(Boolean);
  const out = [];
  for (const rel of staged) {
    if (!TEXT_PATH.test(rel)) continue;
    const file = path.join(dir, ...rel.split('/'));
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (!containsSecret(text)) continue;
    fs.writeFileSync(file, redact(text));
    out.push(rel);
  }
  return out;
}

// ---------- reading the vault for the interface ----------

function insideVault(rel) {
  const full = path.resolve(config.brainDir, rel);
  const root = path.resolve(config.brainDir) + path.sep;
  if (!full.startsWith(root)) return null;
  if (full.toLowerCase().split(path.sep).includes('.git')) return null;
  try {
    const realRoot = fs.realpathSync(config.brainDir) + path.sep;
    const real = fs.realpathSync(full);
    return real.startsWith(realRoot) && !real.toLowerCase().split(path.sep).includes('.git') ? real : null;
  } catch { return null; }
}

export function readVaultFile(rel) {
  if (!vaultEnabled()) return null;
  const full = insideVault(rel);
  if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  return { path: path.relative(config.brainDir, path.resolve(config.brainDir, rel)).split(path.sep).join('/'), full };
}

// A thread's file by the thread's id ([[Threads/<id>|title]]): the id stays when the thread
// is renamed and its file with it. Looked up anew each time, since a link is clicked rarely.
function threadById(id) {
  const dir = path.join(config.brainDir, THREADS_FOLDER);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    let text = '';
    try { text = fs.readFileSync(path.join(dir, name), 'utf8').slice(0, 2000); } catch { continue; }
    if (/^Thread:\s*(\S+)\s*$/m.exec(text)?.[1] === id) return { path: `${THREADS_FOLDER}/${name}`, full: path.join(dir, name) };
  }
  return null;
}

let noteIndex = { head: null, byName: new Map(), at: 0 };

function indexNotes() {
  const byName = new Map();
  const visit = (dir, top = false) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === '.obsidian') continue;
      // Already visited first, or never a link's target: a thread's title must not
      // stand in for a note of the same name.
      if (top && (entry.name === coreName() || entry.name === THREADS_FOLDER)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else {
        const key = entry.name.replace(/\.md$/i, '').toLowerCase();
        if (!byName.has(key)) byName.set(key, full);
      }
    }
  };
  // The current notes win over everything else of the same name (an archived project
  // whose name is in use again, a file kept for reference).
  visit(path.join(config.brainDir, coreName()));
  visit(config.brainDir, true);
  noteIndex = { head: status.head, byName, at: Date.now() };
}

// Resolves an Obsidian link target ("Next Actions" or a path)
// to a file in the vault, the way Obsidian does: by file name, wherever it sits.
export function resolveWikilink(target) {
  if (!vaultEnabled() || !status.ready) return null;
  const clean = target.split('#')[0].split('|')[0].trim();
  if (!clean) return null;
  for (const candidate of [clean, `${clean}.md`]) {
    const direct = readVaultFile(candidate);
    if (direct) return direct;
  }
  if (clean.startsWith(`${THREADS_FOLDER}/`)) {
    const id = clean.slice(THREADS_FOLDER.length + 1);
    if (/^[a-z0-9]+$/.test(id)) return threadById(id);
  }
  const base = clean.split('/').pop().replace(/\.md$/i, '').toLowerCase();
  if (noteIndex.head !== status.head) indexNotes();
  let full = noteIndex.byName.get(base);
  // The index is kept per commit, but files also move without one (a brain update that
  // is still writing renames a note): an entry whose file is gone means the index is old.
  // The other half: the note's new name is not in the index yet. Only a brain update
  // moves files without a commit, so only while one is writing is a miss looked at
  // again, and not more often than every two seconds.
  if ((full && !fs.existsSync(full)) || (!full && writer && Date.now() - noteIndex.at > 2000)) {
    indexNotes();
    full = noteIndex.byName.get(base);
  }
  if (!full) return null;
  return readVaultFile(path.relative(config.brainDir, full));
}

// The vault files that go into every thread's instructions.
export function readPreload() {
  if (!vaultEnabled()) return [];
  const out = [];
  for (const rel of config.preload || []) {
    const current = config.vaultReadOnly ? rel : rel.replace(/^(?:Claude|Agent)\//, () => vaultRulesFolder(config.brainDir) + '/');
    const file = readVaultFile(current);
    if (!file) continue;
    out.push({ path: file.path, text: fs.readFileSync(file.full, 'utf8') });
  }
  return out;
}

// The files a running brain update has changed or added so far, as vault paths.
export function changedPaths() {
  return serial(async () => {
    const out = await git(config.brainDir, ['status', '--porcelain', '-z', '--untracked-files=all']);
    const paths = [];
    const parts = out.split('\0');
    for (let i = 0; i < parts.length; i += 1) {
      if (!parts[i]) continue;
      paths.push(parts[i].slice(3));
      if (/^[RC]/.test(parts[i])) i += 1; // the old name of a renamed file follows
    }
    return paths;
  });
}

// Throws away whatever is uncommitted in the clone (a brain update that failed midway).
export function discardChanges() {
  return serial(async () => {
    await gitOk(config.brainDir, ['reset', '--hard', 'HEAD']);
    await gitOk(config.brainDir, ['clean', '-fd']);
  });
}
