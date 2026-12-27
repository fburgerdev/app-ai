// The laptop and the Pi.
//
// On the laptop the app is always opened from the laptop itself (localhost), so it is
// there whether or not the Pi is, and the laptop does the work: that is the faster side.
// When config.remote names the Pi, Florian can hand everything over to it, for example
// before the laptop goes to sleep. From then on this server only passes the page's
// requests on to the Pi, until the threads are taken back:
//
//   hand over   the laptop saves to GitHub, the Pi takes that in, then the page is
//               passed on. Waits until Claude has finished what it is doing here.
//   take back   the Pi is asked to save (if it still answers), the laptop takes in what
//               is on GitHub, then works by itself again. Only by his click.
//
// The choice is remembered on this computer (link.json, never synced): handed over, it
// stays on the Pi when the app restarts (also after a self-update), when the laptop
// wakes up, and when the Pi stops answering for a while, until he takes it back
// (Florian, 16-11-2026). While the Pi does not answer, the status row says so and offers
// to take everything back.
//
// In between, both sides save to and take in from the data repo every few minutes, and
// the laptop tells the Pi whenever it saved, so the phone (which talks to the Pi) is
// never far behind. The Pi itself runs with no remote and only answers /api/sync/*.

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { DATA_DIR, log } from './config.js';
import * as datasync from './datasync.js';
import { events } from './store.js';
import * as gate from './gate.js';
import { bridgePage } from './bridge-page.js';
import { canShareConnection, shareExistingConnection } from './google.js';
import { handoverBootState, handoverCandidate, handoverProtocolConfig, selectHandoverPolicy } from './handover-policy.js';
import { createDeviceMembership, deviceRoutes, readDeviceBoot } from './device-membership.js';

let config;
let devices;
let bridgeOnline = null;
let isBusy = () => false;
let authorization = () => ({});
let choice = 'local'; // local: the laptop does the work | remote: handed over to the Pi
let lastTick = Date.now();
let active = 'local'; // where the page's requests go right now: local | remote
let online = false;
let misses = 0;
let switching = false;
let activationMayHaveReachedPeer = false;
let note = '';
let step = ''; // what the handover is doing right now, in a few words
let handedOverAt = 0;
let checkedAt = 0;
const LEASE_MS = 3 * 60_000;
// On the Pi: when the laptop last said it is doing the work (every 15 seconds while it
// does). A Pi that has just started does not know yet, so it waits for the laptop's word
// for the first 45 seconds before it takes the work to be its own. Until 24-11-2026 it
// started at "never": after every update of the Pi it called the laptop's running turns
// lost ("went away before it finished") and opened events the laptop had opened already.
// (`startGraceMs` in config.json; none with the stand-in Claude, so the tests need not wait.)
let leaseAt = 0;
let hubActive = false;
let hubEpoch = 0;
let configuredTopology;
let configuredAddress;
let removedConfiguredUrl;
let candidates = [];
let selectedPeer = '';
const durable = () => config?.hubHandover === true;
export const hubStandby = () => !devices && durable() && !enabled() && !hubActive;
export const receiverEpoch = () => hubEpoch;
export const handoverInProgress = () => devices ? devices.moving() : durable() && enabled() && (switching || choice !== active);
export const maySyncPeriodically = () => devices ? devices.owns() && !devices.moving()
  : !durable() || (enabled() ? choice === 'local' && active === 'local' : hubActive);
export function assignHub(active) {
  if (!durable() || enabled()) throw Error('This device is not configured as the handover receiver.');
  if (!active && isBusy()) throw Error('Waiting for active work on the receiver to finish.');
  const epoch = active ? hubEpoch : hubEpoch + 1;
  const file = CHOICE_FILE();
  fs.writeFileSync(file + '.tmp', JSON.stringify({ hubActive: active, hubEpoch: epoch }), { flush: true });
  fs.renameSync(file + '.tmp', file);
  hubActive = active;
  hubEpoch = epoch;
  events.emit('link-switched', {});
}
const streams = new Set(); // passed-on requests still open (the live updates)

