import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

export const TAILSCALE_SETUP_ROUTE = '/api/tailscale-setup';
const PEER_ROUTE = '/api/handoff/peer';
const PROBE = 'x-app-ai-serve-probe';
const PROOF = 'x-app-ai-serve-proof';
const RUN_OPTIONS = { encoding: 'utf8', windowsHide: true, shell: false, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 };
const cli = promisify(execFile);

class SetupError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function runCli(executable, args, options) {
  const pending = cli(executable, args, options);
  pending.child.stdin.end();
  return pending;
}

function dnsName(value) {
  const name = typeof value === 'string' ? value.toLowerCase().replace(/\.$/, '') : '';
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  return name.length <= 253 && new RegExp(`^${label}(?:\\.${label})+\\.ts\\.net$`).test(name) ? name : '';
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function proposalFor(hostname, httpsPort, configured) {
  const host = httpsPort === 443 ? hostname : `${hostname}:${httpsPort}`;
  return { hostname, httpsPort, endpoint: `https://${host}${PEER_ROUTE}`, configured };
}

function loadVerified(file, port) {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.localPort !== port || !dnsName(saved.hostname) || !validPort(saved.httpsPort) ||
        typeof saved.verifiedAt !== 'string' || !Number.isFinite(Date.parse(saved.verifiedAt))) return null;
    const { endpoint } = proposalFor(dnsName(saved.hostname), saved.httpsPort, true);
    return { endpoint, host: new URL(endpoint).host, verifiedAt: saved.verifiedAt };
  } catch {
    return null;
  }
}

function map(value) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new SetupError('unavailable', 'Tailscale returned an unrecognized Serve configuration. Update the Tailscale CLI.');
  }
  return value;
}

function servePorts(config) {
  return [
    ...Object.keys(map(config.TCP)).map(Number),
    ...Object.keys(map(config.Web)).map(host => Number(host.split(':').at(-1))),
    ...Object.keys(map(config.AllowFunnel)).map(host => Number(host.split(':').at(-1))),
  ];
}

function exactRoute(snapshot, httpsPort, target) {
  const { config, hostname, foregroundPorts } = snapshot;
  const key = `${hostname}:${httpsPort}`;
  const port = config.TCP?.[httpsPort];
  const web = Object.entries(map(config.Web)).filter(([host]) => host.endsWith(`:${httpsPort}`));
  const handlers = Object.entries(map(config.Web?.[key]?.Handlers));
  return port?.HTTPS === true && !port.HTTP && !port.TCPForward && !port.TerminateTLS &&
    web.length === 1 && handlers.length === 1 && handlers[0][0] === PEER_ROUTE &&
    handlers[0][1]?.Proxy === target && Object.keys(handlers[0][1]).length === 1 &&
    !foregroundPorts.has(httpsPort) && !Object.entries(map(config.AllowFunnel))
      .some(([host, enabled]) => enabled && host.endsWith(`:${httpsPort}`));
}

function canBind(port, host) {
  return new Promise(resolve => {
    const server = net.createServer(socket => socket.destroy());
    server.once('error', error => resolve(host === '::' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)));
    server.listen({ host, port, exclusive: true, ipv6Only: host === '::' }, () => server.close(() => resolve(true)));
  });
}

async function portAvailable(port) {
  return await canBind(port, '0.0.0.0') && await canBind(port, '::');
}

function probeHttps(endpoint, challenge) {
  return new Promise((resolve, reject) => {
    const req = https.request(endpoint, {
      method: 'HEAD', agent: false, rejectUnauthorized: true,
      signal: AbortSignal.timeout(12_000), headers: { [PROBE]: challenge },
    }, res => {
      res.resume();
      resolve(res.statusCode === 204 ? res.headers[PROOF] : undefined);
    });
    req.once('error', reject);
    req.end();
  });
}

function permissionError(error) {
  return ['EACCES', 'EPERM'].includes(error.code) ||
    /access (?:is )?denied|permission denied|unauthorized|forbidden|administrator|must be root|sudo tailscale/i.test(error.stderr || error.message);
}

function certificateError(error) {
  return /CERT|^ERR_(?:SSL|TLS)_/.test(String(error.code || '')) ||
    /enable https|https.*not enabled|https feature|certificate|acme/i.test(error.stderr || error.message);
}

const certUnavailable = 'Enable HTTPS certificates for this tailnet and check that this device can obtain its Tailscale certificate.';

