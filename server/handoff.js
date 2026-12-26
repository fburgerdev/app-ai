// Pairing and transport for the shared Handoff plugin. The receiving route only
// accepts handoff protocol requests, and pairing credentials stay local.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { parseMail } from './mail.js';
import { containsSecret, hasPlaceholder, redact } from './secrets.js';
import * as store from './store.js';
import { replaceFile } from './util.js';

export const HANDOFF_PLUGIN = 'handoff';
export const PEER_ROUTE = '/api/handoff/peer';
export const WIRE_LIMIT = 36 * 1024 * 1024;
const FILE_LIMIT = 24 * 1024 * 1024;
const PROTOCOL = 1;
const INVITE_LIFE = 15 * 60_000;
const INSTANCE_ID = /^[a-f0-9]{32}$/;
const TOKEN = /^[a-f0-9]{64}$/;
const THREAD_ID = /^[a-z0-9]{6,40}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const BRANCH = /^\w[\w-]*(?:\/[\w-]+)*$/;

const random = (bytes) => crypto.randomBytes(bytes).toString('hex');
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const text = (value) => typeof value === 'string'
  ? redact(value).replace(/\{\{\s*secret:[A-Za-z0-9_]+\s*\}\}/g, '[secret omitted]') : '';
const line = (value, max = 120) => text(value).replace(/\s+/g, ' ').trim().slice(0, max);
const sameToken = (a, b) => TOKEN.test(a || '') && TOKEN.test(b || '') &&
  crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function endpoint(value) {
  let url;
  try { url = new URL(value); } catch { fail('Enter a loopback or Tailscale HTTPS address.'); }
  const loopback = url.hostname === '127.0.0.1' && url.protocol === 'http:' && Boolean(url.port);
  const tailnet = url.protocol === 'https:' && url.hostname.endsWith('.ts.net');
  if ((!loopback && !tailnet) || url.username || url.password || url.search || url.hash ||
    (url.pathname !== '/' && url.pathname !== PEER_ROUTE)) fail('Enter a loopback or Tailscale HTTPS address.');
  return url.origin + PEER_ROUTE;
}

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

