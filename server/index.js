// The local server: serves the interface and the API it talks to.
// Bound to this computer only (127.0.0.1); nothing here is reachable from outside.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import express from 'express';
import { loadConfig, log, DATA_DIR, installedRemote } from './config.js';
import * as brain from './brain.js';
import * as store from './store.js';
import * as runner from './runner.js';
import * as stack from './stack.js';
import * as extraction from './extract.js';
import * as google from './google.js';
import { initReads, logRead } from './reads.js';
import * as queue from './queue.js';
import * as cards from './cards.js';
import * as projects from './projects.js';
import * as checkins from './checkins.js';
import * as repos from './repos.js';
import * as videokit from './videokit.js';
import { COMPANION_PLUGIN, companionEntries, createCompanionRuntime } from './companion-apps.js';
import { connectOdysseus, createOdysseus, isOdysseus } from './odysseus.js';
import * as datasync from './datasync.js';
import * as link from './link.js';
import * as events from './events.js';
import * as days from './days.js';
import { initRepair, report } from './repair.js';
import { createPruner } from './prune.js';
import { buildPolicy, runAgent } from './agent.js';
import { git as runGit, displayRemote } from './git.js';
import { initShip, isShipping, anyShipping, onMerged } from './ship.js';
import { initPi } from './pi.js';
import { initWorkFiles } from './workfiles.js';
import { stats, recount as recountStats } from './stats.js';
import { initLabels, reloadLabels } from './labels.js';
import * as nextActions from './nextactions.js';
import { overview as usageOverview } from './usage.js';
import { planNow } from './plan.js';
import { startSelfUpdate, updateStatus, checkNow, lockForUpdate, unlockUpdate, noteMerged, fakeAvailable } from './selfupdate.js';
import * as gate from './gate.js';
import { parseMail, closesOnSend } from './mail.js';
import { getState, setState, reloadState, readPad, writePad, cleanAllowedHost, savedAllowedHosts, savedPlugins, watchWorkingHours, MODELS, EFFORTS, TIER_NAMES, isTier } from './state.js';
import * as drafts from './drafts.js';
import * as secrets from './secrets.js';
import { addSecret, SecretError } from './addsecret.js';
import { dateDMY, dateTimeDMY, readPrompt, todayLine } from './util.js';
import { ROOT } from './util.js';
import { MAX_OWN_PINS, isOwnPin } from './pings.js';
import { isPluginRequest, isPluginCallback, mountPlugins } from './plugins.js';
import { createHandoff, HANDOFF_PLUGIN, PEER_ROUTE, peerAuthorization, WIRE_LIMIT } from './handoff.js';
import { libraryCheckouts } from './plugin-libraries.js';
import { VAULT_PLUGIN, legacyVault, vaultProfile } from './vault-context.js';
import { OUTLINE_PLUGIN, initOutline, outline, selectOutline } from './brain-outline.js';
import { GMAIL_PLUGIN, legacyGmail } from './gmail-policy.js';
import { CALENDAR_PLUGIN, initCalendar, legacyCalendar } from './calendar-policy.js';
import { OPPORTUNITIES_PLUGIN, OPPORTUNITY_RULES_PLUGIN, initOpportunities, legacyOpportunity } from './opportunity-policy.js';
import { DAILY_REPORT_PLUGIN, initReportPolicy, legacyReport } from './report-policy.js';
import { SUPERVISOR_PLUGIN, initSupervisor, legacySupervisor } from './supervisor-policy.js';
import { HANDOVER_PLUGIN, handoverProtocolConfig } from './handover-policy.js';
import { deviceRoutes } from './device-membership.js';
import { createTailscaleSetup } from './tailscale-setup.js';

const config = loadConfig();
const linkBoot = link.readBootState(config.handoverTopology, config);
const topology = linkBoot.topology;
Object.assign(config, handoverProtocolConfig(topology), { handoverTopology: topology });
const dedicatedHub = topology.role === 'receiver';
const hubController = () => config.handoverTopology.role === 'controller' && config.hubHandover;
const stateFile = path.join(DATA_DIR, 'state.json');
let plugins;
config.vaultReadOnly = false;
const configuredVault = legacyVault(config);
const wantsOpen = process.argv.includes('--open');
const url = `http://localhost:${config.port}`;
// Record the running revision before startup waits for any data sync.
const version = (() => {
  try {
    const [revision, commit, date, ...subject] = execFileSync(
      'git', ['log', '-1', '--format=%H|%h|%cI|%s'], { cwd: ROOT, encoding: 'utf8', windowsHide: true },
    ).trim().split('|');
    return { revision, commit, date, subject: subject.join('|'), startedAt: Date.now() };
  } catch {
    return { revision: '', commit: '', date: '', subject: '' };
  }
})();
const codeRemote = installedRemote(ROOT);
const codeRepo = displayRemote(codeRemote);

brain.initBrain(config);
secrets.initSecrets(brain.vaultEnabled() ? config : { ...config, brainDir: '', secretsKey: '' });
repos.initRepos(config);
runner.initRunner(config, { pluginInstructions: threadId => plugins?.draftingInstructions(threadId) });
extraction.initExtraction(config, () => plugins?.backend(extraction.FILING_PLUGIN)?.filing);
initOutline(() => selectOutline(savedPlugins()[OUTLINE_PLUGIN], plugins?.backend(OUTLINE_PLUGIN)?.outline));
google.initGoogle(config, () => {
  const saved = getState().plugins[GMAIL_PLUGIN];
  if (saved) return saved.enabled ? plugins?.backend(GMAIL_PLUGIN)?.gmail || null : null;
  return config.fake || google.hasGmailGrant() ? legacyGmail : null;
});
initCalendar(() => {
  const saved = getState().plugins[CALENDAR_PLUGIN];
  if (saved) return plugins?.backend(CALENDAR_PLUGIN)?.calendar;
  return config.fake || google.hasCalendarGrant() ? legacyCalendar : null;
});
initOpportunities(() => {
  const saved = getState().plugins;
  const shared = saved[OPPORTUNITIES_PLUGIN];
  const compatible = brain.vaultWritable() && brain.brainStatus().ready;
  const opportunities = shared ? plugins?.backend(OPPORTUNITIES_PLUGIN)?.opportunities
    : compatible ? legacyOpportunity.opportunities : null;
  if (!opportunities) return null;
  const personal = saved[OPPORTUNITY_RULES_PLUGIN];
  const opportunityRules = !compatible ? null : personal ? plugins?.backend(OPPORTUNITY_RULES_PLUGIN)?.opportunityRules
    : legacyOpportunityEligible(shared) ? legacyOpportunity.opportunityRules : null;
  return { opportunities, opportunityRules };
});
const configuredReportTime = String(config.report.at ?? '').trim();
const legacyReportTime = config.report.auto && /^([01]?\d|2[0-3]):[0-5]\d$/.test(configuredReportTime)
  ? configuredReportTime.padStart(5, '0') : '';
initReportPolicy(() => {
  const saved = getState().plugins[DAILY_REPORT_PLUGIN];
  if (!saved) return config.report.auto ? { ...legacyReport, at: legacyReportTime } : null;
  const policy = plugins?.backend(DAILY_REPORT_PLUGIN)?.dailyReports;
  if (typeof policy?.template !== 'string' || !policy.template.trim()) return null;
  try { return { template: policy.template, at: policy.schedule(saved.data) }; }
  catch { return null; }
});

let existingProfile;
const usesLegacySupervisor = state => existingProfile && state.supervisorLegacy !== false;
const legacySupervisorSettings = () => ({
  continueWhenNoDecision: config.autoRetry.goAhead ?? brain.vaultWritable(),
  reviewQueuedNext: true,
});
initSupervisor(() => {
  const state = getState();
  const saved = state.plugins[SUPERVISOR_PLUGIN];
  if (saved) return plugins?.backend(SUPERVISOR_PLUGIN)?.supervisor(saved.data);
  return usesLegacySupervisor(state) ? { ...legacySupervisor, ...legacySupervisorSettings() } : null;
});

function installed(id) {
  const entry = plugins?.catalog().entries.find(entry => entry.id === id);
  return Boolean(entry && (!entry.repo || getState().pluginLibraries.some(
    library => library.repo === entry.repo && library.revision === entry.revision,
  )));
}
function handoverPreference() {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
    if (!isRecord(saved) || Object.hasOwn(saved, 'plugins') && !isRecord(saved.plugins)) return null;
    if (!Object.hasOwn(saved.plugins || {}, HANDOVER_PLUGIN)) return undefined;
    const value = saved.plugins[HANDOVER_PLUGIN]?.enabled;
    return typeof value === 'boolean' ? value : null;
  } catch (error) {
    return error.code === 'ENOENT' && !Object.hasOwn(getState().plugins, HANDOVER_PLUGIN) ? undefined : null;
  }
}

// Keep the personal fallback through a staggered library update on an existing Brain.
function legacyOpportunityEligible(shared) {
  return !shared || shared.enabled === true && shared.data?.legacyBrain === true;
}
initReads(config);
queue.initQueue(config);
cards.initCards(config);
initWorkFiles({ log });
await datasync.initDataSync(config, { restore: linkBoot.restoreOnBoot });
existingProfile = fs.existsSync(stateFile) || fs.readdirSync(path.join(DATA_DIR, 'threads')).length > 0 ||
  fs.existsSync(path.join(DATA_DIR, 'brain', '.git')) || typeof config.autoRetry.goAhead === 'boolean';
await google.reloadSharedConnection();
// Threads are loaded after the data repo had its chance to restore them.
store.loadThreads();
// When the other computer's state comes in later, everything kept in memory is read again.
datasync.onReload(() => {
  store.reloadThreads(); reloadState(); queue.reloadQueue(); reloadLabels();
  existingProfile ||= fs.existsSync(stateFile);
  days.policyChanged();
});
datasync.onReload(google.reloadSharedConnection);

const app = express();
app.disable('x-powered-by');

// ---------- only this computer's own browser may talk to the API ----------
//
// Any web page can make a browser send requests to localhost. Two checks stop that:
// the Host header must be this server (blocks DNS rebinding), and anything that changes
// state must come from this app's own pages and carry JSON (which other sites cannot
// send without asking permission first, and permission is never given).
const localHosts = new Set([`localhost:${config.port}`, `127.0.0.1:${config.port}`]);
const configuredHosts = new Set((config.allowedHosts || []).map(h => String(h).trim().toLowerCase()));
const allowedHost = (host) => localHosts.has(host) || configuredHosts.has(host) || savedAllowedHosts().includes(host);
const arrivesThroughBridge = (req) => req.headers['x-app-ai-bridge'] === '1';
const isLoopbackHost = (req) => localHosts.has(String(req.headers.host || '').toLowerCase());
const isLocal = (req) => isLoopbackHost(req) && !arrivesThroughBridge(req);
let deviceRequests = 0;
const fromPage = (req) => req.headers['sec-fetch-site'] === 'same-origin';

const tailscaleSetup = createTailscaleSetup({
  port: config.port,
  dataDir: DATA_DIR,
  onVerifiedEndpointChange: link.publishDeviceHandoffEndpoint,
});
app.use(tailscaleSetup.middleware);

