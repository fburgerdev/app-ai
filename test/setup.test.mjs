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
  const dataDir = path.join(team, '.app-data');
  const personalData = path.join(personal, '.app-data');
  assert.notEqual(dataDir, personalData);
  assert.equal(fs.existsSync(pointer(team)), false);
  assert.equal(fs.existsSync(pointer(personal)), false);
  assert.equal(read(path.join(personalData, 'config.json')).dataRepo, 'https://github.com/fburgerdev/app-ai-data.git');
  const config = path.join(dataDir, 'config.json');
  assert.deepEqual(read(config), { dataRepo: 'https://github.com/theoater/data.git', port, defaultChatProvider: 'codex' });
  git(team, 'check-ignore', '.app-ai-instance.json');
  git(team, 'check-ignore', '.app-data/config.json');
  assert.equal(setup(team).status, 0);
  assert.equal(read(config).defaultChatProvider, 'codex');
  assert.equal(setup(team, 'different/data').status, 1);
  assert.equal(read(config).dataRepo, 'https://github.com/theoater/data.git');

  const legacy = checkout('legacy');
  const oldData = path.join(tmp, 'old-app-data');
  fs.mkdirSync(oldData);
  fs.writeFileSync(pointer(legacy), JSON.stringify({ dataDir: oldData }));
  const oldConfig = { dataRepo: 'https://github.com/legacy/data.git', port };
  fs.writeFileSync(path.join(oldData, 'config.json'), JSON.stringify(oldConfig));
  fs.writeFileSync(path.join(oldData, 'state.json'), '{"effort":"low"}');
  assert.equal(setup(legacy).status, 0);
  assert.equal(read(pointer(legacy)).dataDir, oldData);
  git(oldData, 'init', '--quiet');
  git(oldData, 'add', 'state.json');
  git(oldData, '-c', 'user.name=Setup Test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '-m', 'Local data');
  const worktree = path.join(oldData, 'local-worktree');
  git(oldData, 'worktree', 'add', '--quiet', '-b', 'local-work', worktree);
  const unsaved = path.join(worktree, 'unsaved.txt');
  fs.writeFileSync(unsaved, 'Only on this device');
  fs.symlinkSync(worktree, path.join(oldData, 'shared-work'), 'junction');

  const busy = http.createServer();
  await new Promise(resolve => busy.listen(port, '127.0.0.1', resolve));
  try {
    const refused = setup(legacy, '--migrate-data');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Stop the instance/);
  } finally { await new Promise(resolve => busy.close(resolve)); }
  const migrated = setup(legacy, '--migrate-data');
  assert.equal(migrated.status, 0, migrated.stderr);
  const migratedDir = path.join(legacy, '.app-data');
  assert.equal(fs.existsSync(pointer(legacy)), false);
  assert.deepEqual(read(path.join(migratedDir, 'config.json')), oldConfig);
  assert.deepEqual(read(path.join(migratedDir, 'state.json')), read(path.join(oldData, 'state.json')));
  const gitDir = dir => execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: dir, env, encoding: 'utf8' }).trim();
  assert.equal(path.normalize(gitDir(worktree)), path.join(oldData, '.git', 'worktrees', 'local-worktree'));
  assert.equal(path.normalize(gitDir(path.join(migratedDir, 'local-worktree'))),
    path.join(migratedDir, '.git', 'worktrees', 'local-worktree'));
  fs.writeFileSync(unsaved, 'Changed in the backup after migration');
  assert.equal(fs.readFileSync(path.join(migratedDir, 'shared-work', 'unsaved.txt'), 'utf8'), 'Only on this device');
  assert.equal(setup(legacy).status, 0);

  const collision = checkout('collision');
  fs.writeFileSync(pointer(collision), JSON.stringify({ dataDir: oldData }));
  fs.mkdirSync(path.join(collision, '.app-data'));
  const conflict = setup(collision, '--migrate-data');
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /already exists/);
  assert.equal(read(pointer(collision)).dataDir, oldData);

  const platform = checkout('platform');
  const dataPath = (cwd, expression, extraEnv = {}) => execFileSync(process.execPath, ['--input-type=module', '-e',
    'import { DATA_DIR, platformDataDir } from "./server/config.js"; console.log(' + expression + ');'],
  { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8' }).trim();
  const platformData = dataPath(platform, 'platformDataDir()');
  assert.equal(dataPath(platform, 'DATA_DIR'), platformData);
  fs.mkdirSync(platformData, { recursive: true });
  fs.writeFileSync(path.join(platformData, 'config.json'), JSON.stringify(oldConfig));
  const platformMigration = setup(platform, '--migrate-data');
  assert.equal(platformMigration.status, 0, platformMigration.stderr);
  assert.equal(dataPath(platform, 'DATA_DIR'), path.join(platform, '.app-data'));
  assert.equal(dataPath(platform, 'DATA_DIR', { APP_AI_DATA: oldData }), oldData);
  assert.deepEqual(read(path.join(platformData, 'config.json')), oldConfig);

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
