import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHandoff } from '../server/handoff.js';
import { handoffState } from '../server/handoff-state.js';
import { localEndpoints } from '../server/handoff-routes.js';
import { PEER_ROUTE, signRequest, standaloneHandoffEndpoint } from '../server/handoff-wire.js';
import { cleanup, freePort, until } from './helpers.mjs';

const server = fileURLToPath(new URL('../server/index.js', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('APP_AI_')));
const route = port => 'http://127.0.0.1:' + port + PEER_ROUTE;
const parseCode = code => JSON.parse(Buffer.from(code, 'base64url'));

test('advertises the verified Handoff endpoint ahead of any ownership origin', () => {
  const local = { name: 'Inbox', address: 'https://old.example.ts.net' };
  const loopback = route(33300);
  const localVerified = 'https://desk.example.ts.net:8443' + PEER_ROUTE;
  const peerVerified = 'https://pi.example.ts.net:8444' + PEER_ROUTE;
  const desk = { id: 'desk', name: 'Desk', url: 'https://desk.example.ts.net', handoffUrl: 'https://desk.example.ts.net:9443' + PEER_ROUTE };
  const pi = { id: 'pi', name: 'Pi', url: 'https://pi.example.ts.net', handoffUrl: peerVerified };
  const legacy = { id: 'legacy', name: 'Legacy', url: 'https://legacy.example.ts.net' };
  const view = { local: desk, owner: desk, activeHere: true, members: [pi, desk, legacy] };
  assert.deepEqual(localEndpoints(local, loopback, view, () => localVerified), [
    { name: 'Desk', address: localVerified, owner: true },
    { name: 'Pi', address: peerVerified, owner: false },
    { name: 'Legacy', address: legacy.url + PEER_ROUTE, owner: false },
  ]);
  assert.equal(localEndpoints(local, loopback, view, () => null)[0].address, desk.handoffUrl);
  assert.equal(localEndpoints(local, loopback, null, () => localVerified)[0].address, localVerified);
  assert.equal(localEndpoints(local, loopback, null, () => null)[0].address, loopback);
});

test('authenticated updates survive a restart and an offline peer, and stale or unauthenticated routes cannot win', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-handoff-routes-'));
  t.after(() => cleanup(tmp));
  const targets = new Map();
  const calls = [];
  const transport = async (address, request) => {
    assert.equal(request.redirect, 'error');
    const body = JSON.parse(request.body);
    calls.push({ address, action: body.action, authorization: request.headers.Authorization });
    const target = targets.get(address);
    if (!target) throw Error('Offline');
    return Response.json(target(body, request.headers.Authorization));
  };
  const setup = (name, port, verifiedEndpoint) => createHandoff({
    port, name, file: path.join(tmp, name + '.json'), transport, verifiedEndpoint,
  });
  let provisioned;
  const a = setup('A', 33301);
  let b = setup('B', 33302, () => provisioned);
  targets.set(route(33301), a.receive);
  targets.set(route(33302), b.receive);
  const invite = parseCode((await a.control({ action: 'invite' })).code);
  await b.control({ action: 'pair', code: Buffer.from(JSON.stringify(invite)).toString('base64url') });
  const bt = (await b.control({ action: 'profile' })).local.id;
  assert.equal((await a.control({ action: 'profile' })).peers[0].address, route(33302));

  targets.delete(route(33301));
  provisioned = 'https://b-device.example.ts.net';
  const bNew = provisioned + PEER_ROUTE;
  targets.set(bNew, b.receive);
  await b.refresh();
  b = setup('B', 33302, () => provisioned);
  targets.set(bNew, b.receive);
  targets.delete(route(33302));
  targets.set(route(33301), a.receive);
  await b.refresh();
  assert.equal((await a.control({ action: 'profile' })).peers[0].address, bNew);
  const updates = calls.filter(call => call.action === 'addresses').length;
  assert.equal(updates, 2);
  await b.refresh();
  assert.equal(calls.filter(call => call.action === 'addresses').length, updates);

  const old = { action: 'addresses', from: bt, to: invite.id, routes: { version: 1, name: 'Stale', endpoints: [route(33302)] } };
  a.receive(old, signRequest(invite.token, old).authorization);
  assert.equal((await a.control({ action: 'profile' })).peers[0].address, bNew);
  const invalid = { ...old, routes: { version: 9, name: 'Unrelated', endpoints: ['https://outside.example'] } };
  a.receive(invalid, signRequest(invite.token, invalid).authorization);
  assert.equal((await a.control({ action: 'profile' })).peers[0].address, bNew);

  targets.set(bNew, () => ({ instance: bt, protocol: 1 }));
  assert.equal((await a.control({ action: 'peers' })).peers[0].online, false);
  const impostor = calls.filter(call => call.address === bNew);
  assert.equal(impostor.length, 1);
  assert.match(impostor[0].authorization, /^Handoff /);
  assert.ok(!impostor[0].authorization.includes(invite.token));
  assert.equal(standaloneHandoffEndpoint('http://127.0.0.1:33302'), '');
  assert.equal(standaloneHandoffEndpoint('https://outside.example'), '');

  const legacy = { id: 'a'.repeat(32), name: 'Old inbox', address: route(33303),
    token: 'b'.repeat(64), expires: Date.now() + 60_000, protocol: 1 };
  targets.set(legacy.address, (input, authorization) => {
    assert.ok(['pair', 'ping'].includes(input.action));
    if (authorization !== 'Bearer ' + legacy.token) throw Error('Legacy bearer required');
    return { instance: legacy.id, protocol: 1 };
  });
  await a.control({ action: 'pair', code: Buffer.from(JSON.stringify(legacy)).toString('base64url') });
  assert.equal((await a.control({ action: 'peers' })).peers.find(peer => peer.id === legacy.id).online, true);
});