app.use((req, res, next) => {
  const host = String(req.headers.host || '').toLowerCase();
  if (!allowedHost(host) && !tailscaleSetup.permitsHost(host)) return res.status(403).send('Forbidden');
  if (isPluginRequest(req.path)) {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'POST') return res.status(405).json({ code: 'method_not_allowed', error: 'Use POST for plugin requests.' });
    const localProxy = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
      String(req.get('X-Forwarded-Host') || '').toLowerCase() === host && req.get('X-Forwarded-Proto') === 'https';
    const protocol = req.secure || localProxy ? 'https' : 'http';
    const origin = req.get('Origin');
    // Validate before the device bridge rewrites Host and strips Origin.
    if (!fromPage(req) || (origin !== undefined && origin !== `${protocol}://${host}`))
      return res.status(403).json({ code: 'forbidden', error: 'Open the plugin from the inbox.' });
    if (!req.is('application/json'))
      return res.status(415).json({ code: 'invalid_request', error: 'Plugin requests require JSON.' });
  }
  if (isPluginCallback(req.path)) {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'GET') return res.status(405).json({ code: 'method_not_allowed', error: 'Use GET for the OAuth callback.' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin && !allowedHost(origin.replace(/^https?:\/\//, '').toLowerCase())) return res.status(403).send('Forbidden');
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return res.status(415).send('JSON only');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
// The inbox can be served by another device, but its launchers target this laptop.
app.get('/api/companion-apps/local', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const entries = isLocal(req) ? await refreshCompanions() : [];
  res.json({ entries: await Promise.all(entries.map(async entry => {
    const icon = await runtime.icon(entry.id);
    return { ...entry,
      ...(icon ? { iconUrl: `/api/companion-apps/local/${entry.id}/icon.svg?v=${icon.version}` } : {}),
      ...(isOdysseus(entry) ? { launchUrl: '/api/odysseus/local' } : {}),
    };
  })) });
});
app.get('/api/companion-apps/local/:id/icon.svg', async (req, res) => {
  const icon = isLocal(req) && await runtime.icon(req.params.id);
  if (!icon) return res.sendStatus(404);
  res.set('Content-Security-Policy', "sandbox; default-src 'none'");
  res.type('image/svg+xml').sendFile(icon.file, { dotfiles: 'allow', cacheControl: false });
});
app.get('/api/odysseus/local', (req, res) => {
  res.set('Cache-Control', 'no-store').json({
    available: isLocal(req) && canRunOdysseus && (link.ownsInbox() || Boolean(link.equalDevices())),
  });
});
app.post('/api/odysseus/local', async (req, res) => {
  if (!isLocal(req) || req.get('Sec-Fetch-Site') !== 'same-origin')
    return res.status(403).json({ error: 'Open Odysseus from the laptop’s inbox.' });
  try {
    await refreshCompanions();
    res.json(await odysseus.run(undefined, 'show'));
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});
app.post('/api/threads/:id/odysseus', async (req, res) => {
  if (!isLocal(req) || req.get('Sec-Fetch-Site') !== 'same-origin')
    return res.status(403).json({ error: 'Open Odysseus from the laptop’s inbox.' });
  if (!canRunOdysseus || (!link.ownsInbox() && !link.equalDevices()))
    return res.status(503).json({ error: 'Odysseus needs a desktop that owns this inbox or is paired with its owner.' });
  if (!/^[\w-]{1,100}$/.test(req.params.id))
    return res.status(400).json({ error: 'Invalid conversation thread.' });
  if (link.ownsInbox()) {
    const thread = store.getThread(req.params.id);
    if (!thread) return res.status(404).json({ error: 'No such thread.' });
    if (thread.stackOf || thread.filesItself || thread.kind === 'card')
      return res.status(400).json({ error: 'Open Odysseus from a conversation thread.' });
  }
  // The standby's thread list may lag the owner. Only the owner can run tools for
  // a thread, and activation only opens or focuses a linked tab on this desktop.
  try {
    await refreshCompanions();
    res.json(await odysseus.run(req.params.id, 'activate'));
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});
// A reload also checks the standby that served the address in the address bar.
// Check on that device before forwarding the rest of the page to the owner.
let lastReloadCheck = 0;
const refreshOnReload = (alsoPeer = false) => {
  if (Date.now() - lastReloadCheck < 10_000) return;
  lastReloadCheck = Date.now();
  if (alsoPeer && (hubController() || link.isRemote())) void link.refreshRemoteUpdate();
  if (!link.handoverInProgress()) void checkNow();
};
app.post('/api/update/refresh', (req, res, next) => {
  if (!isLocal(req)) return hubController() ? res.sendStatus(403) : next();
  res.sendStatus(202);
  refreshOnReload(true);
});
if (linkBoot.membership) {
  // Keep the peer request's authentication and body intact across a standby.
  app.post(PEER_ROUTE, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.origin || !peerAuthorization(req.headers.authorization)) return res.sendStatus(403);
    next();
  });
  const devices = () => link.equalDevices();
  const handleDevice = fn => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await fn(req)); }
    catch (error) { res.status(error.status || 503).json({ error: error.status ? error.message : 'Device handover is temporarily unavailable.' }); }
  };
  app.get(deviceRoutes.directory, handleDevice(() => devices().status()));
  app.get(deviceRoutes.endpoints, handleDevice(link.advertisedDeviceEndpoints));
  app.get('/api/device-handover/candidates', handleDevice(() => link.candidateStatus()));
  app.get(deviceRoutes.probe, handleDevice(req => devices().proof(req.query.challenge, req.query.expected, req.headers['x-app-ai-device-proof'])));
  app.post(deviceRoutes.browser, express.json({ limit: '272kb' }), handleDevice(req => {
    if (req.headers.origin) throw Object.assign(new Error('Browser relay requires a paired device.'), { status: 403 });
    return devices().acceptBrowserCommand(req.body, async (thread, action, params) => {
      if (action === 'status' && !odysseus.available()) return { connected: false };
      return odysseus.run(thread, action, params);
    });
  }));
  app.use((req, res, next) => {
    const epoch = req.headers['x-app-ai-device-epoch'];
    const view = devices().status();
    if (epoch && (!view.activeHere || epoch !== `${view.group}:${view.localId}:${view.epoch}`))
      return res.set('X-App-Ai-Device-Stale', '1').sendStatus(503);
    if (req.method === 'GET' && ['/api/status', '/api/link', '/api/device-handover', '/api/health'].includes(req.path)) return next();
    if (!view.activeHere) return link.passOn(req, res);
    // Let reads and live status continue while an idle boundary is reached.
    // Google callbacks are GETs that can write a token, so count them as writes.
    const writes = !['GET', 'HEAD'].includes(req.method) || req.path === '/auth/google/callback' || isPluginCallback(req.path);
    if (!writes) return next();
    if (view.transferring) return res.status(503).json({ error: 'Handover in progress. Try again once it finishes.' });
    ++deviceRequests;
    const end = res.end;
    let ended = false;
    res.end = function (...args) {
      if (!ended) {
        ended = true;
        // A disconnected client can still have an async handler writing data.
        // Wait until the handler ends its response, including after a disconnect.
        setImmediate(() => {
          --deviceRequests;
          if (devices().moving()) void devices().refresh();
        });
      }
      return end.apply(this, args);
    };
    next();
  });
  app.get(deviceRoutes.reachable, handleDevice(() => ({ ok: true })));
  app.post(deviceRoutes.transfer, express.json({ limit: '4kb' }), handleDevice(req => devices().transfer(req.body)));
  app.post(deviceRoutes.register, express.json({ limit: '4kb' }), handleDevice(req => devices().register(req.body)));
}
app.use('/auth/google', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (link.hubStandby() || link.handoverInProgress()) {
    return res.status(503).send('Try Google sign-in from Connections once the active instance is ready.');
  }
  next();
});
// ---------- the laptop and the Pi ----------
// On the laptop, while the Pi is reachable, the page's requests are passed on to it.
// These few are always this computer's own.
// The night prune (server/prune.js). Florian, 16-11-2026: scheduled, on the Pi, saved part
// by part. Its progress is a file on this computer only, never in the data repo.
const pruner = createPruner({
  stateFile: path.join(DATA_DIR, 'prune-run.json'),
  vaultDir: config.brainDir,
  protectedPaths: config.protectedPaths,
  runAgent: (params) => runAgent({ ...params, fake: config.fake, usageKind: 'prune' }),
  withWriter: brain.withWriter,
  pullForWriting: brain.pullForWriting,
  commitAndPush: brain.commitAndPush,
  discardChanges: brain.discardChanges,
  checkPush: () => runGit(config.brainDir, ['push', '--dry-run', '--quiet', 'origin', `HEAD:${config.brainBranch}`]),
  checkPolicy: async () => {
    const policy = buildPolicy({ mode: 'extract', cwd: config.brainDir, artifactsDir: null, protectedPaths: config.protectedPaths });
    const probes = [
      ['Write', { file_path: path.join(config.brainDir, brain.coreName(), 'People', 'x.md'), content: 'x' }],
      ['Edit', { file_path: path.join(config.brainDir, brain.coreName(), 'Projects Index.md'), old_string: 'a', new_string: 'b' }],
      ['Bash', { command: `rm "${brain.coreName()}/People/x.md"` }],
      ['Bash', { command: `git mv "${brain.coreName()}/Projects/a.md" "Archive/Projects/a.md"` }],
    ];
    for (const [tool, input] of probes) {
      const r = await policy(tool, input);
      if (r.behavior !== 'allow') return `${tool} is refused (${r.message})`;
    }
    return '';
  },
  createReport: ({ title, text }) => {
    const thread = store.createThread({ title, kind: 'brain-update' });
    store.appendMessage(thread.id, { role: 'assistant', parts: [{ type: 'text', text }] });
    // Like a brain update's thread, it files his answers itself (runner.js, `filesItself`).
    store.updateThread(thread.id, { extractedCount: 1, queuedAt: Date.now(), gist: 'The night prune: what went in, and its questions', filesItself: true });
    datasync.saveNow('prune report').catch(() => {});
    return thread.id;
  },
  log,
  readPrompt,
  today: todayLine,
  dateDMY,
  model: () => getState().model,
  effort: () => getState().effort,
});
// A turn held by the usage limit is not work in progress: it must not keep the laptop
// from handing over, or the app from updating itself.
// A merge being tested counts too: a restart in the middle would leave it half done.
// Only this computer's own turns: the other computer's are its to wait for. (The Pi's
// update waited an hour on 23-11-2026 for a turn the laptop ran.)
const isBusy = () => store.listThreads().some((t) => t.state === 'working' && !t.held && store.mine(t)) || extraction.extractionStatus().running || cards.cardsStatus().running || Boolean(days.reportsRunning()) || pruner.status().partRunning || anyShipping() || google.changingGoogleConnection();
await link.initLink(config, {
  boot: linkBoot,
  verifiedHandoffEndpoint: tailscaleSetup.verifiedEndpoint,
  busy: () => Boolean(isBusy() || deviceRequests || gate.reason() === 'update'),
  beforeDeviceSave: async ({ capabilities }) => {
    if (capabilities.shareGoogle) await google.shareExistingConnection();
    handoff.prepareTransfer();
  },
  afterDeviceReceive: async (transfer) => {
    handoff.verifyTransfer(transfer);
  },
  authorize: () => {
    const data = datasync.dataSyncStatus();
    return { preference: handoverPreference(), installed: installed(HANDOVER_PLUGIN), dataSyncEnabled: data.enabled && !data.error };
  },
});
// Reloads from another device check the owner after normal forwarding.
app.post('/api/update/refresh', (req, res) => {
  res.sendStatus(202);
  refreshOnReload();
});
let receiving = false;
app.get('/api/device-handover', (req, res) => {
  const status = link.deviceStatus();
  res.set('Cache-Control', 'no-store').json({ ...status, inProgress: status.inProgress || receiving, managesCandidates: true });
});
const candidatesRoute = '/api/device-handover/candidates';
app.use(candidatesRoute, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!isLocal(req)) return res.status(403).json({ error: 'Open app-ai locally on the controller to manage devices.' });
  next();
});
app.get(candidatesRoute, (req, res) => res.json(link.candidateStatus()));
app.get(candidatesRoute + '/connections', async (req, res) => res.json(await link.checkCandidateConnections()));
for (const [method, action] of [['post', 'add'], ['put', 'select'], ['patch', 'edit'], ['delete', 'remove']]) {
  app[method](candidatesRoute, express.json({ limit: '4kb' }), (req, res) => {
    try { res.json(link.changeCandidate(action, req.body)); }
    catch (error) { res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not save handover devices.' }); }
  });
}
function guardHandoverPreference(id) {
  if (id === HANDOVER_PLUGIN && (dedicatedHub || !link.handoverPolicy().canTurnOff)) {
    const message = link.equalDevices() ? 'Wait for the inbox to finish moving before changing Device handover.'
      : 'Take the inbox back to the controller before changing Device handover.';
    throw Object.assign(new Error(message), { status: 409 });
  }
}
app.put('/api/plugins/:id', (req, res, next) => {
  try { guardHandoverPreference(req.params.id); next(); }
  catch (error) { res.status(error.status).json({ error: error.message }); }
});
if (dedicatedHub) {
  const transfer = fn => async (req, res) => {
    if (!datasync.dataSyncStatus().enabled) return res.status(503).json({ error: 'Shared data sync is unavailable.' });
    if (receiving) return res.status(409).json({ error: 'Another transfer is in progress.' });
    receiving = true;
    try { await fn(req, res); }
    catch (error) { res.status(503).json({ error: error.message }); }
    finally { receiving = false; }
  };
  app.get('/api/sync/hub', (req, res) => res.json({
    protocol: 1, active: !link.hubStandby(), shareGoogle: google.canShareConnection(), epoch: link.receiverEpoch(),
  }));
  app.post('/api/sync/hub/activate', transfer(async (req, res) => {
    // Pausing advances the local sequence so a late activation request
    // cannot wake the receiver after the controller has taken work back.
    const oldController = topology.source === 'legacy' && req.query.epoch === undefined;
    if (!oldController && req.query.epoch !== String(link.receiverEpoch()))
      return res.status(409).json({ error: 'The receiver has already settled that handover.' });
    if (link.hubStandby()) {
      await datasync.receiveHandover(req.query.revision);
      const desired = handoverPreference();
      // The preference arrives in the transferred revision. A new receiver
      // need not have loaded the library or opened the inbox in standby.
      if (desired !== true && !(desired === undefined && topology.source === 'legacy'))
        return res.status(409).json({ error: 'Device handover is off or its shared preference is unavailable.' });
      link.assignHub(true);
    }
    res.json({ ok: true });
  }));
  app.post('/api/sync/hub/pause', transfer(async (req, res) => {
    if (!link.hubStandby() && req.query.shareGoogle === '1') await google.shareExistingConnection();
    link.assignHub(false);
    await datasync.saveNow('handover');
    const error = await datasync.notOnGithub();
    if (error) return res.status(503).json({ error });
    res.json({ ok: true, revision: await datasync.handoverRevision() });
  }));
  app.get('/api/sync/hub/repos', (req, res) => res.json({ repos: repos.clonedRepos() }));
  app.use('/api', (req, res, next) => link.hubStandby() && req.path !== '/health'
    ? res.status(503).json({ error: `${topology.peerName} owns app-ai.` }) : next());
}
app.get('/api/link', (req, res) => res.json(link.status()));
app.post('/api/link', express.json(), async (req, res) => {
  if (link.equalDevices()) return res.status(409).json({ error: 'Choose a destination in the shared device list.' });
  try { res.json(await link.choose(req.body?.choice, req.body?.peer)); }
  catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});
app.use('/api', (req, res, next) => {
  if (link.handoverInProgress() && (!['GET', 'HEAD'].includes(req.method) || isPluginCallback(req.originalUrl.split('?', 1)[0])))
    return res.status(503).json({ error: 'Handover in progress. Try again once it finishes.' });
  next();
});
// The other computer hands over: take in what it saved, or save what is here.
app.post('/api/sync/pull', async (req, res) => {
  if (hubController() && !link.maySyncPeriodically()) return res.status(409).json({ error: 'This device is waiting for the inbox.' });
  try { res.json({ ok: true, changed: await datasync.pullNow() }); } catch (err) { res.status(502).json({ error: err.message }); }
});
// The laptop says every few seconds that it is doing the work, so the Pi leaves the
// background work (cards, events) to it; ?release=1 when it hands over.
app.post('/api/sync/lease', (req, res) => {
  link.takeLease(req.query.release !== '1');
  res.json({ ok: true });
});
// The status line on the laptop: which side does the work, what is still running or
// not saved, and whether the laptop can sleep.
let lastStatusSave = 0;
let statusBranches = [];
let statusBranchScan = null;
let nextStatusBranchScan = 0;
function refreshStatusBranches() {
  if (statusBranchScan || Date.now() < nextStatusBranchScan) return;
  // A checkout scan can take longer than the browser's status request timeout.
  statusBranchScan = repos.unpushed({ busy: isShipping })
    .then(branches => { statusBranches = branches; })
    .catch(() => {})
    .finally(() => {
      statusBranchScan = null;
      nextStatusBranchScan = Date.now() + 4000;
    });
}
const showLocalStatus = ['win32', 'darwin'].includes(process.platform) || process.env.APP_AI_STATUS_BAR === '1';
app.get('/api/status', async (req, res) => {
  const l = link.status();
  if (config.hubHandover && l.active === 'remote') {
    // The controller reports its link without inspecting or saving its dormant copy.
    return res.json({
      show: true, link: l, busy: { threads: [], extracting: false, cards: false },
      saved: { enabled: false }, unpushed: [], locked: true,
      stage: link.handoverInProgress() ? 'getting-ready' : 'safe', safe: !link.handoverInProgress(),
      canFetchHubRepos: hubController() && isLocal(req),
      bridgeVersion: version.commit,
    });
  }
  const threads = store.listThreads().filter((t) => t.state === 'working' && !t.held).map((t) => ({ id: t.id, title: t.title }));
  const extracting = extraction.extractionStatus().running;
  const carding = cards.cardsStatus().running;
  const saved = await datasync.unsaved();
  refreshStatusBranches();
  const busy = threads.length > 0 || extracting || carding;
  // While getting ready: save as soon as the last turn ends, so "safe" is true when it is.
  if (link.maySyncPeriodically() && l.finalizing && !busy && saved.enabled && (saved.files || saved.ahead) && !saved.error) datasync.saveNow('getting ready to suspend').catch(() => {});
  const savedAll = !saved.enabled || (saved.files === 0 && saved.ahead === 0);
  // Four stages, Florian's words (13-11-2026): locked means the app starts nothing by
  // itself, and anything he sends unlocks it again.
  const locked = Boolean(l.finalizing) || l.active === 'remote';
  // Changes waiting for the next timed save are saved ahead of it: at once while he is
  // leaving this computer, so "saving" means saving, and otherwise once a minute. It used
  // to be every 15 seconds whenever the page was open, which made up to 370 saves an hour
  // on GitHub, each of which the Pi took in by reading all its threads again (18-11-2026).
  const saveEvery = locked || l.switching ? 15_000 : Math.max(5, Number(config.statusSaveSeconds) || 60) * 1000;
  if (link.maySyncPeriodically() && !savedAll && !saved.error && Date.now() - lastStatusSave > saveEvery) { lastStatusSave = Date.now(); datasync.saveNow('state').catch(() => {}); }
  // Unsaved changes only count as "still doing something" while he is leaving: otherwise
  // they are the ordinary state between two saves.
  const doing = busy || l.switching || (locked && !savedAll);
  res.json({
    show: l.enabled || showLocalStatus,
    link: l,
    busy: { threads, extracting, cards: carding },
    saved,
    unpushed: statusBranches,
    locked,
    stage: locked ? (doing ? 'getting-ready' : 'safe') : (doing ? 'busy' : 'idle'),
    safe: locked && !doing,
  });
});
let fetchingRepos;
app.post('/api/link/fetch-repos', async (req, res, next) => {
  if (!hubController()) return next();
  if (!isLocal(req)) return res.status(403).json({ error: 'Open app-ai on the controller to fetch the receiver’s repos.' });
  if (!link.isRemote()) return res.status(409).json({ error: 'The receiver needs to own the inbox to fetch its repos.' });
  fetchingRepos ??= (async () => {
    const names = await link.remoteRepos();
    const result = { cloned: [], fetched: [], failed: [] };
    for (const full of new Set(names)) {
      if (typeof full !== 'string' || !full.includes('/') || repos.repoName(full) !== full) continue;
      try {
        result[await repos.fetchForReview(full)].push(full);
      } catch {
        result.failed.push(full);
      }
    }
    return result;
  })().finally(() => { fetchingRepos = null; });
  try { res.json(await fetchingRepos); } catch (err) { res.status(502).json({ error: err.message }); }
});

// Keep the app processes and Video Kit's repo operations on the desktop, even
// when the inbox and the shared plugin settings are served by the hub.
const videoApp = (entry) => entry.id === 'video-kit' && entry.repo.endsWith('/app-ytvideo-kit');
const codeApp = (entry) => entry.id === 'code-kit' && entry.repo.endsWith('/app-code-kit');
const canRunOdysseus = !config.fake && !dedicatedHub &&
  (process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY));
