import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, freePort, until } from './helpers.mjs';

const server = fileURLToPath(new URL('../server/index.js', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('APP_AI_')));
const route = '/api/plugins/instagram';
const state = 'state_for_test_1234';
const jpeg = Buffer.from([255, 216, 255, 224, 255, 217]);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test('inbox plugin requests, drafting, private media and OAuth execute on the inbox owner', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-inbox-plugin-'));
  const processes = [];
  t.after(() => cleanup(tmp, processes));
  const repo = path.join(tmp, 'data.git');
  git(tmp, 'init', '--quiet', '--bare', '-b', 'main', repo);
  const libraries = path.join(tmp, 'libraries');
  const plugin = path.join(libraries, 'example', 'instagram');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({
    id: 'instagram', name: 'Instagram fixture', apiVersion: 1, inbox: { version: 1, requests: true, oauth: true, drafting: true },
  }));
  fs.writeFileSync(path.join(plugin, 'browser.js'), 'export function mount() {}');
  fs.writeFileSync(path.join(plugin, 'server.mjs'), `
    let drafting;
    export function draftingInstruction(context) {
      drafting = context;
      return 'Draft only on request.';
    }
    export async function request({action, value}, host) {
      if (action === 'drafting') return {json: drafting || null};
      if (action === 'files') return {json: host.threadFiles(value.threadId)};
      if (action === 'manifest') return {json: host.readJsonArtifact(value.threadId, value.ref)};
      if (action === 'snapshot') {
        const {bytes} = host.readImage(value.threadId, value.ref);
        host.storage.set('thumbnail', bytes);
        return {json: {saved: true}};
      }
      if (action === 'preview') return {jpeg: host.storage.get('thumbnail')};
      if (action === 'bad-preview') return {jpeg: Buffer.from('<script>secret</script>')};
      if (action === 'start-oauth') {
        host.storage.set(value, Buffer.from('fake OAuth attempt'));
        return {json: {ready: true}};
      }
      if (action === 'account') return {json: {connected: !!host.storage.get('account')}};
      if (action === 'device') return {json: {device: process.env.APP_AI_TEST_DEVICE}};
      if (action === 'fail') throw new Error('test-credential-must-not-leak');
      host.fail('invalid_request');
    }
    export function consumeOAuthState(state, host) {
      return host.storage.take(state)?.toString();
    }
    export function oauthCallback({code, error, pending}, host) {
      if (!error && code === 'fake-code' && pending === 'fake OAuth attempt') {
        host.storage.set('account', Buffer.from('test-credential-must-not-leak'));
      }
    }
  `);

  async function instance(id) {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const data = path.join(tmp, id);
    fs.mkdirSync(data);
    const fetchRoute = (pathname, { method = 'GET', headers, body } = {}) => fetch(base + pathname, {
      method, redirect: 'manual', headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      id, name: id, url: base, data, fetchRoute,
      async start(config) {
        fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
          port, brainRepo: '', dataRepo: repo, cards: { auto: false }, selfUpdate: false, remoteCheckSeconds: 2, ...config,
        }));
        const log = fs.openSync(path.join(tmp, id + '.log'), 'a');
        processes.push(spawn(process.execPath, [server], { stdio: ['ignore', log, log], env: {
          ...env, APP_AI_DATA: data, APP_AI_FAKE: '1', APP_AI_FAKE_SPEED: '0.1', APP_AI_PLUGINS_DIR: libraries, APP_AI_TEST_DEVICE: id,
        } }));
        fs.closeSync(log);
        await until(async () => (await fetchRoute('/api/devices')).ok, `${id} started`);
      },
      request(action, value, headers = {}, pathname = route + '/request') {
        return fetchRoute(pathname, { method: 'POST', headers: { Origin: base, 'Sec-Fetch-Site': 'same-origin', ...headers }, body: { action, value } });
      },
      callback(query, method) {
        return fetchRoute(route + '/oauth/callback?' + new URLSearchParams(query), { method, headers: { 'Sec-Fetch-Site': 'cross-site' } });
      },
    };
  }
  const [owner, standby] = await Promise.all([instance('owner'), instance('standby')]);
  const membership = { group: 'plugin-inbox', key: randomBytes(32).toString('hex') };
  fs.writeFileSync(path.join(owner.data, 'link.json'), JSON.stringify({ hubActive: true, hubEpoch: 0 }));
  fs.writeFileSync(path.join(standby.data, 'link.json'), JSON.stringify({ choice: 'remote', handedOverAt: Date.now(), ownerPeer: owner.url }));
  const endpoints = [owner, standby].map(({ id, name, url }) => ({ id, name, url }));
  await Promise.all([
    owner.start({ hubHandover: true, deviceMembership: { ...membership, id: owner.id, initialize: endpoints } }),
    standby.start({ hubHandover: true, remote: owner.url, deviceMembership: { ...membership, id: standby.id } }),
  ]);
  const owns = (device, id, epoch) => until(async () => {
    const status = await device.fetchRoute('/api/devices').then(response => response.json());
    return status.owner === id && status.epoch === epoch && status.activeHere === (device.id === id);
  }, `${device.id} sees ${id} owning the inbox at epoch ${epoch}`, 5000);
  await owns(owner, owner.id, 1);
  await owns(standby, owner.id, 1);
  const json = async (result, code = 200) => {
    const response = await result;
    const payload = await response.json();
    assert.equal(response.status, code, JSON.stringify(payload));
    return payload;
  };
  assert.equal((await json(standby.request('device'), 404)).code, 'not_found');
  await json(owner.fetchRoute(route, { method: 'PUT', body: { enabled: true } }));
  assert.deepEqual(await json(standby.request('device')), { device: 'owner' });
  assert.equal((await json(standby.request('device', null, { 'Sec-Fetch-Site': 'cross-site' }), 403)).code, 'forbidden');
  assert.equal((await json(standby.request('device', null, { Origin: owner.url }, route.replace('instagram', '%69nstagram') + '/request'), 403)).code, 'forbidden');
  assert.equal((await json(owner.request('device', null, { Origin: owner.url.replace('http:', 'https:') }), 403)).code, 'forbidden');
  assert.deepEqual(await json(owner.request('device', null, {
    Origin: owner.url.replace('http:', 'https:'), 'X-Forwarded-Host': new URL(owner.url).host, 'X-Forwarded-Proto': 'https',
  })), { device: 'owner' });
  assert.equal((await standby.fetchRoute(route + '/request')).status, 405);
  assert.equal((await owner.request('device', null, { 'X-App-Ai-Device-Epoch': 'stale' })).status, 503);
  assert.equal((await json(standby.request('fail'), 500)).error, 'Plugin could not complete the request.');
  assert.equal((await json(standby.request('start-oauth', '../account'), 400)).code, 'invalid_request');
  assert.doesNotMatch(fs.readFileSync(path.join(tmp, 'owner.log'), 'utf8'), /test-credential-must-not-leak/);

  const upload = await json(owner.fetchRoute('/api/uploads', { method: 'POST', body: { name: 'photo.jpg', data: jpeg.toString('base64') } }));
  const { thread } = await json(standby.fetchRoute('/api/threads', { method: 'POST', body: { text: 'Make a draft', files: [upload.id] } }));
  const uploadRef = { kind: 'upload', name: 'photo.jpg' };
  await until(async () => {
    const input = await json(standby.request('drafting'));
    return input?.threadId === thread.id && input.uploads[0]?.name === 'photo.jpg';
  }, 'drafting sees the attached photo');
  const threadDir = path.join(owner.data, 'threads', thread.id);
  const manifest = { version: 1, caption: 'Plant-based lunch', images: [uploadRef, { kind: 'artifact', name: 'Lunch.jpg', version: 1 }] };
  const manifestRef = { kind: 'artifact', name: 'Lunch.instagram.json', version: 1 };
  fs.writeFileSync(path.join(threadDir, 'artifacts.json'), JSON.stringify({
    'Lunch.instagram.json': { versions: [{ v: 1, ts: 1 }] },
    'Lunch.jpg': { versions: [{ v: 1, ts: 1 }, { v: 2, ts: 2 }] },
  }));
  fs.writeFileSync(path.join(threadDir, 'versions', 'v1__Lunch.instagram.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(threadDir, 'versions', 'v1__Lunch.jpg'), jpeg);
  fs.writeFileSync(path.join(threadDir, 'versions', 'v2__Lunch.jpg'), Buffer.from('not a JPEG'));
  assert.deepEqual(await json(standby.request('manifest', { threadId: thread.id, ref: manifestRef })), manifest);
  for (const ref of manifest.images) assert.deepEqual(await json(standby.request('snapshot', { threadId: thread.id, ref })), { saved: true });
  assert.equal((await json(standby.request('snapshot', { threadId: thread.id, ref: { ...manifest.images[1], version: 2 } }), 400)).code, 'invalid_request');
  assert.equal((await json(standby.request('snapshot', { threadId: thread.id, ref: { ...uploadRef, name: '../photo.jpg' } }), 400)).code, 'invalid_request');
  assert.equal((await json(standby.request('snapshot', { threadId: thread.id, ref: { ...manifest.images[1], version: 3 } }), 404)).code, 'not_found');
  assert.equal((await json(standby.request('snapshot', { threadId: 'otherthread', ref: uploadRef }), 404)).code, 'not_found');
  if (process.platform !== 'win32') {
    const outside = path.join(tmp, 'outside.jpg');
    fs.writeFileSync(outside, jpeg);
    fs.symlinkSync(outside, path.join(threadDir, 'uploads', 'linked.jpg'));
    assert.equal((await json(standby.request('snapshot', { threadId: thread.id, ref: { ...uploadRef, name: 'linked.jpg' } }), 404)).code, 'not_found');
    fs.renameSync(path.join(threadDir, 'uploads'), path.join(threadDir, 'actual-uploads'));
    fs.symlinkSync(path.join(threadDir, 'actual-uploads'), path.join(threadDir, 'uploads'));
    assert.equal((await json(standby.request('snapshot', { threadId: thread.id, ref: uploadRef }), 404)).code, 'not_found');
    fs.unlinkSync(path.join(threadDir, 'uploads'));
    fs.renameSync(path.join(threadDir, 'actual-uploads'), path.join(threadDir, 'uploads'));
    fs.unlinkSync(path.join(threadDir, 'uploads', 'linked.jpg'));
  }
  const preview = await standby.request('preview');
  assert.equal(preview.headers.get('Cache-Control'), 'no-store');
  assert.equal(preview.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(preview.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), jpeg);
  assert.equal((await json(standby.request('bad-preview'), 500)).code, 'internal_error');

  await json(standby.request('start-oauth', state));
  assert.equal((await standby.callback({ code: 'fake-code', state }, 'HEAD')).status, 405);
  assert.equal((await standby.callback({ code: 'fake-code' })).status, 400);
  assert.equal((await standby.callback({ code: 'fake-code', state: 'unknown_token_123456' })).status, 400);
  assert.deepEqual(await json(standby.request('account')), { connected: false });
  const callbacks = await Promise.all(Array.from({ length: 2 }, () => standby.callback({ code: 'fake-code', state })));
  assert.deepEqual(callbacks.map(response => response.status).sort(), [303, 400]);
  for (const response of callbacks) assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(callbacks.find(response => response.status === 303).headers.get('Location'), '/');
  assert.deepEqual(await json(standby.request('account')), { connected: true });
  const saved = path.join(owner.data, 'plugin-private', 'instagram');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(saved).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(saved, 'account')).mode & 0o777, 0o600);
  }
  assert.equal(git(owner.data, 'check-ignore', 'plugin-private/instagram/account'), 'plugin-private/instagram/account');
  assert.equal(fs.existsSync(path.join(standby.data, 'plugin-private')), false);

  await json(standby.fetchRoute('/api/devices/transfer', { method: 'POST', body: { to: standby.id, owner: owner.id, epoch: 1 } }));
  await owns(owner, standby.id, 2);
  await owns(standby, standby.id, 2);
  assert.deepEqual(await json(owner.request('account')), { connected: false });
  assert.deepEqual(await json(owner.request('device')), { device: 'standby' });
  assert.doesNotMatch(git(tmp, '--git-dir=' + repo, 'ls-tree', '-r', '--name-only', 'main'), /plugin-private/);
  await json(standby.fetchRoute(route, { method: 'PUT', body: { enabled: false } }));
  assert.equal((await standby.request('account')).status, 404);
  assert.equal((await standby.callback({ code: 'fake-code', state })).status, 404);
});
