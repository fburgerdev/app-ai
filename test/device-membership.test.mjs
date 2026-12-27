import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDeviceMembership, deviceRoutes, normalizeDeviceMembership, readDeviceBoot } from '../server/device-membership.js';
import { cleanup, freePort, until } from './helpers.mjs';

const server = fileURLToPath(new URL('../server/index.js', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('APP_AI_')));
const routes = { directory: '/api/devices', endpoints: '/api/devices/endpoints', transfer: '/api/devices/transfer',
  register: '/api/devices/register', peer: '/api/handoff/peer' };
const legacyOwner = { active: 'local', topology: { role: null } };

test('a settled legacy receiver keeps ownership, moves in both directions and serves peer Handoff through standby', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-devices-'));
  const processes = [];
  t.after(() => cleanup(tmp, processes));
  const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' }).trim();
  const dataRepo = path.join(tmp, 'data.git');
  git('init', '--quiet', '--bare', '-b', 'main', dataRepo);
  const plugins = path.join(tmp, 'plugins');
  const plugin = path.join(plugins, 'shared', 'handoff');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({ id: 'handoff', name: 'Handoff', apiVersion: 1 }));
  fs.writeFileSync(path.join(plugin, 'browser.js'), 'export function mount() {}');
  const key = randomBytes(32).toString('hex');
  const group = 'shared-inbox';

  async function instance(id) {
    const port = await freePort();
    const data = path.join(tmp, id);
    fs.mkdirSync(data);
    const url = 'http://127.0.0.1:' + port;
    let child;
    const request = async (route, body, headers = {}) => {
      const response = await fetch(url + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let payload;
      try { payload = JSON.parse(text); } catch { payload = text; }
      return { status: response.status, payload };
    };
    return {
      id, name: id, url, data, request,
      state: async () => (await request(routes.directory)).payload,
      async start(config, ready = routes.directory) {
        fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
          port, brainRepo: '', dataRepo, cards: { auto: false }, selfUpdate: false, remoteCheckSeconds: 2, ...config,
        }));
        const log = fs.openSync(path.join(tmp, id + '.log'), 'a');
        child = spawn(process.execPath, [server], { stdio: ['ignore', log, log], env: {
          ...env, APP_AI_DATA: data, APP_AI_FAKE: '1', APP_AI_FAKE_SPEED: '0.2', APP_AI_PLUGINS_DIR: plugins,
        } });
        fs.closeSync(log);
        processes.push(child);
        await until(async () => (await request(ready)).status === 200, `${id} listening`);
      },
      async stop() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const done = new Promise(resolve => child.once('exit', resolve));
        child.kill();
        await done;
      },
    };
  }
  const desk = await instance('desk');
  const hub = await instance('hub');
  const third = await instance('third');
  const sender = await instance('external');
  const endpoint = ({ id, name, url }) => ({ id, name, url });
  const hubConfig = { hubHandover: true, deviceMembership: { group, key, id: hub.id, initialize: [hub, desk].map(endpoint) } };
  const deskConfig = { hubHandover: true, remote: hub.url, deviceMembership: { group, key, id: desk.id } };
  fs.writeFileSync(path.join(hub.data, 'link.json'), JSON.stringify({ hubActive: true, hubEpoch: 0 }));
  fs.writeFileSync(path.join(desk.data, 'link.json'), JSON.stringify({ choice: 'remote', handedOverAt: Date.now(), ownerPeer: hub.url }));
  fs.writeFileSync(path.join(hub.data, 'state.json'), JSON.stringify({ plugins: { handoff: { enabled: true } } }));
  fs.writeFileSync(path.join(sender.data, 'state.json'), JSON.stringify({ plugins: { handoff: { enabled: true } } }));
  await Promise.all([hub.start(hubConfig), desk.start(deskConfig), third.start({ deviceMembership: { group, key, id: third.id } })]);
  // The independent inbox uses the ordinary standalone API.
  await sender.start({ dataRepo: '' }, '/api/health');

  const owning = (app, owner, epoch) => until(async () => {
    const state = await app.state();
    return state.owner === owner && state.epoch === epoch && state.activeHere === (app.id === owner) && state;
  }, `${app.id} shows owner ${owner} at epoch ${epoch}`);
  const call = async (app, route, body, status = 200) => {
    const result = await app.request(route, body);
    assert.equal(result.status, status, JSON.stringify(result.payload));
    return result.payload;
  };
  const handoff = (app, action, fields) => call(app, '/api/handoff', { action, ...fields });
  const badge = async app => (await call(app, '/api/status')).link;
  const transferFromBadge = async (app, device) => {
    const { owner, epoch, destinations } = await badge(app);
    assert.ok(destinations.some(({ id, name }) => id === device.id && name === device.name));
    return call(app, routes.transfer, { to: device.id, owner, epoch });
  };
  const answer = (app, id) => until(async () => {
    const reply = (await app.request('/api/threads/' + id)).payload;
    return reply.thread?.state === 'ready' && reply;
  }, 'thread ready');
  await owning(hub, hub.id, 1);
  const opening = await owning(desk, hub.id, 1);
  await owning(third, hub.id, 1);
  assert.deepEqual(opening.devices.map(device => device.url), [hub.url, desk.url]);
  assert.deepEqual(await call(desk, routes.endpoints), {
    localId: desk.id, local: null, owner: endpoint(hub), members: [endpoint(hub)], epoch: 1, activeHere: false,
  });
  assert.equal((await desk.request('/', undefined, { Accept: 'text/html' })).status, 200);
  assert.deepEqual((await badge(hub)).destinations, [{ id: desk.id, name: desk.name }]);
  assert.equal((await badge(desk)).localId, desk.id);
  await handoff(sender, 'configure', { name: sender.name, address: sender.url });
  await handoff(hub, 'configure', { name: hub.name, address: desk.url });
  const { code } = await handoff(hub, 'invite');
  const { peers: [peer] } = await handoff(sender, 'pair', { code });
  const created = (await call(sender, '/api/threads', { text: 'Send a thread through the standby' })).thread;
  await answer(sender, created.id);
  await handoff(sender, 'send', { thread: created.id, peer: peer.id });
  const delivered = (await call(hub, '/api/state')).threads.find(thread => thread.handoff?.sourceThread === created.id);
  assert.ok(delivered);
  assert.equal(fs.existsSync(path.join(desk.data, 'threads', delivered.id)), false);
  assert.equal(fs.existsSync(path.join(desk.data, 'handoff.json')), false);

  assert.equal((await third.request('/api/devices/probe?challenge=' + '0'.repeat(64))).status, 403);
  await call(desk, routes.register, { ...endpoint(third), url: sender.url, owner: hub.id, epoch: 1 }, 409);
  await call(desk, routes.register, { ...endpoint(third), owner: hub.id, epoch: 1 });
  await transferFromBadge(desk, desk);
  await owning(desk, desk.id, 2);
  await owning(hub, desk.id, 2);
  const standbyEndpoints = await call(hub, routes.endpoints);
  assert.equal(standbyEndpoints.activeHere, false);
  assert.deepEqual(standbyEndpoints.local, endpoint(hub));
  assert.deepEqual(standbyEndpoints.owner, endpoint(desk));
  assert.deepEqual(standbyEndpoints.members, [hub, desk, third].map(endpoint));
  assert.equal((await call(desk, routes.endpoints)).activeHere, true);
  assert.equal((await call(desk, '/api/threads/' + delivered.id)).thread.id, delivered.id);
  await hub.stop();
  const onlyDesk = (await call(desk, '/api/threads', { text: 'Desk works with original owner offline' })).thread;
  await answer(desk, onlyDesk.id);
  await hub.start(hubConfig);
  await owning(hub, desk.id, 2);
  await handoff(desk, 'configure', { name: desk.name, address: hub.url });
  const reverseInvite = await handoff(desk, 'invite');
  await handoff(sender, 'pair', { code: reverseInvite.code });
  assert.ok((await handoff(sender, 'peers')).peers.some(item => item.name === desk.name && item.online));
  assert.equal((await hub.request(routes.peer, { action: 'ping' })).status, 403);
  assert.equal((await hub.request(routes.peer, { action: 'ping' }, { Authorization: 'Bearer ' + '0'.repeat(64), Origin: hub.url })).status, 403);
  await call(hub, routes.transfer, { to: hub.id, owner: hub.id, epoch: 1 }, 409);

  await transferFromBadge(hub, hub);
  await owning(hub, hub.id, 3);
  await owning(desk, hub.id, 3);
  assert.equal((await call(desk, '/api/threads/' + onlyDesk.id)).thread.id, onlyDesk.id);
  await transferFromBadge(hub, third);
  await owning(third, third.id, 4);
  await owning(hub, third.id, 4);
  await third.stop();
  assert.equal((await hub.request('/api/health')).status, 200);
  assert.equal((await hub.request('/api/devices/reachable')).status, 502);
  const unavailable = await hub.request('/', undefined, { Accept: 'text/html' });
  assert.equal(unavailable.status, 502);
  assert.match(unavailable.payload, /Waiting for the device that owns the inbox/);
  assert.equal((await hub.request('/api/threads', { text: 'Must not start while the owner is offline' })).status, 502);
  assert.equal((await hub.state()).activeHere, false);
  const tracked = git('--git-dir=' + dataRepo, 'ls-tree', '-r', '--name-only', 'main');
  assert.doesNotMatch(tracked, /(?:^|\n)(?:config|device-ownership|handoff|link)\.json(?:\n|$)/);
  const ownership = git('--git-dir=' + dataRepo, 'show', '-s', '--format=%B', 'app-ai-devices-' + group);
  assert.ok(!ownership.includes(key));
  assert.equal(JSON.parse(ownership).value.owner, third.id);
});