export const enabled = () => Boolean(devices || config?.remote);
export const isRemote = () => devices ? !devices.owns() : active === 'remote';
export const ownsInbox = () => devices ? devices.owns() : !hubStandby() && !isRemote() && !handoverInProgress();
export const equalDevices = () => devices;
export const advertisedDeviceEndpoints = () => devices?.advertisedEndpoints() ?? null;
export const publishDeviceHandoffEndpoint = async () => devices?.publishHandoffEndpoint();

// Where the choice is kept on this computer.
const CHOICE_FILE = () => path.join(DATA_DIR, 'link.json');
function remember(devices = candidates, selected = selectedPeer, address = configuredAddress, removed = removedConfiguredUrl) {
  const file = CHOICE_FILE();
  const record = { choice, handedOverAt, candidates: devices, selectedPeer: selected };
  if (address) record.configuredAddress = address;
  if (removed) record.removedConfiguredUrl = removed;
  if (choice === 'remote' || handedOverAt) record.ownerPeer = config.remote;
  fs.writeFileSync(file + '.tmp', JSON.stringify(record) + '\n', { flush: true });
  fs.renameSync(file + '.tmp', file);
}
function withoutConfiguredPeer(topology) {
  return { ...topology, role: null, source: null, durable: false, peerUrl: '' };
}
function candidateTopology(base, devices, selected) {
  if (selected === '') return base;
  const peer = devices.find(device => device.url === selected);
  if (!peer || base.role === 'receiver' || (base.role === 'controller' && !base.durable))
    throw Error('The saved Device handover candidate conflicts with this installation. Restore the controller configuration to recover ownership.');
  return { ...base, role: 'controller', source: 'configured', durable: true, peerUrl: peer.url, peerName: peer.name };
}
export function readBootState(topology, config = {}) {
  let record = {};
  try { record = JSON.parse(fs.readFileSync(CHOICE_FILE(), 'utf8')); }
  catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`Could not read link.json ownership: ${err.message}`);
  }
  // Resolve the selected address before deciding whether to restore or sync data.
  const { candidates: saved = [], selectedPeer: selected = '' } = record ?? {};
  if (!Array.isArray(saved) || typeof selected !== 'string') throw Error('Invalid Device handover candidate list in link.json.');
  const devices = saved.map(handoverCandidate);
  if (new Set(devices.map(device => device.url)).size !== devices.length)
    throw Error('Duplicate Device handover addresses in link.json.');
  // An explicit change to the original config address supersedes the local edit or removal.
  const savedAddress = record?.configuredAddress;
  const address = topology.peerUrl && savedAddress?.originalUrl === topology.peerUrl
    ? { ...handoverCandidate(savedAddress), originalUrl: topology.peerUrl } : undefined;
  const removed = topology.peerUrl && record?.removedConfiguredUrl === topology.peerUrl ? topology.peerUrl : undefined;
  const base = removed ? withoutConfiguredPeer(topology)
    : address ? { ...topology, peerUrl: address.url, peerName: address.name } : topology;
  const effective = candidateTopology(base, devices, selected);
  const state = handoverBootState(effective, record);
  if (record.ownerPeer !== undefined && record.ownerPeer !== effective.peerUrl)
    throw Error('The handover owner address has changed. Restore the original address in order to take back the inbox.');
  const { hubEpoch = 0 } = record;
  if (!Number.isSafeInteger(hubEpoch) || hubEpoch < 0 || hubEpoch && topology.role !== 'receiver')
    throw Error('Invalid link.json receiver transfer sequence.');
  const membership = readDeviceBoot(config, DATA_DIR, { ...state, topology: effective });
  if (membership) return { membership, restoreOnBoot: false,
    topology: { ...effective, role: 'member', source: 'membership', peerUrl: '', durable: true } };
  return { ...state, hubEpoch, topology: effective, configuredTopology: base, address: removed ? undefined : address, removed, devices, selected };
}
function setChoice(next) {
  if (choice === next) return;
  const previous = choice;
  choice = next;
  try { remember(); } catch (err) { choice = previous; throw err; }
}

