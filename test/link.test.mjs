// The laptop in front of the Pi: two copies of the app sharing one data repo. The laptop
// passes the page on to the Pi while it is there, works by itself when it is not, and
// the threads move over through the data repo when the side changes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Decrypter, generateX25519Identity } from 'age-encryption';
import { cleanup, freePort, patience } from './helpers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-link-'));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const vault = path.join(dir, 'brain.git');
const dataRepo = path.join(dir, 'data.git');
git(dir, 'init', '--bare', '-b', 'main', vault);
git(dir, 'init', '--bare', '-b', 'main', dataRepo);
const seed = path.join(dir, 'seed');
git(dir, 'clone', vault, seed);
fs.mkdirSync(path.join(seed, 'Claude'), { recursive: true });
fs.writeFileSync(path.join(seed, 'CLAUDE.md'), '# vault\n');
fs.writeFileSync(path.join(seed, 'Claude', 'Instructions.md'), '# Instructions\n');
git(seed, 'checkout', '-B', 'main'); git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'seed'); git(seed, 'push', 'origin', 'main');

const piPort = await freePort();
const lapPort = await freePort();
const pi = `http://127.0.0.1:${piPort}`;
const lap = `http://127.0.0.1:${lapPort}`;
const procs = {};
function start(name, port, extra = {}, args = []) {
  const data = path.join(dir, name);
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ port, brainRepo: vault, dataRepo, cards: { auto: false }, statusSaveSeconds: 5, ...extra }));
  const out = fs.openSync(path.join(dir, `${name}.log`), 'a');
  procs[name] = spawn(process.execPath, [...args, path.join(root, 'server', 'index.js')], { env: { ...process.env, APP_AI_FAKE: '1', APP_AI_FAKE_SPEED: '0.05', APP_AI_DATA: data }, stdio: ['ignore', out, out] });
}
const stop = (name) => new Promise((r) => { procs[name].once('exit', r); procs[name].kill(); });
test.after(() => { if (process.env.KEEP) for (const n of ['pi', 'laptop']) console.log(fs.readFileSync(path.join(dir, `${n}.log`), 'utf8')); return cleanup(dir, Object.values(procs)); });

const call = async (base, method, url, body) => {
  const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  try { return { status: res.status, data: JSON.parse(text) }; } catch { return { status: res.status, data: text }; }
};
async function until(fn, what, ms = 30000) {
  const end = Date.now() + ms * patience;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error(`timed out: ${what}`);
}
const up = (base) => until(async () => (await call(base, 'GET', '/api/health')).data.ok, `${base} up`);
const threads = async (base) => (await call(base, 'GET', '/api/state')).data.threads;
const thread = async (base, id) => (await call(base, 'GET', `/api/threads/${id}`)).data;
const answered = (base, id, n) => until(async () => { const t = await thread(base, id); return t.thread.state === 'ready' && t.messages.filter((m) => m.role === 'assistant').length >= n ? t : null; }, `answer ${n} in ${id}`);
const linkIs = (active) => until(async () => { const l = (await call(lap, 'GET', '/api/link')).data; return l.active === active && !l.switching ? l : null; }, `laptop on ${active}`);

let first; let second;

test('the laptop does the work; the Pi hears about what it saves', async () => {
  start('pi', piPort);
  await up(pi);
  start('laptop', lapPort, { remote: pi, remoteCheckSeconds: 1 });
  await up(lap);
  const l = await until(async () => { const x = (await call(lap, 'GET', '/api/link')).data; return x.online ? x : null; }, 'laptop sees the Pi');
  assert.equal(l.enabled, true);
  assert.equal(l.active, 'local');
  assert.equal((await call(pi, 'GET', '/api/link')).data.enabled, false, 'the Pi has no switch');
  first = (await call(lap, 'POST', '/api/threads', { text: 'Please draft a mail to the office' })).data.thread;
  await answered(lap, first.id, 1);
  assert.ok(fs.existsSync(path.join(dir, 'laptop', 'threads', first.id)));
  assert.ok(!(await threads(pi)).some((t) => t.id === first.id), 'not on the Pi yet');
  await call(lap, 'POST', '/api/sync/push', {}); // what its timer does every two minutes
  await until(async () => (await threads(pi)).some((t) => t.id === first.id), 'the Pi took it in without being asked by hand');
});

