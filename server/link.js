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

let config;
let isBusy = () => false;
let choice = 'local'; // local: the laptop does the work | remote: handed over to the Pi
let lastTick = Date.now();
let active = 'local'; // where the page's requests go right now: local | remote
let online = false;
let misses = 0;
let switching = false;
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
const durable = () => config?.hubHandover === true;
export const hubStandby = () => durable() && !enabled() && !hubActive;
export const handoverInProgress = () => durable() && choice !== active;
export const maySyncPeriodically = () => !durable() || (enabled() ? choice === 'local' && active === 'local' : hubActive);
export function assignHub(active) {
  if (!durable() || enabled()) throw Error('This device is not configured as the app-ai hub.');
  if (!active && isBusy()) throw Error('Waiting for active hub work to finish.');
  const file = CHOICE_FILE();
  fs.writeFileSync(file + '.tmp', JSON.stringify({ hubActive: active }), { flush: true });
  fs.renameSync(file + '.tmp', file);
  hubActive = active;
  if (!active) events.emit('link-switched', {});
}
const streams = new Set(); // passed-on requests still open (the live updates)

export const enabled = () => Boolean(config?.remote);
export const isRemote = () => active === 'remote';

// Where the choice is kept on this computer.
const CHOICE_FILE = () => path.join(DATA_DIR, 'link.json');
function remember() {
  const file = CHOICE_FILE();
  fs.writeFileSync(file + '.tmp', JSON.stringify({ choice, handedOverAt }) + '\n', { flush: true });
  fs.renameSync(file + '.tmp', file);
}
function recall(strict = durable()) {
  try { return JSON.parse(fs.readFileSync(CHOICE_FILE(), 'utf8')); } catch (err) {
    if (strict && err.code !== 'ENOENT') throw err;
    return {};
  }
}
export const startsAsBridge = (cfg) => Boolean(cfg.hubHandover && cfg.remote && recall(true).handedOverAt);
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
export const mayRunBackground = () => !finalizing && !gate.isLocked() && (enabled() ? choice === 'local' && !isRemote() : Date.now() - leaseAt > LEASE_MS);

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
  return {
    enabled: enabled(), choice, active, online, switching, note, step, handedOverAt, checkedAt, finalizing,
    remote: config.remote, remoteName: config.remoteName, localName: config.localName,
  };
}

function setNote(text) { if (note !== text) { note = text; if (text) log(`link: ${text}`); } }