// Background work (cards, events, sorting threads) runs on one computer only: on the
// laptop while it does the work and is not handing over; on the Pi while the laptop has
// not said for a few minutes that it does.
// Nothing starts by itself either while locked for an update or a handover (gate.js).
export const mayRunBackground = () => !finalizing && !gate.isLocked() && !hubStandby() &&
  (devices ? devices.owns() : enabled() ? choice === 'local' && !isRemote() : durable() || Date.now() - leaseAt > LEASE_MS);

// Getting ready to suspend: no new background work starts, and what is here is saved, so
// the status line can say when the computer can sleep. Any message from Florian ends it.
let finalizing = false;
export const isFinalizing = () => finalizing;
export function setFinalize(on) {
  finalizing = Boolean(on);
  if (finalizing) datasync.saveNow('getting ready to suspend').catch(() => {});
  return finalizing;
}
export const leaseHeld = () => !enabled() && Date.now() - leaseAt <= LEASE_MS;
export function takeLease(on) { leaseAt = on ? Date.now() : 0; }

export function status() {
  if (devices) {
    const view = devices.status();
    const active = view.activeHere ? 'local' : 'remote';
    const owner = devices.owner();
    const localName = view.devices.find(device => device.id === view.localId)?.name ?? config.localName;
    const destinations = view.owner ? view.devices
      .filter(device => device.id !== view.owner)
      .map(({ id, name }) => ({ id, name })) : [];
    return { enabled: true, mode: 'equal', active, choice: active, switching: view.transferring,
      note: view.note, finalizing, localName, remoteName: owner?.name ?? 'Inbox owner', online: view.activeHere || bridgeOnline,
      owner: view.owner, epoch: view.epoch, localId: view.localId, destinations };
  }
  return {
    enabled: enabled(), choice, active, online, switching, note, step, handedOverAt, checkedAt, finalizing,
    canStart: handoverPolicy().canStart,
    remote: config.remote, remoteName: config.remoteName, localName: config.localName,
  };
}

export function handoverPolicy() {
  if (devices) return { canStart: false, canTurnOff: devices.owns() && !devices.moving() };
  const owner = hubStandby() ? 'remote' : active;
  return selectHandoverPolicy(config.handoverTopology, { ...authorization(), active: owner,
    choice: enabled() ? choice : owner, switching });
}

export function deviceStatus() {
  if (devices) return { ...devices.status(), role: 'member', active: isRemote() ? 'remote' : 'local', sharedDataConfigured: true };
  const { role, localName, peerName } = config.handoverTopology;
  return {
    role, localName, peerName, active: hubStandby() ? 'remote' : active,
    inProgress: switching || choice !== active, online: enabled() && checkedAt ? online : null,
    sharedDataConfigured: Boolean(config.dataRepo),
  };
}

export function candidateStatus() {
  const status = deviceStatus();
  if (devices) return { ...status, mode: 'equal', available: true, candidates: status.devices, removable: [] };
  const { role, peerUrl, peerName } = configuredTopology;
  const { installed, preference } = authorization();
  const legacyEnabled = preference === undefined && config.handoverTopology.source === 'legacy' && status.role === 'controller';
  const setupReason = role === 'receiver' ? 'Open app-ai at the controller’s local address and go to Settings → Connections to add a device.'
    : role === 'controller' && !configuredTopology.durable ? 'Upgrade the existing pair to durable handover to add devices.'
    : '';
  const available = installed || Boolean(status.role);
  const canAdd = available && !setupReason;
  const busy = status.active === 'remote' || status.inProgress;
  const reason = setupReason || (busy ? 'Take back the inbox before selecting or editing a device.' : '');
  const listed = [...(peerUrl ? [{ name: peerName, url: peerUrl, configured: true }] : []),
    ...candidates.filter(device => device.url !== peerUrl)];
  return {
    ...status, available, reason, canAdd,
    removable: canAdd ? listed.filter(device => !busy || device.url !== config.remote).map(device => device.url) : [],
    enabled: legacyEnabled || preference === true && installed,
    candidates: listed,
    selected: config.remote,
  };
}