const odysseus = createOdysseus({
  directory: DATA_DIR,
  entry: () => canRunOdysseus && runtime.list().find(isOdysseus),
});
runner.setBrowserCompanion({
  connect: thread => link.ownsInbox() && configuredCompanions().some(entry => entry.enabled && isOdysseus(entry))
    ? connectOdysseus(thread, odysseus, link.equalDevices()) : null,
});
const runtime = createCompanionRuntime({
  fake: config.fake, log,
  resolve(entry) {
    const [owner] = entry.repo.split('/');
    const repoRoot = path.join(config.reposDir, owner);
    const url = `${config.repoBase.replace(/\/$/, '')}/${entry.repo}.git`;
    const dir = path.join(DATA_DIR, 'companion-apps', entry.repo);
    if (videoApp(entry)) return { ...entry, url, dir: config.videoKit?.dir || path.join(DATA_DIR, 'videokit'),
      args: ['--no-open'], healthPath: '/api/projects',
      env: { YTKIT_ROOTS: repoRoot, YTKIT_ONLY: 'ytvideo-', YTKIT_APPAI: `http://127.0.0.1:${config.port}` } };
    if (codeApp(entry)) return { ...entry, url, dir: config.codeKit?.dir || path.join(DATA_DIR, 'codekit'),
      healthPath: '/api/repos', env: { CODEKIT_ROOTS: repoRoot, CODEKIT_DATA: path.join(DATA_DIR, 'codekit-data') } };
    if (isOdysseus(entry)) return { ...entry, url, dir, healthPath: '/health', env: odysseus.environment };
    return { ...entry, url, dir };
  },
});
const configuredCompanions = () => companionEntries(getState().plugins[COMPANION_PLUGIN],
  plugins.catalog().entries.some(entry => entry.id === COMPANION_PLUGIN), config.port);
let refreshingCompanions;
function refreshCompanions() {
  if (dedicatedHub) return Promise.resolve([]);
  refreshingCompanions ??= (async () => {
    let entries;
    if (link.isRemote()) {
      try {
        entries = companionEntries({ enabled: true, data: { apps: await link.remoteCompanionApps() } }, true, config.port);
      } catch { return runtime.list(); }
    } else entries = configuredCompanions();
    if (!canRunOdysseus) entries = entries.filter(entry => !isOdysseus(entry));
    const video = entries.find(entry => entry.enabled && videoApp(entry));
    const wasVideo = runtime.list().find(videoApp);
    videokit.setVideoKitPort(video?.port);
    await runtime.reconcile(entries);
    if (video && !wasVideo && !config.fake) void videokit.syncVideoRepos().catch(error => log(`Video Kit: ${error.message}`));
    return runtime.list();
  })().finally(() => { refreshingCompanions = null; });
  return refreshingCompanions;
}
function localVideo(req, res, next) {
  if (dedicatedHub || !isLocal(req)) return res.status(403).json({ error: 'Open Video Kit on the laptop.' });
  if (!runtime.list().some(videoApp)) return res.status(404).json({ error: 'Video Kit is off.' });
  next();
}
// Older companion releases still use these URLs for their launch link and video write protocol.
const kitLink = (match) => async (req, res) => {
  const entry = isLocal(req) && (await refreshCompanions()).find(match);
  res.json({ url: entry ? `http://localhost:${entry.port}` : '' });
};
app.get('/api/videokit', kitLink(videoApp));
app.get('/api/codekit', kitLink(codeApp));
app.post('/api/videokit/refresh', localVideo, express.json(), async (req, res) => {
  try { res.json(await videokit.refresh(repos.repoName(req.body?.repo))); } catch (err) { res.status(400).json({ error: err.message }); }
});
app.get('/api/videokit/held', localVideo, (req, res) => {
  try { res.json(videokit.held(repos.repoName(req.query.repo))); } catch (err) { res.status(400).json({ error: err.message }); }
});
app.post('/api/videokit/save', localVideo, express.json({ limit: '5mb' }), async (req, res) => {
  try { res.json(await videokit.save(repos.repoName(req.body?.repo), req.body?.files, String(req.body?.message || '').slice(0, 200), { from: req.body?.from ?? null, handover: req.body?.handover === true })); } catch (err) { res.status(err.stale ? 409 : 400).json({ error: err.message, ...(err.stale ? { stale: true, paths: err.paths } : {}) }); }
});
// The hub serves the rest of the app, including its interface, sign-ins and settings.
app.post('/api/update/check', (req, res, next) => {
  if (hubController() && isLocal(req)) {
    if (link.isRemote()) void checkNow();
    else void link.refreshRemoteUpdate();
  }
  next();
});
app.use((req, res, next) => hubController() && link.isRemote() ? link.passOn(req, res) : next());
app.post('/api/status/save', async (req, res) => res.json(await datasync.saveNow('state')));
// Getting ready to suspend: nothing new starts and everything is saved; the status line
// says when it is safe. Works whether or not the Pi is there.
app.post('/api/status/finalize', express.json(), (req, res) => {
  res.json({ finalizing: link.setFinalize(req.body?.on !== false) });
});
app.post('/api/sync/push', async (req, res) => {
  await datasync.saveNow('handover');
  const unsaved = await datasync.notOnGithub();
  if (unsaved) return res.status(502).json({ error: unsaved });
  res.json({ ok: true });
});
const handoff = createHandoff({
  verifiedEndpoint: tailscaleSetup.verifiedEndpoint,
  port: config.port,
  name: os.hostname() + ' · ' + config.port,
  membership: config.deviceMembership,
  devices: link.advertisedDeviceEndpoints,
  owns: link.ownsInbox,
  mayRefresh: () => handoffEnabled() && link.ownsInbox() && link.mayRunBackground(),
  knownProject: projects.isKnownProject,
  checkThread: async (thread) => {
    if (isShipping(thread.id) || (thread.repoBranch && (await repos.unpushed()).some(item => item.id === thread.id))) {
      throw Object.assign(new Error('Push or finish the repo work before handing off this thread.'), { status: 409 });
    }
  },
  prepareReply: (thread, reply) => {
    if (!reply) return null;
    const typed = cleanText(reply.text);
    const answers = cleanAnswers(reply.answers);
    const ids = Array.isArray(reply.files) ? [...new Set(reply.files)] : [];
    const missing = () => Object.assign(new Error('Some attachments are no longer available. Attach them again before handing off.'), { status: 409 });
    if (ids.length > 20 || ids.some(id => typeof id !== 'string' || !/^[a-z0-9]{6,40}$/.test(id))) throw missing();
    const files = store.planAttachments(thread.id, pendingFiles(ids));
    if (files.length !== ids.length) throw missing();
    const text = answers.length ? runner.answersText(answers, typed) : typed;
    return text || files.length ? { typed, answers, text, files } : null;
  },
  closeThread: (thread, handedTo, reply) => {
    queue.recordDecision(reply ? 'replied and closed' : 'done', thread);
    if (reply) {
      const { text, typed, answers } = reply;
      runner.sendMessage(thread.id, text, { files: store.attachPlannedFiles(thread.id, reply.files), doneAfter: true, answers, typed });
      drafts.clearDraft(thread.id);
    }
    const closed = store.updateThread(thread.id, { state: 'done', doneAt: Date.now(), error: '', handedTo });
    if (!reply) runner.sign(thread.id, { again: true }).catch(() => {});
    cards.maybeMakeCards();
    return closed;
  },
});
const handoffEnabled = () => getState().plugins[HANDOFF_PLUGIN]?.enabled === true &&
  plugins.catalog().entries.some(entry => entry.id === HANDOFF_PLUGIN);