test('a later owner cannot replace missing or tampered shared state with dormant local credentials', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-handoff-encryption-'));
  t.after(() => cleanup(tmp));
  const file = path.join(tmp, 'handoff.json');
  const shared = path.join(tmp, 'handoff-group.enc');
  const membership = { group: 'group', key: randomBytes(32).toString('hex') };
  const legacy = { local: { id: 'a'.repeat(32) }, peers: [] };
  fs.writeFileSync(file, JSON.stringify(legacy));
  const state = handoffState(file, membership);
  assert.throws(() => state.verifyTransfer({ from: 'desk' }), /missing its Handoff state/);
  assert.throws(() => state.load({ epoch: 2 }), /missing its Handoff state/);
  assert.deepEqual(state.load({ epoch: 1 }), legacy);
  assert.doesNotThrow(() => state.verifyTransfer({ from: 'desk' }));
  const wrongKey = handoffState(file, { ...membership, key: randomBytes(32).toString('hex') });
  assert.throws(() => wrongKey.verifyTransfer({ from: 'desk' }));
  const encrypted = JSON.parse(fs.readFileSync(shared, 'utf8'));
  encrypted.tag = (encrypted.tag.startsWith('0') ? '1' : '0') + encrypted.tag.slice(1);
  fs.writeFileSync(shared, JSON.stringify(encrypted));
  assert.throws(() => state.load({ epoch: 2 }));
});