async function remoteCall(method, route, { timeout = 5000 } = {}) {
  const res = await fetch(config.remote + route, {
    method,
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : '{}',
    signal: AbortSignal.timeout(timeout),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${config.remoteName} answered ${res.status}`);
  return data;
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
  const { entries } = await remoteCall('GET', '/api/companion-apps/configuration');
  if (!Array.isArray(entries)) throw new Error('The active app did not return its companion apps.');
  return entries;
}

async function ping() {
  const probe = async () => {
    try { return Boolean((await remoteCall('GET', '/api/health', { timeout: 4000 })).ok); }
    catch { return false; }
  };
  let ok = await probe();
  if (!ok && durable() && online) {
    await new Promise(resolve => setTimeout(resolve, 750));
    ok = await probe();
  }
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
  if (durable()) {
    if (!datasync.dataSyncStatus().enabled) throw Error('Configure the shared app-ai data repository first.');
    const peer = await remoteCall('GET', '/api/sync/hub');
    if (peer.protocol !== 1) throw Error('The peer is not a prepared app-ai hub.');
    if (peer.active) {
      handedOverAt = Date.now();
      remember();
      cutOver('remote');
      return;
    }
    if (peer.shareGoogle) await shareExistingConnection();
  }
  // The laptop's threads go to GitHub and the Pi takes them in, before anything moves.
  step = 'Saving to GitHub';
  await datasync.saveNow('handover');
  const unsaved = await datasync.notOnGithub();
  if (unsaved) throw new Error(`could not save to GitHub first (${unsaved})`);
  step = `${config.remoteName} takes everything in`;
  if (!durable()) await remoteCall('POST', '/api/sync/pull', { timeout: 120_000 });
  // The Pi does the background work from now on.
  if (durable()) await remoteCall('POST', '/api/sync/hub/activate?revision=' + await datasync.handoverRevision(), { timeout: 120_000 });
  else await remoteCall('POST', '/api/sync/lease?release=1', { timeout: 10_000 }).catch(() => {});
  step = '';
  handedOverAt = Date.now();
  cutOver('remote');
  remember();
}

async function toLocal() {
  if (durable()) {
    if (!datasync.dataSyncStatus().enabled) throw Error('Configure the shared app-ai data repository first.');
    step = 'Waiting for the hub to save';
    const saved = await remoteCall('POST', '/api/sync/hub/pause' + (canShareConnection() ? '?shareGoogle=1' : ''), { timeout: 120_000 });
    await datasync.receiveHandover(saved.revision);
    handedOverAt = 0;
    remember();
    cutOver('local');
    step = '';
    return;
  }
  step = `${config.remoteName} saves to GitHub`;
  if (online) await remoteCall('POST', '/api/sync/push', { timeout: 120_000 }).catch((err) => log(`link: ${config.remoteName} could not save first: ${err.message}`));
  step = 'Taking everything in';
  await datasync.pullNow().catch((err) => log(`link: working from what is on this computer (${err.message})`));
  step = '';
  handedOverAt = 0;
  cutOver('local');
  remember();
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
    if (durable()) { setNote('Waiting for the hub to reconnect.'); return; }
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
  if (ticking) return;
  ticking = true;
  try {
    // Awake again after sleeping, the laptop stays handed over: only his click takes back.
    lastTick = Date.now();
    await ping();
    await settle();
    // Doing the work here: the Pi leaves the background work to the laptop.
    if (!durable() && online && active === 'local' && choice === 'local') remoteCall('POST', '/api/sync/lease', { timeout: 10_000 }).catch(() => {});
  } finally { ticking = false; lastTick = Date.now(); }
}

// Returns at once; the status says how the change goes.
// Asks the other computer to save what it has to GitHub now. False when it is not there.
export async function remoteSave() {
  if (!enabled() || !online) return false;
  try { await remoteCall('POST', '/api/sync/push', { timeout: 120_000 }); return true; } catch { return false; }
}

export function choose(next) {
  if (durable() && (switching || choice !== active)) return Promise.resolve(status());
  setChoice(next === 'remote' ? 'remote' : 'local');
  note = '';
  if ((choice === 'remote') !== (active === 'remote')) step = choice === 'remote' ? 'Starting the handover' : 'Taking everything back';
  else step = '';
  tick();
  return Promise.resolve(status());
}

export async function initLink(cfg, { busy }) {
  config = cfg;
  isBusy = busy;
  if (durable()) gate.alsoWhen(() => hubStandby() || (enabled() && (choice !== 'local' || active !== 'local')) ? 'handover' : '');
  // A handover he asked for locks this computer until it has gone through: what is sent
  // meanwhile waits, and the Pi starts it once it has taken over (Florian, 23-11-2026).
  gate.alsoWhen(() => (enabled() && choice === 'remote' && active === 'local' ? 'handover' : ''));
  if (!enabled()) {
    if (durable()) { hubActive = recall().hubActive === true; return; }
    const grace = Number(cfg.startGraceMs ?? (cfg.fake ? 0 : 45_000));
    if (grace > 0) leaseAt = Date.now() - LEASE_MS + grace;
    return;
  }
  // Handed over before the app stopped: still handed over. The laptop did nothing since,
  // so the page goes straight to the Pi.
  const kept = recall();
  if (durable() && kept.handedOverAt) { handedOverAt = kept.handedOverAt; active = 'remote'; }
  if (kept.choice === 'remote') {
    choice = 'remote';
    if (kept.handedOverAt) { handedOverAt = kept.handedOverAt; active = 'remote'; }
    log(`link: ${kept.handedOverAt ? 'still handed over to' : 'handing over to'} ${config.remoteName}, as before the restart`);
  } else log(`link: ${config.localName} does the work; ${config.remoteName} is ${config.remote}`);
  // Starting up: whatever the Pi has that is not on GitHub yet comes over first.
  if (!durable()) ping().then(async (up) => {
    if (!up) return;
    await remoteCall('POST', '/api/sync/push', { timeout: 120_000 }).catch(() => {});
    await datasync.pullNow().catch(() => {});
  });
  // What the laptop saves, the Pi takes in straight away, so the phone is not behind.
  if (!durable()) datasync.onPushed(() => { if (online && active === 'local') remoteCall('POST', '/api/sync/pull', { timeout: 120_000 }).catch(() => {}); });
  if (durable()) {
    tick();
    setInterval(() => { if (!online) tick(); }, 3000).unref?.();
  }
  const timer = setInterval(tick, Math.max(1, Number(config.remoteCheckSeconds) || 15) * 1000);
  timer.unref?.();
  // A handover waiting for Claude goes ahead as soon as Claude has finished.
  setInterval(() => { if (choice === 'remote' && active === 'local' && !switching) settle(); }, 2000).unref?.();
}

function upstream(req) {
  const target = new URL(config.remote + (req.originalUrl || req.url));
  const headers = { ...req.headers, host: target.host };
  headers['x-app-ai-bridge'] = '1';
  delete headers.origin; // the Pi knows this page only as itself
  delete headers.referer;
  const lib = target.protocol === 'https:' ? https : http;
  return { target, headers, lib };
}

// Passes a request of the page on, body and answer streamed as they are.
export function passOn(req, res) {
  const { target, headers, lib } = upstream(req);
  delete headers.connection;
  const page = durable() && req.method === 'GET' && /(?:^|,|\s)text\/html\b/.test(headers.accept || '');
  const liveFeed = target.pathname.endsWith('/api/events');
  const out = lib.request(target, { method: req.method, headers }, (back) => {
    clearTimeout(deadline);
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
    if (page) res.status(502).set('Cache-Control', 'no-store').type('html').send(bridgePage);
    else res.status(502).json({ error: `${config.remoteName} did not answer (${err.code || err.message}). Checking whether it is still there…` });
    tick();
  });
  res.on('close', () => { if (!res.writableEnded) out.destroy(); streams.delete(out); });
  req.pipe(out);
}

// Talk uses the same browser address as the rest of the app, including in an SSH
// tunnel. The caller has already checked the browser's Host and Origin.
export function passUpgrade(req, socket, head) {
  const { target, headers, lib } = upstream(req);
  if (headers.upgrade?.toLowerCase() !== 'websocket') return socket.destroy();
  if (req.url.split('?')[0] === '/walk/ws') headers.origin = target.origin;
  const out = lib.request(target, { method: req.method, headers });
  streams.add(socket);
  socket.on('error', () => socket.destroy());
  socket.once('close', () => { streams.delete(socket); out.destroy(); });
  out.once('error', () => socket.destroy());
  out.once('response', (back) => { back.resume(); socket.destroy(); });
  out.once('upgrade', (res, peer, pending) => {
    peer.on('error', () => socket.destroy());
    peer.once('close', () => socket.destroy());
    socket.once('close', () => peer.destroy());
    if (socket.destroyed) return peer.destroy();
    const lines = [`HTTP/1.1 ${res.statusCode} ${res.statusMessage}`];
    for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (pending.length) socket.write(pending);
    if (head.length) peer.write(head);
    socket.pipe(peer).pipe(socket);
  });
  out.end();
}