test('handing over: everything moves to the Pi and the page is passed on', async () => {
  const [draft] = (await thread(lap, first.id)).artifacts;
  const artifact = path.join('threads', first.id, 'artifacts', draft.name);
  await call(lap, 'POST', `/api/threads/${first.id}/messages`, { text: 'Last thing before the laptop sleeps' });
  await call(lap, 'POST', '/api/link', { choice: 'remote' });
  const l = await linkIs('remote');
  assert.equal(l.step, '');
  assert.ok(l.handedOverAt > 0);
  // The status follows a moment after the switch.
  const st = await until(async () => { const x = (await call(lap, 'GET', '/api/status')).data; return x.stage === 'safe' ? x : null; }, 'handed over: the laptop can sleep');
  assert.equal(st.locked, true);
  assert.equal((await thread(pi, first.id)).messages.length, 4, 'the Pi has the whole conversation');
  const draftText = host => fs.readFileSync(path.join(dir, host, artifact), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(draftText('pi'), draftText('laptop'));
  await call(lap, 'POST', `/api/threads/${first.id}/messages`, { text: 'Now through the Pi' });
  await answered(pi, first.id, 3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'laptop', 'threads', first.id, 'thread.json'), 'utf8')).messageCount, 4, 'the laptop rests');
  // Live updates are passed on too.
  const res = await fetch(`${lap}/api/events`);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  await res.body.cancel();
});

test('handed over, the laptop app restarts (a self-update): it stays on the Pi', async () => {
  const before = (await call(lap, 'GET', '/api/link')).data;
  assert.ok(fs.existsSync(path.join(dir, 'laptop', 'link.json')), 'the choice is kept on the laptop');
  assert.match(fs.readFileSync(path.join(dir, 'laptop', '.gitignore'), 'utf8'), /^\/link\.json$/m, 'and never synced to the Pi');
  await stop('laptop');
  start('laptop', lapPort, { remote: pi, remoteCheckSeconds: 1 });
  await up(lap);
  const l = (await call(lap, 'GET', '/api/link')).data;
  assert.equal(l.active, 'remote', 'straight back on the Pi');
  assert.equal(l.choice, 'remote');
  assert.equal(l.handedOverAt, before.handedOverAt);
  await sleep(2500);
  assert.equal((await call(lap, 'GET', '/api/link')).data.active, 'remote', 'and stays there');
  assert.equal((await thread(lap, first.id)).messages.length, 6, 'the page still talks to the Pi');
});

test('the Pi goes off while it has everything: it stays handed over until he takes it back', async () => {
  await call(pi, 'POST', '/api/sync/push', {});
  await stop('pi');
  const gone = await until(async () => { const x = (await call(lap, 'GET', '/api/link')).data; return !x.online && /not answering/.test(x.note) ? x : null; }, 'the laptop sees the Pi is gone');
  assert.equal(gone.active, 'remote');
  assert.equal(gone.choice, 'remote');
  await sleep(3000);
  assert.equal((await call(lap, 'GET', '/api/link')).data.active, 'remote', 'no taking back by itself');
  await call(lap, 'POST', '/api/link', { choice: 'local' });
  const l = await linkIs('local');
  assert.equal(l.online, false);
  assert.equal(l.choice, 'local');
  assert.equal((await thread(lap, first.id)).messages.length, 6, 'came over through the data repo');
  second = (await call(lap, 'POST', '/api/threads', { text: 'Started on the laptop alone' })).data.thread;
  await answered(lap, second.id, 1);
  await call(lap, 'POST', '/api/link', { choice: 'remote' });
  await sleep(1500);
  assert.equal((await call(lap, 'GET', '/api/link')).data.active, 'local', 'no handing over to a Pi that is off');
});

