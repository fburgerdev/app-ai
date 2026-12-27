import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PEER_ROUTE } from '../server/handoff-wire.js';
import { TAILSCALE_SETUP_ROUTE as SETUP_ROUTE } from '../server/tailscale-setup.js';
import { cleanup, freePort, until } from './helpers.mjs';

const server = fileURLToPath(new URL('../server/index.js', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('APP_AI_')));
const moduleUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');

// Keep the app's controller, middleware, and Git ledger. Substitute only daemon
// reads and the transport for its HTTPS challenge in these loopback processes.
const loader = moduleUrl(`
  const stub = ${JSON.stringify(`
    import fs from 'node:fs';
    import http from 'node:http';
    const daemon = () => JSON.parse(fs.readFileSync(process.env.TEST_TAILSCALE_DAEMON, 'utf8'));
    export function createTailscaleSetup(options) {
      return realSetup({ ...options, platform: 'linux', availablePort: async () => true,
        execute: async (_binary, args) => {
          if (args[0] === 'status') return { stdout: JSON.stringify(daemon().status) };
          if (args[0] === 'serve' && args[1] === 'status') return { stdout: JSON.stringify(daemon().serve) };
          throw Error('Unexpected Tailscale command in fixture');
        },
        probe: (endpoint, challenge) => new Promise((resolve, reject) => {
          const { host, pathname } = new URL(endpoint);
          http.request('http://127.0.0.1:' + options.port + pathname, {
            method: 'HEAD', headers: { Host: host, 'X-Forwarded-Host': host, 'X-Forwarded-Proto': 'https',
              'X-App-Ai-Serve-Probe': challenge },
            signal: AbortSignal.timeout(2000),
          }, reply => {
            reply.resume();
            resolve(reply.headers['x-app-ai-serve-proof']);
          }).once('error', reject).end();
        }),
      });
    }
  `)};
  export async function resolve(specifier, context, next) {
    const result = await next(specifier, context);
    if (specifier !== './tailscale-setup.js') return result;
    const source = 'import { createTailscaleSetup as realSetup } from ' + JSON.stringify(result.url) + ';' + stub;
    return { url: 'data:text/javascript;base64,' + Buffer.from(source).toString('base64'), shortCircuit: true };
  }
`);
const preload = moduleUrl(`import { register } from 'node:module'; register(${JSON.stringify(loader)});`);