export function changeCandidate(action, input) {
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  if (equalDevices()) fail(409, 'Use the shared device list to register a device.');
  const view = candidateStatus();
  if (!view.available) fail(409, 'Install Device handover to register devices.');
  if (action === 'add' || action === 'remove') {
    if (!view.canAdd) fail(409, view.reason);
  } else if (view.reason) fail(409, view.reason);
  let devices = candidates;
  let selected = selectedPeer;
  let base = configuredTopology;
  let address = configuredAddress;
  let removed = removedConfiguredUrl;
  if (action === 'add' || action === 'edit') {
    const previous = action === 'edit' ? view.candidates.find(peer => peer.url === input?.previousUrl) : undefined;
    if (action === 'edit' && !previous) fail(404, 'That device is no longer registered.');
    let updated;
    try { updated = handoverCandidate(input ?? {}); }
    catch (error) { fail(400, error.message); }
    const url = new URL(updated.url);
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
        Number(url.port || (url.protocol === 'https:' ? 443 : 80)) === config.port)
      fail(400, 'Enter the address of another app-ai installation.');
    if (view.candidates.some(peer => peer !== previous && peer.url === updated.url))
      fail(409, 'That device address is already registered.');
    const nameKey = name => name.trim().normalize('NFC').toLowerCase();
    if (view.candidates.some(peer => peer !== previous && nameKey(peer.name) === nameKey(updated.name)))
      fail(409, 'That device name is already registered.');
    if (!previous) {
      devices = [...devices, updated];
      if (!view.selected) selected = updated.url;
    } else if (previous.configured) {
      address = { ...updated, originalUrl: configuredAddress?.originalUrl ?? previous.url };
      base = { ...base, peerUrl: updated.url, peerName: updated.name };
    } else {
      devices = devices.map(peer => peer === previous ? updated : peer);
      if (selected === previous.url) selected = updated.url;
    }
  } else {
    const device = view.candidates.find(peer => peer.url === input?.url);
    if (!device) fail(404, 'That device is no longer registered.');
    if (action === 'select') selected = device.configured ? '' : device.url;
    else {
      if (!view.removable.includes(device.url)) fail(409, 'Take back the inbox before removing the device in use.');
      if (device.configured) {
        removed = address?.originalUrl ?? device.url;
        address = undefined;
        base = withoutConfiguredPeer(base);
      }
      devices = devices.filter(peer => peer.url !== device.url);
      if (device.url === view.selected) selected = base.peerUrl ? '' : devices[0]?.url ?? '';
    }
  }
  const topology = candidateTopology(base, devices, selected);
  remember(devices, selected, address, removed);
  candidates = devices;
  selectedPeer = selected;
  configuredTopology = base;
  configuredAddress = address;
  removedConfiguredUrl = removed;
  const changedAddress = config.remote !== topology.peerUrl;
  if (changedAddress || config.remoteName !== topology.peerName)
    Object.assign(config, handoverProtocolConfig(topology), { handoverTopology: topology });
  if (changedAddress) {
    online = false;
    checkedAt = 0;
    misses = 0;
    note = '';
    step = '';
    watchPeer();
    void tick();
  }
  return candidateStatus();
}

function setNote(text) { if (note !== text) { note = text; if (text) log(`link: ${text}`); } }