test('the Pi comes back: the laptop stays, work on both sides merges, taking back works', async () => {
  start('pi', piPort);
  await up(pi);
  await until(async () => (await call(lap, 'GET', '/api/link')).data.online, 'laptop sees the Pi again');
  assert.equal((await call(lap, 'GET', '/api/link')).data.active, 'local');
  // The same thread continued on both (the phone talks to the Pi), and a new one on each.
  await call(pi, 'POST', `/api/threads/${first.id}/messages`, { text: 'Said on the Pi (from the phone)' });
  await answered(pi, first.id, 4);
  const piOnly = (await call(pi, 'POST', '/api/threads', { text: 'From the phone' })).data.thread;
  await answered(pi, piOnly.id, 1);
  await call(pi, 'POST', '/api/sync/push', {});
  await call(lap, 'POST', `/api/threads/${first.id}/messages`, { text: 'Said on the laptop' });
  await answered(lap, first.id, 4);

  await call(lap, 'POST', '/api/link', { choice: 'remote' });
  await linkIs('remote');
  const all = await threads(pi);
  assert.ok(all.some((t) => t.id === piOnly.id) && all.some((t) => t.id === second.id), 'threads of both sides are there');
  const merged = await thread(pi, first.id);
  const said = merged.messages.map((m) => m.text);
  assert.ok(said.includes('Said on the Pi (from the phone)') && said.includes('Said on the laptop'), 'both sides of the conversation are kept');
  assert.equal(merged.messages.length, 10);
  assert.equal(merged.thread.messageCount, 10);

  await call(lap, 'POST', `/api/threads/${piOnly.id}/messages`, { text: 'More, on the Pi' });
  await answered(pi, piOnly.id, 2);
  await call(lap, 'POST', '/api/link', { choice: 'local' });
  await linkIs('local');
  assert.equal((await thread(lap, piOnly.id)).messages.length, 4, 'the Pi saved before the laptop took everything back');
  assert.equal((await thread(lap, first.id)).messages.length, 10);
});

test('the background work runs on one side only; the status says when the laptop can sleep', async () => {
  // Doing the work, the laptop holds the lease: the Pi makes no cards of its own.
  await until(async () => (await call(pi, 'GET', '/api/status')).data && true, 'pi status');
  await call(lap, 'POST', '/api/link', { choice: 'local' });
  await linkIs('local');
  await sleep(1500);
  const st = await until(async () => { const x = (await call(lap, 'GET', '/api/status')).data; return x.busy.threads.length === 0 && x.saved.files === 0 && x.saved.ahead === 0 ? x : null; }, 'all saved', 20000).catch(async () => (await call(lap, 'GET', '/api/status')).data);
  assert.equal(st.show, true);
  assert.equal(st.link.active, 'local');
  // The app keeps writing small things by itself (a usage record once the queue has been
  // ordered), so one save is not always the last word: save until nothing is left.
  const after = await until(async () => {
    await call(lap, 'POST', '/api/status/save', {});
    const x = (await call(lap, 'GET', '/api/status')).data;
    return x.saved.files === 0 && x.saved.ahead === 0 ? x : null;
  }, 'everything saved', 20000).catch(async () => (await call(lap, 'GET', '/api/status')).data);
  assert.equal(after.saved.files, 0, `still unsaved: ${(after.saved.names || []).join(", ")} ${after.saved.error || ""}`);
  assert.equal(after.saved.ahead, 0);
  assert.equal(after.stage, 'idle', 'nothing running, but nothing locked either');
  assert.equal(after.safe, false);
  // A turn running: not safe.
  const t = (await call(lap, 'POST', '/api/threads', { text: 'Something slow SLOW-TEST' })).data.thread;
  const during = await until(async () => { const x = (await call(lap, 'GET', '/api/status')).data; return x.busy.threads.length ? x : null; }, 'busy seen', 5000);
  assert.equal(during.stage, 'busy');
  assert.equal(during.busy.threads[0].id, t.id);
});

