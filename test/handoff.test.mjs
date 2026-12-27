import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanup, freePort, until } from './helpers.mjs';

const server = fileURLToPath(new URL('../server/index.js', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('APP_AI_')));

test('paired instances copy, acknowledge and return a thread with automatic addresses', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-handoff-'));
  const processes = [];
  t.after(() => cleanup(root, processes));
  const plugins = path.join(root, 'plugins');
  const library = path.join(plugins, 'shared', 'handoff');
  fs.mkdirSync(library, { recursive: true });
  fs.writeFileSync(path.join(library, 'plugin.json'), JSON.stringify({ id: 'handoff', name: 'Handoff', apiVersion: 1 }));
  fs.writeFileSync(path.join(library, 'browser.js'), 'export function mount() {}');

  async function instance(name) {
    const port = await freePort();
    const data = path.join(root, name);
    const base = 'http://127.0.0.1:' + port;
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ cards: { auto: false }, selfUpdate: false }));
    fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ plugins: { handoff: { enabled: true } } }));
    processes.push(spawn(process.execPath, [server], { stdio: 'ignore', env: {
      ...env, APP_AI_DATA: data, APP_AI_PORT: String(port), APP_AI_PLUGINS_DIR: plugins,
      APP_AI_FAKE: '1', APP_AI_FAKE_SPEED: '0.05', APP_AI_BRAIN_REPO: '', APP_AI_DATA_REPO: '',
    } }));
    const get = route => fetch(base + route);
    const post = (route, body, headers = {}, method = 'POST') => fetch(base + route, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    const handoff = async (action, fields = {}, status = 200) => {
      const response = await post('/api/handoff', { action, ...fields });
      const result = await response.json();
      assert.equal(response.status, status, result.error);
      return result;
    };
    const thread = async id => (await get('/api/threads/' + id)).json();
    const threads = async () => (await (await get('/api/state')).json()).threads;
    await until(async () => (await get('/api/health')).ok, 'app start');
    assert.equal((await post('/api/plugins/handoff', { enabled: true }, {}, 'PUT')).status, 200);
    const { automaticAddress, local } = await handoff('configure', { name });
    assert.equal(automaticAddress, true);
    assert.equal(local.address, base + '/api/handoff/peer');
    assert.deepEqual(local.endpoints, [{ name, address: local.address, owner: true }]);
    assert.equal(local.name, name);
    return { base, data, post, handoff, thread, threads, get };
  }
  const sender = await instance('Personal');
  const recipient = await instance('Oater');
  const { code } = await recipient.handoff('invite');
  const paired = await sender.handoff('pair', { code });
  assert.equal(paired.automaticAddress, true);
  const [peer] = paired.peers;
  const profile = await recipient.handoff('profile');
  assert.equal(profile.automaticAddress, true);
  const [back] = profile.peers;
  assert.equal(back.name, 'Personal');
  assert.equal((await sender.handoff('peers')).peers[0].online, true);
  assert.equal((await recipient.post('/api/handoff/peer', { action: 'ping' })).status, 403);

  const upload = await (await sender.post('/api/uploads', { name: 'Data.txt', data: Buffer.from('local file').toString('base64') })).json();
  const { thread: { id } } = await (await sender.post('/api/threads', {
    text: 'Keep {{secret:iban}} as a placeholder here.', files: [upload.id],
  })).json();
  await until(async () => (await sender.thread(id)).thread.state === 'ready', 'source idle');
  const transfer = { thread: id, peer: peer.id, note: 'Pick this up here.' };

  await sender.handoff('send', transfer);
  assert.equal((await sender.thread(id)).thread.state, 'done');
  const copies = (await recipient.threads()).filter(thread => thread.handoff);
  assert.equal(copies.length, 1);
  const [delivered] = copies;

  const copy = await recipient.thread(delivered.id);
  assert.equal(copy.thread.state, 'ready');
  assert.equal(copy.thread.sessionId, null);
  assert.equal(copy.thread.extractedCount, copy.messages.length);
  assert.equal(copy.thread.lastUserAt, 0);
  assert.equal(copy.thread.handoff.sourceThread, id);
  assert.equal(copy.thread.handoff.sourceName, 'Personal');
  assert.match(copy.messages[0].text, /\[secret omitted\]/);
  assert.equal(copy.messages.at(-1).text, transfer.note);
  assert.equal(await (await recipient.get('/api/threads/' + delivered.id + '/upload?name=Data.txt')).text(), 'local file');
  assert.match(fs.readFileSync(path.join(sender.data, '.gitignore'), 'utf8'), /^\/handoff\.json$/m);

  const pending = await (await recipient.post('/api/uploads', { name: 'Data.txt', data: Buffer.from('new attachment').toString('base64') })).json();
  const reply = { text: 'Here is my update.', files: [pending.id] };
  await recipient.handoff('send', { thread: delivered.id, peer: back.id, reply: { ...reply, files: [pending.id, 'missingfile'] } }, 409);
  assert.equal((await recipient.thread(delivered.id)).thread.state, 'ready');
  assert.equal((await recipient.thread(delivered.id)).messages.length, copy.messages.length);
  await recipient.handoff('send', { thread: delivered.id, peer: back.id, reply });
  await recipient.handoff('send', { thread: delivered.id, peer: back.id, reply });
  const [returned] = (await sender.threads()).filter(thread => thread.handoff?.sourceThread === delivered.id);
  assert.equal(returned.state, 'ready');
  assert.notEqual(returned.id, id);
  const original = await recipient.thread(delivered.id);
  const returnedCopy = await sender.thread(returned.id);
  assert.equal(original.thread.state, 'done');
  assert.equal(original.messages.length, copy.messages.length + 1);
  assert.equal(original.messages.at(-1).unanswered, true);
  assert.equal(original.messages.at(-1).text, reply.text);
  assert.equal(returnedCopy.messages.at(-1).text, reply.text);
  assert.equal(returnedCopy.messages.at(-1).handoffContext, true);
  assert.equal(returnedCopy.thread.extractedCount, returnedCopy.messages.length);
  assert.equal(await (await sender.get('/api/threads/' + returned.id + '/upload?name=Data.txt')).text(), 'local file');
  assert.equal(await (await sender.get('/api/threads/' + returned.id + '/upload?name=Data%20(2).txt')).text(), 'new attachment');
  const removed = await sender.handoff('remove', { peer: peer.id });
  assert.equal(removed.automaticAddress, true);
  assert.deepEqual(removed.peers, []);
});
