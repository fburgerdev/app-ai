import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

test('only an enabled plugin on the inbox owner refreshes private storage', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-background-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  process.env.APP_AI_DATA = tmp;
  const { mountPlugins } = await import('../server/plugins.js');
  const { setState } = await import('../server/state.js');
  const libraries = path.join(tmp, 'libraries');
  const dir = path.join(libraries, 'example', 'projector');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
    id: 'projector', name: 'Projector', apiVersion: 1, inbox: { version: 1, background: true },
  }));
  fs.writeFileSync(path.join(dir, 'browser.js'), '');
  fs.writeFileSync(path.join(dir, 'server.mjs'), `
    export function background(host) {
      host.storage.set('result', Buffer.from('prepared'));
    }
  `);
  let owner = true;
  const runtime = mountPlugins(express(), libraries, assert.fail, { ownsInbox: () => owner });
  const result = path.join(tmp, 'plugin-private', 'projector', 'result');
  await runtime.runBackground();
  assert.equal(fs.existsSync(result), false);
  setState({ plugins: { projector: { enabled: true } } });
  owner = false;
  await runtime.runBackground();
  assert.equal(fs.existsSync(result), false);
  owner = true;
  await runtime.runBackground();
  assert.equal(fs.readFileSync(result, 'utf8'), 'prepared');
});