const handoffError = (res, error) => {
  if (!error.status) log('Handoff: ' + (error.code || error.name));
  res.status(error.status || 500).json({ error: error.status ? error.message : 'Handoff could not be saved.' });
};
app.post(PEER_ROUTE, (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!handoffEnabled() || !link.ownsInbox()) return res.sendStatus(503);
  if (req.headers.origin || !peerAuthorization(req.headers.authorization)) return res.sendStatus(403);
  try {
    if (!handoff.permits(req.headers.authorization)) return res.sendStatus(403);
    next();
  } catch (error) { handoffError(res, error); }
}, express.json({ limit: WIRE_LIMIT, inflate: false }), (req, res) => {
  try { res.json(handoff.receive(req.body, req.headers.authorization)); }
  catch (error) { handoffError(res, error); }
});
app.use((req, res, next) => !link.equalDevices() && link.isRemote() ? link.passOn(req, res) : next());
app.get('/api/companion-apps/configuration', (req, res) => res.json({ entries: configuredCompanions() }));

// Uploads carry a whole file and get a larger limit; everything else stays small.
const smallJson = express.json({ limit: '5mb' });
const uploadJson = express.json({ limit: '36mb' });
app.use((req, res, next) => isPluginRequest(req.path) ? next() : (req.path === '/api/uploads' ? uploadJson : smallJson)(req, res, next));
app.post('/api/handoff', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!handoffEnabled()) return res.status(404).json({ error: 'Enable Handoff in Settings → Plugins.' });
  try {
    res.json(await handoff.control(req.body));
    if (req.body?.action === 'configure') refreshHandoff();
  }
  catch (error) { handoffError(res, error); }
});
function refreshHandoff() {
  handoff.refresh()?.catch(error => log('Handoff address refresh: ' + (error.code || error.name)));
}
store.events.on('link-switched', refreshHandoff);
setInterval(refreshHandoff, 15_000).unref();
let vaultRetry;
async function syncVault({ warm = true } = {}) {
  clearTimeout(vaultRetry);
  const result = await brain.changeVault(() => {
    const installed = plugins.catalog().entries.some(entry => entry.id === VAULT_PLUGIN);
    const saved = getState().plugins;
    if (installed && configuredVault.brainRepo && !Object.hasOwn(saved, VAULT_PLUGIN)) {
      setState({ plugins: { ...saved, [VAULT_PLUGIN]: { enabled: true, data: { preload: configuredVault.preload } } } });
    }
    return vaultProfile(configuredVault, getState().plugins[VAULT_PLUGIN], installed);
  }, isBusy, () => {
    secrets.initSecrets(brain.vaultWritable() ? config : { ...config, brainDir: '', secretsKey: '' });
    store.events.emit('brain', extraction.extractionStatus());
  });
  if (result === 'busy') vaultRetry = setTimeout(() => syncVault().catch(error => log(`vault: ${error.message}`)), 1000).unref();
  if (result === 'changed' && warm) void refreshVault();
  days.policyChanged();
  await syncOpportunities();
}

async function refreshVault() {
  await brain.ensureClone();
  await brain.refresh({ force: true });
  store.events.emit('brain', extraction.extractionStatus());
  store.events.emit('cards', cards.cardsStatus());
  await recountStats().catch(() => {});
}

async function syncFiling() {
  await plugins.prepareBackend(extraction.FILING_PLUGIN);
  store.events.emit('brain', extraction.extractionStatus());
}

async function syncOutline() {
  const saved = getState().plugins;
  const installed = plugins.catalog().entries.some(entry => entry.id === OUTLINE_PLUGIN);
  if (installed && configuredVault.brainRepo && !Object.hasOwn(saved, OUTLINE_PLUGIN)) {
    setState({ plugins: { ...saved, [OUTLINE_PLUGIN]: { enabled: true } } });
  }
  await plugins.prepareBackend(OUTLINE_PLUGIN);
  store.events.emit('brain', extraction.extractionStatus());
}

async function syncGmail() {
  const saved = getState().plugins;
  const installed = plugins.catalog().entries.some(entry => entry.id === GMAIL_PLUGIN);
  if (installed && google.hasGmailGrant() && !Object.hasOwn(saved, GMAIL_PLUGIN)) {
    setState({ plugins: { ...saved, [GMAIL_PLUGIN]: { enabled: true } } });
  }
  await plugins.prepareBackend(GMAIL_PLUGIN);
  store.events.emit('brain', extraction.extractionStatus());
  store.events.emit('connections', {});
}

async function syncCalendar() {
  const saved = getState().plugins;
  const installed = plugins.catalog().entries.some(entry => entry.id === CALENDAR_PLUGIN);
  if (installed && google.hasCalendarGrant() && !Object.hasOwn(saved, CALENDAR_PLUGIN)) {
    setState({ plugins: { ...saved, [CALENDAR_PLUGIN]: { enabled: true } } });
  }
  await plugins.prepareBackend(CALENDAR_PLUGIN);
  store.events.emit('connections', {});
}

async function syncOpportunities() {
  const saved = getState().plugins;
  const next = { ...saved };
  if (brain.vaultWritable()) {
    const installed = id => plugins.catalog().entries.some(entry => entry.id === id);
    if (installed(OPPORTUNITIES_PLUGIN) && !Object.hasOwn(saved, OPPORTUNITIES_PLUGIN)) {
      next[OPPORTUNITIES_PLUGIN] = { enabled: true, data: { legacyBrain: true } };
    }
    if (installed(OPPORTUNITY_RULES_PLUGIN) && !Object.hasOwn(saved, OPPORTUNITY_RULES_PLUGIN)
      && legacyOpportunityEligible(next[OPPORTUNITIES_PLUGIN])) {
      next[OPPORTUNITY_RULES_PLUGIN] = { enabled: true };
    }
  }
  if (Object.keys(next).length !== Object.keys(saved).length) setState({ plugins: next });
  await Promise.all([plugins.prepareBackend(OPPORTUNITIES_PLUGIN), plugins.prepareBackend(OPPORTUNITY_RULES_PLUGIN)]);
  store.events.emit('cards', cards.cardsStatus());
}

async function syncWorkflowPlugins() {
  if (!link.maySyncPeriodically()) return;
  const state = getState();
  const saved = state.plugins;
  const next = { ...saved };
  if (installed(DAILY_REPORT_PLUGIN) && config.report.auto && !Object.hasOwn(saved, DAILY_REPORT_PLUGIN)) {
    next[DAILY_REPORT_PLUGIN] = { enabled: true, data: { at: legacyReportTime } };
  }
  if (installed(SUPERVISOR_PLUGIN) && usesLegacySupervisor(state) && !Object.hasOwn(saved, SUPERVISOR_PLUGIN)) {
    next[SUPERVISOR_PLUGIN] = { enabled: true, data: legacySupervisorSettings() };
  }
  if (installed(HANDOVER_PLUGIN) && topology.source === 'legacy' && handoverPreference() === undefined) {
    next[HANDOVER_PLUGIN] = { enabled: true };
  }
  if (Object.keys(next).length !== Object.keys(saved).length) setState({ plugins: next });
  await Promise.all([plugins.prepareBackend(DAILY_REPORT_PLUGIN), plugins.prepareBackend(SUPERVISOR_PLUGIN)]);
  days.policyChanged();
}

plugins = mountPlugins(app, process.env.APP_AI_PLUGINS_DIR || path.join(ROOT, 'plugins'), log, {
  checkout: libraryCheckouts(path.join(DATA_DIR, 'plugin-checkouts')),
  projectTree: projects.projectTree,
  ownsInbox: link.ownsInbox,
  beginRequest: () => {
    ++deviceRequests;
    return () => { --deviceRequests; };
  },
  beforeChange: guardHandoverPreference,
  changed: async (catalog) => {
    days.policyChanged();
    if (link.isRemote() || !link.maySyncPeriodically() && topology.durable) return;
    await syncVault();
    await syncWorkflowPlugins();
    await syncOutline();
    await syncFiling();
    await syncGmail();
    await syncCalendar();
    store.events.emit('plugin-catalog', catalog);
    if (!link.isRemote()) void refreshCompanions();
  },
  settingsChanged: (id) => {
    if (id === VAULT_PLUGIN) return syncVault();
    if (id === extraction.FILING_PLUGIN) return syncFiling();
    if (id === OUTLINE_PLUGIN) return syncOutline();
    if (id === GMAIL_PLUGIN) return syncGmail();
    if (id === CALENDAR_PLUGIN) return syncCalendar();
    if (id === OPPORTUNITIES_PLUGIN || id === OPPORTUNITY_RULES_PLUGIN) return syncOpportunities();
    if (id === DAILY_REPORT_PLUGIN || id === SUPERVISOR_PLUGIN) return syncWorkflowPlugins();
  },
});
const reconcilePlugins = () => { void plugins.reconcile().catch(error => log(`plugins: ${error.message}`)); };
watchWorkingHours();
setInterval(() => { void plugins.runBackground(); }, 5 * 60_000).unref();
datasync.onReload(() => {
  if (!topology.durable || link.maySyncPeriodically()) return plugins.reconcile();
});
store.events.on('link-switched', () => { if (topology.durable && link.maySyncPeriodically()) reconcilePlugins(); });
// A pinned plugin may still be downloading. Apply the saved switch immediately
// so the legacy connection cannot be used while an explicitly disabled plugin loads.
if (!topology.durable || link.maySyncPeriodically()) {
  const saved = getState().plugins;
  if (!existingProfile && !Object.hasOwn(saved, SUPERVISOR_PLUGIN)) {
    // Keep a fresh profile opt-in across restarts and handover, even before a
    // library is installed and it has any plugin preferences.
    setState({ supervisorLegacy: false });
  }
  await syncVault({ warm: false });
}
reconcilePlugins();

// ---------- the interface and its libraries ----------
const vendor = (route, dir) => app.use(route, express.static(path.join(ROOT, 'node_modules', dir), { maxAge: '1d' }));
vendor('/vendor/marked', 'marked/lib');
vendor('/vendor/dompurify', 'dompurify/dist');
vendor('/vendor/katex', 'katex/dist');
vendor('/vendor/highlight', '@highlightjs/cdn-assets');
vendor('/vendor/fonts/literata', '@fontsource-variable/literata');
vendor('/vendor/fonts/instrument-sans', '@fontsource-variable/instrument-sans');
vendor('/vendor/fonts/jetbrains-mono', '@fontsource-variable/jetbrains-mono');
// The mail file format is the same code on both sides. (dotfiles: the app may live
// under a folder like ~/.local, which sendFile refuses otherwise.)
app.get('/mail.js', (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.type('text/javascript').sendFile(path.join(ROOT, 'server', 'mail.js'), { dotfiles: 'allow' }); });
// The page and its modules are always checked against the server (a 304 when unchanged),
// never taken from the browser's cache on trust: after the app updates itself, a cached
// old module next to a new one stops the whole page (17-11-2026).
app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'], setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));

// ---------- state and live updates ----------
// `local` says whether the browser runs on the same computer as the app. Opening a file
// in another program only makes sense there.
function publicConfig(req) {
  const vault = brain.brainStatus();
  return { threadShell: config.threadShell, fake: config.fake, dataDir: DATA_DIR, defaultChatProvider: config.defaultChatProvider, brainRepo: vault.repo, vaultEnabled: vault.enabled, vaultWritable: vault.writable, local: isLocal(req) };
}

function connections(req) {
  const { repo, ...data } = datasync.dataSyncStatus();
  return {
    google: google.googleStatus(),
    remote: {
      local: isLocal(req),
      name: config.remote || topology.source === 'configured' ? config.localName : dedicatedHub ? 'Hub' : '',
      allowedHosts: [...new Set([...configuredHosts, ...savedAllowedHosts()])],
      configuredHosts: [...configuredHosts],
      savedHosts: savedAllowedHosts(),
    },
    data: { ...data, repo: displayRemote(repo) },
    app: { ...version, repo: codeRepo, update: updateStatus() },
  };
}

// Which version runs and whether Claude is in the middle of something. The Pi's update
// script asks this before it restarts the app.
app.get('/api/health', (req, res) => res.json({ ok: true, busy: Boolean(isBusy() || link.handoverInProgress()), pruning: pruner.status().partRunning, version: version.commit }));

app.get('/api/state', (req, res) => {
  cards.maybeMakeCards();
  res.json({
    threads: store.listThreads(),
    brain: extraction.extractionStatus(),
    config: publicConfig(req),
    connections: connections(req),
    plugins: plugins.catalog(),
    settings: { ...getState(), models: MODELS, efforts: EFFORTS, tierNames: TIER_NAMES },
    queue: queue.queueStatus(),
    cards: cards.cardsStatus(),
  });
});

