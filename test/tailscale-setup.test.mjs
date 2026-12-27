import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTailscaleSetup, TAILSCALE_SETUP_ROUTE as ROUTE } from '../server/tailscale-setup.js';

const DNS = 'laptop.example.ts.net';
const PEER = 'other.example.ts.net';
const MOUNT = '/api/handoff/peer';
const proxyTarget = port => `http://127.0.0.1:${port}${MOUNT}`;
const absent = () => Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
const failed = stderr => Object.assign(new Error('command failed'), { code: 1, stderr });

function mount(config, port, handlers, { funnel = false } = {}) {
  (config.TCP ||= {})[port] = { HTTPS: true };
  (config.Web ||= {})[`${DNS}:${port}`] = { Handlers: handlers };
  if (funnel) (config.AllowFunnel ||= {})[`${DNS}:${port}`] = true;
}

function call(server, route, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.address().port, path: route,
      method, headers, agent: false, signal: AbortSignal.timeout(2000),
    }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers,
        body: res.headers['content-type']?.includes('application/json') ? JSON.parse(text) : text,
      }));
    });
    req.once('error', reject);
    req.end();
  });
}

async function fixture(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-tailscale-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const daemon = {
    status: { BackendState: 'Running', Self: { DNSName: DNS.toUpperCase() + '.' },
      Peer: { peer: { DNSName: PEER + '.' } }, CertDomains: [DNS] },
    config: options.config === undefined ? {} : options.config,
    commands: [], probes: 0,
  };
  let setup;
  const server = http.createServer((req, res) => {
    setup.middleware(req, res, () => {
      const local = req.headers.host === `127.0.0.1:${server.address().port}`;
      res.statusCode = local || setup.permitsHost(req.headers.host) ? 200 : 403;
      res.end(res.statusCode === 200 ? 'passed through' : '');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const forwarded = endpoint => {
    const { host } = new URL(endpoint);
    return { Host: host, 'X-Forwarded-Host': host, 'X-Forwarded-Proto': 'https' };
  };
  const dependencies = {
    port, dataDir, platform: 'linux',
    availablePort: options.availablePort || (async () => true),
    execute: async (binary, args, settings) => {
      daemon.commands.push({ binary, args, settings });
      if (daemon.missing || daemon.pathOnly && path.win32.isAbsolute(binary)) throw absent();
      if (args[0] === 'status') {
        assert.deepEqual(args, ['status', '--json', '--peers=false']);
        return { stdout: JSON.stringify(daemon.status) };
      }
      if (args[1] === 'status') {
        assert.deepEqual(args, ['serve', 'status', '--json']);
        return { stdout: JSON.stringify(daemon.config) };
      }
      if (daemon.denial) throw failed(daemon.denial);
      if (daemon.skipChange) return { stdout: '' };
      const httpsPort = Number(args[2].split('=')[1]);
      assert.deepEqual(args, ['serve', '--bg', `--https=${httpsPort}`, `--set-path=${MOUNT}`, proxyTarget(port)]);
      assert.equal(daemon.config?.TCP?.[httpsPort], undefined);
      daemon.config ||= {};
      mount(daemon.config, httpsPort, { [MOUNT]: { Proxy: proxyTarget(port) } });
      return { stdout: 'Serve started and running in the background.' };
    },
    probe: async (endpoint, challenge) => {
      daemon.probes++;
      if (daemon.probeError) throw daemon.probeError;
      const headers = { ...forwarded(endpoint), 'X-App-Ai-Serve-Probe': challenge, ...daemon.probeHeaders };
      // The unverified Host can answer only its exact in-flight challenge.
      assert.equal((await call(server, '/', { headers })).status, 403);
      assert.equal((await call(server, MOUNT + '/extra', { method: 'HEAD', headers })).status, 403);
      assert.equal((await call(server, MOUNT, { method: 'HEAD',
        headers: { ...headers, 'X-App-Ai-Serve-Probe': 'wrong' } })).status, 403);
      const reply = await call(server, daemon.probePath || MOUNT, { method: 'HEAD', headers });
      if (reply.status === 204) daemon.lastChallenge = challenge;
      daemon.afterProbe?.();
      return reply.headers['x-app-ai-serve-proof'];
    },
    ...options.overrides,
  };
  setup = createTailscaleSetup(dependencies);
  return {
    port, dataDir, daemon, setup, server, forwarded,
    reopen: overrides => { setup = createTailscaleSetup({ ...dependencies, ...overrides }); return setup; },
    writes: () => daemon.commands.filter(({ args }) => args[0] === 'serve' && args[1] !== 'status'),
  };
}

test('provisions a private mount and preserves unrelated Serve, Funnel and another installation', async t => {
  const config = {
    TCP: { 9443: { TCPForward: '127.0.0.1:3970' } },
    Foreground: { socket: { TCP: { 8443: { HTTP: true } } } },
    Services: { 'svc:lab': { Tun: true } },
  };
  mount(config, 443, { '/': { Proxy: 'http://127.0.0.1:3000' }, '/files': { Path: '/srv/files' } }, { funnel: true });
  mount(config, 7443, { [MOUNT]: { Proxy: proxyTarget(4318) } });
  const before = structuredClone(config);
  const f = await fixture(t, { config });
  const first = await f.setup.read();
  assert.equal(first.status, 'ready');
  assert.equal(first.proposal.hostname, DNS);
  assert.equal(first.proposal.configured, false);
  assert.ok(first.proposal.httpsPort > 8443 && first.proposal.httpsPort < 9443);
  const result = await f.setup.setup(first.proposal.endpoint);
  assert.equal(result.status, 'verified');
  assert.equal(result.verified.endpoint, first.proposal.endpoint);
  assert.equal(f.setup.verifiedEndpoint(), first.proposal.endpoint);
  assert.equal(f.setup.permitsHost(result.verified.host), true);
  assert.equal(f.setup.permitsHost(PEER + ':' + first.proposal.httpsPort), false);
  assert.equal(f.setup.permitsHost(DNS + ':1234'), false);
  assert.equal(f.writes().length, 1);
  assert.deepEqual(f.writes()[0].settings.shell, false);
  const addedPort = first.proposal.httpsPort;
  assert.deepEqual(config.Web[`${DNS}:${addedPort}`].Handlers, { [MOUNT]: { Proxy: proxyTarget(f.port) } });
  const withoutAdded = structuredClone(config);
  delete withoutAdded.TCP[addedPort];
  delete withoutAdded.Web[`${DNS}:${addedPort}`];
  assert.deepEqual(withoutAdded, before);
  const headers = f.forwarded(result.verified.endpoint);
  assert.equal((await call(f.server, MOUNT, { method: 'POST', headers })).body, 'passed through');
  assert.equal((await call(f.server, MOUNT, { method: 'POST',
    headers: { ...headers, 'Tailscale-Funnel-Request': '?1' } })).status, 403);
  assert.equal((await call(f.server, '/api/status', { headers })).status, 403);
  assert.equal((await call(f.server, MOUNT, { method: 'HEAD',
    headers: { ...headers, 'X-App-Ai-Serve-Probe': f.daemon.lastChallenge } })).status, 403);
  const restarted = f.reopen();
  assert.equal(restarted.verifiedEndpoint(), result.verified.endpoint);
  assert.equal((await restarted.read()).status, 'verified');
  assert.equal(f.writes().length, 1);
  assert.equal(f.reopen({ port: f.port === 65535 ? f.port - 1 : f.port + 1 }).verifiedEndpoint(), null);
});

for (const platform of ['linux', 'win32']) {
  test(`gives an exact ${platform} privilege fallback and verifies manual setup`, async t => {
    const f = await fixture(t, { config: null, overrides: { platform, windowsProgramFiles: 'C:\\Program Files' } });
    f.daemon.denial = platform === 'linux' ? 'Access denied: serve config denied' : 'Access is denied. Use an Administrator console.';
    const { proposal } = await f.setup.read();
    const result = await f.setup.setup(proposal.endpoint);
    assert.equal(result.status, 'permission_required');
    const binary = platform === 'linux' ? 'sudo tailscale' : "& 'C:\\Program Files\\Tailscale\\tailscale.exe'";
    assert.deepEqual(result.manual, {
      shell: platform === 'linux' ? 'Linux terminal' : 'Administrator PowerShell',
      command: `${binary} serve --bg --https=${proposal.httpsPort} --set-path=${MOUNT} ${proxyTarget(f.port)}`,
    });
    assert.equal((await f.setup.read()).status, 'permission_required');
    assert.equal((await f.setup.verify()).status, 'permission_required');
    assert.equal(f.setup.verifiedEndpoint(), null);
    assert.equal(f.daemon.probes, 0);
    f.daemon.config = {};
    mount(f.daemon.config, proposal.httpsPort, { [MOUNT]: { Proxy: proxyTarget(f.port) } });
    assert.equal((await f.setup.read()).status, 'needs_verification');
    const verified = await f.setup.verify();
    assert.equal(verified.status, 'verified');
    assert.equal(verified.verified.endpoint, proposal.endpoint);
    assert.equal(f.writes().length, 1);
  });
}

test('uses the Windows PATH when the standard executable is missing', async t => {
  const f = await fixture(t, { overrides: { platform: 'win32' } });
  f.daemon.pathOnly = true;
  const { proposal } = await f.setup.read();
  assert.equal(f.daemon.commands[1].binary, 'tailscale.exe');
  f.daemon.denial = '403 Forbidden';
  assert.match((await f.setup.setup(proposal.endpoint)).manual.command, /^tailscale\.exe serve --bg /);
});

test('reports missing Windows and Linux CLIs without offering a speculative command', async t => {
  for (const platform of ['win32', 'linux']) {
    const f = await fixture(t, { overrides: { platform } });
    f.daemon.missing = true;
    const result = await f.setup.read();
    assert.equal(result.status, 'unavailable');
    assert.match(result.message, platform === 'win32' ? /Windows/ : /Linux/);
    assert.equal(result.proposal, null);
    assert.equal(result.manual, null);
    assert.equal(f.writes().length, 0);
  }
});

test('requires a connected self DNS name and refuses a tailnet with certificates disabled', async t => {
  const f = await fixture(t);
  f.daemon.status.Self.DNSName = 'https://other.example.ts.net/';
  assert.equal((await f.setup.read()).status, 'unavailable');
  f.daemon.status.Self.DNSName = DNS + '.';
  f.daemon.status.CertDomains = null;
  const { status, proposal } = await f.setup.read();
  assert.equal(status, 'certificate_error');
  assert.equal((await f.setup.setup(proposal.endpoint)).status, 'certificate_error');
  assert.equal(f.writes().length, 0);
  f.daemon.status.CertDomains = [DNS];
  assert.equal((await f.setup.read()).status, 'ready');
});

test('can verify an existing dedicated HTTPS 443 mount with a canonical Host', async t => {
  const f = await fixture(t);
  mount(f.daemon.config, 443, { [MOUNT]: { Proxy: proxyTarget(f.port) } });
  const result = await f.setup.verify();
  assert.equal(result.status, 'verified');
  assert.equal(result.verified.endpoint, `https://${DNS}${MOUNT}`);
  assert.equal(f.setup.permitsHost(DNS), true);
  assert.equal(f.setup.permitsHost(DNS + ':8443'), false);
  assert.equal(f.writes().length, 0);
});

test('uses the dedicated existing mount, skips a mixed listener and detects staleness', async t => {
  const f = await fixture(t);
  const handlers = { [MOUNT]: { Proxy: proxyTarget(f.port) } };
  mount(f.daemon.config, 443, handlers, { funnel: true });
  mount(f.daemon.config, 7443, { ...handlers, '/': { Text: 'Existing homepage' } });
  mount(f.daemon.config, 8443, handlers);
  const { proposal } = await f.setup.read();
  assert.equal(proposal.httpsPort, 8443);
  assert.equal(proposal.configured, true);
  assert.equal((await f.setup.verify()).status, 'verified');
  f.daemon.config.AllowFunnel[`${DNS}:8443`] = true;
  assert.equal((await f.setup.read()).status, 'ready');
  assert.equal(f.setup.verifiedEndpoint(), null);
  delete f.daemon.config.AllowFunnel[`${DNS}:8443`];
  assert.equal((await f.setup.read()).status, 'needs_verification');
  assert.equal(f.reopen().verifiedEndpoint(), null);
  assert.equal(f.writes().length, 0);
});

test('reports durable endpoint changes independently of publication failures', { timeout: 5000 }, async t => {
  const changes = [];
  let rejectPublication;
  const firstPublication = new Promise((_, reject) => { rejectPublication = reject; });
  const f = await fixture(t, { overrides: {
    onVerifiedEndpointChange(endpoint) {
      const file = path.join(f.dataDir, 'tailscale-setup.json');
      changes.push([endpoint, fs.existsSync(file)]);
      if (changes.length === 1) return firstPublication;
      if (endpoint) return Promise.reject(Error('Shared ledger unavailable'));
      throw Error('Could not start publication');
    },
  } });
  const handlers = { [MOUNT]: { Proxy: proxyTarget(f.port) } };
  mount(f.daemon.config, 8443, handlers);
  const first = `https://${DNS}:8443${MOUNT}`;
  const next = `https://${DNS}:8444${MOUNT}`;

  assert.equal((await f.setup.setup(first)).status, 'verified');
  rejectPublication(Error('Shared ledger unavailable'));
  assert.equal((await f.setup.verify()).status, 'verified');
  const restarted = f.reopen();
  assert.equal(restarted.verifiedEndpoint(), first);
  assert.equal((await restarted.read()).status, 'verified');
  delete f.daemon.config.Web[`${DNS}:8443`];
  mount(f.daemon.config, 8444, handlers);
  assert.equal((await restarted.read()).status, 'needs_verification');
  assert.equal((await restarted.verify()).status, 'verified');
  assert.equal(restarted.verifiedEndpoint(), next);
  assert.deepEqual(changes, [[first, true], [null, false], [next, true]]);
});

test('rechecks the proposal before writes and reports if all dedicated ports are occupied', async t => {
  let available = true;
  const f = await fixture(t, { availablePort: async () => available });
  const initial = await f.setup.read();
  mount(f.daemon.config, initial.proposal.httpsPort, { '/': { Text: 'Another application' } });
  const stale = await f.setup.setup(initial.proposal.endpoint);
  assert.equal(stale.status, 'conflict');
  assert.notEqual(stale.proposal.httpsPort, initial.proposal.httpsPort);
  assert.equal(f.writes().length, 0);
  available = false;
  const result = await f.setup.read();
  assert.equal(result.status, 'conflict');
  assert.equal(result.proposal, null);
});

test('requires the exact installed route and HTTPS listener before publishing', async t => {
  const f = await fixture(t);
  const { proposal } = await f.setup.read();
  f.daemon.skipChange = true;
  assert.equal((await f.setup.setup(proposal.endpoint)).status, 'conflict');
  assert.equal(f.daemon.probes, 0);
  mount(f.daemon.config, proposal.httpsPort, { [MOUNT]: { Proxy: proxyTarget(f.port) } });
  f.daemon.probePath = '/another-listener';
  assert.equal((await f.setup.verify()).status, 'listener_error');
  assert.equal(f.setup.verifiedEndpoint(), null);
  f.daemon.probeError = Object.assign(new Error('certificate validation failed'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.equal((await f.setup.verify()).status, 'certificate_error');
  assert.equal(f.setup.verifiedEndpoint(), null);
  f.daemon.probePath = MOUNT + '/';
  delete f.daemon.probeError;
  f.daemon.afterProbe = () => { f.daemon.config.AllowFunnel = { [`${DNS}:${proposal.httpsPort}`]: true }; };
  assert.equal((await f.setup.verify()).status, 'conflict');
  assert.equal(f.setup.verifiedEndpoint(), null);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'tailscale-setup.json')), false);
});

test('blocks forwarded, cross-site, nonlocal and non-JSON setup before it can call the CLI', async t => {
  const f = await fixture(t);
  const post = { method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' } };
  for (const headers of [
    { Host: `${PEER}:${f.port}` }, { 'X-App-Ai-Bridge': '1' },
    { 'X-Forwarded-Host': DNS }, { Origin: 'https://example.org' }, { 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    assert.equal((await call(f.server, ROUTE + '/verify', { ...post, headers: { ...post.headers, ...headers } })).status, 403);
  }
  assert.equal((await call(f.server, ROUTE + '/verify', { ...post, headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 415);
  assert.equal((await call(f.server, ROUTE + '/setup', post)).status, 400);
  assert.equal(f.daemon.commands.length, 0);

  const { body, headers } = await call(f.server, ROUTE);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(body.status, 'ready');
  const query = new URLSearchParams({ endpoint: body.proposal.endpoint });
  assert.equal((await call(f.server, `${ROUTE}/setup?${query}`, post)).body.status, 'verified');
  assert.equal(f.setup.verifiedEndpoint(), body.proposal.endpoint);
});
