// Pairing and transport for the shared Handoff plugin.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { parseMail } from './mail.js';
import { containsSecret, hasPlaceholder, redact } from './secrets.js';
import * as store from './store.js';
import { handoffState } from './handoff-state.js';
import { localEndpoints, peerEndpoints, peerProfile, receivedRoutes } from './handoff-routes.js';
import { endpoint, fail, permitsToken, PROTOCOL, sameToken, signedAuthorization,
  signRequest, signResponse, TOKEN, verifiedNonce, verifiedResponse } from './handoff-wire.js';
export { PEER_ROUTE, peerAuthorization } from './handoff-wire.js';

export const HANDOFF_PLUGIN = 'handoff';
export const WIRE_LIMIT = 36 * 1024 * 1024;
const FILE_LIMIT = 24 * 1024 * 1024;
const INVITE_LIFE = 15 * 60_000;
const INSTANCE_ID = /^[a-f0-9]{32}$/;
const THREAD_ID = /^[a-z0-9]{6,40}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const BRANCH = /^\w[\w-]*(?:\/[\w-]+)*$/;

const random = (bytes) => crypto.randomBytes(bytes).toString('hex');
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const text = (value) => typeof value === 'string'
  ? redact(value).replace(/\{\{\s*secret:[A-Za-z0-9_]+\s*\}\}/g, '[secret omitted]') : '';
const line = (value, max = 120) => text(value).replace(/\s+/g, ' ').trim().slice(0, max);
function identity(value) {
  const name = line(value?.name, 60);
  if (!INSTANCE_ID.test(value?.id || '') || !name) fail('Invalid handoff instance.');
  return { id: value.id, name, address: endpoint(value.address) };
}