// Search (Ctrl K on the page): every thread whose conversation holds all the words, the
// most recent first, each with the place where they stand. Titles are matched on the page,
// which has them already; this reads the conversations themselves, done and archived
// threads included.
const searchTexts = new Map(); // thread id -> { at, texts, whole }
app.get('/api/search', (req, res) => {
  const words = String(req.query.q || '').toLowerCase().split(/\s+/).filter((w) => w.length > 1).slice(0, 6);
  if (!words.length) return res.json({ hits: [] });
  const hits = [];
  const threads = store.listThreads().filter((t) => t.kind !== 'card').sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const t of threads) {
    // A conversation is read once and kept until it changes: every key he types searches again.
    let kept = searchTexts.get(t.id);
    if (!kept || kept.at !== t.updatedAt) {
      let messages;
      try { messages = store.readMessages(t.id); } catch { continue; }
      const texts = messages.filter((m) => !m.event).map((m) => ({ who: m.role === 'user' ? (m.auto ? 'app' : 'you') : 'claude', ts: m.ts || 0, text: m.role === 'user' ? String(m.text || '') : (m.parts || []).filter((p) => p.type === 'text').map((p) => p.text).join('\n') }));
      kept = { at: t.updatedAt, texts, whole: texts.map((x) => x.text).join('\n').toLowerCase() };
      searchTexts.set(t.id, kept);
    }
    const { texts, whole } = kept;
    if (!words.every((w) => whole.includes(w))) continue;
    // The place shown: the latest message that holds the first word.
    const at = texts.filter((x) => x.text.toLowerCase().includes(words[0])).at(-1);
    const i = at.text.toLowerCase().indexOf(words[0]);
    const from = Math.max(0, i - 60);
    const snippet = `${from ? '…' : ''}${at.text.slice(from, i + 110).replace(/\s+/g, ' ').trim()}${i + 110 < at.text.length ? '…' : ''}`;
    hits.push({ id: t.id, who: at.who, ts: at.ts, snippet });
    if (hits.length >= 40) break;
  }
  res.json({ hits });
});

// The mood line, the model, the effort, the sleep time, the parts of the page switched off
// and how he arranged the rest (button order, keys, his own reply buttons, the look). Saved as you change them; nothing is sent.
app.put('/api/settings', (req, res) => {
  const { mood, model, effort, tier, askDefault, quick, quickByProvider, sleep, workingHours, hidden, order, keys, replies, look, alt, background } = req.body || {};
  let { focus } = req.body || {};
  if (focus != null && getState().focus.controlledBy === 'pomodoro') {
    return res.status(409).json({ error: 'Pomodoro controls focus. Choose Manual in Wellbeing settings to change it.' });
  }
  // Focus on one project: an area brings its projects with it. The names are taken from
  // the Projects Index here, so the page cannot widen the focus to anything else.
  if (focus && typeof focus === 'object' && focus.scope === 'project') {
    const name = String(focus.project || '').trim();
    let members = [name];
    try {
      const area = projects.projectTree().groups.find((g) => g.isArea && g.name === name);
      if (area) members = [name, ...area.projects.map((p) => p.name)];
    } catch { /* the project alone */ }
    focus = { scope: 'project', project: name, members, until: Number(focus.until) || 0 };
  }
  const settings = setState({ mood, model, effort, tier, askDefault, quick, quickByProvider, sleep, workingHours, focus, hidden, order, keys, replies, look, alt, background, followChat: req.body?.followChat, seekOpportunities: req.body?.seekOpportunities, includeGmail: req.body?.includeGmail });
  if (typeof req.body?.includeGmail === 'boolean') store.events.emit('brain', extraction.extractionStatus());
  res.json(settings);
});

// Whether ChatGPT (Codex) is signed in on this computer, for the switch in Settings → General.
app.get('/api/providers', async (req, res) => {
  const { loginStatus } = await import('./providers/codex.js');
  res.json({ codex: await loginStatus({ maxAgeMs: req.query.fresh ? 0 : undefined }) });
});

// Pads: the scratchpad, notes for Claude, and the queue's learned profile.
app.get('/api/pads/:name', (req, res) => {
  const text = readPad(req.params.name);
  if (text === null) return res.status(404).json({ error: 'No such pad' });
  res.json({ text });
});

app.put('/api/pads/:name', (req, res) => {
  if (!writePad(req.params.name, String(req.body.text ?? ''))) return res.status(404).json({ error: 'No such pad' });
  if (req.params.name === 'notes') store.events.emit('brain', extraction.extractionStatus());
  res.json({ ok: true });
});

app.get('/api/projects', (req, res) => res.json(projects.projectTree()));

// Threads on every active project, every paused one, or on areas (one, or all).
app.post('/api/projects/start', (req, res) => {
  try {
    res.json(checkins.startCheckins(String(req.body.which || ''), String(req.body.name || '')));
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.get('/api/connections', (req, res) => res.json(connections(req)));

app.route('/api/allowed-hosts').post(changeAllowedHost).delete(changeAllowedHost);

function changeAllowedHost(req, res) {
  if (!fromPage(req)) return res.status(403).json({ error: 'Open Settings in app-ai to change allowed hosts.' });
  const host = cleanAllowedHost(req.body?.host);
  if (!host) return res.status(400).json({ error: 'Enter a hostname or an HTTP or HTTPS address, with its port if needed.' });
  const before = savedAllowedHosts();
  const remove = req.method === 'DELETE';
  if (remove && configuredHosts.has(host)) return res.status(409).json({ error: 'This host is set in config.json.' });
  if (remove ? before.includes(host) : !allowedHost(host)) {
    setState({ allowedHosts: remove ? before.filter(value => value !== host) : [...before, host] });
  }
  void datasync.saveNow('allowed hosts').catch(() => {});
  res.json(connections(req).remote);
}

// ---------- signing in to Google ----------
app.get('/auth/google', (req, res) => {
  const status = google.googleStatus();
  if (status.sharingError) return res.status(409).type('text').send(status.sharingError);
  if (!status.gmailEnabled && !status.calendarEnabled) {
    return res.status(409).type('text').send('Enable Calendar or Gmail in Settings → Plugins before connecting Google.');
  }
  if (!status.configured) return res.status(400).send('Add your Google client id and secret to config.json first. See docs/google.md.');
  // The token exchange belongs to this process, but the browser must return through
  // its controller. Use the configured browser address, never a forwarded URL header.
  const origin = arrivesThroughBridge(req)
    ? config.google.bridgeOrigin
    : `${isLoopbackHost(req) ? 'http' : 'https'}://${req.headers.host}`;
  const browser = URL.canParse(origin) ? new URL(origin) : null;
  if (!browser || !['http:', 'https:'].includes(browser.protocol) || browser.origin !== origin) {
    return res.status(400).send('Set google.bridgeOrigin to the browser’s app address in config.json. See docs/google.md.');
  }
  try { res.redirect(google.authUrl(`${browser.origin}/auth/google/callback`)); }
  catch (err) { res.status(409).type('text').send(err.message); }
});

app.get('/auth/google/callback', async (req, res) => {
  const page = (text) => `<!doctype html><meta charset="utf-8"><title>Brain</title><body style="background:#1b1d2a;color:#dfe1ee;font:16px system-ui;padding:3rem"><p>${text}</p><p><a style="color:#8cc4ff" href="/">Back to the app</a></p>`;
  if (req.query.error) return res.status(400).send(page('Google sign-in was cancelled.'));
  try {
    const email = await google.finishAuth({ code: String(req.query.code || ''), state: String(req.query.state || '') });
    store.events.emit('connections', connections(req));
    store.events.emit('brain', extraction.extractionStatus());
    if (google.googleStatus().shared) datasync.saveNow('Google connection').catch(() => {});
    log(`google: connected${email ? ` as ${email}` : ''}`);
    res.redirect('/?google=connected');
  } catch (err) {
    res.status(400).send(page(String(err.message).replace(/[<>&]/g, '')));
  }
});

app.post('/api/google/disconnect', async (req, res) => {
  await google.disconnect();
  if (google.googleStatus().shared) datasync.saveNow('Google connection').catch(() => {});
  store.events.emit('connections', connections(req));
  store.events.emit('brain', extraction.extractionStatus());
  res.json(connections(req));
});

app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.write('retry: 1500\n\n');
  const send = (event) => (data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const handlers = {
    thread: send('thread'),
    'thread-deleted': send('thread-deleted'),
    message: send('message'),
    live: send('live'),
    state: send('state'),
    'plugin-catalog': send('plugin-catalog'),
    queue: send('queue'),
    cards: send('cards'),
    artifacts: send('artifacts'),
    brain: send('brain'),
    projects: send('projects'),
    connections: send('connections'),
    update: send('update'),
    report: send('report'),
    // The page moved to the other computer, or the data was read again from disk: end
    // this stream, so the page connects again and reads the whole state.
    'link-switched': () => res.end(),
    reloaded: () => res.end(),
  };
  for (const [name, fn] of Object.entries(handlers)) store.events.on(name, fn);
  const beat = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => {
    clearInterval(beat);
    for (const [name, fn] of Object.entries(handlers)) store.events.off(name, fn);
  });
});

// ---------- threads ----------
const need = (req, res) => {
  const thread = store.getThread(req.params.id);
  if (!thread) res.status(404).json({ error: 'No such thread' });
  return thread;
};

const cleanText = (value) => String(value ?? '').replace(/\r\n/g, '\n').trim();

// ---------- files Florian attaches ----------
//
// A file is uploaded as soon as he picks it and waits in a folder of its own until the
// message it belongs to is sent; then it moves into that thread.

const PENDING = path.join(DATA_DIR, 'uploads-pending');
const MAX_UPLOAD = 25 * 1024 * 1024;
fs.rmSync(PENDING, { recursive: true, force: true }); // what was never sent is not kept

app.post('/api/uploads', (req, res) => {
  // Only the file's own name, whatever path came with it, and nothing a file system minds.
  const name = String(req.body.name || '').split(/[\\/]/).pop().replace(/[:*?"<>|\u0000-\u001f]/g, ' ').replace(/^\.+/, '').trim().slice(0, 140) || 'file';
  let data;
  try { data = Buffer.from(String(req.body.data || ''), 'base64'); } catch { data = null; }
  if (!data?.length) return res.status(400).json({ error: 'That file is empty.' });
  if (data.length > MAX_UPLOAD) return res.status(413).json({ error: 'That file is larger than 25 MB.' });
  const id = store.newId();
  fs.mkdirSync(path.join(PENDING, id), { recursive: true });
  fs.writeFileSync(path.join(PENDING, id, name), data);
  res.json({ id, name, size: data.length });
});

// The upload ids a message names, as the folders they wait in.
const pendingFiles = (ids) => (Array.isArray(ids) ? ids : []).slice(0, 20)
  .map((id) => path.join(PENDING, path.basename(String(id))))
  .filter((dir) => fs.existsSync(dir));

app.get('/api/threads/:id/upload', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const file = store.uploadPath(thread.id, req.query.name);
  if (!file) return res.status(404).send('No such file');
  const ext = path.extname(file).toLowerCase();
  const inline = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.txt', '.md'].includes(ext);
  res.setHeader('Content-Type', TYPES[ext] && inline ? TYPES[ext] : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
  fs.createReadStream(file).pipe(res);
});

app.post('/api/threads', (req, res) => {
  link.setFinalize(false); // he is working again
  const text = cleanText(req.body.text);
  const waitingFiles = pendingFiles(req.body.files);
  if (!text && !waitingFiles.length) return res.status(400).json({ error: 'Write a message first.' });
  const project = String(req.body.project || '');
  const known = projects.isKnownProject(project) ? project : '';
  const thread = store.createThread({ title: runner.titleFrom(text || 'Attached files'), project: known });
  // The name is only the first line for now; a project he chose himself stands.
  const preferredProvider = ['claude', 'codex'].includes(req.body.provider) ? req.body.provider : config.defaultChatProvider;
  store.updateThread(thread.id, { titleAuto: true, preferredProvider, ...(known ? { projectSet: true } : {}) });
  const pick = req.body.repo !== undefined ? repos.repoName(req.body.repo) : repos.repoName(projects.repoOf(known));
  if (pick || req.body.repo !== undefined) store.updateThread(thread.id, { repo: pick || '', repoSet: true });
  runner.sendMessage(thread.id, text, { files: store.attachFiles(thread.id, waitingFiles), doneAfter: req.body.done === true, tier: String(req.body.tier || '') });
  drafts.clearDraft('new');
  cards.maybeMakeCards();
  res.json({ thread: store.getThread(thread.id) });
});

app.get('/api/threads/:id', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  res.json({
    thread,
    messages: store.readMessages(thread.id),
    live: runner.liveParts(thread.id) || extraction.liveParts(thread.id),
    artifacts: store.listArtifacts(thread.id),
    stack: stack.summary(thread.id),
  });
});

// The answers he picked with buttons: the question, his answer, and the reply it stands in.
// `confirm` marks a Yes or No on a proposed line, recorded at the click; it is only shown.
function cleanAnswers(list) {
  const line = (v, n) => cleanText(v).replace(/\s+/g, ' ').slice(0, n);
  return (Array.isArray(list) ? list : []).slice(0, 60)
    .map((a) => ({ line: line(a?.line, 400), answer: line(a?.answer, 60), short: line(a?.short, 80), group: line(a?.group, 120), mid: line(a?.mid, 40), ...(a?.confirm ? { confirm: true } : {}) }))
    .filter((a) => a.line && a.answer);
}

app.post('/api/threads/:id/messages', (req, res) => {
  link.setFinalize(false); // he is working again
  const thread = need(req, res);
  if (!thread) return;
  // A stack's subthread is only watched: he tells its lead (Florian, 29-11-2026).
  if (thread.stackOf) return res.status(409).json({ error: 'A subthread only shows what it does. Write to its lead thread instead.' });
  const typed = cleanText(req.body.text);
  const answers = cleanAnswers(req.body.answers);
  const text = answers.length ? runner.answersText(answers, typed) : typed;
  const waitingFiles = pendingFiles(req.body.files);
  if (!text && !waitingFiles.length) return res.status(400).json({ error: 'Write a message first.' });
  if (answers.length && !typed && !waitingFiles.length && answers.every((a) => a.confirm) && !runner.unsentConfirms(thread).length) return res.status(400).json({ error: 'These answers have gone to the assistant already.' });
  if (thread.kind === 'card') return res.status(409).json({ error: 'A card takes no reply. Edit its text, then accept or decline.' });
  if (thread.state === 'done') store.updateThread(thread.id, { state: 'ready' });
  // "Send and done": the message is kept and the thread closes, with no answer.
  const done = req.body.done === true;
  queue.recordDecision(done ? 'replied and closed' : 'replied', thread);
  // While Claude works: "add" (read at its next step) or "next" (runs after the turn).
  const mode = req.body.mode === 'next' ? 'next' : 'add';
  const message = runner.sendMessage(thread.id, text, { files: store.attachFiles(thread.id, waitingFiles), doneAfter: done, tier: String(req.body.tier || ''), mode, answers, typed });
  drafts.clearDraft(thread.id);
  cards.maybeMakeCards();
  res.json({ message, thread: store.getThread(thread.id) });
});

// What he queued as "Next": run it now (after the supervisor held it), or take it back.
app.post('/api/threads/:id/queued/run', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  try { res.json({ thread: runner.runQueued(thread.id) }); } catch (err) { res.status(409).json({ error: err.message }); }
});
app.delete('/api/threads/:id/queued/:qid', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  try { res.json(runner.dropQueued(thread.id, req.params.qid)); } catch (err) { res.status(409).json({ error: err.message }); }
});

