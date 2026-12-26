// The provider layer: runAgent reaches a provider by name, and the app's own tools,
// described without any SDK, become the Claude SDK's in-process servers unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-provider-tools-'));
process.env.APP_AI_DATA = data;
test.after(() => fs.rmSync(data, { recursive: true, force: true }));

const { getProvider, providerNames, DEFAULT_PROVIDER } = await import('../server/providers/index.js');
const { toSdkServers } = await import('../server/providers/claude.js');
const { buildAppServer } = await import('../server/apptools.js');
const google = await import('../server/google.js');

test('Claude is the default provider, ChatGPT the second, and an unknown one is refused by name', () => {
  assert.equal(DEFAULT_PROVIDER, 'claude');
  assert.deepEqual(providerNames(), ['claude', 'codex']);
  const claude = getProvider();
  assert.equal(claude.name, 'claude');
  for (const fn of ['run', 'friendlyError', 'afterRun', 'limitFromError', 'modelFor']) assert.equal(typeof claude[fn], 'function', fn);
  assert.equal(claude.modelFor('opus'), 'opus');
  assert.throws(() => getProvider('nobody'), /Unknown AI provider "nobody"/);
});

test('the app\'s tools carry no SDK and turn into SDK servers with the same tools', async () => {
  google.initGoogle({ google: { clientId: 'test-client', clientSecret: 'test-secret' } });
  fs.writeFileSync(path.join(data, 'google-token.json'), JSON.stringify({
    refresh_token: 'test-grant',
    scope: 'https://www.googleapis.com/auth/gmail.readonly',
  }));
  const app = await buildAppServer({ spinOff: async () => 'started', showFile: async () => 'shown' });
  const mail = await google.buildGoogleServer({ saveAttachment: async () => ({}) });
  assert.equal(app.kind, 'app-tools');
  assert.deepEqual(app.tools.map((t) => t.name), ['show_file', 'spin_off']);
  assert.equal(await app.tools[1].handler({ title: 't', task: 'x' }).then((r) => r.content[0].text), 'started');

  const sdk = await toSdkServers({ app, google: mail, other: { type: 'stdio', command: 'x' } });
  assert.deepEqual(Object.keys(sdk.app.instance._registeredTools).sort(), ['show_file', 'spin_off']);
  assert.ok(Object.keys(sdk.google.instance._registeredTools).includes('gmail_download_attachment'));
  assert.deepEqual(sdk.other, { type: 'stdio', command: 'x' }, 'a server given in the SDK\'s own form passes through');
});