test('a fenced source resumes after lost acknowledgement and the destination retries data installation', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-device-fence-'));
  const endpoints = [];
  t.after(async () => {
    for (const listener of endpoints) { listener.close(); listener.closeAllConnections(); }
    await cleanup(tmp);
  });
  const key = randomBytes(32).toString('hex');
  const group = 'inbox';
  let head;
  let busy = false;
  let failRead = false;
  let failPublish = false;
  let losePublishReply = false;
  let failInstall = false;
  let beforeSave = async () => {};
  const revision = 'a'.repeat(40);
  const data = {
    dataSyncStatus: () => ({ enabled: true }),
    readDeviceLedger: async () => { if (failRead) throw Error('Partitioned'); return head; },
    writeDeviceLedger: async (_ref, base, entry) => {
      assert.equal(base, head?.oid ?? '');
      if (failPublish) throw Error('Publication interrupted');
      head = { oid: String(entry.value.version).padStart(40, '0'), entry };
      if (losePublishReply) throw Error('Lost acknowledgement');
      return head;
    },
    saveDeviceRevision: async () => revision,
    receiveDeviceRevision: async actual => {
      assert.equal(actual, revision);
      if (failInstall) throw Error('Could not fetch data');
    },
  };
  async function local(id, folder = id) {
    let node;
    const dataDir = path.join(tmp, folder);
    fs.mkdirSync(dataDir);
    const listener = http.createServer(async (req, res) => {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      try {
        if (pathname === deviceRoutes.browser) {
          let body = '';
          for await (const chunk of req) body += chunk;
          device.lastBrowserPacket = JSON.parse(body);
          const result = await node.acceptBrowserCommand(device.lastBrowserPacket, (thread, action, params) =>
            ({ thread, action, params }));
          res.setHeader('Content-Type', 'application/json');
          return res.end(JSON.stringify(result));
        }
        const proof = await node.proof(searchParams.get('challenge'), searchParams.get('expected') ?? '', req.headers['x-app-ai-device-proof']);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(Object.assign(proof, device.proofOverrides)));
      } catch (error) {
        res.writeHead(error.status || 500).end();
      }
    });
    endpoints.push(listener);
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
    const device = {
      endpoint: { id, name: id, url: 'http://127.0.0.1:' + listener.address().port },
      boot(initialize) {
        const config = { dataRepo: 'private', dataBranch: 'main', deviceMembership: normalizeDeviceMembership({ group, key, id, initialize }) };
        node = createDeviceMembership({ config, dataDir, boot: readDeviceBoot(config, dataDir, legacyOwner),
          data, busy: () => busy, canShareGoogle: () => false, beforeSave: context => beforeSave(context),
          afterReceive: async () => {}, changed: () => {}, verifiedHandoffEndpoint: () => device.handoffUrl,
        });
        return node;
      },
    };
    return device;
  }
  const a = await local('a');
  const b = await local('b');
  const initial = [a.endpoint, b.endpoint];
  const source = a.boot(initial);
  const destination = b.boot();
  await source.refresh();
  await destination.refresh();
  assert.equal(source.owns(), true);
  busy = true;
  source.transfer({ owner: 'a', epoch: 1, to: 'b' });
  await source.refresh();
  assert.equal(source.owns(), true);
  assert.equal(head.entry.value.owner, 'a');
  busy = false;
  losePublishReply = true;
  await source.refresh();
  assert.equal(source.owns(), false);
  assert.equal(head.entry.value.owner, 'b');
  failRead = true;
  const restarted = a.boot(initial);
  await restarted.refresh();
  assert.equal(restarted.owns(), false);
  failRead = false;
  failInstall = true;
  await restarted.refresh();
  await destination.refresh();
  assert.equal(restarted.owns(), false);
  assert.equal(destination.owns(), false);
  failInstall = false;
  const newDestination = b.boot();
  await newDestination.refresh();
  assert.equal(newDestination.owns(), true);
  assert.equal(restarted.owns(), false);
  failPublish = true;
  losePublishReply = false;
  newDestination.transfer({ owner: 'b', epoch: 2, to: 'a' });
  await newDestination.refresh();
  assert.equal(head.entry.value.owner, 'b');
  assert.equal(newDestination.owns(), false);
  const beforeRetry = b.boot();
  assert.equal(beforeRetry.owns(), false);
  failPublish = false;
  await beforeRetry.refresh();
  await restarted.refresh();
  assert.equal(head.entry.value.owner, 'a');
  assert.equal(beforeRetry.owns(), false);
  assert.equal(restarted.owns(), true);
  failRead = true;
  const offlineOwner = a.boot(initial);
  await offlineOwner.refresh();
  assert.equal(offlineOwner.owns(), true);
  failRead = false;
  const copiedConfig = (await local('a', 'copied-config')).boot();
  await copiedConfig.refresh();
  assert.equal(copiedConfig.owns(), false);
  assert.match(copiedConfig.status().note, /does not match the registered inbox owner/);

  await t.test('verified routes update on either device and survive a concurrent transfer and restart', async () => {
    const aRoute = 'https://a.example.ts.net/api/handoff/peer';
    const bRoute = 'https://b.example.ts.net/api/handoff/peer';
    const bNewRoute = 'https://b.example.ts.net:8443/api/handoff/peer';
    const manual = { ...b.endpoint, owner: 'a', epoch: 3, handoffUrl: bRoute };
    assert.deepEqual(offlineOwner.advertisedEndpoints().local, a.endpoint);
    await offlineOwner.register(manual);
    assert.deepEqual(offlineOwner.advertisedEndpoints().members, [a.endpoint, b.endpoint]);
    b.proofOverrides = { handoffUrl: bRoute };
    await assert.rejects(offlineOwner.register(manual), { status: 409 });
    delete b.proofOverrides;
    await assert.rejects(beforeRetry.proof('0'.repeat(64), '', '0'.repeat(64)), { status: 403 });

    a.handoffUrl = aRoute;
    await offlineOwner.publishHandoffEndpoint();
    b.handoffUrl = bRoute;
    await beforeRetry.publishHandoffEndpoint();
    await offlineOwner.refresh();
    const advertised = offlineOwner.advertisedEndpoints();
    assert.deepEqual(advertised, {
      localId: 'a', local: { ...a.endpoint, handoffUrl: aRoute }, owner: { ...a.endpoint, handoffUrl: aRoute },
      members: [{ ...a.endpoint, handoffUrl: aRoute }, { ...b.endpoint, handoffUrl: bRoute }], epoch: 3, activeHere: true,
    });
    assert.deepEqual(beforeRetry.advertisedEndpoints().local, { ...b.endpoint, handoffUrl: bRoute });
    assert.equal(beforeRetry.owns(), false);
    const command = { thread: 'linked-thread', action: 'click', x: 30, y: 80 };
    assert.deepEqual(await offlineOwner.sendBrowserCommand('b', command), {
      thread: 'linked-thread', action: 'click', params: { x: 30, y: 80 },
    });
    const oldBrowserPacket = b.lastBrowserPacket;
    await assert.rejects(beforeRetry.acceptBrowserCommand(oldBrowserPacket, assert.fail), { status: 409 });
    await assert.rejects(beforeRetry.acceptBrowserCommand({
      ...oldBrowserPacket, packet: { ...oldBrowserPacket.packet, command: { ...command, x: 31 } },
    }, assert.fail), { status: 403 });
    const prior = head;
    for (const invalid of ['http://b.example.ts.net/api/handoff/peer', 'https://user@b.example.ts.net/api/handoff/peer',
      'https://b.example.ts.net', bRoute + '?q=1', bRoute + '#fragment']) {
      b.handoffUrl = invalid;
      await beforeRetry.refresh();
      assert.match(beforeRetry.status().note, /Invalid verified Handoff endpoint/);
      assert.equal(head, prior);
    }

    b.handoffUrl = bRoute;
    beforeSave = async () => {
      b.handoffUrl = bNewRoute;
      await beforeRetry.publishHandoffEndpoint();
    };
    offlineOwner.transfer({ owner: 'a', epoch: 3, to: 'b' });
    await offlineOwner.refresh();
    assert.equal(head.entry.value.owner, 'a');
    assert.equal(offlineOwner.owns(), false);
    assert.equal(beforeRetry.advertisedEndpoints().local.handoffUrl, bNewRoute);
    const restartedSource = a.boot(initial);
    assert.equal(restartedSource.owns(), false);
    await restartedSource.refresh();
    assert.equal(head.entry.value.epoch, 4);
    assert.equal(head.entry.value.revision, prior.entry.value.revision);
    assert.deepEqual(head.entry.value.devices.map(({ handoffUrl, ...device }) => device),
      prior.entry.value.devices.map(({ handoffUrl, ...device }) => device));
    const restartedDestination = b.boot();
    assert.deepEqual(restartedDestination.advertisedEndpoints().local, { ...b.endpoint, handoffUrl: bNewRoute });
    await restartedDestination.refresh();
    assert.equal(restartedDestination.owns(), true);
    assert.equal(restartedSource.owns(), false);
    await assert.rejects(restartedDestination.acceptBrowserCommand(oldBrowserPacket, assert.fail), { status: 409 });
    assert.deepEqual(await restartedDestination.sendBrowserCommand('a', { thread: 'linked-thread', action: 'status' }),
      { thread: 'linked-thread', action: 'status', params: {} });
    assert.deepEqual(restartedSource.advertisedEndpoints().owner, { ...b.endpoint, handoffUrl: bNewRoute });
    b.handoffUrl = null;
    await restartedDestination.refresh();
    await restartedSource.refresh();
    assert.deepEqual(restartedSource.advertisedEndpoints().owner, b.endpoint);
    assert.equal(restartedDestination.owns(), true);
    a.handoffUrl = 'https://a.example.ts.net:8443/api/handoff/peer';
    await restartedDestination.register({ ...a.endpoint, owner: 'b', epoch: 4, handoffUrl: bRoute });
    assert.deepEqual(restartedDestination.advertisedEndpoints().members.find(member => member.id === 'a'),
      { ...a.endpoint, handoffUrl: a.handoffUrl });
  });
});