function validName(name, nested = false) {
  return typeof name === 'string' && name.length <= 180 && (nested || !name.includes('/')) &&
    name.split('/').every(part => part && !/^[.]|[ .]$|[\\<>:"|?*\u0000-\u001f]/.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) &&
      !['__proto__', 'constructor', 'prototype'].includes(part.toLowerCase()));
}

function checkedFiles(items, nested, budget) {
  if (!Array.isArray(items) || items.length > 200) fail('Too many files in this handoff.');
  const names = new Set();
  const versionNames = new Set();
  return items.map(item => {
    const { name, data } = item || {};
    if (!validName(name, nested) || typeof data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4) {
      fail('Invalid file in handoff.');
    }
    const key = name.toLowerCase();
    const versionKey = key.replaceAll('/', '__');
    if (names.has(key) || versionNames.has(versionKey)) fail('Files in this handoff have conflicting names.');
    names.add(key);
    versionNames.add(versionKey);
    const bytes = Buffer.from(data, 'base64');
    budget.bytes += bytes.length;
    if (budget.bytes > FILE_LIMIT) fail('The handoff files exceed 24 MB. Send without files or reduce their size.', 413);
    return { name, bytes };
  });
}

function portableMessage(message, uploads, artifacts) {
  const ts = Number.isFinite(message?.ts) && Math.abs(message.ts) <= 8.64e15 ? message.ts : Date.now();
  const base = { ts, handoffContext: true };
  if (message?.role === 'assistant') {
    const parts = (Array.isArray(message.parts) ? message.parts : []).flatMap(part => {
      if (part?.type === 'text' && typeof part.text === 'string') return [{ type: 'text', text: text(part.text) }];
      if (part?.type === 'artifact' && artifacts.has(part.name)) return [{ type: 'artifact', name: part.name, v: 1 }];
      return [];
    });
    return parts.length ? { ...base, role: 'assistant', parts } : null;
  }
  if (message?.role !== 'user') return null;
  const files = (Array.isArray(message.files) ? message.files : []).flatMap(file =>
    uploads.has(file?.name) ? [{ name: file.name, size: uploads.get(file.name) }] : []);
  const body = text(message.text);
  return body || files.length ? { ...base, role: 'user', text: body, ...(message.auto ? { auto: true } : {}), ...(files.length ? { files } : {}) } : null;
}

function snapshot(thread, { withFiles, note, reply }) {
  let bytes = 0;
  const copy = (name, filename, nested) => {
    if (!filename || !validName(name, nested) || !fs.lstatSync(filename).isFile()) {
      fail('A file could not be copied. Check the attachments.');
    }
    bytes += fs.statSync(filename).size;
    if (bytes > FILE_LIMIT) fail('The handoff files exceed 24 MB. Reduce their total size.', 413);
    const data = fs.readFileSync(filename);
    const asText = data.toString('utf8');
    if (containsSecret(asText) || hasPlaceholder(asText)) {
      fail('A file contains a saved secret. Remove the secret before handing off.');
    }
    // Keep a mail draft readable as a file, without giving it send controls or
    // carrying Gmail identifiers as active state into a different account.
    const portable = nested && name.toLowerCase().endsWith('.md') && parseMail(asText)
      ? Buffer.from('# Copied mail draft\n\n' + asText) : data;
    return { name, data: portable.toString('base64'), size: portable.length };
  };
  const messages = store.readMessages(thread.id);
  const uploads = withFiles ? [...new Set(messages.flatMap(message => (message.files || []).map(file => file.name)))]
    .map(name => copy(name, store.uploadPath(thread.id, name), false)) : [];
  for (const file of reply?.files || []) uploads.push(copy(file.name, file.source, false));
  // Use a stable timestamp when calculating the delivery ID, then set the send time on the wire.
  if (reply) messages.push({ role: 'user', ts: thread.changedAt ?? thread.updatedAt ?? 0, text: reply.text, files: reply.files });
  const artifacts = withFiles ? store.listArtifacts(thread.id)
    .map(({ name }) => copy(name, store.artifactPath(thread.id, name), true)) : [];
  const uploadMap = new Map(uploads.map(file => [file.name, file.size]));
  const artifactNames = new Set(artifacts.map(file => file.name));
  return {
    title: line(thread.title),
    project: line(thread.project),
    repo: thread.repo || '',
    repoBranch: thread.repoBranch || '',
    messages: messages.map(message => portableMessage(message, uploadMap, artifactNames)).filter(Boolean),
    uploads,
    artifacts,
    notes: text(thread.notes?.text).trim(),
    note,
    ...(reply ? { composerReply: true } : {}),
  };
}

function validatedSnapshot(input) {
  if (!input || !Array.isArray(input.messages) || input.messages.length > 10_000) fail('Invalid handoff conversation.');
  const budget = { bytes: 0 };
  const uploads = checkedFiles(input.uploads, false, budget);
  const artifacts = checkedFiles(input.artifacts, true, budget);
  const uploadMap = new Map(uploads.map(file => [file.name, file.bytes.length]));
  const artifactNames = new Set(artifacts.map(file => file.name));
  const messages = input.messages.map(message => portableMessage(message, uploadMap, artifactNames)).filter(Boolean);
  if (text(input.notes).trim()) {
    const position = input.composerReply === true && messages.at(-1)?.role === 'user' ? messages.length - 1 : messages.length;
    messages.splice(position, 0, { role: 'user', auto: true, handoffContext: true, ts: Date.now(), text: 'Notes from the sending thread:\n\n' + text(input.notes) });
  }
  if (text(input.note).trim()) messages.push({ role: 'user', auto: true, handoffContext: true, handoffNote: true, ts: Date.now(), text: text(input.note).slice(0, 4000) });
  const repo = REPO.test(input.repo || '') && !input.repo.split('/').some(part => part === '.' || part === '..') ? input.repo : '';
  return {
    title: line(input.title) || 'Handed-off thread',
    project: line(input.project),
    repo,
    repoBranch: repo && BRANCH.test(input.repoBranch || '') ? input.repoBranch : '',
    uploads, artifacts,
    messages: messages.map(message => ({ ...message, id: store.newId() })),
  };
}

export function createHandoff({ port, name, knownProject, closeThread, checkThread, prepareReply = () => null, file = path.join(DATA_DIR, 'handoff.json'),
  membership, devices = () => null, owns = () => true, mayRefresh = owns, verifiedEndpoint = () => '',
  transport = fetch }) {
  const state = handoffState(file, membership);
  const pending = new Set();
  const loopback = endpoint('http://127.0.0.1:' + port);
  const localAliases = [loopback, endpoint('http://localhost:' + port), endpoint('http://[::1]:' + port)];
  const matches = (saved, id) => saved.peers.find(peer => peer.id === id);
  const endpoints = (saved, view = devices()) => localEndpoints(saved.local, loopback, view, verifiedEndpoint);
  function write(next) {
    if (!owns()) fail('The inbox has moved. Try again on its owner.', 503);
    state.save(next);
  }
  function load() {
    if (!owns()) fail('The inbox is waiting for its owner.', 503);
    const view = devices();
    const saved = state.load({ epoch: view?.epoch }) ?? {
      local: { id: random(16), name: line(name || os.hostname(), 60) }, peers: [],
    };
    const current = {
      name: saved.local.name, endpoints: endpoints(saved, view).map(entry => entry.address), epoch: view?.epoch ?? null,
    };
    const { version = 0, ...previous } = saved.advertisement ?? {};
    if (JSON.stringify(previous) !== JSON.stringify(current)) {
      saved.advertisement = { ...current, version: version + 1 };
      write(saved);
    }
    return saved;
  }
  const profile = saved => ({
    automaticAddress: true,
    local: { id: saved.local.id, name: saved.local.name, address: saved.advertisement.endpoints[0] || '',
      endpoints: endpoints(saved) },
    peers: saved.peers.map(peerProfile),
  });
  function permits(authorization) {
    const saved = load();
    return saved.peers.some(peer => permitsToken(peer.token, authorization)) ||
      (saved.invite?.expires > Date.now() && permitsToken(saved.invite.token, authorization));
  }
  function savePeer(saved, peer, invite = saved.invite) {
    if (JSON.stringify(peer) === JSON.stringify(matches(saved, peer.id)) && invite === saved.invite) return;
    write({ ...saved, invite, peers: matches(saved, peer.id) ?
      saved.peers.map(value => value.id === peer.id ? peer : value) : [...saved.peers, peer] });
  }
  function ownAddresses(saved) {
    return new Set([...localAliases, ...saved.advertisement.endpoints]);
  }
  function peerAddress(saved, address) {
    if (ownAddresses(saved).has(address)) fail('Choose another app-ai instance.');
    return address;
  }
  function applyRoutes(saved, peer, advertisement) {
    const routes = receivedRoutes(advertisement, {
      allowLoopback: peer.address.startsWith('http:'), ownAddresses: ownAddresses(saved),
    });
    const next = { ...peer, signed: true };
    if (routes && routes.version > (peer.routes?.version ?? 0)) {
      next.routes = routes;
      next.name = line(advertisement.name, 60) || peer.name;
    }
    return next;
  }
  async function request(saved, peer, address, action, fields = {}, { signed = true, timeout = 8000 } = {}) {
    peerAddress(saved, address);
    const input = { ...fields, action, from: saved.local.id, to: peer.id };
    const body = JSON.stringify(input);
    if (Buffer.byteLength(body) > WIRE_LIMIT) fail('This handoff is too large to send at once.', 413);
    const { nonce, authorization } = signed ? signRequest(peer.token, input) : { authorization: 'Bearer ' + peer.token };
    let response, result;
    try {
      response = await transport(address, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
        headers: { 'Content-Type': 'application/json', Authorization: authorization }, body,
      });
      result = await response.json();
    } catch { fail('Could not reach ' + peer.name + '. Check its address and try again.', 502); }
    if (!response.ok || response.redirected || result?.instance !== peer.id || result?.protocol !== PROTOCOL ||
        (signed && !verifiedResponse(peer.token, nonce, result))) fail('Could not verify Handoff at ' + peer.name + '.', 502);
    return result;
  }

  function authenticatedPeer(peer, result, ack = 0) {
    const saved = load();
    const current = matches(saved, peer.id);
    if (!sameToken(current?.token, peer.token)) fail('This pairing changed. Try again.', 409);
    const next = applyRoutes(saved, current, result.routes);
    if (ack > (next.advertisedVersion ?? 0) && Number.isSafeInteger(result.acceptedVersion) &&
        result.acceptedVersion >= ack) next.advertisedVersion = ack;
    savePeer(saved, next);
    return next;
  }

  async function probe(saved, peer, address, action = 'ping') {
    const routes = saved.advertisement;
    let result;
    try { result = await request(saved, peer, address, action, { routes }, { timeout: 2400 }); }
    catch (error) {
      // Old installations use the one URL from their pairing. A learned URL,
      // or a pairing which has authenticated once, never receives the bearer.
      if (peer.signed || address !== peer.address || action !== 'ping') throw error;
      const current = load();
      const paired = matches(current, peer.id);
      if (paired?.signed || !sameToken(paired?.token, peer.token)) throw error;
      await request(current, paired, address, 'ping', {}, { signed: false, timeout: 2400 });
      return false;
    }
    if (action !== 'addresses' || mayRefresh()) authenticatedPeer(peer, result, routes.version);
    return true;
  }

  async function viaPeer(id, deliver) {
    const probed = new Map();
    let failure;
    for (let attempt = 0; attempt < 64; attempt++) {
      const saved = load();
      const peer = matches(saved, id);
      if (!peer) fail('Pair this instance first.');
      const address = peerEndpoints(peer).find(value => probed.get(value) !== 'failed' && !ownAddresses(saved).has(value));
      if (!address) break;
      try {
        if (!probed.has(address)) {
          probed.set(address, await probe(saved, peer, address) ? 'signed' : 'legacy');
          // A standby can report a better, direct route in its signed reply.
          continue;
        }
        const signed = probed.get(address) === 'signed';
        if (!signed && peer.signed) fail('This pairing changed. Try again.', 409);
        return deliver ? await deliver(saved, peer, address, signed) : address;
      } catch (error) {
        if (error.status !== 502) throw error;
        probed.set(address, 'failed');
        failure = error;
      }
    }
    throw failure ?? Object.assign(new Error('No verified route to this inbox is available.'), { status: 502 });
  }

  let refreshing;
  function refresh() {
    if (refreshing || !mayRefresh()) return refreshing;
    refreshing = (async () => {
      const saved = load();
      await Promise.all(saved.peers.filter(peer => peer.advertisedVersion !== saved.advertisement.version).map(async peer => {
        for (const address of peerEndpoints(peer)) {
          if (!mayRefresh()) return;
          const current = load();
          const paired = matches(current, peer.id);
          if (!sameToken(paired?.token, peer.token) || paired.advertisedVersion === current.advertisement.version) return;
          if (!peerEndpoints(paired).includes(address) || ownAddresses(current).has(address)) continue;
          try { await probe(current, paired, address, 'addresses'); return; }
          catch { /* Leave the version pending on disk for the next attempt. */ }
        }
      }));
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  async function control(input = {}) {
    const saved = load();
    if (input.action === 'profile') return profile(saved);
    if (input.action === 'configure') {
      const name = line(input.name, 60);
      if (!name) fail('Enter an inbox name.');
      write({ ...saved, local: { id: saved.local.id, name }, invite: null });
      return profile(load());
    }
    if (input.action === 'invite') {
      const address = saved.advertisement.endpoints[0];
      if (!address) fail('This inbox has no verified Handoff address yet.', 409);
      const invite = { token: random(32), expires: Date.now() + INVITE_LIFE };
      write({ ...saved, invite });
      return { code: Buffer.from(JSON.stringify({ protocol: PROTOCOL, authentication: 1,
        ...saved.local, address, ...invite })).toString('base64url') };
    }
    if (input.action === 'pair') {
      let invitation;
      try { invitation = JSON.parse(Buffer.from(String(input.code || '').slice(0, 2500), 'base64url').toString()); }
      catch { fail('Paste a valid Handoff pairing code.'); }
      if (invitation?.protocol !== PROTOCOL || !TOKEN.test(invitation.token) || !(invitation.expires > Date.now())) {
        fail('Create a fresh pairing code on the other instance.');
      }
      const peer = { ...identity(invitation), token: invitation.token };
      if (peer.id === saved.local.id) fail('Choose another app-ai instance.');
      peerAddress(saved, peer.address);
      const address = saved.advertisement.endpoints.find(value => value.startsWith('https:') === peer.address.startsWith('https:'));
      if (!address) {
        fail('Verify this device’s private Tailscale route in Settings → Connections before pairing across devices.');
      }
      const signed = invitation.authentication === 1;
      const existing = matches(saved, peer.id);
      if (!signed && existing?.signed) fail('Create a fresh pairing code on the other instance.');
      const routes = saved.advertisement;
      const result = await request(saved, peer, peer.address, 'pair', {
        peer: { ...saved.local, address }, ...(signed ? { routes } : {}),
      }, { signed });
      const current = load();
      const next = signed ? applyRoutes(current, { ...matches(current, peer.id), ...peer }, result.routes) : peer;
      if (signed && result.acceptedVersion === routes.version) next.advertisedVersion = routes.version;
      savePeer(current, next);
      return profile(load());
    }
    if (input.action === 'remove') {
      write({ ...saved, peers: saved.peers.filter(peer => peer.id !== input.peer) });
      return profile(load());
    }
    if (input.action === 'peers') return { peers: await Promise.all(saved.peers.map(async peer => {
      const address = await viaPeer(peer.id).catch(() => '');
      const current = matches(load(), peer.id);
      return current && { ...peerProfile(current), online: Boolean(address), ...(address ? { address } : {}) };
    })).then(peers => peers.filter(Boolean)) };
    if (input.action !== 'send') fail('Unknown handoff action.');
    const peer = matches(saved, input.peer);
    if (!peer) fail('Pair this instance first.');
    const thread = store.getThread(input.thread);
    if (!thread) fail('Thread not found.', 404);
    if (thread.handedTo?.peerId === peer.id && thread.state === 'done') return { thread };
    if (thread.stackOf || thread.stack) fail('Threads in a stack can’t be handed off.', 409);
    if (thread.state !== 'ready' || !['chat', 'mail-reply'].includes(thread.kind) ||
      thread.deferred || thread.queued?.length || thread.pending?.length || thread.unsent?.length) fail('Handoff needs an idle conversation with no queued replies or unsent answers.', 409);
    if (pending.has(thread.id)) fail('This thread is already being handed off.', 409);
    pending.add(thread.id);
    try {
      await checkThread(thread);
      if (store.getThread(thread.id)?.state !== 'ready') fail('The thread changed. Try again once it is idle.', 409);
      const reply = prepareReply(thread, input.reply);
      const options = { withFiles: input.withFiles !== false || Boolean(reply), note: text(input.note).trim().slice(0, 4000), reply };
      const revision = thread.changedAt;
      const copy = snapshot(thread, options);
      const content = JSON.stringify(copy);
      const delivery = hash(JSON.stringify([thread.id, content]));
      if (reply) copy.messages.at(-1).ts = Date.now();
      const receipt = await viaPeer(peer.id, async (current, recipient, address, signed) => {
        if (!sameToken(peer.token, recipient.token)) fail('This pairing changed. Try again.', 409);
        const result = await request(current, recipient, address, 'receive', { source: thread.id, delivery, copy }, { signed, timeout: 30_000 });
        if (!THREAD_ID.test(result.threadId || '')) fail('The recipient did not confirm the saved thread.', 502);
        return result;
      });
      const current = store.getThread(thread.id);
      if (!owns() || !current || current.state !== 'ready' || current.changedAt !== revision ||
        JSON.stringify(snapshot(current, options)) !== content) {
        fail('The copy arrived, but this thread changed during delivery and is still open.', 409);
      }
      return { thread: closeThread(current, { peerId: peer.id, name: peer.name, threadId: receipt.threadId, delivery, at: Date.now() }, reply) };
    } finally { pending.delete(thread.id); }
  }

  function receive(input = {}, authorization = '') {
    const saved = load();
    const token = authorization.replace(/^Bearer /, '');
    if (input.to !== saved.local.id || !INSTANCE_ID.test(input.from || '') || input.from === input.to) fail('Handoff is not paired.', 403);
    let peer = matches(saved, input.from);
    const signed = signedAuthorization(authorization);
    const verify = credential => signed ? verifiedNonce(credential, authorization, input) : sameToken(token, credential);
    let credential = peer?.token;
    let auth = verify(credential);
    let invite = saved.invite;
    if (input.action === 'pair') {
      const next = identity(input.peer);
      if (next.id !== input.from) fail('Handoff is not paired.', 403);
      peerAddress(saved, next.address);
      // The response to a pairing can also be lost. Retry with the accepted
      // credential. Signed retries update routes through their version number.
      if (!auth || (!signed && next.address !== peer.address)) {
        credential = invite?.token;
        auth = invite?.expires > Date.now() && verify(credential);
        if (!auth) fail('The pairing code is invalid or expired.', 403);
        peer = { ...peer, ...next, token: credential };
        invite = null;
      }
    }
    if (!auth || (peer.signed && !signed)) fail('Handoff is not paired.', 403);
    const result = { instance: saved.local.id, protocol: PROTOCOL };
    const reply = (fields = {}) => signed ? signResponse(credential, auth, { ...result, ...fields }) : { ...result, ...fields };
    if (['pair', 'ping', 'addresses'].includes(input.action)) {
      if (input.action === 'addresses' && !signed) fail('Handoff is not paired.', 403);
      if (signed) peer = applyRoutes(saved, peer, input.routes);
      savePeer(saved, peer, invite);
      return reply(signed ? { routes: saved.advertisement, acceptedVersion: peer.routes?.version ?? 0 } : {});
    }
    if (input.action !== 'receive' || !THREAD_ID.test(input.source || '') || !TOKEN.test(input.delivery || '')) fail('Invalid handoff.');
    const previous = store.listThreads().find(thread => thread.handoff?.sourceInstance === input.from && thread.handoff.delivery === input.delivery);
    if (previous) return reply({ threadId: previous.id });
    const copy = validatedSnapshot(input.copy);
    const handoff = {
      sourceInstance: peer.id, sourceName: peer.name, sourceThread: input.source,
      sourceAddress: new URL(peerEndpoints(peer)[0] || peer.address).origin,
      delivery: input.delivery, count: copy.messages.length, artifacts: copy.artifacts.map(item => item.name),
    };
    const imported = store.importHandoff({ ...copy, project: knownProject(copy.project) ? copy.project : '', handoff });
    return reply({ threadId: imported.id });
  }
  return { control, receive, permits, refresh, prepareTransfer: load, verifyTransfer: state.verifyTransfer };
}
