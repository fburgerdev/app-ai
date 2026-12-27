import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { handoverCandidate } from './handover-policy.js';

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HEX = /^[0-9a-f]{64}$/;
const OID = /^[0-9a-f]{40}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function deviceEndpoint(input, verified = false) {
  if (!record(input) || !ID.test(input.id) || typeof input.id !== 'string')
    throw fail(400, 'Enter a device ID using lowercase letters, digits and hyphens.');
  let endpoint;
  try { endpoint = handoverCandidate(input); }
  catch (error) { throw fail(400, error.message); }
  const { name, url } = endpoint;
  const origin = new URL(url);
  if (origin.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname))
    throw fail(400, 'Use a private HTTPS address or an HTTP loopback tunnel.');
  return { id: input.id, name, url, verified };
}

function directory(devices) {
  return devices.length > 0 && devices.length <= 32 && ['id', 'url', 'name'].every(field =>
    new Set(devices.map(device => device[field].normalize('NFC').toLowerCase())).size === devices.length);
}

export function normalizeDeviceMembership(input) {
  if (input === undefined) return null;
  if (!record(input) || !ID.test(input.group) || !ID.test(input.id) || typeof input.group !== 'string' ||
      typeof input.id !== 'string' || typeof input.key !== 'string' || !HEX.test(input.key))
    throw Error('deviceMembership needs a group, a unique device ID and a 32-byte hexadecimal key.');
  if (Object.keys(input).some(field => !['group', 'id', 'key', 'initialize'].includes(field)))
    throw Error('Unrecognized device membership setting.');
  const { group, id, key, initialize } = input;
  if (initialize === undefined) return { group, id, key };
  if (!Array.isArray(initialize)) throw Error('deviceMembership.initialize must list the initial device endpoints.');
  const devices = initialize.map(device => deviceEndpoint(device));
  if (!directory(devices) || !devices.some(device => device.id === id))
    throw Error('Initial device IDs, names and addresses must be unique and include this device.');
  return { group, id, key, initialize: devices };
}

function mac(config, domain, value) {
  return createHmac('sha256', Buffer.from(config.key, 'hex'))
    .update(JSON.stringify([config.group, domain, value])).digest('hex');
}

function matches(expected, actual) {
  return typeof actual === 'string' && HEX.test(actual) &&
    timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
}

function sign(config, branch, value) {
  return { value, signature: mac(config, 'ledger', [branch, value]) };
}

function verify(config, branch, entry) {
  const value = entry?.value;
  if (!record(value) || !matches(mac(config, 'ledger', [branch, value]), entry.signature) ||
      !Number.isSafeInteger(value.version) || !Number.isSafeInteger(value.epoch) ||
      value.version < value.epoch || value.epoch < 1 || typeof value.revision !== 'string' || !OID.test(value.revision) ||
      !Array.isArray(value.devices) || !directory(value.devices.map(device => deviceEndpoint(device, device.verified))) ||
      !value.devices.every(device => device.verified === false || device.verified === true && HEX.test(device.instance)) ||
      !(value.epoch === 1 ? value.from === null : value.from !== value.owner && value.devices.some(device => device.id === value.from)) ||
      !value.devices.some(device => device.id === value.owner && device.verified === true))
    throw Error('The shared device ownership record is invalid or belongs to another inbox.');
  return value;
}

const statePath = dataDir => path.join(dataDir, 'device-ownership.json');

export function readDeviceBoot(config, dataDir, legacy) {
  const file = statePath(dataDir);
  let state;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw Error('Could not read the local device ownership record.'); }
  const membership = config.deviceMembership;
  if (!membership && state === undefined) return null;
  if (!membership || !config.dataRepo) throw Error('Restore this device’s membership configuration and shared data repository.');
  if (config.dataBranch === `app-ai-devices-${membership.group}`) throw Error('The data branch and device ownership branch must differ.');
  if (state !== undefined) {
    if (!record(state) || state.group !== membership.group || state.id !== membership.id ||
        typeof state.instance !== 'string' || !HEX.test(state.instance) ||
        !Number.isSafeInteger(state.installedEpoch) || state.installedEpoch < 0 ||
        (state.current !== null && (!OID.test(state.current?.oid) || !verify(membership, config.dataBranch, state.current.entry))) ||
        (state.request !== null && !state.current?.entry.value.devices.some(device => device.id === state.request)) ||
        (state.fence !== null && (!record(state.fence) || !OID.test(state.fence.base) ||
          !verify(membership, config.dataBranch, state.fence.entry))))
      throw Error('The local ownership record conflicts with this device’s configuration.');
    return state;
  }
  if (membership.initialize && (legacy?.active !== 'local' || legacy.inProgress ||
      legacy.topology.role && !legacy.topology.durable))
    throw Error('Initialize membership on the settled active inbox. Upgrade heartbeat pairings to durable handover first.');
  return { group: membership.group, id: membership.id, instance: randomBytes(32).toString('hex'),
    installedEpoch: 0, current: null, request: null, fence: null };
}

function writeState(file, state) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600, flush: true });
  fs.renameSync(file + '.tmp', file);
  if (process.platform !== 'win32') {
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
}

