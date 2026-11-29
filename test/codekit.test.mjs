// Code Kit runs from its own copy of app-code-kit's main, which follows GitHub (as Video Kit does).
// Against a bare repo on disk playing GitHub.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { updateKit, codeKitUrl, _configure } from '../server/codekit.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-codekit-'));
const hub = path.join(dir, 'hub');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

test('Code Kit runs from its own copy of main, which follows GitHub', async () => {
  const remote = path.join(hub, 'fburgerdev', 'app-code-kit.git');
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  git(dir, 'init', '--bare', '-b', 'main', remote);
  const seed = path.join(dir, 'seed');
  git(dir, 'clone', remote, seed);
  fs.writeFileSync(path.join(seed, 'server.mjs'), '// v1\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'v1');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');

  const run = path.join(dir, 'kit-run');
  const kitFile = () => fs.readFileSync(path.join(run, 'server.mjs'), 'utf8').trim();
  _configure({ repoBase: hub, github: { owner: 'fburgerdev' }, codeKit: { dir: run, port: 4655 } });
  assert.equal(codeKitUrl(), 'http://localhost:4655');
  assert.equal(await updateKit(), true);
  assert.equal(kitFile(), '// v1');
  assert.equal(await updateKit(), false);
  fs.writeFileSync(path.join(seed, 'server.mjs'), '// v2\n');
  git(seed, 'commit', '-qam', 'v2');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  fs.writeFileSync(path.join(run, 'stray.txt'), 'left behind');
  assert.equal(await updateKit(), true);
  assert.equal(kitFile(), '// v2');
  assert.equal(fs.existsSync(path.join(run, 'stray.txt')), false);
});

test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps files a moment */ } });