// "Send into a spin-off": the message starts a new thread that begins as a copy of this
// one. Nothing is sent here; this thread goes to the back of the queue, since he has
// just dealt with it.
app.post('/api/threads/:id/spinoff', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const text = cleanText(req.body.text);
  const waitingFiles = pendingFiles(req.body.files);
  if (!text && !waitingFiles.length) return res.status(400).json({ error: 'Write a message first.' });
  if (thread.kind === 'card') return res.status(409).json({ error: 'A card cannot be spun off.' });
  queue.recordDecision('spun off', thread);
  const copy = store.copyThread(thread.id, { title: runner.titleFrom(text || 'Attached files') });
  store.updateThread(copy.id, { titleAuto: true, preferredProvider: thread.preferredProvider || thread.sessionProvider });
  if (thread.state === 'ready') store.updateThread(thread.id, { requeuedAt: Date.now() });
  runner.sendMessage(copy.id, text, { files: store.attachFiles(copy.id, waitingFiles), tier: String(req.body.tier || '') });
  drafts.clearDraft(thread.id);
  res.json({ thread: store.getThread(copy.id), from: store.getThread(thread.id) });
});

app.post('/api/threads/:id/state', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  if (thread.state === 'working') return res.status(409).json({ error: 'The assistant is still working on this thread.' });
  const { state } = req.body;
  if (state === 'done') {
    queue.recordDecision('done', thread);
    store.updateThread(thread.id, { state: 'done', doneAt: Date.now(), error: '' });
    runner.sign(thread.id, { again: true }).catch(() => {});
    cards.maybeMakeCards();
  }
  else if (state === 'ready') store.updateThread(thread.id, { state: 'ready', queuedAt: Date.now(), archived: false, deferred: false });
  else return res.status(400).json({ error: 'Unknown state' });
  res.json({ thread: store.getThread(thread.id) });
});

// What he has typed and not sent, per thread: kept on the device and here, so it
// survives closing the page or the app and reaches his other devices.
app.get('/api/drafts', (req, res) => res.json({ drafts: drafts.listDrafts() }));
app.put('/api/drafts/:key', (req, res) => {
  try { res.json(drafts.putDraft(req.params.key, req.body?.text, req.body?.at)); } catch (err) { res.status(400).json({ error: err.message }); }
});
store.events.on('thread-deleted', ({ id }) => { try { drafts.dropDraft(id); } catch { /* nothing to drop */ } });

// Defer: not now, but it is his. The thread sleeps; the next brain update turns it into
// a line in Next Actions.md and deletes it. Text sent along is kept as where he left off.
app.post('/api/threads/:id/defer', (req, res) => {
  if (!brain.vaultWritable()) return res.status(409).json({ error: 'Defer needs a writable vault with a Next Actions list.' });
  if (!outline()) return res.status(409).json({ error: 'Enable Brain outline before deferring a thread.' });
  if (!extraction.filingAvailable()) return res.status(409).json({ error: 'Enable Brain filing before deferring a thread.' });
  const thread = need(req, res);
  if (!thread) return;
  try {
    queue.recordDecision('requeued', thread);
    res.json({ thread: nextActions.defer(thread.id, String(req.body?.text || '')) });
    drafts.clearDraft(thread.id); // what was in the box went along as where he left off
    runner.sign(thread.id, { again: true }).catch(() => {});
  } catch (err) { res.status(409).json({ error: err.message }); }
});

// Pin a thread to the top of the inbox, or take it off. Pinned threads are not part of
// the queue. Events are pinned from the start and can be unpinned like any other.
app.post('/api/threads/:id/pin', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  if (thread.kind === 'card') return res.status(409).json({ error: 'A card cannot be pinned.' });
  const pinned = req.body?.pinned !== false;
  // Pins are for one deep project at a time: at most two of his own (events do not count).
  if (pinned && thread.kind !== 'event' && !isOwnPin(thread)) {
    const own = store.listThreads().filter((t) => t.id !== thread.id && isOwnPin(t)).length;
    if (own >= MAX_OWN_PINS) return res.status(409).json({ error: `${MAX_OWN_PINS} pins at most: unpin one first.` });
  }
  // A newly pinned thread goes below the ones already there.
  const last = Math.max(0, ...store.listThreads().filter((t) => t.id !== thread.id && store.isPinned(t)).map(store.pinPlace));
  // Unpinned, its ping goes too: the thread itself is back in the queue.
  res.json({ thread: store.updateThread(thread.id, pinned ? { pinned: true, pinAt: last + 1, ...(thread.state === 'done' ? { state: 'ready', queuedAt: Date.now(), archived: false, deferred: false } : {}) } : { pinned: false, queuedAt: Date.now(), ping: null }) });
});

// He saw what a pin's last turn did: the ping leaves Next up and the pin is quiet again.
app.post('/api/threads/:id/ping/clear', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  res.json({ thread: thread.ping ? store.updateThread(thread.id, { ping: null }) : thread });
});

// His correction of what waits in focus: `later` true puts the thread under "waiting for
// later", false keeps it in the queue, null takes his mark off so the app's rule decides.
app.post('/api/threads/:id/later', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const v = req.body?.later;
  if (v !== true && v !== false && v !== null) return res.status(400).json({ error: 'later must be true, false or null.' });
  // undefined is dropped when the thread is written to disk and sent to the page.
  res.json({ thread: store.updateThread(thread.id, { later: v === null ? undefined : v }) });
});

// The order he dragged the pinned threads into.
app.post('/api/pins/order', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  const out = [];
  ids.forEach((id, i) => {
    const t = store.getThread(id);
    if (t && store.isPinned(t)) out.push(store.updateThread(id, { pinAt: i }));
  });
  // Whatever was not in the list keeps its order, below the ones he placed.
  const rest = store.listThreads().filter((t) => store.isPinned(t) && !ids.includes(t.id)).sort((a, b) => store.pinPlace(a) - store.pinPlace(b));
  rest.forEach((t, i) => out.push(store.updateThread(t.id, { pinAt: ids.length + i })));
  res.json({ threads: out });
});
// The same message again, one tier higher, pinned on the thread from now on.
app.post('/api/threads/:id/again', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  try { res.json(runner.againHigher(thread.id)); } catch (err) { res.status(409).json({ error: err.message }); }
});
app.post('/api/threads/:id/retry', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  try { res.json(runner.tryAgain(thread.id)); } catch (err) { res.status(409).json({ error: err.message }); }
});
// Next Actions, as sleeping threads; waking one makes it a thread in the inbox.
app.get('/api/next-actions', (req, res) => res.json(nextActions.list()));
// An event that has not opened yet, opened now because he wants to prepare already.
app.post('/api/events/:id/open', (req, res) => {
  try { res.json({ thread: events.openNow(req.params.id) }); } catch (err) { res.status(404).json({ error: err.message }); }
});
app.post('/api/next-actions/wake', (req, res) => {
  if (!outline()) return res.status(409).json({ error: 'Enable Brain outline before waking a Next Action.' });
  if (!extraction.filingAvailable()) return res.status(409).json({ error: 'Enable Brain filing before waking a Next Action.' });
  try { res.json({ thread: nextActions.wake({ project: String(req.body?.project || ''), text: String(req.body?.text || '') }) }); } catch (err) { res.status(409).json({ error: err.message }); }
});
app.get('/api/usage', (req, res) => res.json(usageOverview()));
// How much of the plan's five-hour and weekly limits is used (server/plan.js); null when unknown.
app.get('/api/plan', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json({ plan: await planNow({ provider: req.query.provider, fresh: req.query.fresh === '1', wait: req.query.wait === '1' }) }); } catch { res.json({ plan: null }); }
});
// What happened, counted by week (server/stats.js).
// It answers with the kept count at once; ?wait=1 waits for a count already running, and
// ?fresh=1 for a new one.
app.get('/api/stats', async (req, res) => {
  try { res.json(await stats({ wait: req.query.wait === '1', fresh: req.query.fresh === '1' })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
// The daily reports (server/days.js).
app.get('/api/reports', (req, res) => res.json(days.status()));
app.get('/api/reports/:day', (req, res) => (days.isDay(req.params.day) ? res.json({ report: days.readReport(req.params.day) }) : res.status(404).json({ error: 'No such day' })));
app.post('/api/reports/:day/make', (req, res) => {
  try { res.json(days.request(req.params.day)); } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});
app.post('/api/reports/:day/add', (req, res) => {
  try { res.json(days.addLine(req.params.day, req.body?.text)); } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});
// Check for a new version now; `force` updates even while Claude is working.
app.post('/api/update/check', async (req, res) => res.json(await checkNow({ force: req.body?.force === true })));
// The line at the top: a new version is there, and what the lock still waits for.
// Passed on to the Pi when handed over, so it is always the side that does the work.
const lockWaitsFor = () => [
  ...store.listThreads().filter((t) => t.state === 'working' && !t.held).map((t) => ({ id: t.id, title: t.title })),
  ...(extraction.extractionStatus().running ? [{ title: 'the brain update' }] : []),
  ...(cards.cardsStatus().running ? [{ title: 'the card run' }] : []),
  ...(days.reportsRunning() ? [{ title: 'the daily report' }] : []),
  ...(anyShipping() ? [{ title: 'a merge into main' }] : []),
  ...(pruner.status().partRunning ? [{ title: 'the night prune' }] : []),
];
const queuedForLock = () => store.listThreads().filter((t) => t.state === 'working' && t.held?.kind === 'gate').length + (getState().brainHeld?.gate ? 1 : 0);
const updateView = () => ({ ...updateStatus(), lock: gate.status(), waitsFor: lockWaitsFor(), queued: queuedForLock() });
app.get('/api/update', (req, res) => res.set('Cache-Control', 'no-store').json({
  ...updateView(), runningVersion: { revision: version.revision, subject: version.subject },
}));
// "Lock for update" (on), and undoing it (off).
app.post('/api/update/lock', (req, res) => {
  const out = req.body?.on === false ? unlockUpdate() : lockForUpdate();
  res.json({ outcome: out.outcome, status: updateView() });
});
// For the tests: the stand-in has a new version.
if (config.fake) app.post('/api/update/fake', (req, res) => res.json(fakeAvailable(req.body?.version, req.body?.subject)));
// For the tests: report a failure the way the app's own parts do.
if (config.fake) app.post('/api/repair/test', (req, res) => res.json({ thread: report(String(req.body.source), String(req.body.message)) }));

// Requeue: not now. The thread stays waiting but goes to the back for a while, and the
// queue learns from it.
app.post('/api/threads/:id/skip', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  queue.recordDecision('requeued', thread);
  cards.maybeMakeCards();
  res.json({ thread: store.updateThread(thread.id, { requeuedAt: Date.now() }) });
});

// Florian dragged a waiting thread to another place in the queue.
app.post('/api/queue/move', (req, res) => {
  const thread = store.getThread(String(req.body.id || ''));
  if (!thread || thread.state !== 'ready') return res.status(409).json({ error: 'Only a waiting thread can be moved.' });
  res.json(queue.moveTo(thread, req.body.index));
});

// Florian opened a waiting thread by hand instead of the one the queue offered.
app.post('/api/queue/opened', (req, res) => {
  const thread = store.getThread(String(req.body.id || ''));
  if (thread && thread.state === 'ready' && queue.queueOrder()[0] !== thread.id) queue.recordDecision('opened', thread);
  res.json({ ok: true });
});

// The tier this thread keeps ("Again, higher" sets it), or '' to decide per message again.
app.post('/api/threads/:id/tier', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const tier = String(req.body?.tier || '');
  if (tier && !isTier(tier)) return res.status(400).json({ error: 'Unknown tier' });
  res.json({ thread: store.updateThread(thread.id, { keepTier: tier }) });
});
app.post('/api/threads/:id/provider', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const provider = req.body?.provider;
  if (!['claude', 'codex'].includes(provider)) return res.status(400).json({ error: 'Unknown AI' });
  let keepTier = thread.keepTier || '';
  if (isTier(keepTier)) {
    const { tiers, providerQuickNames } = getState();
    const previous = tiers[keepTier].provider || 'claude';
    const index = providerQuickNames[previous].indexOf(keepTier);
    const base = keepTier.replace(/^codex-/, '');
    keepTier = providerQuickNames[provider][index] || (provider === 'codex' ? `codex-${base}` : base);
  }
  res.json({ thread: store.updateThread(thread.id, { preferredProvider: provider, keepTier }) });
});
app.post('/api/threads/:id/project', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const project = String(req.body.project || '');
  if (project && !projects.isKnownProject(project)) return res.status(400).json({ error: 'That project is not in the vault\'s Projects Index.' });
  // Filed under a project with a repo, a thread without one takes the project's.
  const repo = !thread.repo ? repos.repoName(projects.repoOf(project)) : null;
  res.json({ thread: store.updateThread(thread.id, { project, projectGuessed: true, projectSet: true, projectAuto: false, ...(repo ? { repo, repoSet: true } : {}) }) });
});

