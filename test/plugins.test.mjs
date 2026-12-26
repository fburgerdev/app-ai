import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanup, freePort, until } from './helpers.mjs';

test('moving an installed plugin keeps its enabled state and data', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-plugins-'));
  const data = path.join(dir, 'data');
  const libraries = path.join(dir, 'libraries');
  const shared = path.join(libraries, 'shared', 'example');
  const personal = path.join(libraries, 'personal', 'example-renamed');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const call = (route, body) => fetch(base + route, body === undefined ? undefined : {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const state = () => call('/api/state').then(response => response.json());
  const plugin = '/api/plugins/example';
  let proc;
  t.after(() => cleanup(dir, proc ? [proc] : []));
  async function stop() {
    if (proc.exitCode === null) await new Promise(resolve => {
      proc.once('exit', resolve);
      proc.kill();
    });
  }
  async function start() {
    proc = spawn(process.execPath, [fileURLToPath(new URL('../server/index.js', import.meta.url))], {
      env: { ...process.env, APP_AI_FAKE: '1', APP_AI_DATA: data, APP_AI_PLUGINS_DIR: libraries,
        APP_AI_PORT: String(port), APP_AI_BRAIN_REPO: path.join(dir, 'unused-vault'), APP_AI_DATA_REPO: '' },
      stdio: 'ignore',
    });
    await until(async () => (await call('/api/health')).ok, 'app start');
  }
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ cards: { auto: false }, report: { auto: false }, selfUpdate: false }));
  await start();
  assert.deepEqual((await state()).plugins.entries, []);
  await stop();

  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'plugin.json'), JSON.stringify({ id: 'example', name: 'Example', apiVersion: 1 }));
  fs.writeFileSync(path.join(shared, 'browser.js'), 'export function mount() {}');
  fs.writeFileSync(path.join(shared, 'server.mjs'), 'export function update(data, action, value) { if (action === "set") return { preference: value }; }');
  await start();
  assert.equal((await state()).plugins.entries[0].id, 'example');
  assert.equal((await call(plugin + '/browser.js')).status, 404);
  assert.equal((await call(plugin, { action: 'set' })).status, 409);
  assert.equal((await call(plugin, { enabled: true })).status, 200);
  assert.equal((await call(plugin, { action: 'set', value: 'blue' })).status, 200);
  assert.equal((await call(plugin + '/browser.js')).status, 200);
  assert.equal((await call(plugin + '/server.mjs')).status, 404);
  await stop();

  fs.mkdirSync(path.dirname(personal), { recursive: true });
  fs.renameSync(shared, personal);
  await start();
  assert.deepEqual((await state()).settings.plugins.example, { enabled: true, data: { preference: 'blue' } });
  assert.equal((await call(plugin + '/browser.js')).status, 200);
  assert.equal((await call(plugin, { enabled: false })).status, 200);
  assert.deepEqual((await state()).settings.plugins.example, { enabled: false, data: { preference: 'blue' } });
  assert.equal((await call(plugin + '/browser.js')).status, 404);
  await stop();

  fs.cpSync(personal, shared, { recursive: true });
  await start();
  const conflict = await state();
  assert.deepEqual(conflict.plugins.entries, []);
  assert.match(conflict.plugins.errors[0], /More than one plugin uses "example"/);
  assert.deepEqual(conflict.settings.plugins.example, { enabled: false, data: { preference: 'blue' } });
});
