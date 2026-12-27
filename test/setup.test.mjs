import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanup, freePort, until } from './helpers.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('checkout setup isolates inboxes and reports the active code and data repositories', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-setup-'));
  let proc;
  t.after(() => cleanup(tmp, [proc]));
  const env = {
    ...Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !key.startsWith('APP_AI_') && !key.startsWith('GIT_') && key !== 'NODE_TEST_CONTEXT')),
    HOME: tmp, LOCALAPPDATA: tmp, XDG_DATA_HOME: tmp,
  };
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, stdio: 'ignore' });
  const checkout = name => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    for (const sub of ['server', 'scripts', 'public', 'prompts']) fs.cpSync(path.join(root, sub), path.join(dir, sub), { recursive: true });
    fs.copyFileSync(path.join(root, 'package.json'), path.join(dir, 'package.json'));
    fs.copyFileSync(path.join(root, '.gitignore'), path.join(dir, '.gitignore'));
    git(dir, 'init', '--quiet');
    git(dir, 'remote', 'add', 'origin', 'git@github.com:team/app-ai-fork.git');
    return dir;
  };
  const setup = (cwd, ...args) => spawnSync(process.execPath, ['scripts/setup.mjs', ...args], { cwd, env, encoding: 'utf8' });
  const read = filename => JSON.parse(fs.readFileSync(filename, 'utf8'));
  const pointer = cwd => path.join(cwd, '.app-ai-instance.json');
  const port = await freePort();
  const personal = checkout('personal');
  const team = checkout('team');

  assert.equal(setup(personal, 'fburgerdev/app-ai-data').status, 0);
  const out = setup(team, 'https://github.com/theoater/data.git', '--port', String(port), '--provider', 'chatgpt');
  assert.equal(out.status, 0, out.stderr);
  const { dataDir } = read(pointer(team));
  const personalData = read(pointer(personal)).dataDir;
  assert.notEqual(dataDir, personalData);
  assert.equal(read(path.join(personalData, 'config.json')).dataRepo, 'https://github.com/fburgerdev/app-ai-data.git');
  const config = path.join(dataDir, 'config.json');
  assert.deepEqual(read(config), { dataRepo: 'https://github.com/theoater/data.git', port, defaultChatProvider: 'codex' });
  git(team, 'check-ignore', '.app-ai-instance.json');
  assert.equal(setup(team).status, 0);
  assert.equal(read(pointer(team)).dataDir, dataDir);
  assert.equal(read(config).defaultChatProvider, 'codex');
  assert.equal(setup(team, 'different/data').status, 1);
  assert.equal(read(config).dataRepo, 'https://github.com/theoater/data.git');

  const remote = path.join(tmp, 'data.git');
  git(tmp, 'init', '--quiet', '--bare', '-b', 'main', remote);
  const author = path.join(tmp, 'author');
  git(tmp, 'clone', '--quiet', remote, author);
  fs.writeFileSync(path.join(author, 'state.json'), JSON.stringify({ effort: 'high' }));
  git(author, 'add', 'state.json');
  git(author, '-c', 'user.name=Setup Test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '-m', 'Existing app data');
  git(author, 'push', '--quiet', 'origin', 'HEAD:main');
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(team, 'node_modules'), 'junction');
  proc = spawn(process.execPath, ['server/index.js'], {
    cwd: team, stdio: 'ignore', env: { ...env, APP_AI_FAKE: '1', APP_AI_FAKE_SPEED: '0',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.' + remote + '.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://github.com/theoater/data.git' },
  });
  const base = 'http://127.0.0.1:' + port;
  const state = await until(async () => {
    const response = await fetch(base + '/api/state');
    return response.ok && response.json();
  }, 'the configured instance starts on its saved port');
  assert.equal(state.config.dataDir, dataDir);
  assert.equal(state.config.defaultChatProvider, 'codex');
  assert.equal(state.settings.effort, 'high');
  assert.equal(state.connections.app.repo, 'git@github.com:team/app-ai-fork.git');
  assert.equal(state.connections.data.repo, 'https://github.com/theoater/data.git');

  const laptopHost = 'laptop.test.ts.net:8443';
  const changeHost = (method, host, headers = { 'Sec-Fetch-Site': 'same-origin' }) => fetch(base + '/api/allowed-hosts', {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ host }),
  });
  const viaLaptopHost = () => new Promise((resolve, reject) => {
    http.get(base + '/api/health', { headers: { Host: laptopHost } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(await viaLaptopHost(), 403);
  assert.equal((await changeHost('POST', laptopHost, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await changeHost('POST', '*.test.ts.net')).status, 400);
  const added = await changeHost('POST', 'https://' + laptopHost + '/');
  assert.equal(added.status, 200);
  assert.deepEqual((await added.json()).savedHosts, [laptopHost]);
  assert.equal(await viaLaptopHost(), 200);
  const backedUpHosts = () => JSON.parse(execFileSync('git', ['show', 'main:state.json'], {
    cwd: remote, env, encoding: 'utf8',
  })).allowedHosts;
  await until(() => backedUpHosts()?.includes(laptopHost), 'the new host reaches the data repository');
  assert.equal((await changeHost('DELETE', laptopHost)).status, 200);
  assert.equal(await viaLaptopHost(), 403);
  await until(() => backedUpHosts()?.length === 0, 'removing the host syncs to the data repository');

  const response = await fetch(base + '/api/threads', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Start a new chat.' }),
  });
  assert.equal(response.status, 200);
  const { thread } = await response.json();
  const answered = await until(async () => {
    const { thread: current } = await (await fetch(base + '/api/threads/' + thread.id)).json();
    return current.turnEndedAt && current;
  }, 'the new chat runs with the selected provider');
  assert.equal(answered.preferredProvider, 'codex');
  assert.equal(answered.sessionProvider, 'codex');
});