app.post('/api/threads/:id/title', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const title = cleanText(req.body.title).slice(0, 120);
  if (!title) return res.status(400).json({ error: 'A thread needs a name.' });
  // A name he gave stands: the app does not rename the thread again.
  res.json({ thread: store.updateThread(thread.id, { title, titleAuto: false }) });
});

// ---------- code: the repo a thread works in ----------

app.get('/api/repos', async (req, res) => {
  try { res.json({ repos: await repos.list() }); } catch (err) { res.status(502).json({ error: err.message }); }
});

app.get('/api/threads/:id/repo', async (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  try { res.json({ status: await repos.status(thread.id) }); } catch (err) { res.status(502).json({ error: err.message }); }
});

// Florian picks the repo for a thread (or none). Claude opens it when the work needs it.
app.post('/api/threads/:id/repo', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const raw = String(req.body.repo || '').trim();
  const full = raw ? repos.repoName(raw) : '';
  if (raw && !full) return res.status(400).json({ error: `"${raw}" is not a repo name. Use owner/name or just the name.` });
  if (thread.state === 'working') return res.status(409).json({ error: 'The assistant is working in this thread. Change the repo when it is done.' });
  const same = full && thread.repo && full.toLowerCase() === thread.repo.toLowerCase();
  res.json({ thread: store.updateThread(thread.id, { repo: full, repoSet: true, ...(same ? {} : { repoBranch: '', repoMain: '' }) }) });
});

app.get('/api/threads/:id/repo/diff', async (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  res.type('text/plain').send(await repos.fileDiff(thread.id, String(req.query.file || '')).catch((err) => `Could not read the change: ${err.message}`));
});

const repoEvent = (thread, text) => store.appendMessage(thread.id, { role: 'user', event: true, text: `[${text}]` });

app.post('/api/threads/:id/repo/push', async (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  try {
    const compare = await repos.push(thread.id);
    repoEvent(thread, `Florian pushed the branch ${thread.repoBranch} of ${thread.repo} to GitHub on ${dateTimeDMY(Date.now())}.`);
    res.json({ compare, status: await repos.status(thread.id) });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.post('/api/threads/:id/repo/merge', async (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const branch = thread.repoBranch;
  try {
    const { base } = await repos.merge(thread.id);
    noteMerged(thread.repo);
    repoEvent(thread, `Florian merged the branch ${branch} into ${base} of ${thread.repo} and pushed it, on ${dateTimeDMY(Date.now())}. The next change in this repo starts on a new branch.`);
    res.json({ status: await repos.status(thread.id) });
  } catch (err) { res.status(409).json({ error: err.message }); }
});

// Deletes a thread for good. For chats that were a test, random, or nothing for the brain.
app.delete('/api/threads/:id', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  if (thread.state === 'working') runner.stopTurn(thread.id);
  log(`thread deleted: "${thread.title}"`);
  repos.forget(thread.id);
  repos.dropWorktrees(thread.id).catch(() => {});
  store.deleteThread(thread.id);
  datasync.saveNow('thread deleted').catch(() => {});
  res.json({ deleted: true });
});

app.post('/api/threads/:id/stop', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  res.json({ stopped: runner.stopTurn(thread.id) });
});

// ---------- artifacts ----------
const TYPES = {
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.pdf': 'application/pdf',
};

app.get('/api/threads/:id/artifact', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const name = String(req.query.name || '');
  const file = store.artifactPath(thread.id, name, req.query.v);
  if (!file) return res.status(404).send('No such file');
  const ext = path.extname(name).toLowerCase();
  res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
  // A page Claude wrote is shown, but boxed in: it cannot reach this app's API.
  if (ext !== '.pdf') res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-popups');
  res.setHeader('Cache-Control', 'no-store');
  if (req.query.download) {
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(name))}`);
    // A download is the last step: its placeholders are filled in.
    if (FILLABLE.test(name) && fromPage(req)) {
      const text = fs.readFileSync(file, 'utf8');
      if (secrets.hasPlaceholder(text)) return res.send(secrets.fill(text));
    }
  }
  fs.createReadStream(file).pipe(res);
});

// ---------- secrets: placeholders filled in at the last step ----------
//
// Claude writes {{secret:name}} where a value belongs; only Florian's own actions in the
// page (copying, downloading, opening, Gmail) get the values. Those come from the page
// itself: a browser marks its own requests "same-origin", a script on this computer
// (a thread's shell, say) does not.
const FILLABLE = /\.(md|txt|csv|json|html?)$/i;

app.post('/api/fill', async (req, res) => {
  if (!fromPage(req)) return res.status(403).json({ error: 'Only the app\'s own page can fill in secrets.' });
  await secrets.refreshSecrets();
  const text = String(req.body?.text ?? '');
  res.json({ text: secrets.fill(text) });
});

// Settings → Connections → Secrets: a value typed into a hidden field, never into a thread,
// locked into the brain's Core/Secrets.md.age (server/addsecret.js). Only from the page;
// the answer names the secret and never holds its value.
app.get('/api/secrets', async (req, res) => {
  await secrets.refreshSecrets();
  const s = secrets.status();
  res.json({ enabled: s.enabled, reason: s.enabled ? '' : s.reason, names: s.names.slice().sort() });
});

app.post('/api/secrets', async (req, res) => {
  if (!fromPage(req)) return res.status(403).json({ error: 'Only the app\'s own page can add a secret.' });
  try {
    const out = await addSecret(req.body?.name, req.body?.value);
    res.json({ ok: true, name: out.name, replaced: out.replaced, pushed: out.pushed, names: secrets.secretNames().slice().sort() });
  } catch (err) {
    res.status(err instanceof SecretError ? err.status : 500).json({ error: err instanceof SecretError ? err.message : 'The secret could not be saved.' });
  }
});

// A filled copy of a text file, for a program on this computer to open. It is removed
// again after a while; the program has read it by then.
function filledCopy(file) {
  if (!FILLABLE.test(file)) return file;
  const text = fs.readFileSync(file, 'utf8');
  if (!secrets.hasPlaceholder(text)) return file;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-open-'));
  const copy = path.join(dir, path.basename(file));
  fs.writeFileSync(copy, secrets.fill(text), { mode: 0o600 });
  setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 10 * 60_000).unref();
  return copy;
}

function openWithSystem(file, reveal) {
  if (process.platform === 'win32') {
    execFile('explorer.exe', reveal ? [`/select,${file}`] : [file], { windowsHide: false }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', reveal ? ['-R', file] : [file], () => {});
  } else {
    execFile('xdg-open', [reveal ? path.dirname(file) : file], () => {});
  }
}

app.post('/api/threads/:id/artifact/open', async (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  if (!isLocal(req)) return res.status(409).json({ error: 'The app runs on another computer, so it cannot open a program on this one. Use Download.' });
  const file = store.artifactLivePath(thread.id, String(req.body.name || ''));
  if (!file) return res.status(404).json({ error: 'That file is no longer in the thread\'s folder.' });
  const reveal = Boolean(req.body.reveal);
  if (!reveal) await secrets.refreshSecrets();
  openWithSystem(reveal || !fromPage(req) ? file : filledCopy(file), reveal);
  res.json({ ok: true });
});

// Florian's own edit of a file or of a card's text.
app.post('/api/threads/:id/artifact/save', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const name = String(req.body.name || '');
  const info = store.listArtifacts(thread.id).find((a) => a.name === name);
  if (!info) return res.status(404).json({ error: 'No such file' });
  if (info.mail?.sentAt) return res.status(409).json({ error: 'This mail has been sent and can no longer be changed.' });
  res.json({ artifact: store.saveArtifact(thread.id, name, String(req.body.content ?? '')) });
});

// ---------- mail: the two buttons ----------
//
// These are the only places in the app that put anything into Gmail, and both run only
// on Florian's click. Claude has no tool that reaches them.
//
// A mail counts as sent only once Gmail has answered, which takes a second or two. So a
// second request in that time (a double click, Enter on the focused button) is refused
// here; without this both would get through and the mail would go out twice.
const mailBusy = new Set();
const fakeGmail = () => new Promise((resolve) => { setTimeout(resolve, 25); });

// The files a mail's `attach:` lines name, read from where they are: a file Claude made
// in the thread, a file Florian attached to a message, or a document in the vault's
// Files/ folder. A name that leads nowhere stops the mail, so nothing goes out without a
// file he expects to be on it.
// A document kept encrypted in Files/ (`Files/X.pdf.age`, named with or without `.age`)
// is decrypted into memory for the mail and goes out as X.pdf.
const MAX_ATTACHED = 15 * 1024 * 1024;
async function attachedFiles(threadId, names = []) {
  const files = [];
  let total = 0;
  for (const given of names) {
    const name = String(given).trim();
    let file = null;
    let doc = null;
    if (/^Files\//i.test(name)) {
      if (!brain.vaultWritable()) throw new Error(`The attachment "${name}" needs the existing Brain connection.`);
      const root = path.join(config.brainDir, 'Files');
      const full = path.resolve(root, name.slice(6));
      const rel = path.relative(root, full);
      const plain = rel && !rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(full) && !/\.age$/i.test(full);
      if (plain) file = full;
      else if (secrets.encryptedDocPath(name)) {
        try { doc = await secrets.decryptDocument(name); } catch (err) { throw new Error(`The attachment "${name}" could not be decrypted: ${err.message}`); }
      } else if (/\.age$/i.test(name) && fs.existsSync(full)) throw new Error(`The attachment "${name}" is encrypted, and this computer has no key for it (secretsKey in config.json).`);
    } else file = store.artifactLivePath(threadId, name) || store.uploadPath(threadId, name);
    if (!doc && (!file || !fs.statSync(file).isFile())) throw new Error(`The attachment "${name}" is not among this thread's files. Take the line out of the mail, or ask the assistant to put the file there.`);
    const data = doc ? doc.data : fs.readFileSync(file);
    total += data.length;
    if (total > MAX_ATTACHED) throw new Error('The attachments are larger than 15 MB together. Send a link instead, or fewer files.');
    files.push({ name: doc ? doc.name : path.basename(file), data });
  }
  return files;
}

// `mail` is what goes to Gmail, with its placeholders filled in; `shown` is the same mail
// as the card has it, for the note in the thread, which never holds a value.
async function mailFor(req, res) {
  const thread = need(req, res);
  if (!thread) return null;
  const name = String(req.body.name || '');
  const key = `${thread.id}\n${name}`;
  if (mailBusy.has(key)) { res.status(409).json({ error: 'This mail is already on its way to Gmail.' }); return null; }
  const info = store.listArtifacts(thread.id).find((a) => a.name === name);
  const raw = info ? store.readArtifactText(thread.id, name) : null;
  const shown = info ? parseMail(raw) : null;
  if (!shown) { res.status(404).json({ error: 'That file is not a mail.' }); return null; }
  if (thread.kind === 'card' && thread.card?.outcome === 'opened-chat') {
    res.status(409).json({ error: 'Open the chat to use this draft.' });
    return null;
  }
  if (info.mail?.sentAt) { res.status(409).json({ error: 'This mail has already been sent.' }); return null; }
  if (!google.gmailEnabled()) { res.status(409).json({ error: 'Enable Gmail in Settings → Plugins.' }); return null; }
  if (!config.fake && !google.gmailConnected()) { res.status(409).json({ error: 'Gmail is not connected. Reconnect Google under Connections.' }); return null; }
  mailBusy.add(key);
  const release = () => mailBusy.delete(key);
  let attachments;
  let mail;
  try {
    await secrets.refreshSecrets();
    mail = parseMail(secrets.fill(raw)) || shown;
    if (secrets.hasPlaceholder(`${mail.to}\n${mail.subject}\n${mail.body}`)) throw new Error(`The mail still has a placeholder for a secret this computer does not know (${/\{\{\s*secret:([A-Za-z0-9_]+)/.exec(`${mail.to}\n${mail.subject}\n${mail.body}`)[1]}). Put the value in, or take the placeholder out.`);
    attachments = await attachedFiles(thread.id, mail.attach);
  } catch (err) { release(); res.status(400).json({ error: err.message }); return null; }
  return { thread, name, info, shown, mail: { ...mail, attachments }, version: info.versions.at(-1).v, release };
}

