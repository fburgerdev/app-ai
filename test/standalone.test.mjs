import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { cleanup, freePort, until } from './helpers.mjs';

test('a fresh app can run, store, and reopen a thread with both repos unset', async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-standalone-'));
  const port = await freePort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('APP_AI_')));
  const app = spawn(process.execPath, [fileURLToPath(new URL('../server/index.js', import.meta.url))], {
    env: { ...env, APP_AI_DATA: data, APP_AI_PORT: String(port), APP_AI_FAKE: '1', APP_AI_FAKE_SPEED: '0.05' },
    stdio: 'ignore',
  });
  t.after(() => cleanup(data, [app]));

  async function call(route, body) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.ok(response.ok, `${route} returned ${response.status}`);
    return response.json();
  }
  const state = await until(() => call('/api/state'), 'fresh inbox');
  assert.equal(state.config.vaultEnabled, false);
  assert.equal(state.brain.brain.enabled, false);
  assert.equal(state.brain.commitments, null);
  assert.equal(state.connections.data.enabled, false);

  // An old vault directory may still exist after the setting is cleared. Its
  // content must stay out of the standalone UI and the agent's workbench.
  const old = path.join(data, 'brain', 'Core', 'People');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'Old contact.md'), 'Old contact');
  const projects = path.join(data, 'brain', 'Core', 'Projects');
  fs.mkdirSync(projects);
  fs.writeFileSync(path.join(projects, 'Projects Index.md'), '## [[Old area]]\n- [[Old project]]\n');
  assert.deepEqual((await call('/api/projects')).groups, []);
  assert.equal((await call('/api/brain/extract', {})).reason, 'No vault is configured.');

  const input = await call('/api/uploads', { name: 'standalone.txt', data: Buffer.from('local file').toString('base64') });
  const { thread } = await call('/api/threads', { text: 'Standalone check SCRIPT-TEST', files: [input.id] });
  const url = `/api/threads/${thread.id}`;
  const turn = await until(async () => {
    const value = await call(url);
    return value.thread.state === 'ready' && value.artifacts.length ? value : null;
  }, 'standalone reply and artifact');
  assert.equal(turn.thread.error || '', '');
  assert.equal(turn.thread.sessionWithVault, false);
  assert.equal(turn.messages[0].files[0].name, 'standalone.txt');
  assert.equal(turn.artifacts[0].name, 'Formular ausgefüllt.pdf');
  assert.ok((await call('/api/search?q=standalone')).hits.length);
  assert.equal((await call(url + '/state', { state: 'done' })).thread.state, 'done');
  assert.equal((await call(url + '/state', { state: 'ready' })).thread.state, 'ready');
  assert.ok(!fs.existsSync(path.join(data, '.git')));
  assert.ok(!fs.existsSync(path.join(data, 'brain', '.git')));
});