function snapshot(thread, { withFiles, note }) {
  let bytes = 0;
  const copy = (name, filename, nested) => {
    if (!filename || !validName(name, nested) || !fs.lstatSync(filename).isFile()) {
      fail('A file could not be copied. Check the files or send without them.');
    }
    bytes += fs.statSync(filename).size;
    if (bytes > FILE_LIMIT) fail('The handoff files exceed 24 MB. Send without files or reduce their size.', 413);
    const data = fs.readFileSync(filename);
    const asText = data.toString('utf8');
    if (containsSecret(asText) || hasPlaceholder(asText)) {
      fail('A file contains a saved secret. Send without files or remove the secret first.');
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
  if (text(input.notes).trim()) messages.push({ role: 'user', auto: true, handoffContext: true, ts: Date.now(), text: 'Notes from the sending thread:\n\n' + text(input.notes) });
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

export function createHandoff({ port, name, knownProject, closeThread, checkThread, file = path.join(DATA_DIR, 'handoff.json') }) {
  let saved;
  const pending = new Set();
  const matches = (id) => saved.peers.find(peer => peer.id === id);
  const localAddress = endpoint('http://127.0.0.1:' + port);
  function write(next) {
    const temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
    replaceFile(temp, file);
    saved = next;
  }
  function load() {
    if (saved) return;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      write({ local: { id: random(16), name: line(name || os.hostname(), 60), address: localAddress }, peers: [] });
    }
  }
  const profile = () => ({ local: saved.local, peers: saved.peers.map(({ id, name, address }) => ({ id, name, address })) });
  function permits(authorization) {
    load();
    const token = authorization.replace(/^Bearer /, '');
    return saved.peers.some(peer => sameToken(token, peer.token)) ||
      (saved.invite?.expires > Date.now() && sameToken(token, saved.invite.token));
  }
  function savePeer(peer, token) {
    write({ ...saved, peers: [...saved.peers.filter(value => value.id !== peer.id), { ...peer, token }] });
  }
  function addressFor(peer, override) {
    const address = override ? endpoint(override) : peer.address;
    if (address === localAddress || address === saved.local.address) fail('Choose another app-ai instance.');
    return address;
  }
  async function request(peer, action, fields = {}, timeout = 8000) {
    const body = JSON.stringify({ ...fields, action, from: saved.local.id, to: peer.id });
    if (Buffer.byteLength(body) > WIRE_LIMIT) fail('This handoff is too large to send at once.', 413);
    let response;
    try {
      response = await fetch(peer.address, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + peer.token }, body,
      });
    } catch { fail('Could not reach ' + peer.name + '. Check its address and try again.', 502); }
    const result = await response.json().catch(() => null);
    if (!response.ok) fail(result?.error || 'Handoff is unavailable at ' + peer.name + '.', response.status);
    if (result?.instance !== peer.id || result?.protocol !== PROTOCOL) fail('The address did not answer as ' + peer.name + '.', 502);
    return result;
  }

  async function control(input = {}) {
    load();
    if (input.action === 'profile') return profile();
    if (input.action === 'configure') {
      write({ ...saved, local: identity({ ...input, id: saved.local.id }), invite: null });
      return profile();
    }
    if (input.action === 'invite') {
      const invite = { token: random(32), expires: Date.now() + INVITE_LIFE };
      write({ ...saved, invite });
      return { code: Buffer.from(JSON.stringify({ protocol: PROTOCOL, ...saved.local, ...invite })).toString('base64url') };
    }
    if (input.action === 'pair') {
      let invitation;
      try { invitation = JSON.parse(Buffer.from(String(input.code || '').slice(0, 2500), 'base64url').toString()); }
      catch { fail('Paste a valid Handoff pairing code.'); }
      if (invitation?.protocol !== PROTOCOL || !TOKEN.test(invitation.token) || !(invitation.expires > Date.now())) {
        fail('Create a fresh pairing code on the other instance.');
      }
      const peer = identity(invitation);
      if (peer.id === saved.local.id) fail('Choose another app-ai instance.');
      peer.address = addressFor(peer);
      if (peer.address.startsWith('https:') && saved.local.address.startsWith('http:')) {
        fail('Set this instance’s Tailscale HTTPS address before pairing across devices.');
      }
      await request({ ...peer, token: invitation.token }, 'pair', { peer: saved.local });
      savePeer(peer, invitation.token);
      return profile();
    }
    if (input.action === 'remove') {
      write({ ...saved, peers: saved.peers.filter(peer => peer.id !== input.peer) });
      return profile();
    }
    if (input.action === 'peers') return { peers: await Promise.all(saved.peers.map(async peer => {
      const online = await request(peer, 'ping', {}, 2400).then(() => true, () => false);
      return { id: peer.id, name: peer.name, address: peer.address, online };
    })) };
    if (input.action !== 'send') fail('Unknown handoff action.');
    const peer = matches(input.peer);
    if (!peer) fail('Pair this instance first.');
    const thread = store.getThread(input.thread);
    if (!thread) fail('Thread not found.', 404);
    if (thread.handedTo?.peerId === peer.id && thread.state === 'done') return { thread };
    if (thread.state !== 'ready' || thread.stackOf || thread.stack || !['chat', 'mail-reply'].includes(thread.kind) ||
      thread.deferred || thread.queued?.length || thread.pending?.length || thread.unsent?.length) fail('Handoff needs an idle conversation with no queued replies or unsent answers.', 409);
    if (pending.has(thread.id)) fail('This thread is already being handed off.', 409);
    pending.add(thread.id);
    try {
      const options = { withFiles: input.withFiles !== false, note: text(input.note).trim().slice(0, 4000) };
      await checkThread(thread);
      if (store.getThread(thread.id)?.state !== 'ready') fail('The thread changed. Try again once it is idle.', 409);
      const revision = thread.changedAt;
      const copy = snapshot(thread, options);
      const content = JSON.stringify(copy);
      const delivery = hash(JSON.stringify([thread.id, content]));
      const receipt = await request(peer, 'receive', { source: thread.id, delivery, copy }, 30_000);
      if (!THREAD_ID.test(receipt.threadId || '')) fail('The recipient did not confirm the saved thread.', 502);
      const current = store.getThread(thread.id);
      if (!current || current.state !== 'ready' || current.changedAt !== revision ||
        JSON.stringify(snapshot(current, options)) !== content) {
        fail('The copy arrived, but this thread changed during delivery and is still open.', 409);
      }
      return { thread: closeThread(current, { peerId: peer.id, name: peer.name, threadId: receipt.threadId, delivery, at: Date.now() }) };
    } finally { pending.delete(thread.id); }
  }

  function receive(input = {}, authorization = '') {
    load();
    const token = authorization.replace(/^Bearer /, '');
    if (input.to !== saved.local.id || !INSTANCE_ID.test(input.from || '') || input.from === input.to) fail('Handoff is not paired.', 403);
    const peer = matches(input.from);
    if (input.action === 'pair') {
      const next = identity(input.peer);
      if (next.id !== input.from) fail('Handoff is not paired.', 403);
      next.address = addressFor(next);
      // The response to a pairing can also be lost. Retry with the accepted
      // credential without letting it register another address or identity.
      if (!sameToken(token, peer?.token) || next.address !== peer.address) {
        if (!(saved.invite?.expires > Date.now()) || !sameToken(token, saved.invite.token)) fail('The pairing code is invalid or expired.', 403);
        write({ ...saved, invite: null, peers: [...saved.peers.filter(entry => entry.id !== next.id), { ...next, token }] });
      }
    } else if (!sameToken(token, peer?.token)) {
      fail('Handoff is not paired.', 403);
    }
    const result = { instance: saved.local.id, protocol: PROTOCOL };
    if (input.action === 'pair' || input.action === 'ping') return result;
    if (input.action !== 'receive' || !THREAD_ID.test(input.source || '') || !TOKEN.test(input.delivery || '')) fail('Invalid handoff.');
    const previous = store.listThreads().find(thread => thread.handoff?.sourceInstance === input.from && thread.handoff.delivery === input.delivery);
    if (previous) return { ...result, threadId: previous.id };
    const copy = validatedSnapshot(input.copy);
    const handoff = {
      sourceInstance: peer.id, sourceName: peer.name, sourceThread: input.source,
      sourceAddress: new URL(peer.address).origin,
      delivery: input.delivery, count: copy.messages.length, artifacts: copy.artifacts.map(item => item.name),
    };
    const imported = store.importHandoff({ ...copy, project: knownProject(copy.project) ? copy.project : '', handoff });
    return { ...result, threadId: imported.id };
  }
  return { control, receive, permits };
}