app.post('/api/threads/:id/mail/draft', async (req, res) => {
  const m = await mailFor(req, res);
  if (!m) return;
  try {
    if (config.fake) await fakeGmail();
    const out = config.fake ? { draftId: m.info.mail?.draftId || 'stand-in-draft' } : await google.gmailSaveDraft({ draftId: m.info.mail?.draftId, ...m.mail });
    store.setMailInfo(m.thread.id, m.name, { draftId: out.draftId, draftVersion: m.version, draftAt: Date.now() });
    if (m.thread.kind === 'card' && m.thread.state === 'ready') cards.decideCard(m.thread, 'accepted', 'put in Gmail as a draft', req.body.reason);
    res.json({ ok: true, thread: store.getThread(m.thread.id) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  } finally {
    m.release();
  }
});

app.post('/api/threads/:id/mail/send', async (req, res) => {
  const m = await mailFor(req, res);
  if (!m) return;
  if (!m.mail.to.trim()) { m.release(); return res.status(400).json({ error: 'The mail has no recipient.' }); }
  try {
    if (config.fake) await fakeGmail();
    const out = config.fake ? { messageId: 'stand-in-message' } : await google.gmailSend({ draftId: m.info.mail?.draftId, ...m.mail });
    const sentAt = Date.now();
    store.setMailInfo(m.thread.id, m.name, { sentAt, sentVersion: m.version, messageId: out.messageId, draftId: null });
    if (m.thread.kind === 'card') {
      if (m.thread.state === 'ready') cards.decideCard(m.thread, 'accepted', 'sent', req.body.reason);
    } else {
      // A note in the thread, so Claude and the next brain update know it went out.
      store.appendMessage(m.thread.id, {
        role: 'user',
        event: true,
        text: `[Florian sent the mail "${m.name}" (version ${m.version}) from the app on ${dateTimeDMY(sentAt)}. To: ${m.shown.to}. Subject: ${m.shown.subject}.${m.mail.attachments.length ? ` Attached: ${m.mail.attachments.map((f) => f.name).join(', ')}.` : ''}]`,
      });
    }
    // A reply sent from a mail thread finishes that thread: it leaves the inbox, as if he
    // had marked it done (Florian, 17-11-2026). The next brain update files and archives it.
    const closed = closesOnSend(store.getThread(m.thread.id), m.mail);
    if (closed) {
      queue.recordDecision('done', closed);
      store.updateThread(closed.id, { state: 'done', doneAt: Date.now(), error: '' });
      runner.sign(closed.id, { again: true }).catch(() => {});
      cards.maybeMakeCards();
    }
    // A reply also takes its conversation out of the Gmail inbox. The mail is out either
    // way, so a refusal here only shows as a note on the toast.
    let archived = false;
    let archiveError = '';
    if (m.mail.replyToThreadId && !config.fake) {
      try {
        await google.gmailArchiveThread({ threadId: out.threadId || m.mail.replyToThreadId });
        archived = true;
      } catch (err) {
        archiveError = err.message;
        log(`mail: sent, but the conversation was not archived in Gmail: ${err.message}`);
      }
    } else if (m.mail.replyToThreadId) archived = true;
    res.json({ ok: true, closed: Boolean(closed), archived, archiveError, thread: store.getThread(m.thread.id) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  } finally {
    m.release();
  }
});

// ---------- Yes and No on a proposed line, and notes during an event ----------
app.post('/api/threads/:id/confirm', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const line = cleanText(req.body.line).replace(/\s+/g, ' ').slice(0, 400);
  const group = cleanText(req.body.group).replace(/\s+/g, ' ').slice(0, 120);
  const answer = ['yes', 'no', ''].includes(req.body.answer) ? req.body.answer : null;
  if (!line || answer === null) return res.status(400).json({ error: 'A line and Yes or No.' });
  if (thread.kind === 'card') return res.status(409).json({ error: 'A card is accepted or declined as a whole.' });
  const message = runner.recordConfirm(thread.id, { line, group, answer, mid: cleanText(req.body.mid).slice(0, 40) });
  res.json({ ok: true, message, thread: store.getThread(thread.id) });
});

// What he types into the notes field during an event, saved as he types. The brain
// update reads it (extract.js), and the Threads/ file holds it (threadexport.js).
app.put('/api/threads/:id/notes', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const text = String(req.body.text ?? '').replace(/\r\n/g, '\n').slice(0, 100_000);
  if ((thread.notes?.text || '') === text) return res.json({ ok: true, notes: thread.notes || null });
  const notes = { text, ts: Date.now() };
  store.updateThread(thread.id, { notes });
  res.json({ ok: true, notes });
});

// ---------- cards ----------
app.post('/api/threads/:id/card', (req, res) => {
  const thread = need(req, res);
  if (!thread) return;
  const { outcome, reason } = req.body || {};
  if (outcome === 'opened-chat' && thread.card?.outcome === outcome) {
    const started = store.getThread(thread.card.started);
    if (started) return res.json({ thread, started });
  }
  if (thread.kind !== 'card' || thread.state !== 'ready') return res.status(409).json({ error: 'This card has already been decided.' });
  if (!['accepted', 'declined', 'opened-chat'].includes(outcome)) return res.status(400).json({ error: 'Accept, decline, or open as chat.' });
  if (mailBusy.has(`${thread.id}\n${cards.CARD_FILE}`)) return res.status(409).json({ error: 'This mail is already on its way to Gmail.' });
  const entry = cards.decideCard(thread, outcome, outcome === 'accepted' ? 'copied' : '', reason);
  res.json({ thread: store.getThread(thread.id), started: entry.started ? store.getThread(entry.started.id) : null });
});

app.post('/api/cards/make', (req, res) => {
  const { opportunities, chases } = cards.cardsStatus();
  if (!(opportunities && getState().seekOpportunities) && !chases) {
    return res.status(409).json({ error: 'No opportunity or chase workflow is available. Check Settings → Plugins and General.' });
  }
  cards.makeCards().catch(() => {});
  res.json(cards.cardsStatus());
});

// ---------- the brain ----------
app.post('/api/brain/extract', (req, res) => {
  const provider = ['claude', 'codex'].includes(req.body.provider) ? req.body.provider : undefined;
  res.json(extraction.startExtraction({ only: req.body.only === 'mail' ? 'mail' : '', provider }));
});

// The night prune. The Pi's timer starts it with a POST from the Pi itself.
app.post('/api/prune/start', (req, res) => {
  if (!brain.vaultEnabled()) return res.json({ started: false, reason: 'No vault is configured.' });
  if (!brain.vaultWritable()) return res.json({ started: false, reason: 'This vault provides read-only context.' });
  if (!brain.brainStatus().ready) return res.json({ started: false, reason: brain.brainStatus().error || 'The brain is not cloned yet.' });
  res.json(pruner.start({ deadline: req.body?.deadline }));
});
app.get('/api/prune', (req, res) => res.json(pruner.status()));

app.get('/api/brain/runs', (req, res) => {
  res.json({ runs: extraction.lastRuns(15) });
});

app.post('/api/brain/refresh', async (req, res) => {
  if (!brain.brainStatus().ready) await brain.ensureClone();
  await brain.refresh({ force: true });
  res.json(extraction.extractionStatus());
});

// A note from the vault, for reading beside the chat.
app.get('/api/vault', (req, res) => {
  const link = String(req.query.link || '');
  const found = brain.resolveWikilink(link);
  if (!found) return res.status(404).json({ error: `No note called "${link}" in the vault.` });
  logRead({ by: 'you', path: found.path });
  const ext = path.extname(found.path).toLowerCase();
  if (!['.md', '.txt', '.json', '.csv', '.ps1'].includes(ext)) return res.json({ path: found.path, binary: true });
  res.json({ path: found.path, text: fs.readFileSync(found.full, 'utf8') });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  log(`request failed: ${err.stack || err.message}`);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: err.message });
});

// ---------- start ----------
function openBrowser() {
  if (process.platform === 'win32') execFile('cmd', ['/c', 'start', '', url], { windowsHide: true }, () => {});
  else if (process.platform === 'darwin') execFile('open', [url], () => {});
  else execFile('xdg-open', [url], () => {});
}

const server = app.listen(config.port, '127.0.0.1', () => {
  log(`app-ai is running at ${url}  (data: ${DATA_DIR}${config.fake ? ', stand-in assistant' : ''})`);
  link.equalDevices()?.start();
  refreshHandoff();
  if (wantsOpen) openBrowser();
  if (!link.equalDevices() || link.ownsInbox()) void refreshVault();
});

datasync.startDataSync(link.maySyncPeriodically);
startSelfUpdate(config, { busy: () => Boolean(isBusy() || link.handoverInProgress()), commit: version.revision });
initRepair(config, { send: runner.sendMessage, mayRun: link.mayRunBackground });
initShip(config);
onMerged(noteMerged);
// The lock came on or went off (an update, a handover): the line at the top changes.
gate.onChange(() => store.events.emit('update', updateView()));
if (!dedicatedHub) {
  videokit.initVideoKit();
  store.events.on('state', () => { if (!link.isRemote()) void refreshCompanions(); });
  store.events.on('link-switched', () => { void refreshCompanions(); });
  setInterval(() => { void refreshCompanions(); }, 15_000).unref();
  setInterval(() => {
    if (!config.fake && runtime.list().some(videoApp)) void videokit.syncVideoRepos().catch(error => log(`Video Kit: ${error.message}`));
  }, 10 * 60_000).unref();
  process.on('exit', runtime.stop);
}
initPi(config);
initLabels(config);
brain.onBrainRetried(() => store.events.emit('brain', extraction.extractionStatus()));
process.on('unhandledRejection', (err) => { log(`unhandled: ${err?.stack || err}`); report('the app itself', String(err?.stack || err)); });
cards.setMayRun(link.mayRunBackground);
// Turns and brain updates held by the usage limit start again when it lifts, on the
// computer that does the work then.
runner.watchHolds(link.mayRunBackground);
stack.watch(link.mayRunBackground);
extraction.watchHold(link.mayRunBackground);
// A message that no turn took up (sent while the work moved between the computers) is
// answered after all.
runner.watchLeftOver(link.mayRunBackground);
// The last line of what Claude runs in the background, for the thread's status line.
runner.watchBackground();
days.initDays(config, { mayRun: link.mayRunBackground, notesChanged: () => store.events.emit('brain', extraction.extractionStatus()) });
days.policyChanged();
events.initEvents({ mayRunHere: link.mayRunBackground, mailConnected: () => config.fake ? google.gmailEnabled() : google.gmailConnected() });
// Threads from before the app named and sorted them by itself get their name, project and
// type now, in the background.
setTimeout(() => { if (link.mayRunBackground() && brain.brainStatus().ready) runner.backfillSignatures().catch(() => {}); }, 20_000).unref?.();
// Turns that will never finish go back to the inbox, but only by the computer that knows:
// its own, at once; the other computer's only when that one is gone and this one works.
const settle = () => {
  if (config.hubHandover && !link.maySyncPeriodically()) return;
  const l = link.status();
  const otherGone = link.mayRunBackground() && (Boolean(link.equalDevices()) || !l.enabled || !l.online);
  // A brain update works in its thread without a turn of the runner's: it is running too.
  // (Until 24-11-2026 it was not asked, so within a minute of every brain update its thread
  // came back as "The app was closed while Claude was working on this".)
  const n = store.settleOrphans({ isRunning: (id) => runner.isRunning(id) || extraction.runsIn(id), otherGone });
  if (n) log(`threads: ${n} turn(s) that will not finish went back to the inbox`);
};
setTimeout(() => {
  settle();
  if (link.mayRunBackground()) { const n = store.clearFalseErrors(); if (n) log(`threads: cleared a false "ended on an error" from ${n} finished thread(s)`); }
}, 5000).unref?.();
setInterval(settle, Number(config.settleMs) || 60_000).unref?.();
// Threads from before the workbench: what a script left among the shown files leaves
// the list, once per thread (store.pruneArtifacts). A thread Claude works on now waits.
setTimeout(() => {
  if (!link.mayRunBackground()) return;
  for (const t of store.listThreads()) {
    if (t.artifactsPruned || t.state === 'working') continue;
    try { store.pruneArtifacts(t.id); } catch (err) { log(`could not tidy the files of thread ${t.id}: ${err.message}`); }
  }
}, 8_000).unref?.();
// What that cleanup took out is also taken out of the data repo's saved history, once,
// at a quiet moment: the other computer saves first, and adopts the result by itself.
const PURGE_LIST = path.join(DATA_DIR, 'purge-history.json');
async function purgeWhenQuiet() {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(PURGE_LIST, 'utf8')); } catch { return; }
  if (!list.length) { fs.rmSync(PURGE_LIST, { force: true }); return; }
  if (!link.mayRunBackground() || store.listThreads().some((t) => t.state === 'working' && !t.held) || extraction.extractionStatus().running) { setTimeout(purgeWhenQuiet, 15 * 60_000).unref?.(); return; }
  await link.remoteSave();
  const r = await datasync.purgeHistory(list).catch((err) => ({ done: false, reason: err.message }));
  if (r.done) fs.rmSync(PURGE_LIST, { force: true });
  else { log(`app data: cleaning the saved history waits: ${r.reason}`); setTimeout(purgeWhenQuiet, 60 * 60_000).unref?.(); }
}
setTimeout(() => purgeWhenQuiet().catch((err) => log(`app data: cleaning the saved history failed: ${err.message}`)), 90_000).unref?.();
// A night prune cut off by a restart (an update, a crash) carries on once the vault is ready.
setTimeout(() => { if (brain.vaultWritable() && brain.brainStatus().ready) pruner.resume(); }, 45_000).unref?.();
store.events.on('connections-changed', () => store.events.emit('connections', {}));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`app-ai is already running at ${url}.`);
    if (wantsOpen) openBrowser();
    setTimeout(() => process.exit(0), 300);
  } else {
    throw err;
  }
});
