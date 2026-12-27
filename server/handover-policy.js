// Topology and ownership are machine-local. The shared plugin preference authorizes
// new transfers, while link.js owns the gate, revision checks and owner transitions.
export const HANDOVER_PLUGIN = 'device-handover';
const LOCAL_NAME = 'This device';
const PEER_NAME = 'Other device';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function name(value, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw Error(`${field} must be a device name.`);
  return value.trim() || fallback;
}

function origin(value, field) {
  const invalid = () => Error(`${field} must be an HTTP or HTTPS origin without credentials, a path, query or fragment.`);
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value.trim())) throw invalid();
  try { return new URL(value.trim()).origin; }
  catch { throw invalid(); }
}

export function handoverCandidate({ name, url }) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\x00-\x1f\x7f]/.test(name))
    throw Error('Enter a device name of up to 80 characters.');
  return { name: name.trim(), url: origin(url, 'Device address') };
}

// Pass the raw config.json fields before adding legacy name defaults, or coercing
// remote to a string. Keep dataRepo, dataBranch and transport settings independent.
export function normalizeHandoverConfig(config) {
  const { deviceHandover, hubHandover, remote, localName, remoteName } = config;
  if (hubHandover !== undefined && typeof hubHandover !== 'boolean') throw Error('hubHandover must be true or false.');
  const legacyPeer = remote === undefined || (typeof remote === 'string' && !remote.trim()) ? '' : origin(
    typeof remote === 'string' ? remote.trim().replace(/\/+$/, '') : remote, 'remote',
  );
  const legacy = {
    role: legacyPeer ? 'controller' : hubHandover ? 'receiver' : null,
    localName: name(localName, LOCAL_NAME, 'localName'),
    peerName: name(remoteName, PEER_NAME, 'remoteName'),
    peerUrl: legacyPeer,
  };
  if (deviceHandover === undefined) return { ...legacy, source: legacy.role ? 'legacy' : null, durable: hubHandover === true };
  if (!object(deviceHandover)) throw Error('deviceHandover must be a configuration object.');
  const unknown = Object.keys(deviceHandover).find(key => !['role', 'localName', 'peerName', 'peerUrl'].includes(key));
  if (unknown) throw Error(`Unknown deviceHandover setting: ${unknown}.`);
  const { role, peerUrl } = deviceHandover;
  if (role !== 'controller' && role !== 'receiver') throw Error('deviceHandover.role must be controller or receiver.');
  if (role === 'receiver' && peerUrl !== undefined) throw Error('deviceHandover.peerUrl belongs on the controller.');
  const url = role === 'controller' ? origin(peerUrl, 'deviceHandover.peerUrl') : '';
  if (legacyPeer && legacyPeer !== url) throw Error('remote conflicts with deviceHandover.peerUrl. Remove remote when migrating the pair.');
  if (hubHandover === false) throw Error('hubHandover: false conflicts with deviceHandover. Remove hubHandover when migrating the pair.');

  return {
    role, peerUrl: url, durable: true, source: 'configured',
    localName: name(deviceHandover.localName, legacy.localName, 'deviceHandover.localName'),
    peerName: name(deviceHandover.peerName, legacy.peerName, 'deviceHandover.peerName'),
  };
}

// Feed these fields into the existing protocol on boot, regardless of preference.
export function handoverProtocolConfig(topology) {
  return {
    hubHandover: topology.durable, remote: topology.peerUrl,
    localName: topology.localName, remoteName: topology.peerName,
  };
}

// Read the local link.json once, treating only ENOENT as an empty record. A
// malformed or incompatible owner record must stop startup rather than give
// either host permission to work. A saved timestamp counts even on take-back.
export function handoverBootState(topology, record = {}) {
  const invalid = () => Error('Invalid link.json ownership record.');
  if (!object(record)) throw invalid();
  const { choice, handedOverAt, hubActive } = record;
  if (choice !== undefined && choice !== 'local' && choice !== 'remote') throw invalid();
  if (handedOverAt !== undefined && (!Number.isSafeInteger(handedOverAt) || handedOverAt < 0)) throw invalid();
  if (hubActive !== undefined && typeof hubActive !== 'boolean') throw invalid();
  if (hubActive !== undefined && (choice !== undefined || handedOverAt !== undefined)) throw invalid();

  const controllerRecord = choice !== undefined || handedOverAt !== undefined;
  const remoteOwner = (handedOverAt || 0) > 0;
  const wantsRemote = choice === 'remote';
  if (topology.role === 'receiver' && controllerRecord ||
      topology.role !== 'receiver' && hubActive !== undefined ||
      topology.role === null && (remoteOwner || wantsRemote)) {
    throw Error('link.json ownership conflicts with the configured Device handover role. Restore the pairing to recover ownership.');
  }
  const controller = topology.role === 'controller';
  const receiver = topology.role === 'receiver';
  const controllerDelegated = controller && remoteOwner;
  const receiverStandingBy = receiver && hubActive !== true;
  const active = controllerDelegated || receiverStandingBy ? 'remote' : 'local';
  const wanted = receiver ? active : choice ?? active;
  const inProgress = wanted !== active;
  return {
    active, choice: wanted, inProgress, handedOverAt: controllerDelegated ? handedOverAt : 0,
    receiverActive: receiver && hubActive === true,
    startsAsBridge: controllerDelegated,
    // A pending transfer may have reached the peer before the acknowledgement.
    // A standby receiver takes its first revision on explicit activation.
    restoreOnBoot: !topology.durable || active === 'local' && !inProgress,
  };
}

// Use the latest ownership snapshot on each transition and just before a
// preference write. Pass undefined for a verified absent preference and null
// for an unavailable one. Legacy pairs work before first discovery. A missing
// catalog entry or unavailable preference never changes ownership or recovery.
export function selectHandoverPolicy(topology, {
  active = 'local', choice = active, switching = false,
  preference, installed = false, dataSyncEnabled = false,
} = {}) {
  const controller = topology.role === 'controller';
  const receiver = topology.role === 'receiver';
  const inProgress = switching || choice !== active;
  const needsRecovery = controller && (active === 'remote' || inProgress);
  const receiverOwnsWork = receiver && active === 'local';
  const requested = preference === undefined ? topology.source === 'legacy' : preference === true && installed;
  return {
    canStart: controller && requested && dataSyncEnabled && !needsRecovery,
    keepRecovery: needsRecovery,
    canTakeBack: controller && active === 'remote' && !inProgress,
    canTurnOff: !needsRecovery && !receiverOwnsWork && !inProgress,
  };
}