test('the app publishes local verified routes on either device and clears them after a daemon read', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-handoff-membership-'));
  const children = [];
  t.after(() => cleanup(root, children));
  const dataRepo = path.join(root, 'shared.git');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', dataRepo]);
  const group = 'team-inbox';
  const key = randomBytes(32).toString('hex');

  async function instance(id) {
    const port = await freePort();
    const url = 'http://127.0.0.1:' + port;
    const data = path.join(root, id);
    const daemon = path.join(root, id + '-daemon.json');
    const hostname = id + '.example.ts.net';
    const endpoint = httpsPort => `https://${hostname}:${httpsPort}${PEER_ROUTE}`;
    fs.mkdirSync(data);
    let child;
    function serve(httpsPort) {
      fs.writeFileSync(daemon, JSON.stringify({
        status: { BackendState: 'Running', Self: { DNSName: hostname + '.' }, CertDomains: [hostname] },
        serve: httpsPort ? {
          TCP: { [httpsPort]: { HTTPS: true } },
          Web: { [hostname + ':' + httpsPort]: { Handlers: { [PEER_ROUTE]: { Proxy: url + PEER_ROUTE } } } },
        } : {},
      }));
    }
    serve();
    async function json(route, body, headers = {}) {
      const request = body === undefined ? undefined : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      };
      const response = await fetch(url + route, request);
      const payload = await response.text();
      assert.equal(response.status, 200, payload);
      return JSON.parse(payload);
    }
    const setup = async (action, selected) => {
      const query = selected ? '?' + new URLSearchParams({ endpoint: selected }) : '';
      return json(SETUP_ROUTE + (action ? '/' + action : '') + query, action ? {} : undefined, { 'Sec-Fetch-Site': 'same-origin' });
    };
    function forwarded(route, selected, { method = 'POST', headers = {} } = {}) {
      const { host } = new URL(selected);
      return new Promise((resolve, reject) => {
        const request = http.request(url + route, {
          method, headers: { Host: host, 'X-Forwarded-Host': host, 'X-Forwarded-Proto': 'https',
            'Content-Type': 'application/json', ...headers },
          signal: AbortSignal.timeout(2000),
        }, response => {
          response.resume();
          resolve({ status: response.statusCode, cache: response.headers['cache-control'] });
        });
        request.once('error', reject).end();
      });
    }
    return {
      descriptor: { id, name: id, url },
      json, setup, serve, endpoint, forwarded,
      persistVerification(httpsPort) {
        fs.writeFileSync(path.join(data, 'tailscale-setup.json'), JSON.stringify({
          localPort: port, hostname, httpsPort, verifiedAt: new Date().toISOString(),
        }));
      },
      async start(initialize) {
        fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
          port, brainRepo: '', cards: { auto: false }, selfUpdate: false, dataRepo, remoteCheckSeconds: 3600,
          deviceMembership: { group, key, id, initialize },
        }));
        child = spawn(process.execPath, ['--import', preload, server], { stdio: 'ignore', env: {
          ...env, APP_AI_DATA: data, APP_AI_FAKE: '1', TEST_TAILSCALE_DAEMON: daemon,
        } });
        children.push(child);
        await until(() => json('/api/health'), id + ' is listening', 2000);
      },
      async stop() {
        const stopped = once(child, 'exit');
        child.kill();
        await stopped;
      },
    };
  }

  const owner = await instance('owner');
  const standby = await instance('standby');
  const members = [owner.descriptor, standby.descriptor];
  const waitForRoute = (app, expected, activeHere) => until(async () => {
    const view = await app.json('/api/devices/endpoints');
    assert.equal(view.epoch, 1);
    assert.equal(view.activeHere, activeHere);
    assert.ok(view.local);
    assert.equal(view.local.handoffUrl, expected);
    return view;
  }, app.descriptor.id + ' publishes ' + expected, 2000);

  owner.serve(8443);
  owner.persistVerification(8443);
  await owner.start(members);
  await waitForRoute(owner, owner.endpoint(8443), true);
  await standby.start();
  await owner.json('/api/devices/register', { ...standby.descriptor, owner: 'owner', epoch: 1 });

  for (const app of [owner, standby]) {
    const first = app.endpoint(8444);
    app.serve(8444);
    const installed = await app.setup('setup', first);
    assert.equal(installed.verified?.endpoint, first, installed.message);
    await waitForRoute(app, first, app === owner);
    assert.deepEqual(await app.forwarded(PEER_ROUTE, first), { status: 403, cache: 'no-store' });
    assert.equal((await app.forwarded(PEER_ROUTE, first, { method: 'GET' })).status, 403);
    for (const route of ['/api/health', '/api/devices/endpoints', SETUP_ROUTE, PEER_ROUTE + '/extra']) {
      assert.equal((await app.forwarded(route, first)).status, 403);
    }
    assert.deepEqual(await app.forwarded(PEER_ROUTE, first, {
      headers: { 'Tailscale-Funnel-Request': '?1' },
    }), { status: 403, cache: undefined });
    const next = app.endpoint(8445);
    app.serve(8445);
    assert.equal((await app.setup()).status, 'needs_verification');
    await waitForRoute(app, undefined, app === owner);
    assert.deepEqual(await app.forwarded(PEER_ROUTE, first), { status: 403, cache: undefined });
    const verified = await app.setup('verify');
    assert.equal(verified.verified?.endpoint, next, verified.message);
    await waitForRoute(app, next, app === owner);
  }

  await standby.stop();
  standby.serve(8446);
  standby.persistVerification(8446);
  await standby.start();
  const restarted = await waitForRoute(standby, standby.endpoint(8446), false);
  assert.equal(restarted.owner.handoffUrl, owner.endpoint(8445));
  assert.deepEqual(await standby.forwarded(PEER_ROUTE, standby.endpoint(8446)), { status: 403, cache: 'no-store' });
  assert.deepEqual(await standby.forwarded(PEER_ROUTE, restarted.owner.handoffUrl), { status: 403, cache: undefined });
});