test('the migrated inbox accepts the same pairing after an owner move and deduplicates a dropped receipt across verified paths', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-handoff-owner-'));
  const processes = [];
  const relays = [];
  t.after(async () => {
    for (const relay of relays) { relay.close(); relay.closeAllConnections(); }
    await cleanup(tmp, processes);
  });
  const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' }).trim();
  const dataRepo = path.join(tmp, 'data.git');
  git('init', '--quiet', '--bare', '-b', 'main', dataRepo);
  const plugins = path.join(tmp, 'plugins');
  const plugin = path.join(plugins, 'shared', 'handoff');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({ id: 'handoff', name: 'Handoff', apiVersion: 1 }));
  fs.writeFileSync(path.join(plugin, 'browser.js'), 'export function mount() {}');
  const group = 'team-inbox';
  const key = randomBytes(32).toString('hex');
  const attempts = [];
  let dropReceipt = false;

  async function instance(id) {
    const port = await freePort();
    const base = 'http://127.0.0.1:' + port;
    const data = path.join(tmp, id);
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ plugins: { handoff: { enabled: true } } }));
    const relay = http.createServer(async (req, res) => {
      try {
        const headers = { ...req.headers };
        delete headers.host;
        const data = [];
        for await (const chunk of req) data.push(chunk);
        const body = req.method === 'POST' ? Buffer.concat(data) : undefined;
        const delivery = req.url === PEER_ROUTE && body && JSON.parse(body).delivery;
        if (delivery) attempts.push({ id, delivery });
        const reply = await fetch(base + req.url, { method: req.method, headers, body });
        const payload = await reply.text();
        if (delivery && dropReceipt && id === 'desk' && reply.ok) {
          dropReceipt = false;
          res.destroy();
          return;
        }
        res.writeHead(reply.status, { 'Content-Type': reply.headers.get('content-type') || 'text/plain' }).end(payload);
      } catch { res.writeHead(502).end(); }
    });
    relays.push(relay);
    await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + relay.address().port;
    let child;
    const request = async (route, body) => {
      const response = await fetch(base + route, body === undefined ? undefined : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: response.status, payload: await response.json() };
    };
    const call = async (route, body) => {
      const { status, payload } = await request(route, body);
      assert.equal(status, 200, JSON.stringify(payload));
      return payload;
    };
    return {
      descriptor: { id, name: id, url }, data, base, call, request,
      handoff: (action, fields) => call('/api/handoff', { action, ...fields }),
      async start(config) {
        fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
          port, brainRepo: '', cards: { auto: false }, selfUpdate: false, remoteCheckSeconds: 2, ...config,
        }));
        child = spawn(process.execPath, [server], { stdio: 'ignore', env: {
          ...env, APP_AI_DATA: data, APP_AI_FAKE: '1', APP_AI_FAKE_SPEED: '0.05', APP_AI_PLUGINS_DIR: plugins,
        } });
        processes.push(child);
        await until(() => call('/api/health'), id + ' is listening');
      },
      async stop() {
        const done = new Promise(resolve => child.once('exit', resolve));
        child.kill();
        await done;
      },
    };
  }
  const hub = await instance('hub');
  const desk = await instance('desk');
  const other = await instance('other');
  const sender = await instance('external');
  await hub.start({ dataRepo });
  await sender.start({});
  await hub.handoff('configure', { name: 'Team inbox' });
  const { code } = await hub.handoff('invite');
  const { local, peers: [peer] } = await sender.handoff('pair', { code });
  await Promise.all([hub.stop(), sender.stop()]);
  // Use the settings layout written before address exchange or signed requests.
  for (const app of [hub, sender]) {
    const file = path.join(app.data, 'handoff.json');
    const { local, peers } = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ local, peers: peers.map(({ id, name, address, token }) => ({ id, name, address, token })) }));
  }
  await sender.start({});
  fs.writeFileSync(path.join(desk.data, 'handoff.json'), JSON.stringify({ local: {
    id: '0'.repeat(32), name: 'Inactive old desk inbox', address: desk.base + PEER_ROUTE,
  }, peers: [] }));
  const all = [hub, desk, other].map(app => app.descriptor);
  const memberConfig = (id, initialize) => ({ dataRepo, deviceMembership: { group, key, id, initialize } });
  await Promise.all([hub.start(memberConfig('hub', all)), desk.start(memberConfig('desk')), other.start(memberConfig('other'))]);
  const watchOwner = (app, owner, epoch) => until(async () => {
    const view = await app.call('/api/devices');
    return view.owner === owner && view.epoch === epoch && view.activeHere === (app.descriptor.id === owner);
  }, owner + ' owns epoch ' + epoch);
  await watchOwner(hub, 'hub', 1);
  await watchOwner(desk, 'hub', 1);
  await watchOwner(other, 'hub', 1);
  assert.equal((await hub.handoff('profile')).local.id, peer.id);
  // The periodic ledger refresh can start between reading the owner and writing
  // membership. Retry only the explicit busy response, which accepts no write.
  const changeMembership = async (route, body) => {
    const result = await until(async () => {
      const response = await hub.request(route, body);
      if (response.status === 409 && response.payload.error === 'Wait for the current ownership change to finish.') return false;
      return response;
    }, route + ' waits for the ledger refresh', 3000);
    assert.equal(result.status, 200, JSON.stringify(result.payload));
  };
  for (const candidate of [desk, other]) {
    await changeMembership('/api/devices/register', { ...candidate.descriptor, owner: 'hub', epoch: 1 });
  }
  await changeMembership('/api/devices/transfer', { to: 'desk', owner: 'hub', epoch: 1 });
  await watchOwner(desk, 'desk', 2);
  await watchOwner(other, 'desk', 2);
  await hub.stop();
  const current = await desk.handoff('profile');
  assert.equal(current.local.id, peer.id);
  assert.equal(current.local.name, 'Team inbox');
  assert.equal(current.peers[0].id, local.id);
  assert.deepEqual(current.local.endpoints.map(entry => entry.address), [desk, hub, other].map(app => app.descriptor.url + PEER_ROUTE));
  assert.ok(current.local.endpoints[0].owner);
  await until(async () => (await sender.handoff('profile')).peers[0].address === desk.descriptor.url + PEER_ROUTE, 'new owner address reaches the paired inbox');
  assert.equal((await sender.handoff('profile')).peers.length, 1);
  await sender.stop();
  await sender.start({});
  assert.equal((await sender.handoff('profile')).peers[0].address, desk.descriptor.url + PEER_ROUTE);

  const ready = async (app, id) => until(async () => (await app.call('/api/threads/' + id)).thread.state === 'ready', 'source is ready');
  const { thread } = await sender.call('/api/threads', { text: 'Send while the original owner is offline.' });
  await ready(sender, thread.id);
  dropReceipt = true;
  const reply = { text: 'Pick this up here.' };
  const sent = await sender.handoff('send', { thread: thread.id, peer: peer.id, reply });
  assert.equal(sent.thread.state, 'done');
  assert.deepEqual(attempts.map(entry => entry.id), ['desk', 'other', 'desk']);
  assert.equal(new Set(attempts.map(entry => entry.delivery)).size, 1);
  const copies = (await desk.call('/api/state')).threads.filter(entry => entry.handoff?.sourceThread === thread.id);
  assert.equal(copies.length, 1);
  assert.equal((await desk.call('/api/threads/' + copies[0].id)).messages.at(-1).text, reply.text);
  assert.equal((await sender.call('/api/threads/' + thread.id)).messages.filter(message => message.text === reply.text).length, 1);
  await desk.handoff('send', { thread: copies[0].id, peer: local.id });
  assert.equal((await sender.call('/api/state')).threads.filter(entry => entry.handoff?.sourceThread === copies[0].id).length, 1);

  const decoded = parseCode(code);
  const bogusCalls = [];
  const bogus = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    bogusCalls.push({ url: req.url, body: JSON.parse(raw), authorization: req.headers.authorization });
    res.writeHead(307, { Location: '/redirected' }).end();
  });
  relays.push(bogus);
  await new Promise(resolve => bogus.listen(0, '127.0.0.1', resolve));
  const routes = { version: 100, endpoints: [route(bogus.address().port), desk.descriptor.url + PEER_ROUTE] };
  const update = { action: 'addresses', from: peer.id, to: local.id, routes };
  const updated = await fetch(sender.base + PEER_ROUTE, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: signRequest(decoded.token, update).authorization },
    body: JSON.stringify(update),
  });
  assert.equal(updated.status, 200);
  const safe = (await sender.call('/api/threads', { text: 'Keep this conversation off the unrelated address.' })).thread;
  await ready(sender, safe.id);
  await sender.handoff('send', { thread: safe.id, peer: peer.id });
  assert.deepEqual(bogusCalls.map(({ url, body }) => [url, body.action, body.copy]), [[PEER_ROUTE, 'ping', undefined]]);
  assert.match(bogusCalls[0].authorization, /^Handoff /);
  assert.ok(!bogusCalls[0].authorization.includes(decoded.token));

  const encrypted = git('--git-dir=' + dataRepo, 'show', 'main:handoff-' + group + '.enc');
  for (const secret of [key, decoded.token, decoded.id, 'Team inbox']) assert.ok(!encrypted.includes(secret));
  assert.doesNotMatch(git('--git-dir=' + dataRepo, 'log', '--all', '--format=', '--name-only'), /^(?:config|handoff)\.json$/m);
  assert.equal(JSON.parse(fs.readFileSync(path.join(desk.data, 'handoff.json'))).local.id, '0'.repeat(32));
});