export const deviceRoutes = {
  directory: '/api/devices',
  endpoints: '/api/devices/endpoints',
  probe: '/api/devices/probe',
  register: '/api/devices/register',
  transfer: '/api/devices/transfer',
  reachable: '/api/devices/reachable',
};

// Only the settled owner may publish the next epoch. It fsyncs its own fence
// first. Git's compare-and-swap is the publication point and a failed push can
// never erase that fence. The next owner becomes active after receiving data.
export function createDeviceMembership({ config, dataDir, boot, data, busy, canShareGoogle, beforeSave, afterReceive, changed }) {
  const membership = config.deviceMembership;
  const { group, id } = membership;
  const file = statePath(dataDir);
  const ref = `refs/heads/app-ai-devices-${group}`;
  let state = boot;
  let syncing;
  let note = '';
  let storageFailed = false;
  const current = () => state.current?.entry.value;
  const owner = () => current()?.devices.find(device => device.id === current().owner);
  const owns = () => !storageFailed && !state.fence && owner()?.id === id && owner().instance === state.instance &&
    state.installedEpoch === current().epoch;
  const moving = () => Boolean(state.request || state.fence || current()?.owner === id && !owns());

  function persist(next) {
    try { writeState(file, next); }
    catch {
      storageFailed = true;
      changed();
      throw Error('Could not durably save local inbox ownership. Restart after repairing local storage.');
    }
    state = next;
  }

  function status() {
    return {
      group, localId: id, owner: current()?.owner ?? null, epoch: current()?.epoch ?? null,
      devices: current()?.devices ?? [], activeHere: owns(), transferring: moving(), note,
    };
  }

  // Workflow consumers use advertised origins from verified membership records.
  // An endpoint stays advertised while offline, including during an ownership change.
  function advertisedEndpoints() {
    const registered = current()?.devices ?? [];
    const members = registered.filter(device => device.verified)
      .map(({ id, name, url }) => ({ id, name, url }));
    const localVerified = registered.some(device => device.id === id && device.instance === state.instance);
    return {
      localId: id,
      local: localVerified ? members.find(device => device.id === id) ?? null : null,
      owner: members.find(device => device.id === current()?.owner) ?? null,
      members,
      epoch: current()?.epoch ?? null,
      activeHere: owns(),
    };
  }

  async function proof(challenge, expected = '', authorization) {
    if (typeof challenge !== 'string' || !HEX.test(challenge) || expected && (typeof expected !== 'string' || !OID.test(expected)))
      throw fail(400, 'Invalid device challenge.');
    if (!matches(mac(membership, 'probe-request', [config.dataBranch, challenge, expected]), authorization))
      throw fail(403, 'The device challenge could not be authenticated.');
    if (expected && expected !== state.current?.oid && !owns() && !moving()) await refresh();
    const reply = { id, instance: state.instance, head: state.current?.oid ?? null,
      ready: !storageFailed && !moving() && !owns() && data.dataSyncStatus().enabled,
      shareGoogle: canShareGoogle() };
    return { ...reply, proof: mac(membership, 'probe', [config.dataBranch, challenge, reply]) };
  }

  async function probe(device, expected = '') {
    const challenge = randomBytes(32).toString('hex');
    const query = new URLSearchParams({ challenge, ...(expected ? { expected } : {}) });
    const response = await fetch(device.url + deviceRoutes.probe + '?' + query, {
      headers: { 'X-App-Ai-Device-Proof': mac(membership, 'probe-request', [config.dataBranch, challenge, expected]) },
      redirect: 'error', signal: AbortSignal.timeout(4000),
    }).catch(() => null);
    const { proof: signature, ...reply } = (response?.ok ? await response.json().catch(() => null) : null) ?? {};
    if (reply.id !== device.id || !HEX.test(reply.instance) || device.instance && reply.instance !== device.instance ||
        !matches(mac(membership, 'probe', [config.dataBranch, challenge, reply]), signature))
      throw fail(409, `Could not verify ${device.name} at its registered address.`);
    return reply;
  }

  async function accept(snapshot) {
    const next = verify(membership, config.dataBranch, snapshot.entry);
    const previous = current();
    if (previous && (next.version < previous.version ||
        (next.version === previous.version && snapshot.oid !== state.current.oid) ||
        next.epoch < previous.epoch || (next.epoch === previous.epoch && next.owner !== previous.owner)))
      throw Error('The shared ownership record went backwards.');
    if (state.current?.oid !== snapshot.oid) {
      if (state.fence && next.epoch <= previous.epoch) throw Error('The pending ownership change has not reached the shared inbox.');
      persist({ ...state, current: snapshot, fence: null, request: next.owner === id ? state.request : null });
      changed();
    }
    if (next.owner === id && !owns()) {
      if (owner().instance !== state.instance)
        throw Error('This device’s local identity does not match the registered inbox owner.');
      await data.receiveDeviceRevision(next.revision);
      await afterReceive({ group, from: next.from, to: id, epoch: next.epoch, revision: next.revision });
      persist({ ...state, installedEpoch: next.epoch });
      changed();
    }
  }

  async function publish(base, entry) {
    const snapshot = await data.writeDeviceLedger(ref, base, entry);
    await accept(snapshot);
  }

  async function advance() {
    const remote = await data.readDeviceLedger(ref);
    if (state.fence && remote?.oid === state.fence.base) {
      await publish(state.fence.base, state.fence.entry);
      return;
    }
    if (remote) {
      await accept(remote);
      return;
    }
    if (state.current) throw Error('The shared ownership record is missing.');
    if (!membership.initialize) return;
    const ownEndpoint = membership.initialize.find(device => device.id === id);
    await probe({ ...ownEndpoint, instance: state.instance });
    const revision = await data.saveDeviceRevision();
    await publish('', sign(membership, config.dataBranch, {
      version: 1, epoch: 1, owner: id, from: null, revision,
      devices: membership.initialize.map(device => device.id === id
        ? { ...device, verified: true, instance: state.instance } : device),
    }));
  }

  async function move() {
    if (busy() || !owns()) return;
    const target = current().devices.find(device => device.id === state.request);
    if (!target) throw Error('The transfer destination is no longer registered.');
    const { owner: from, epoch, version, devices } = current();
    const capabilities = await probe(target, state.current.oid);
    if (!capabilities.ready || capabilities.head !== state.current.oid)
      throw Error(`${target.name} is still preparing for handover.`);
    if (busy()) return;
    const context = { group, from, to: target.id, epoch: epoch + 1, capabilities };
    await beforeSave(context);
    if (busy()) return;
    const revision = await data.saveDeviceRevision();
    if (busy()) return;
    const entry = sign(membership, config.dataBranch, {
      version: version + 1, epoch: context.epoch, owner: target.id, from, revision,
      devices: devices.map(device => device.id === target.id
        ? { ...device, verified: true, instance: capabilities.instance } : device),
    });
    const base = state.current.oid;
    persist({ ...state, request: null, fence: { base, entry } });
    changed();
    await publish(base, entry);
  }

  function refresh() {
    if (syncing || storageFailed) return syncing;
    if (owns() && !state.request) return Promise.resolve();
    syncing = (async () => {
      try {
        if (owns()) {
          if (busy()) return;
          // A registration whose response was lost may have updated the ref.
          const remote = await data.readDeviceLedger(ref);
          if (!remote) throw Error('The shared ownership record is missing.');
          await accept(remote);
          await move();
        } else await advance();
        note = '';
      } catch (error) {
        // Full Git errors can include the private remote URL. Keep them out of the browser.
        note = error.code || error.timedOut ? 'Shared inbox data is temporarily unavailable.' : error.message;
        if (state.request && owns()) {
          try { persist({ ...state, request: null }); }
          catch (failure) { note = failure.message; }
        }
      }
    })().finally(() => { syncing = null; });
    return syncing;
  }

  function transfer(input) {
    if (!owns() || moving() || syncing) throw fail(409, 'Wait for the current ownership change to finish.');
    if (input?.owner !== id || input?.epoch !== current().epoch) throw fail(409, 'The inbox owner changed. Refresh the device list.');
    const target = current().devices.find(device => device.id === input.to && device.id !== id);
    if (!target) throw fail(400, 'Choose another registered device.');
    persist({ ...state, request: target.id });
    note = '';
    changed();
    void refresh();
    return status();
  }

  async function register(input) {
    if (!owns() || moving() || syncing) throw fail(409, 'Wait for the current ownership change to finish.');
    const endpoint = deviceEndpoint(input, true);
    if (input?.owner !== id || input?.epoch !== current().epoch) throw fail(409, 'The inbox owner changed. Refresh the device list.');
    const run = (async () => {
      const remote = await data.readDeviceLedger(ref);
      if (!remote) throw Error('The shared ownership record is missing.');
      await accept(remote);
      const { version, devices } = current();
      // The owner's address must remain reachable by standbys throughout an edit.
      if (endpoint.id === id) throw fail(409, 'Change this device’s address while another device owns the inbox.');
      const previous = devices.find(device => device.id === endpoint.id);
      const next = [...devices.filter(device => device.id !== endpoint.id), endpoint];
      if (!directory(next)) throw fail(409, 'Use a unique device ID, name and address.');
      const reply = await probe({ ...endpoint, instance: previous?.instance }, remote.oid);
      if (reply.head !== remote.oid) throw fail(409, 'The device has yet to connect to the shared inbox repository.');
      endpoint.instance = reply.instance;
      await publish(state.current.oid, sign(membership, config.dataBranch, { ...current(), version: version + 1, devices: next }));
    })().catch(error => {
      if (error.status) throw error;
      throw fail(503, 'Could not save the device list to the shared repository.');
    }).finally(() => { syncing = null; });
    syncing = run;
    await run;
    return status();
  }

  return {
    status, advertisedEndpoints, owns, moving, owner, proof, transfer, register, refresh,
    start() {
      persist(state);
      void refresh();
      setInterval(() => { void refresh()?.catch(() => {}); }, Math.max(2, Number(config.remoteCheckSeconds) || 10) * 1000).unref();
    },
  };
}