test('hub ownership survives restarts and returns only on request', async () => {
  await Promise.all([stop('pi'), stop('laptop')]);
  const repoBase = path.join(dir, 'github');
  const full = 'fburgerdev/tool-hub-review';
  const published = path.join(repoBase, full + '.git');
  fs.mkdirSync(path.dirname(published), { recursive: true });
  git(dir, 'clone', '--bare', vault, published);
  const hubClone = path.join(dir, 'hub', 'repos', full);
  fs.mkdirSync(path.dirname(hubClone), { recursive: true });
  git(dir, 'clone', published, hubClone);
  const libraryRepo = 'example/shared-plugins';
  const librarySeed = path.join(dir, 'library-fixture');
  const samplePlugin = path.join(librarySeed, 'handover-example');
  fs.mkdirSync(samplePlugin, { recursive: true });
  fs.writeFileSync(path.join(samplePlugin, 'plugin.json'), JSON.stringify({ id: 'handover-example', name: 'Handover Example', apiVersion: 1 }));
  fs.writeFileSync(path.join(samplePlugin, 'browser.js'), 'export function mount() {}');
  const companion = path.join(librarySeed, 'companion-apps');
  fs.mkdirSync(companion, { recursive: true });
  fs.writeFileSync(path.join(companion, 'plugin.json'), JSON.stringify({ id: 'companion-apps', name: 'Companion apps', apiVersion: 1 }));
  fs.writeFileSync(path.join(companion, 'browser.js'), 'export function mount() {}');
  fs.writeFileSync(path.join(companion, 'server.mjs'), 'export const update = (data, action, apps) => ({ apps });');
  git(librarySeed, 'init', '-b', 'main');
  git(librarySeed, 'add', '.');
  git(librarySeed, 'commit', '-m', 'library');
  const libraryRevision = git(librarySeed, 'rev-parse', 'HEAD').trim();
  const libraryStub = path.join(dir, 'library-stub.mjs');
  fs.writeFileSync(libraryStub, `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const original = child.execFile;
    child.execFile = (name, args, options, cb) => {
      const source = ${JSON.stringify('https://github.com/' + libraryRepo + '.git')};
      if (name === 'git' && args.includes(source)) {
        args = args.map(arg => arg === source ? ${JSON.stringify(librarySeed)} : arg);
        args.unshift('-c', 'protocol.file.allow=always');
      }
      return original(name, args, options, cb);
    };
    syncBuiltinESMExports();
  `);
  const libraryArgs = ['--import', pathToFileURL(libraryStub).href];
  const laptopConfig = { hubHandover: true, remote: pi, remoteName: 'Hub', remoteCheckSeconds: 1, repoBase };
  const hubConfig = { hubHandover: true, repoBase, google: { clientId: 'hub-id', clientSecret: 'test-secret', bridgeOrigin: lap } };
  const controllerConfig = {
    ...laptopConfig,
    google: { clientId: 'laptop-id', clientSecret: 'test-secret' },
  };
  const googleStub = path.join(dir, 'google-stub.mjs');
  fs.writeFileSync(googleStub, `
    const fetchNetwork = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        const fields = init.body;
        if (fields.get('client_id') !== 'hub-id' || fields.get('code') !== 'test-code' ||
            fields.get('redirect_uri') !== '${lap}/auth/google/callback') {
          return Response.json({ error: 'Unexpected token exchange' }, { status: 400 });
        }
        return Response.json({ refresh_token: 'test-refresh', access_token: 'test-access' });
      }
      if (String(url).endsWith('/users/me/profile')) return Response.json({ emailAddress: 'hub@example.com' });
      return fetchNetwork(url, init);
    };
  `);
  const signIn = async (base) => fetch(base + '/auth/google', { redirect: 'manual' });
  const hubArgs = [...libraryArgs, '--import', pathToFileURL(googleStub).href];
  start('hub', piPort, hubConfig, hubArgs);
  start('controller', lapPort, controllerConfig, libraryArgs);
  await Promise.all([up(pi), up(lap)]);
  assert.equal((await call(pi, 'GET', '/api/state')).status, 503);
  assert.equal((await signIn(pi)).status, 503);
  assert.equal(new URL((await signIn(lap)).headers.get('location')).searchParams.get('client_id'), 'laptop-id');
  const added = await call(lap, 'PUT', '/api/plugin-libraries', { repo: `https://github.com/${libraryRepo}` });
  assert.equal(added.status, 200);
  assert.deepEqual(added.data.libraries, [{ repo: libraryRepo, revision: libraryRevision }]);
  assert.equal((await call(lap, 'PUT', '/api/plugins/handover-example', { enabled: true })).status, 200);
  const companionApps = [
    { id: 'video-kit', name: 'Video Kit', repo: 'fburgerdev/app-ytvideo-kit', port: 4444, icon: 'video', enabled: true },
    { id: 'code-kit', name: 'Code Kit', repo: 'fburgerdev/app-code-kit', port: 4646, icon: 'code', enabled: true },
  ];
  assert.equal((await call(lap, 'PUT', '/api/plugins/companion-apps', { enabled: true })).status, 200);
  assert.equal((await call(lap, 'PUT', '/api/plugins/companion-apps', { action: 'set', value: companionApps })).status, 200);
  const cached = name => path.join(dir, name, 'plugin-checkouts', libraryRepo, libraryRevision, 'handover-example', 'browser.js');
  assert.ok(!fs.existsSync(cached('hub')), 'the hub downloads its own copy during handover');
  await call(lap, 'POST', '/api/update/fake', { version: 'bridge1' });
  await call(lap, 'POST', '/api/link', { choice: 'remote' });
  await linkIs('remote');
  const pluginsOnHub = (await call(lap, 'GET', '/api/state')).data;
  assert.deepEqual(pluginsOnHub.settings.pluginLibraries, [{ repo: libraryRepo, revision: libraryRevision }]);
  assert.equal(pluginsOnHub.settings.plugins['handover-example'].enabled, true);
  // The receiver accepts ownership before its pinned plugins finish downloading.
  await until(async () => (await call(lap, 'GET', '/api/plugins/handover-example/browser.js')).status === 200,
    'the receiver serves the enabled plugin through the bridge');
  assert.ok(fs.existsSync(cached('hub')));
  assert.ok(!git(path.join(dir, 'hub'), 'ls-files', 'plugin-checkouts').trim());
  assert.equal((await fetch(lap + '/')).status, 200);
  await call(pi, 'POST', '/api/update/fake', { version: 'hub1111' });
  assert.equal((await call(lap, 'POST', '/api/update/refresh', {})).status, 202);
  await until(() => ['controller', 'hub'].every((name) =>
    fs.readFileSync(path.join(dir, `${name}.log`), 'utf8').includes(`(stand-in) taking ${name === 'controller' ? 'bridge1' : 'hub1111'}`)),
  'reloading via the bridge asks both hosts to update');
  assert.equal((await call(lap, 'GET', '/api/status')).data.canFetchHubRepos, true);
  assert.equal((await call(lap, 'GET', '/api/videokit')).data.url, 'http://localhost:4444');
  assert.equal((await call(lap, 'GET', '/api/codekit')).data.url, 'http://localhost:4646');
  assert.equal((await call(pi, 'GET', '/api/codekit')).data.url, '');
  assert.deepEqual((await call(lap, 'GET', '/api/companion-apps/local')).data.entries, companionApps);
  assert.deepEqual((await call(pi, 'GET', '/api/companion-apps/local')).data.entries, []);
  await call(lap, 'PUT', '/api/plugins/companion-apps', { enabled: false });
  assert.deepEqual((await call(lap, 'GET', '/api/companion-apps/local')).data.entries, []);
  await call(lap, 'PUT', '/api/plugins/companion-apps', { enabled: true });
  assert.deepEqual((await call(lap, 'GET', '/api/companion-apps/local')).data.entries, companionApps);

  const laptopClone = path.join(dir, 'controller', 'repos', full);
  assert.ok(!fs.existsSync(laptopClone), 'handover does not clone repos automatically');
  const fetchRepos = () => call(lap, 'POST', '/api/link/fetch-repos', {});
  assert.deepEqual(await fetchRepos(), { status: 200, data: { cloned: [full], fetched: [], failed: [] } });
  fs.writeFileSync(path.join(laptopClone, 'CLAUDE.md'), 'Laptop edits');
  git(hubClone, 'checkout', '-b', 'review');
  git(hubClone, 'commit', '--allow-empty', '-m', 'Review version');
  git(hubClone, 'push', 'origin', 'review');
  git(hubClone, 'commit', '--allow-empty', '-m', 'Still on the hub');
  assert.deepEqual(await fetchRepos(), { status: 200, data: { cloned: [], fetched: [full], failed: [] } });
  assert.equal(git(laptopClone, 'rev-parse', 'origin/review'), git(hubClone, 'rev-parse', 'HEAD~1'));
  assert.equal(git(laptopClone, 'branch', '--show-current').trim(), 'main');
  assert.equal(fs.readFileSync(path.join(laptopClone, 'CLAUDE.md'), 'utf8'), 'Laptop edits');
  assert.equal((await call(lap, 'GET', '/api/link')).data.active, 'remote');

  const startLogin = await signIn(lap);
  assert.equal(startLogin.status, 302);
  const google = new URL(startLogin.headers.get('location'));
  assert.equal(google.searchParams.get('client_id'), 'hub-id');
  assert.equal(google.searchParams.get('redirect_uri'), lap + '/auth/google/callback');
  const callback = new URL(google.searchParams.get('redirect_uri'));
  callback.searchParams.set('state', google.searchParams.get('state'));
  callback.searchParams.set('code', 'test-code');
  const signedIn = await fetch(callback, { redirect: 'manual' });
  assert.equal(signedIn.status, 302, signedIn.status === 302 ? '' : await signedIn.text());
  assert.equal(signedIn.headers.get('location'), '/?google=connected');
  const connections = (await call(lap, 'GET', '/api/connections')).data;
  assert.equal(connections.remote.name, 'Hub');
  assert.equal(connections.remote.local, false);
  assert.equal(connections.google.email, 'hub@example.com');
  assert.ok(fs.existsSync(path.join(dir, 'hub', 'google-token.json')));
  assert.ok(!fs.existsSync(path.join(dir, 'controller', 'google-token.json')));
  const work = (await call(lap, 'POST', '/api/threads', { text: 'Work from the hub' })).data.thread;
  await answered(pi, work.id, 1);
  await stop('hub');
  assert.equal((await fetch(lap + '/')).status, 502, 'the bridge never serves its own interface when the hub is down');
  const unavailable = await fetch(lap + '/', { headers: { Accept: 'text/html' } });
  assert.equal(unavailable.status, 502);
  assert.equal(unavailable.headers.get('cache-control'), 'no-store');
  assert.match(await unavailable.text(), /Your inbox is still on Hub/);
  assert.equal((await call(lap, 'GET', '/api/status')).data.link.active, 'remote');
  await stop('controller');
  const fetchHead = path.join(dir, 'controller', '.git', 'FETCH_HEAD');
  const fetchedAt = fs.statSync(fetchHead).mtimeMs;
  start('hub', piPort, hubConfig);
  await up(pi);
  assert.equal((await thread(pi, work.id)).thread.id, work.id);
  start('controller', lapPort, controllerConfig);
  await up(lap);
  await linkIs('remote');
  assert.equal(fs.statSync(fetchHead).mtimeMs, fetchedAt, 'bridge startup never fetches the shared data repo');
  assert.equal((await fetch(lap + '/', { headers: { Accept: 'text/html' } })).status, 200);
  await call(lap, 'POST', '/api/link', { choice: 'local' });
  await linkIs('local');
  assert.equal((await call(lap, 'GET', '/api/connections')).data.google.connected, false);
  assert.equal((await thread(lap, work.id)).thread.id, work.id);
  await stop('hub');
  start('hub', piPort, { hubHandover: true });
  await up(pi);
  assert.equal((await call(pi, 'GET', '/api/state')).status, 503);
});