async function remoteCall(method, route, { timeout = 5000, peer = config.handoverTopology } = {}) {
  const res = await fetch(peer.peerUrl + route, {
    method,
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : '{}',
    signal: AbortSignal.timeout(timeout),
    redirect: 'error',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${peer.peerName} answered ${res.status}`);
  return data;
}

async function probePeer(peer) {
  try { return (await remoteCall('GET', '/api/health', { timeout: 4000, peer })).ok === true; }
  catch { return false; }
}

export async function checkCandidateConnections() {
  return Promise.all(candidateStatus().candidates.map(async ({ name, url }) => ({
    url, reachable: await probePeer({ peerName: name, peerUrl: url }),
  })));
}

export async function remoteRepos() {
  const result = await remoteCall('GET', '/api/sync/hub/repos').catch(() => null);
  if (!Array.isArray(result?.repos)) throw new Error('Could not get the repo list from the hub. Check that it is reachable and up to date.');
  return result.repos;
}

export async function refreshRemoteUpdate() {
  try { await remoteCall('POST', '/api/update/refresh'); }
  catch { /* The hub checks on its own and will get the next request once reachable. */ }
}

export async function remoteCompanionApps() {
  const peer = devices ? devices.owner() : null;
  const { entries } = await remoteCall('GET', '/api/companion-apps/configuration',
    peer ? { peer: { peerUrl: peer.url, peerName: peer.name }, timeout: 4000 } : {});
  if (!Array.isArray(entries)) throw new Error('The active app did not return its companion apps.');
  return entries;
}

async function ping() {
  const peer = config.handoverTopology;
  let ok = await probePeer(peer);
  if (!ok && peer === config.handoverTopology && durable() && online) {
    await new Promise(resolve => setTimeout(resolve, 750));
    ok = await probePeer(peer);
  }
  if (peer !== config.handoverTopology) return false;
  online = ok;
  checkedAt = Date.now();
  misses = online ? 0 : misses + 1;
  return online;
}

// Ends every open connection of the page, so it connects again and reads the state of
// the side it now talks to.
function cutOver(to) {
  active = to;
  for (const s of streams) s.destroy();
  streams.clear();
  events.emit('link-switched', {});
  log(`link: now on ${to === 'remote' ? config.remoteName : config.localName}`);
}

async function toRemote() {
  let epoch;
  if (durable()) {
    if (!datasync.dataSyncStatus().enabled) throw Error('Configure the shared app-ai data repository first.');
    const peer = await remoteCall('GET', '/api/sync/hub');
    if (peer.protocol !== 1) throw Error('The peer is not a prepared app-ai hub.');
    epoch = peer.epoch;
    if (peer.active) {
      if (!activationMayHaveReachedPeer) throw Error(`${config.remoteName} already owns another active inbox.`);
      completeHandover('remote');
      return;
    }
    // An earlier attempt may have reached the receiver. Probe it before
    // consulting current settings, which only authorize new activation.
    const policy = selectHandoverPolicy(config.handoverTopology, authorization());
    if (!policy.canStart) throw Error('Device handover is unavailable. The receiver is still on standby.');
    if (peer.shareGoogle) await shareExistingConnection();
  }
  // The laptop's threads go to GitHub and the Pi takes them in, before anything moves.
  step = 'Saving to GitHub';
  await datasync.saveNow('handover');
  const unsaved = await datasync.notOnGithub();
  if (unsaved) throw new Error(`could not save to GitHub first (${unsaved})`);
  if (!selectHandoverPolicy(config.handoverTopology, authorization()).canStart)
    throw Error('Device handover is off or unavailable.');
  step = `${config.remoteName} takes everything in`;
  if (!durable()) await remoteCall('POST', '/api/sync/pull', { timeout: 120_000 });
  // The Pi does the background work from now on.
  if (durable()) {
    const revision = await datasync.handoverRevision();
    activationMayHaveReachedPeer = true;
    const query = new URLSearchParams({ revision });
    if (Number.isSafeInteger(epoch)) query.set('epoch', epoch);
    await remoteCall('POST', '/api/sync/hub/activate?' + query, { timeout: 120_000 });
  } else await remoteCall('POST', '/api/sync/lease?release=1', { timeout: 10_000 }).catch(() => {});
  step = '';
  completeHandover('remote');
}

function completeHandover(owner) {
  const previous = handedOverAt;
  const previousChoice = choice;
  choice = owner;
  handedOverAt = owner === 'remote' ? Date.now() : 0;
  try { remember(); } catch (err) { handedOverAt = previous; choice = previousChoice; throw err; }
  activationMayHaveReachedPeer = false;
  cutOver(owner);
}

async function toLocal() {
  if (durable()) {
    if (!datasync.dataSyncStatus().enabled) throw Error('Configure the shared app-ai data repository first.');
    step = `Waiting for ${config.remoteName} to save`;
    const saved = await remoteCall('POST', '/api/sync/hub/pause' + (canShareConnection() ? '?shareGoogle=1' : ''), { timeout: 120_000 });
    await datasync.receiveHandover(saved.revision);
    completeHandover('local');
    step = '';
    return;
  }
  step = `${config.remoteName} saves to GitHub`;
  if (online) await remoteCall('POST', '/api/sync/push', { timeout: 120_000 }).catch((err) => log(`link: ${config.remoteName} could not save first: ${err.message}`));
  step = 'Taking everything in';
  await datasync.pullNow().catch((err) => log(`link: working from what is on this computer (${err.message})`));
  step = '';
  completeHandover('local');
  if (online) remoteCall('POST', '/api/sync/lease', { timeout: 10_000 }).catch(() => {});
}

// Decides where the page should be, and moves it there.
async function settle() {
  if (!enabled() || switching) return;
  const want = choice === 'remote' ? 'remote' : 'local';
  if (want === active) {
    step = '';
    // Handed over and the Pi does not answer: it stays handed over until he takes it back.
    if (want === 'remote') setNote(online ? '' : `${config.remoteName} is not answering. Everything stays with it until you take it back.`);
    return;
  }
  if (want === 'remote' && !online) {
    if (durable()) { setNote(`Waiting for ${config.remoteName} to reconnect.`); return; }
    // Not handed over yet, and the Pi is off: no handing over to a Pi that is off. One
    // missed answer is not "off": only two in a row give up.
    if (misses < 2) return;
    step = '';
    setChoice('local');
    setNote(`${config.remoteName} is not reachable.`);
    return;
  }
  if (want === 'remote' && isBusy()) { step = 'Waiting for the assistant to finish here'; setNote(''); return; }
  switching = true;
  try {
    if (want === 'remote') { await toRemote(); setNote(''); } else await toLocal();
  } catch (err) {
    step = '';
    setNote(`Staying on ${active === 'remote' ? config.remoteName : config.localName}: ${err.message}`);
    if (want === 'remote' && !durable()) setChoice('local');
  } finally {
    switching = false;
  }
}

let ticking = false;
async function tick() {
  if (!enabled() || ticking) return;
  ticking = true;
  const peer = config.handoverTopology;
  try {
    // Awake again after sleeping, the laptop stays handed over: only his click takes back.
    lastTick = Date.now();
    await ping();
    if (peer !== config.handoverTopology) return;
    await settle();
    // Doing the work here: the Pi leaves the background work to the laptop.
    if (!durable() && online && active === 'local' && choice === 'local') remoteCall('POST', '/api/sync/lease', { timeout: 10_000 }).catch(() => {});
  } finally {
    ticking = false;
    lastTick = Date.now();
    if (peer !== config.handoverTopology) void tick();
  }
}

// Returns at once; the status says how the change goes.
// Asks the other computer to save what it has to GitHub now. False when it is not there.
export async function remoteSave() {
  if (devices || !enabled() || !online) return false;
  try { await remoteCall('POST', '/api/sync/push', { timeout: 120_000 }); return true; } catch { return false; }
}

export async function choose(next, expectedPeer) {
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  if (next !== 'local' && next !== 'remote') fail(400, 'Choose local or remote.');
  if (!enabled()) fail(409, 'This installation is not configured as the handover controller.');
  const peer = config.handoverTopology;
  if (expectedPeer !== undefined && expectedPeer !== peer.peerUrl)
    fail(409, 'The selected device changed. Refresh the status and try again.');
  if (next === choice) return status();
  if (durable() && switching) fail(409, 'Handover is in progress.');
  if (durable() && next === 'local' && active === 'local' && activationMayHaveReachedPeer) {
    switching = true;
    void toLocal().then(() => setNote(''), error => {
      step = '';
      setNote(`Could not confirm the receiver has paused: ${error.message}`);
    }).finally(() => { switching = false; });
    return status();
  }
  if (next === 'remote') {
    if (!handoverPolicy().canStart) fail(409, 'Enable Device handover and configure shared data sync before transferring the inbox.');
    if (durable() && !await datasync.handoverDataReachable()) fail(503, 'Shared data sync is unreachable.');
    if (peer !== config.handoverTopology) fail(409, 'The selected device changed. Refresh the status and try again.');
    if (next === choice) return status();
    if (!handoverPolicy().canStart) fail(409, 'Device handover is off or unavailable.');
  }
  setChoice(next);
  note = '';
  if ((choice === 'remote') !== (active === 'remote')) step = choice === 'remote' ? 'Starting the handover' : 'Taking everything back';
  else step = '';
  tick();
  return status();
}

export async function initLink(cfg, { busy, boot, authorize, beforeDeviceSave, afterDeviceReceive, verifiedHandoffEndpoint }) {
  config = cfg;
  if (boot.membership) {
    let activeHere = false;
    let previousOwner;
    devices = createDeviceMembership({ config, dataDir: DATA_DIR, boot: boot.membership, data: datasync, busy,
      canShareGoogle: canShareConnection, beforeSave: beforeDeviceSave, afterReceive: afterDeviceReceive, verifiedHandoffEndpoint,
      changed() {
        const owns = devices.owns();
        if (owns && !activeHere) finalizing = false;
        activeHere = owns;
        const owner = devices.owner()?.id;
        if (owner !== previousOwner) bridgeOnline = null;
        previousOwner = owner;
        for (const stream of streams) stream.destroy();
        streams.clear();
        events.emit('link-switched', {});
      },
    });
    activeHere = devices.owns();
    gate.alsoWhen(() => devices.owns() && !devices.moving() ? '' : 'handover');
    return;
  }
  configuredTopology = boot.configuredTopology;
  configuredAddress = boot.address;
  removedConfiguredUrl = boot.removed;
  candidates = boot.devices;
  selectedPeer = boot.selected;
  isBusy = busy;
  authorization = authorize;
  gate.alsoWhen(() => durable() && (hubStandby() || (enabled() && (choice !== 'local' || active !== 'local'))) ? 'handover' : '');
  // A handover he asked for locks this computer until it has gone through: what is sent
  // meanwhile waits, and the Pi starts it once it has taken over (Florian, 23-11-2026).
  gate.alsoWhen(() => (enabled() && choice === 'remote' && active === 'local' ? 'handover' : ''));
  if (!enabled()) {
    if (durable()) { hubActive = boot.receiverActive; hubEpoch = boot.hubEpoch; return; }
    const grace = Number(cfg.startGraceMs ?? (cfg.fake ? 0 : 45_000));
    if (grace > 0) leaseAt = Date.now() - LEASE_MS + grace;
    return;
  }
  // Handed over before the app stopped: still handed over. The laptop did nothing since,
  // so the page goes straight to the Pi.
  ({ active, choice, handedOverAt } = boot);
  activationMayHaveReachedPeer = durable() && active === 'local' && boot.inProgress;
  if (active === 'remote' || choice === 'remote') {
    log(`link: ${active === 'remote' ? 'still handed over to' : 'handing over to'} ${config.remoteName}, as before the restart`);
  } else log(`link: ${config.localName} does the work; ${config.remoteName} is ${config.remote}`);
  // Starting up: whatever the Pi has that is not on GitHub yet comes over first.
  if (!durable()) ping().then(async (up) => {
    if (!up) return;
    await remoteCall('POST', '/api/sync/push', { timeout: 120_000 }).catch(() => {});
    await datasync.pullNow().catch(() => {});
  });
  // What the laptop saves, the Pi takes in straight away, so the phone is not behind.
  if (!durable()) datasync.onPushed(() => { if (online && active === 'local') remoteCall('POST', '/api/sync/pull', { timeout: 120_000 }).catch(() => {}); });
  watchPeer();
  if (durable()) void tick();
}

let watching = false;
function watchPeer() {
  if (watching || !enabled()) return;
  watching = true;
  setInterval(() => { if (durable() && !online) tick(); }, 3000).unref?.();
  const timer = setInterval(tick, Math.max(1, Number(config.remoteCheckSeconds) || 15) * 1000);
  timer.unref?.();
  // A handover waiting for Claude goes ahead as soon as Claude has finished.
  setInterval(() => { if (choice === 'remote' && active === 'local' && !switching) settle(); }, 2000).unref?.();
}

function upstream(req, address) {
  const target = new URL(address + (req.originalUrl || req.url));
  const headers = { ...req.headers, host: target.host };
  headers['x-app-ai-bridge'] = '1';
  if (devices) {
    const { group, owner, epoch } = devices.status();
    headers['x-app-ai-device-epoch'] = `${group}:${owner}:${epoch}`;
  }
  delete headers.origin; // the Pi knows this page only as itself
  delete headers.referer;
  const lib = target.protocol === 'https:' ? https : http;
  return { target, headers, lib };
}

// Passes a request of the page on, body and answer streamed as they are.
export function passOn(req, res) {
  const owner = devices?.owner();
  const address = devices ? owner?.id !== devices.status().localId && owner?.url : config.remote;
  const peerName = devices ? owner?.name || 'the inbox owner' : config.remoteName;
  const page = durable() && req.method === 'GET' && /(?:^|,|\s)text\/html\b/.test(req.headers.accept || '');
  const unavailable = () => {
    if (devices) bridgeOnline = false;
    if (page) res.status(502).set('Cache-Control', 'no-store').type('html').send(bridgePage(peerName, devices ? deviceRoutes.reachable : undefined));
    else res.status(502).json({ error: `${peerName} is unavailable. Checking the connection…` });
  };
  if (devices && (!address || req.headers['x-app-ai-device-epoch'])) {
    if (!req.headers['x-app-ai-device-epoch']) void devices.refresh();
    unavailable();
    return;
  }
  const { target, headers, lib } = upstream(req, address);
  delete headers.connection;
  const liveFeed = target.pathname.endsWith('/api/events');
  const out = lib.request(target, { method: req.method, headers }, (back) => {
    clearTimeout(deadline);
    if (devices && back.headers['x-app-ai-device-stale'] === '1') {
      streams.delete(out);
      back.resume();
      void devices.refresh();
      unavailable();
      return;
    }
    if (devices) bridgeOnline = true;
    if (liveFeed) back.setTimeout(45_000, () => back.destroy());
    res.writeHead(back.statusCode || 502, back.headers);
    back.pipe(res);
    back.on('close', () => {
      streams.delete(out);
      // Propagate truncated streams so the browser knows to reconnect.
      if (!back.complete) res.destroy();
    });
  });
  const deadline = page || liveFeed ? setTimeout(() => out.destroy(new Error('Hub did not send response headers')), 4000) : null;
  deadline?.unref();
  streams.add(out);
  out.on('close', () => clearTimeout(deadline));
  out.on('error', (err) => {
    streams.delete(out);
    if (res.headersSent) { res.destroy(); return; }
    if (devices) { unavailable(); void devices.refresh(); }
    else {
      if (page) unavailable();
      else res.status(502).json({ error: `${config.remoteName} did not answer (${err.code || err.message}). Checking whether it is still there…` });
      void tick();
    }
  });
  res.on('close', () => { if (!res.writableEnded) out.destroy(); streams.delete(out); });
  req.pipe(out);
}
