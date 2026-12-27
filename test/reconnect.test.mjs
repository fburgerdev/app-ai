import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

test('closed live feed retries without duplicating native retries or resetting selection', async () => {
  const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const sources = [], timers = [];
  let refreshed = 0;
  let reportsLoaded = 0;
  class EventSource {
    static CLOSED = 2;
    constructor() { sources.push(this); }
    addEventListener() {}
    close() {}
  }
  const noop = () => {};
  const context = {
    EventSource, setTimeout: fn => timers.push(fn),
    S: { current: 'selected', threads: new Map([['selected', {}]]) },
    refreshThread: () => refreshed++, load: noop, loadProjects: noop,
    loadReports: () => reportsLoaded++,
    connLost: noop, connBack: noop, checkStatus: noop, checkRunningVersion: noop, onThread: noop,
    onThreadDeleted: noop, onMessage: noop, onLive: noop, onArtifacts: noop,
    setBrain: noop, onReports: noop, usePluginCatalog: noop,
  };
  vm.runInNewContext(app.slice(app.indexOf('function connect('), app.indexOf('async function load()')) + '\nconnect(true);', context);
  sources[0].readyState = 0;
  sources[0].onerror();
  assert.equal(timers.length, 0);
  for (const i of [0, 1]) {
    sources[i].readyState = EventSource.CLOSED;
    sources[i].onerror();
    assert.equal(timers.length, 1);
    timers.shift()();
  }
  await sources[2].onopen();
  assert.equal(refreshed, 1);
  assert.equal(reportsLoaded, 1);
});

test('update polling reloads a stale page even after Settings reads the new version', async () => {
  const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const before = { revision: 'previous', subject: 'Previous version' };
  const after = { revision: 'latest', subject: 'Restore handover in the device badge menu' };
  let reloads = 0;
  let runningVersion = before;
  const storage = new Map();
  const context = vm.createContext({
    fetch: async () => ({ json: async () => ({ runningVersion }) }),
    location: { reload: () => reloads++ },
    sessionStorage: { setItem: (key, value) => storage.set(key, value) },
    renderUpdate: () => {},
  });
  vm.runInContext(app.slice(app.indexOf('let updateNow = null;'), app.indexOf('function renderUpdate()')) +
    app.slice(app.indexOf('async function checkUpdate()'), app.indexOf('\ncheckUpdate();')), context);
  await vm.runInContext('checkUpdate()', context);
  assert.equal(reloads, 0);
  runningVersion = after;
  context.S = { connections: { app: after } };
  await vm.runInContext('checkUpdate()', context);
  assert.equal(reloads, 1);
  assert.equal(storage.get('app-updated'), after.subject);
  assert.equal(vm.runInContext('checkRunningVersion(S.connections.app)', context), true);
  assert.equal(reloads, 1, 'a reconnect during reload does not reload twice');
});

test('one missed probe stays online and a truncated feed reaches the browser', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-reconnect-'));
  process.env.APP_AI_DATA = dir;
  fs.writeFileSync(path.join(dir, 'link.json'), JSON.stringify({ choice: 'remote', handedOverAt: 1 }));
  const { loadConfig } = await import('../server/config.js');
  const link = await import('../server/link.js');
  let probes = 0, stream;
  const hub = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.end(JSON.stringify({ ok: ++probes !== 2 }));
    } else {
      stream = res;
      res.write('retry: 1500\n\n');
    }
  });
  const laptop = http.createServer((req, res) => {
    req.originalUrl = req.url;
    link.passOn(req, res);
  });
  t.after(() => {
    for (const server of [laptop, hub]) { server.close(); server.closeAllConnections(); }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const listen = async server => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  };
  const url = await listen(laptop);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    remote: await listen(hub), hubHandover: true, remoteCheckSeconds: 1,
  }));
  const config = loadConfig();
  await link.initLink(config, {
    busy: () => false,
    boot: link.readBootState(config.handoverTopology),
    authorize: () => ({}),
  });
  for (let i = 0; i < 100 && probes < 3; i++) {
    await sleep(50);
    if (probes >= 2) assert.equal(link.status().online, true);
  }
  assert.ok(probes >= 3);
  assert.equal(link.status().active, 'remote');
  const response = await fetch(url + '/api/events', { signal: AbortSignal.timeout(3000) });
  stream.destroy();
  await assert.rejects(response.text(), /terminated|socket|aborted/i);
});