test('malformed ownership stops startup without replacing the saved record', async () => {
  const name = 'broken-owner';
  const profile = path.join(dir, name);
  fs.mkdirSync(profile);
  const record = path.join(profile, 'link.json');
  const saved = '{"choice":"remote","handedOverAt":"unknown"}';
  fs.writeFileSync(record, saved);
  start(name, await freePort(), { hubHandover: true, remote: pi });
  const exit = await new Promise(resolve => procs[name].once('exit', resolve));
  assert.notEqual(exit, 0);
  assert.match(fs.readFileSync(path.join(dir, `${name}.log`), 'utf8'), /Invalid link.json ownership record/);
  assert.equal(fs.readFileSync(record, 'utf8'), saved);
});

test('one encrypted Google connection moves in both directions and disconnect supersedes old logins', async () => {
  await Promise.all([stop('hub'), stop('controller')]);
  const identity = await generateX25519Identity();
  const keyFile = path.join(dir, 'shared.agekey');
  fs.writeFileSync(keyFile, identity);
  const hubConfig = {
    hubHandover: true, secretsKey: keyFile,
    google: { clientId: 'shared-test-client', clientSecret: 'shared-test-secret' },
  };
  const controllerConfig = { ...hubConfig, remote: pi, remoteName: 'Hub', remoteCheckSeconds: 1 };
  const googleStatus = async (base) => (await call(base, 'GET', '/api/connections')).data.google;
  const legacy = { refresh_token: 'sample-legacy-refresh-token', access_token: 'sample-local-access-token', email: 'laptop@example.com' };
  const controllerToken = path.join(dir, 'shared-laptop', 'google-token.json');
  const hubToken = path.join(dir, 'shared-hub', 'google-token.json');
  const savedConnection = async () => {
    const bytes = execFileSync('git', ['--git-dir', dataRepo, 'show', 'main:google-connection.age']);
    const reader = new Decrypter();
    reader.addIdentity(identity);
    return JSON.parse(Buffer.from(await reader.decrypt(new Uint8Array(bytes))).toString());
  };
  fs.mkdirSync(path.dirname(controllerToken), { recursive: true });
  fs.writeFileSync(controllerToken, JSON.stringify(legacy));
  start('shared-hub', piPort, hubConfig);
  start('shared-laptop', lapPort, controllerConfig);
  await Promise.all([up(pi), up(lap)]);
  assert.equal((await googleStatus(lap)).shared, false);
  assert.equal((await googleStatus(lap)).email, legacy.email);
  await call(lap, 'POST', '/api/link', { choice: 'remote' });
  await linkIs('remote');
  assert.equal((await googleStatus(pi)).shared, true);
  assert.equal((await googleStatus(lap)).email, legacy.email);
  assert.ok(!fs.existsSync(controllerToken) && !fs.existsSync(hubToken));
  assert.equal(git(dataRepo, 'log', '--all', '--format=%h', '--', 'google-token.json'), '');
  assert.deepEqual(await savedConnection(), {
    version: 1, connection: { clientId: 'shared-test-client', refresh_token: legacy.refresh_token, email: legacy.email, scope: '' },
  });

  await stop('shared-hub');
  start('shared-hub', piPort, { ...hubConfig, google: { ...hubConfig.google, clientId: 'wrong-test-client' } });
  await up(pi);
  const wrongClient = await googleStatus(pi);
  assert.equal(wrongClient.connected, false);
  assert.match(wrongClient.sharingError, /different Google OAuth client/);
  await stop('shared-hub');
  start('shared-hub', piPort, hubConfig);
  await up(pi);
  assert.equal((await googleStatus(lap)).email, legacy.email, 'the hub restores the shared connection on restart');

  await call(lap, 'POST', '/api/link', { choice: 'local' });
  await linkIs('local');
  assert.equal((await googleStatus(lap)).shared, true);
  assert.equal((await call(lap, 'POST', '/api/google/disconnect', {})).status, 200);
  fs.writeFileSync(hubToken, JSON.stringify(legacy)); // a still-dormant copy from an older app
  await call(lap, 'POST', '/api/link', { choice: 'remote' });
  await linkIs('remote');
  assert.equal((await googleStatus(lap)).connected, false);
  assert.ok(!fs.existsSync(hubToken), 'the hub removes the superseded local sign-in');
  assert.deepEqual(await savedConnection(), { version: 1, connection: null });
});