/**
 * Create one machine-local setup controller per app listener. See the HTTP contract
 * on middleware below. Pass the configured app port and its private DATA_DIR.
 *
 * Mount app.use(setup.middleware) before the global Host check and every ownership
 * proxy. In the incoming Host check, also accept setup.permitsHost(host). Keep the
 * ordinary Origin check and Handoff peer authentication. Do not copy this Host
 * into synced Allowed hosts. On boot verifiedEndpoint() reads the last verified
 * address synchronously. read() reconciles it with the daemon; verify() adds an
 * end-to-end loopback challenge through Serve. Only setup() writes Serve config.
 */
export function createTailscaleSetup({
  port, dataDir, platform = process.platform, execute = runCli, probe = probeHttps,
  availablePort = portAvailable, windowsProgramFiles = process.env.ProgramFiles || 'C:\\Program Files',
  onVerifiedEndpointChange,
}) {
  if (!validPort(port)) throw new TypeError('Tailscale setup needs the app’s actual listener port.');
  const file = path.join(dataDir, 'tailscale-setup.json');
  const target = `http://127.0.0.1:${port}${PEER_ROUTE}`;
  const localHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
  const windows = platform === 'win32';
  const binaries = windows ? [path.win32.join(windowsProgramFiles, 'Tailscale', 'tailscale.exe'), 'tailscale.exe'] : ['tailscale'];
  let executable = binaries[0];
  let verified = loadVerified(file, port);
  let challenge;
  let lastAttempt;
  let queue = Promise.resolve();

  const permitsHost = host => Boolean(verified && verified.host === String(host ?? '').toLowerCase());
  const verifiedEndpoint = () => verified?.endpoint ?? null;

  function notifyEndpointChange() {
    const endpoint = verifiedEndpoint();
    // Local verification completes independently of the shared membership ledger.
    // Its regular refresh retries publication if this attempt fails.
    void Promise.resolve().then(() => onVerifiedEndpointChange?.(endpoint)).catch(() => {});
  }

  function invalidate() {
    if (!verified) return;
    verified = null;
    notifyEndpointChange();
    fs.rmSync(file, { force: true });
  }

  async function command(args) {
    try {
      return await execute(executable, args, RUN_OPTIONS);
    } catch (error) {
      if (error.code !== 'ENOENT' || executable === binaries.at(-1)) throw error;
      executable = binaries.at(-1);
      return execute(executable, args, RUN_OPTIONS);
    }
  }

  async function inspect() {
    if (!['win32', 'linux'].includes(platform)) {
      throw new SetupError('unavailable', 'Local Tailscale setup is available on Windows and Linux.');
    }
    let status, config;
    try {
      status = JSON.parse((await command(['status', '--json', '--peers=false'])).stdout);
      config = map(JSON.parse((await command(['serve', 'status', '--json'])).stdout));
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new SetupError('unavailable', windows ? 'Install Tailscale for Windows, then check again.' : 'Install the Tailscale CLI on Linux, then check again.');
      }
      if (permissionError(error)) {
        throw new SetupError('unavailable', 'This account cannot read the local Tailscale daemon’s status and Serve routes. Check Tailscale’s local permissions.');
      }
      throw new SetupError('unavailable', 'Could not read Tailscale’s status and Serve routes. Start Tailscale or update its CLI, then check again.');
    }
    const hostname = dnsName(status?.Self?.DNSName);
    if (status?.BackendState !== 'Running' || !hostname) {
      throw new SetupError('unavailable', 'Connect this device to Tailscale to get its own tailnet DNS name.');
    }
    const certs = !Object.hasOwn(status, 'CertDomains') || (Array.isArray(status.CertDomains) &&
      status.CertDomains.some(domain => dnsName(domain) === hostname));
    const foregroundPorts = new Set(Object.values(map(config.Foreground)).flatMap(value => servePorts(map(value))));
    const usedPorts = new Set([...servePorts(config), ...foregroundPorts]);
    const snapshot = { config, hostname, certs, foregroundPorts, usedPorts };
    if (verified) {
      const saved = new URL(verified.endpoint);
      if (saved.hostname !== hostname || !certs || !exactRoute(snapshot, Number(saved.port || 443), target)) invalidate();
    }
    return snapshot;
  }

  async function propose(snapshot) {
    if (verified) return proposalFor(snapshot.hostname, Number(new URL(verified.endpoint).port || 443), true);
    const existing = [...snapshot.usedPorts].sort((a, b) => a - b)
      .find(candidate => validPort(candidate) && exactRoute(snapshot, candidate, target));
    if (existing) return proposalFor(snapshot.hostname, existing, true);
    // Installation ports next to the standard app port get different first choices.
    const offset = ((port - 4317) % 1000 + 1000) % 1000;
    for (let i = 0; i < 1000; i++) {
      const candidate = 8443 + (offset + i) % 1000;
      if (candidate !== port && !snapshot.usedPorts.has(candidate) && await availablePort(candidate)) {
        return proposalFor(snapshot.hostname, candidate, false);
      }
    }
    return null;
  }

  function view(status, message, proposal = null, manual = null) {
    return { status, message, proposal, verified: status === 'verified' ? { ...verified } : null, manual };
  }

  function serveArgs(proposal) {
    // Serve strips the mounted path. Reapply it at the loopback destination.
    return ['serve', '--bg', `--https=${proposal.httpsPort}`, `--set-path=${PEER_ROUTE}`, target];
  }

  function manualCommand(args) {
    if (!windows) return { shell: 'Linux terminal', command: ['sudo', 'tailscale', ...args].join(' ') };
    const binary = executable === 'tailscale.exe' ? executable : `& '${executable.replaceAll("'", "''")}'`;
    return { shell: 'Administrator PowerShell', command: [binary, ...args].join(' ') };
  }

  function currentView(snapshot, proposal) {
    if (!snapshot.certs) return view('certificate_error', certUnavailable, proposal);
    if (verified) return view('verified', 'Private Handoff route verified on this device.', proposal);
    if (!proposal) return view('conflict', 'No dedicated HTTPS port was available in 8443–9442.');
    if (lastAttempt?.proposal?.endpoint === proposal.endpoint && lastAttempt.proposal.configured === proposal.configured) {
      return lastAttempt;
    }
    return proposal.configured
      ? view('needs_verification', 'The private Handoff route is configured and ready to verify.', proposal)
      : view('ready', 'A dedicated HTTPS port is available for this device’s Handoff route.', proposal);
  }

  async function verifyRoute(snapshot, proposal) {
    if (!exactRoute(snapshot, proposal.httpsPort, target)) {
      return view('conflict', 'Serve does not have the dedicated private route to this installation. Check the current setup.', proposal);
    }
    const host = new URL(proposal.endpoint).host;
    const request = randomBytes(32).toString('hex');
    const reply = randomBytes(32).toString('hex');
    challenge = { host, request, reply };
    try {
      if (await probe(proposal.endpoint, request) !== reply) {
        throw new SetupError('listener_error', 'The HTTPS route did not reach this app-ai listener.');
      }
    } catch (error) {
      invalidate();
      return certificateError(error)
        ? view('certificate_error', certUnavailable, proposal)
        : view('listener_error', 'The HTTPS route did not reach this app-ai listener. Check Tailscale connectivity and verify again.', proposal);
    } finally {
      challenge = undefined;
    }
    const final = await inspect();
    if (!final.certs) return view('certificate_error', certUnavailable, proposal);
    if (final.hostname !== proposal.hostname || !exactRoute(final, proposal.httpsPort, target)) {
      return view('conflict', 'The private route changed during verification. Check the current setup.', proposal);
    }
    const verifiedAt = new Date().toISOString();
    const temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify({
      localPort: port, hostname: proposal.hostname, httpsPort: proposal.httpsPort, verifiedAt,
    }) + '\n', { mode: 0o600, flush: true });
    fs.renameSync(temp, file);
    const previous = verifiedEndpoint();
    verified = { endpoint: proposal.endpoint, host, verifiedAt };
    if (proposal.endpoint !== previous) notifyEndpointChange();
    return view('verified', 'Private Handoff route verified on this device.', proposal);
  }

  async function run(action, expectedEndpoint) {
    let snapshot = await inspect();
    let proposal = await propose(snapshot);
    if (action === 'read' || !proposal || !snapshot.certs) return currentView(snapshot, proposal);
    if (action === 'setup' && proposal.endpoint !== expectedEndpoint) {
      return view('conflict', 'The proposed address changed. Review the current address before enabling it.', proposal);
    }
    if (!proposal.configured) {
      if (action === 'verify') return currentView(snapshot, proposal);
      const args = serveArgs(proposal);
      try {
        await command(args);
      } catch (error) {
        if (permissionError(error)) {
          return view('permission_required', 'Run this command on this device, then select Verify.', proposal, manualCommand(args));
        }
        if (certificateError(error)) return view('certificate_error', certUnavailable, proposal);
        if (/conflict|already|precondition|another client|in use/i.test(error.stderr || error.message)) {
          return view('conflict', 'The Serve port is in use or its configuration changed. Check the current setup.', proposal);
        }
        return view('error', 'Tailscale could not add the Serve route. Check the Tailscale CLI and try again.', proposal);
      }
      snapshot = await inspect();
      if (snapshot.hostname !== proposal.hostname || !exactRoute(snapshot, proposal.httpsPort, target)) {
        return view('conflict', 'Serve did not install the dedicated private route. Check the current setup.');
      }
      proposal = { ...proposal, configured: true };
    }
    if (!snapshot.certs) return view('certificate_error', certUnavailable, proposal);
    return verifyRoute(snapshot, proposal);
  }

  function operation(action, expectedEndpoint) {
    const pending = queue.then(async () => {
      try {
        const result = await run(action, expectedEndpoint);
        if (action !== 'read') {
          const retryable = ['certificate_error', 'listener_error'].includes(result.status) && result.proposal?.configured;
          lastAttempt = result.manual || retryable ? result : null;
        }
        return result;
      } catch (error) {
        return error instanceof SetupError ? view(error.status, error.message)
          : view('error', 'Could not reconcile or save this device’s Tailscale setup.');
      }
    });
    queue = pending;
    return pending;
  }

  // GET /api/tailscale-setup
  // POST /api/tailscale-setup/setup?endpoint=<encoded proposal.endpoint>
  // POST /api/tailscale-setup/verify
  // Local browser only. POSTs carry JSON ({}), have no user-supplied proxy arguments,
  // and return the same { status, message, proposal, verified, manual } view as GET.
  function middleware(req, res, next) {
    const host = String(req.headers.host || '').toLowerCase();
    const [pathname, query] = req.url.split('?', 2);
    const isPeerPath = pathname === PEER_ROUTE || pathname === PEER_ROUTE + '/';
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    const fromPrivateServe = loopback && req.headers['x-forwarded-host']?.toLowerCase() === host &&
      req.headers['x-forwarded-proto'] === 'https' && !req.headers['tailscale-funnel-request'];
    // This single HEAD challenge reaches the listener before the permanent Host
    // permission exists. It never lets an unverified Host enter the peer handler.
    if (challenge && challenge.host === host && fromPrivateServe && isPeerPath &&
        req.method === 'HEAD' && req.headers[PROBE] === challenge.request) {
      res.writeHead(204, { [PROOF]: challenge.reply, 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (permitsHost(host) && !(fromPrivateServe && isPeerPath && req.method === 'POST')) {
      res.writeHead(403).end();
      return;
    }
    if (pathname !== TAILSCALE_SETUP_ROUTE && !pathname.startsWith(TAILSCALE_SETUP_ROUTE + '/')) return next();
    const respond = (code, result) => res.writeHead(code, {
      'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
    }).end(JSON.stringify(result));
    const origin = req.headers.origin;
    const local = loopback && localHosts.has(host) && !req.headers['x-app-ai-bridge'] &&
      !req.headers['x-forwarded-host'] && !req.headers['x-forwarded-proto'] && !req.headers['x-forwarded-for'] &&
      (!origin || origin === `http://${host}`);
    if (!local || req.method === 'POST' && req.headers['sec-fetch-site'] !== 'same-origin') {
      return respond(403, { error: 'Open app-ai over localhost on this device to manage Tailscale.' });
    }
    if (req.method === 'GET' && pathname === TAILSCALE_SETUP_ROUTE) {
      return operation('read').then(result => respond(200, result));
    }
    if (req.method !== 'POST') return respond(405, { error: 'Use GET to read or POST to set up or verify.' });
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return respond(415, { error: 'JSON only.' });
    }
    if (pathname === TAILSCALE_SETUP_ROUTE + '/verify') {
      return operation('verify').then(result => respond(200, result));
    }
    if (pathname === TAILSCALE_SETUP_ROUTE + '/setup') {
      const endpoint = new URLSearchParams(query).get('endpoint');
      if (!endpoint) return respond(400, { error: 'Select the proposed Tailscale address first.' });
      return operation('setup', endpoint).then(result => respond(200, result));
    }
    return respond(404, { error: 'Unknown Tailscale setup action.' });
  }

  return {
    middleware, permitsHost, verifiedEndpoint,
    read: () => operation('read'),
    setup: endpoint => operation('setup', endpoint),
    verify: () => operation('verify'),
  };
}
