import { advertisedEndpoint, standaloneHandoffEndpoint } from './handoff-wire.js';

const isRemote = address => address.startsWith('https:');

export function localEndpoints(local, loopback, devices, standalone) {
  if (!devices) {
    const address = standaloneHandoffEndpoint(standalone()) || advertisedEndpoint(local.address) || loopback;
    return [{ name: local.name, address, owner: true }];
  }
  const { activeHere, local: deviceHere, owner, members } = devices;
  if (!activeHere || !deviceHere || deviceHere.id !== owner?.id) return [];
  return members.flatMap(device => {
    const address = advertisedEndpoint(device.url);
    return address ? [{ name: device.name, address, owner: device.id === owner?.id }] : [];
  }).sort((a, b) => Number(b.owner) - Number(a.owner));
}

export function receivedRoutes(value, { allowLoopback, ownAddresses }) {
  if (!Number.isSafeInteger(value?.version) || value.version < 1 ||
      !Array.isArray(value.endpoints) || value.endpoints.length > 32) return null;
  const endpoints = new Set();
  for (const raw of value.endpoints) {
    const address = advertisedEndpoint(raw);
    if (!address) return null;
    if ((allowLoopback || isRemote(address)) && !ownAddresses.has(address)) endpoints.add(address);
  }
  return { version: value.version, endpoints: [...endpoints] };
}

export const peerEndpoints = peer => peer.routes?.endpoints ?? [peer.address];
export function peerProfile(peer) {
  const endpoints = peerEndpoints(peer);
  return { id: peer.id, name: peer.name, address: endpoints[0] || '', endpoints };
}
