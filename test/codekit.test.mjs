// Code Kit runs from its own copy of app-code-kit's main, which follows GitHub (as Video Kit does).
// Against a bare repo on disk playing GitHub.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCompanionRuntime, updateCompanionCheckout } from '../server/companion-apps.js';
import { freePort, until } from './helpers.mjs';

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
  assert.equal(await updateCompanionCheckout(run, remote), true);
  assert.equal(kitFile(), '// v1');
  assert.equal(await updateCompanionCheckout(run, remote), false);
  fs.writeFileSync(path.join(seed, 'server.mjs'), '// v2\n');
  git(seed, 'commit', '-qam', 'v2');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  fs.writeFileSync(path.join(run, 'stray.txt'), 'left behind');
  assert.equal(await updateCompanionCheckout(run, remote), true);
  assert.equal(kitFile(), '// v2');
  assert.equal(fs.existsSync(path.join(run, 'stray.txt')), true);
});

test('a companion process starts when enabled and stops when disabled or removed', async t => {
  const remote = path.join(hub, 'service.git');
  const seed = path.join(dir, 'service-seed');
  git(dir, 'init', '--bare', '-b', 'main', remote);
  git(dir, 'clone', remote, seed);
  fs.writeFileSync(path.join(seed, 'server.mjs'), `
    import http from 'node:http';
    http.createServer((req, res) => res.end('companion')).listen(Number(process.env.PORT), process.env.HOST);
  `);
  const icon = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  fs.mkdirSync(path.join(seed, 'public'));
  fs.writeFileSync(path.join(seed, 'public', 'icon.svg'), icon);
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'service');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  const port = await freePort();
  const runtime = createCompanionRuntime({
    resolve: app => ({ ...app, url: remote, dir: path.join(dir, 'service-run') }),
    log: () => {},
  });
  t.after(() => runtime.reconcile([]));
  const app = { id: 'test-app', name: 'Test app', enabled: true, port };
  const url = `http://127.0.0.1:${port}`;
  await runtime.reconcile([]);
  await assert.rejects(fetch(url));
  await runtime.reconcile([app]);
  await until(async () => (await (await fetch(url)).text()) === 'companion', 'companion startup', 3000);
  const asset = await runtime.icon(app.id);
  assert.equal(fs.readFileSync(asset.file, 'utf8'), icon);
  assert.ok(asset.version);
  await runtime.reconcile([{ ...app, enabled: false }]);
  assert.equal(await runtime.icon(app.id), null);
  await assert.rejects(fetch(url));
  await runtime.reconcile([app]);
  await until(async () => (await (await fetch(url)).text()) === 'companion', 'companion restart', 3000);
  await runtime.reconcile([]);
  await assert.rejects(fetch(url));
});

test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps files a moment */ } });
