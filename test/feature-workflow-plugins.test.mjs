import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { cleanup, freePort, until } from './helpers.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-workflow-plugins-'));
const libraries = path.join(temp, 'libraries');
const emptyLibraries = path.join(temp, 'empty-libraries');
const processes = [];
for (const id of ['daily-reports', 'supervisor', 'device-handover', 'wellbeing']) {
  fs.cpSync(new URL(`./fixtures/plugin-batch/shared/${id}/`, import.meta.url), path.join(libraries, 'shared', id), { recursive: true });
}
test.after(() => cleanup(temp, processes));

async function profile(name) {
  const data = path.join(temp, name);
  fs.mkdirSync(data, { recursive: true });
  const port = await freePort();
  let proc;
  const call = async (method, route, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method, headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    try { return { status: response.status, data: JSON.parse(text) }; }
    catch { return { status: response.status, data: text }; }
  };
  return {
    data, origin: `http://127.0.0.1:${port}`, call,
    async start(config = {}, pluginDir = libraries) {
      fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
        brainRepo: '', dataRepo: '', cards: { auto: false }, selfUpdate: false, port, ...config,
      }));
      const log = fs.openSync(path.join(temp, `${name}.log`), 'a');
      proc = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
        env: {
          ...process.env, APP_AI_PORT: String(port), APP_AI_BRAIN_REPO: config.brainRepo || '',
          APP_AI_DATA_REPO: config.dataRepo || '', APP_AI_DATA: data,
          APP_AI_FAKE: '1', APP_AI_FAKE_SPEED: '0.05', APP_AI_PLUGINS_DIR: pluginDir,
        },
        stdio: ['ignore', log, log],
      });
      processes.push(proc);
      fs.closeSync(log);
      await until(async () => (await call('GET', '/api/device-handover')).status === 200, `${name} up`);
    },
    async stop() {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const exited = new Promise(resolve => proc.once('exit', resolve));
      proc.kill();
      await exited;
    },
  };
}

const setPlugin = (app, id, patch) => app.call('PUT', `/api/plugins/${id}`, patch);
const prefs = async app => (await app.call('GET', '/api/state')).data.settings.plugins;
const thread = async (app, id) => (await app.call('GET', `/api/threads/${id}`)).data;
const startThread = async (app, text) => (await app.call('POST', '/api/threads', { text })).data.thread.id;
const answers = t => t.messages.filter(m => m.role === 'assistant').length;
const settled = (app, id, check) => until(async () => {
  const t = await thread(app, id);
  return t.thread.state === 'ready' && check(t) && t;
}, `thread ${id} ready`);

test('clean install opts in to Reports and Supervisor independently, without a vault', async () => {
  const app = await profile('clean');
  const config = { limits: { checkMs: 100 }, autoRetry: {
    backoffMin: [0.002], continueMinMin: 0, goaheadDelayMs: 1800,
  } };
  await app.start(config, emptyLibraries);
  assert.deepEqual(await prefs(app), {});
  await app.stop();
  await app.start(config);
  assert.equal((await prefs(app)).supervisor, undefined);
  await settled(app, await startThread(app, 'Render GOAHEAD-TEST'), t => answers(t) === 1);
  const initial = (await app.call('GET', '/api/reports')).data;
  const { today } = initial;
  assert.equal(initial.enabled, false);
  assert.equal((await app.call('POST', `/api/reports/${today}/make`, {})).status, 409);

  assert.equal((await setPlugin(app, 'daily-reports', { enabled: true })).status, 200);
  const reports = () => app.call('GET', '/api/reports').then(r => r.data);
  assert.deepEqual(await reports().then(r => [r.enabled, r.at, r.filesNotes]), [true, '', false]);
  assert.equal((await setPlugin(app, 'daily-reports', { action: 'schedule', value: '06:20' })).status, 200);
  assert.equal((await reports()).at, '06:20');
  assert.equal((await setPlugin(app, 'daily-reports', { action: 'schedule', value: '' })).status, 200);
  assert.equal((await app.call('POST', `/api/reports/${today}/add`, { text: 'Finished the draft.' })).status, 200);
  const entry = async () => (await app.call('GET', `/api/reports/${today}`)).data.report;
  await until(async () => (await entry())?.madeAt, 'report written');
  assert.equal((await app.call('GET', '/api/pads/notes')).data.text, '');
  assert.equal((await setPlugin(app, 'daily-reports', { enabled: false })).status, 200);
  assert.equal((await app.call('POST', `/api/reports/${today}/add`, { text: 'Another line' })).status, 409);
  assert.equal((await entry()).added[0].text, 'Finished the draft.');
  assert.equal((await reports()).days[0].saved, true);

  const nextAfterDecision = async () => {
    const id = await startThread(app, 'Prepare this SLOW-TEST DECIDE-TEST');
    await until(async () => /slow test job/.test((await thread(app, id)).thread.activity), 'stand-in running');
    assert.equal((await app.call('POST', `/api/threads/${id}/messages`, { text: 'Continue the draft', mode: 'next' })).status, 200);
    return id;
  };
  assert.equal((await setPlugin(app, 'supervisor', { enabled: true })).status, 200);
  const setting = (action, value) => setPlugin(app, 'supervisor', { action, value });
  assert.equal((await setting('continueWhenNoDecision', false)).status, 200);
  const asksForDecision = await nextAfterDecision();
  const held = await settled(app, asksForDecision, t => Boolean(t.thread.queuedHeld));
  assert.equal(answers(held), 1);
  await settled(app, await startThread(app, 'Render GOAHEAD-TEST'), t => answers(t) === 1);

  assert.equal((await setting('continueWhenNoDecision', true)).status, 200);
  assert.equal((await setting('reviewQueuedNext', false)).status, 200);
  await settled(app, await nextAfterDecision(), t => answers(t) === 2);
  const readyToContinue = await startThread(app, 'Render GOAHEAD-TEST');
  await until(async () => (await thread(app, readyToContinue)).thread.held?.kind === 'goahead', 'continuation scheduled');
  assert.equal((await setPlugin(app, 'supervisor', { enabled: false })).status, 200);
  const cancelled = await settled(app, readyToContinue, t => answers(t) === 1 && !t.thread.held);
  assert.match(cancelled.messages.at(-1).text, /automatic continuation is off/);
  await settled(app, await startThread(app, 'Retry RETRY-TEST'), t => answers(t) === 2);
  await settled(app, await startThread(app, 'Render CONTINUE-TEST'), t => answers(t) === 2);
  assert.equal((await app.call('GET', '/walk.js')).status, 404);
  assert.equal((await app.call('GET', '/api/speech')).status, 404);
});

test('legacy automation migrates once and an unavailable library respects the saved switch', async () => {
  const app = await profile('legacy-workflow');
  const config = { report: { auto: true, at: '9:50' }, autoRetry: { goAhead: false } };
  fs.writeFileSync(path.join(app.data, 'state.json'), '{}');
  await app.start(config, emptyLibraries);
  assert.equal((await app.call('GET', '/api/reports')).data.at, '09:50');
  assert.equal((await prefs(app)).supervisor, undefined);
  await app.stop();
  await app.start(config);
  const migrated = await until(async () => {
    const saved = await prefs(app);
    return saved.supervisor?.enabled && saved['daily-reports']?.enabled && saved;
  }, 'legacy settings migrated');
  assert.equal(migrated['daily-reports'].data.at, '09:50');
  assert.deepEqual(migrated.supervisor.data, { continueWhenNoDecision: false, reviewQueuedNext: true });
  await until(async () => (await app.call('GET', '/api/reports')).data.enabled, 'migrated report backend ready');
  await app.stop();
  await app.start(config, emptyLibraries);
  assert.equal((await app.call('GET', '/api/reports')).data.enabled, false);
  await app.stop();
  await app.start(config);
  assert.equal((await setPlugin(app, 'daily-reports', { enabled: false })).status, 200);
  assert.equal((await setPlugin(app, 'supervisor', { enabled: false })).status, 200);
  await app.stop();
  await app.start(config);
  assert.equal((await app.call('GET', '/api/reports')).data.enabled, false);
  assert.equal((await prefs(app)).supervisor.enabled, false);
});

test('a writable Brain without an explicit report schedule leaves Reports off', async () => {
  const app = await profile('existing-brain');
  const brainRepo = path.join(temp, 'local-brain.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', brainRepo]);
  fs.writeFileSync(path.join(app.data, 'state.json'), '{}');
  await app.start({ brainRepo });
  const { config, settings } = (await app.call('GET', '/api/state')).data;
  assert.equal(config.vaultWritable, true);
  assert.equal(settings.plugins['daily-reports'], undefined);
  assert.equal((await app.call('GET', '/api/reports')).data.enabled, false);
});

test('a generic pair boots through the private protocol and retains ownership without a library', async () => {
  const controller = await profile('controller');
  const receiver = await profile('receiver');
  const dataRepo = path.join(temp, 'handover.git');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  git('init', '--bare', '-b', 'main', dataRepo);
  const choose = choice => controller.call('POST', '/api/link', { choice });
  const device = app => app.call('GET', '/api/device-handover').then(r => r.data);
  const receiverProtocol = () => receiver.call('GET', '/api/sync/hub').then(r => r.data);
  const activate = (revision, epoch) => receiver.call('POST', `/api/sync/hub/activate?revision=${revision}&epoch=${epoch}`, {});
  const ownerIs = (app, active) => until(async () => {
    const state = await device(app);
    return state.active === active && !state.inProgress && state;
  }, `owner is ${active} on ${app.origin}`);
  const cfgController = { dataRepo, remoteCheckSeconds: 1, deviceHandover: {
    role: 'controller', peerUrl: receiver.origin, localName: 'East Desk', peerName: 'Workshop',
  } };
  const cfgReceiver = { dataRepo, deviceHandover: {
    role: 'receiver', localName: 'Workshop', peerName: 'East Desk',
  } };

  await controller.start({ dataRepo });
  assert.equal((await device(controller)).role, null);
  assert.equal((await choose('remote')).status, 409);
  await controller.call('PUT', '/api/settings', { effort: 'low' });
  assert.equal((await controller.call('POST', '/api/sync/push', {})).status, 200);
  assert.equal(JSON.parse(git('--git-dir', dataRepo, 'show', 'main:state.json')).effort, 'low');
  await controller.stop();

  await receiver.start(cfgReceiver, emptyLibraries);
  assert.equal((await device(receiver)).active, 'remote');
  assert.equal((await receiver.call('GET', '/api/state')).status, 503);
  await controller.start({ ...cfgController, dataRepo: '' });
  assert.equal((await setPlugin(controller, 'device-handover', { enabled: true })).status, 200);
  assert.equal((await choose('remote')).status, 409, 'the switch needs shared data sync');
  await controller.stop();
  await controller.start({ ...cfgController, dataRepo: path.join(temp, 'missing-backup.git') });
  assert.equal((await choose('remote')).status, 503, 'the shared repository must be reachable');
  assert.equal((await device(controller)).inProgress, false);
  await controller.stop();
  await controller.start(cfgController);
  assert.equal((await setPlugin(controller, 'device-handover', { enabled: false })).status, 200);
  assert.equal((await choose('remote')).status, 409, 'explicit off prevents transfer');
  assert.equal((await controller.call('POST', '/api/sync/push', {})).status, 200, 'off leaves backup available');
  const savedOff = git('--git-dir', dataRepo, 'rev-parse', 'main');
  const firstEpoch = (await receiverProtocol()).epoch;
  assert.equal((await activate('0'.repeat(40), firstEpoch)).status, 503);
  assert.equal((await activate(savedOff, firstEpoch)).status, 409);
  assert.equal((await device(receiver)).active, 'remote');

  assert.equal((await setPlugin(controller, 'device-handover', { enabled: true })).status, 200);
  const id = await startThread(controller, 'Please prepare the test draft');
  await settled(controller, id, t => answers(t) === 1);
  assert.equal((await choose('remote')).status, 200);
  const bridge = await ownerIs(controller, 'remote');
  assert.equal(bridge.localName, 'East Desk');
  assert.equal(bridge.peerName, 'Workshop');
  assert.equal((await device(receiver)).active, 'local');
  const savedTransfer = git('--git-dir', dataRepo, 'rev-parse', 'main');
  assert.equal((await thread(receiver, id)).thread.id, id);
  assert.equal((await setPlugin(controller, 'device-handover', { enabled: false })).status, 409);
  assert.equal((await receiver.call('PUT', '/api/plugins/%64evice-handover', { enabled: false }, { 'x-app-ai-bridge': '1' })).status, 409);

  await Promise.all([controller.stop(), receiver.stop()]);
  // Simulate older software or an unavailable shared preference during recovery.
  const receiverState = path.join(receiver.data, 'state.json');
  const saved = JSON.parse(fs.readFileSync(receiverState, 'utf8'));
  saved.plugins['device-handover'].enabled = false;
  fs.writeFileSync(receiverState, JSON.stringify(saved));
  await controller.start(cfgController, emptyLibraries);
  assert.equal((await device(controller)).active, 'remote');
  assert.equal((await choose('local')).status, 200);
  assert.equal((await device(controller)).inProgress, true);
  assert.equal((await setPlugin(controller, 'device-handover', { enabled: false })).status, 409);
  await controller.stop();
  await controller.start(cfgController, emptyLibraries);
  assert.equal((await device(controller)).active, 'remote');
  assert.equal((await device(controller)).inProgress, true);
  await receiver.start(cfgReceiver, emptyLibraries);
  await ownerIs(controller, 'local');
  assert.equal((await device(receiver)).active, 'remote');
  assert.equal((await choose('remote')).status, 409);
  assert.equal((await thread(controller, id)).thread.id, id);
  await receiver.stop();
  await receiver.start(cfgReceiver, emptyLibraries);
  assert.equal((await receiver.call('GET', '/api/state')).status, 503);
  const replay = await activate(savedTransfer, firstEpoch);
  assert.equal(replay.status, 409);
  assert.match(replay.data.error, /already settled/);
});

test('a legacy pair adopts the handover package when it appears', async () => {
  const controller = await profile('legacy-controller');
  const receiver = await profile('legacy-receiver');
  const dataRepo = path.join(temp, 'legacy-pair.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', dataRepo]);
  const legacy = { hubHandover: true, dataRepo, remote: receiver.origin, remoteCheckSeconds: 1 };
  await receiver.start({ hubHandover: true, dataRepo }, emptyLibraries);
  await controller.start(legacy, emptyLibraries);
  assert.equal((await prefs(controller))['device-handover'], undefined);
  assert.equal((await controller.call('GET', '/api/link')).data.canStart, true);
  const stateFile = path.join(controller.data, 'state.json');
  const state = fs.readFileSync(stateFile);
  fs.writeFileSync(stateFile, '{');
  assert.equal((await controller.call('GET', '/api/link')).data.canStart, false);
  assert.equal((await controller.call('POST', '/api/link', { choice: 'remote' })).status, 409);
  fs.writeFileSync(stateFile, state);
  await controller.stop();
  await controller.start(legacy);
  await until(async () => (await prefs(controller))['device-handover']?.enabled, 'adopted existing pair');
  assert.equal((await controller.call('POST', '/api/link', { choice: 'remote' })).status, 200);
  await until(async () => (await controller.call('GET', '/api/link')).data.active === 'remote', 'legacy receiver owns the inbox');
});

test('Connections selects a local candidate without changing ownership or syncing addresses', async () => {
  const controller = await profile('devices-controller');
  const first = await profile('devices-first');
  const second = await profile('devices-second');
  const dataRepo = path.join(temp, 'devices.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', dataRepo]);
  const config = { dataRepo, remoteCheckSeconds: 1, deviceHandover: {
    role: 'controller', localName: 'Desk', peerName: 'Existing hub', peerUrl: first.origin,
  } };
  const route = '/api/device-handover/candidates';
  const list = async () => (await controller.call('GET', route)).data;
  const select = url => controller.call('PUT', route, { url });
  const edit = (previousUrl, name, url) => controller.call('PATCH', route, { previousUrl, name, url });
  const checks = async () => (await controller.call('GET', route + '/connections')).data;
  const choose = (choice, peer) => controller.call('POST', '/api/link', { choice, peer });
  const owner = async app => (await app.call('GET', '/api/device-handover')).data;

  await controller.start(config);
  assert.equal((await list()).selected, first.origin);
  assert.deepEqual((await list()).candidates, [{ name: 'Existing hub', url: first.origin, configured: true }]);
  assert.equal((await controller.call('GET', route, undefined, { 'x-app-ai-bridge': '1' })).status, 403);
  assert.equal((await controller.call('POST', route, { name: 'Self', url: controller.origin })).status, 400);
  assert.equal((await controller.call('POST', route, { name: 'Bad', url: second.origin + '/path' })).status, 400);
  assert.equal((await controller.call('POST', route, { name: 'Already there', url: first.origin + '/' })).status, 409);
  const oldAddress = 'http://127.0.0.1:9';
  const duplicateName = await controller.call('POST', route, { name: '  EXISTING HUB  ', url: oldAddress });
  assert.equal(duplicateName.status, 409);
  assert.match(duplicateName.data.error, /name is already registered/);
  const added = await controller.call('POST', route, { name: 'Second hub', url: oldAddress });
  assert.equal(added.status, 200);
  assert.equal(added.data.selected, first.origin);
  assert.equal((await select(oldAddress)).data.selected, oldAddress);
  assert.equal((await edit(oldAddress, 'Duplicate', first.origin)).status, 409);
  assert.equal((await edit(oldAddress, 'existing hub', second.origin)).status, 409);
  assert.equal((await edit(oldAddress, 'Second hub', second.origin)).data.selected, second.origin);
  assert.equal((await choose('remote', first.origin)).status, 409, 'an earlier status menu cannot send to the new device');
  assert.equal((await setPlugin(controller, 'device-handover', { enabled: true })).status, 200);
  assert.equal((await choose('remote', second.origin)).status, 200);
  assert.equal((await select(first.origin)).status, 409, 'cannot switch during a pending transfer');
  assert.equal((await edit(second.origin, 'Third hub', oldAddress)).status, 409, 'cannot edit during a pending transfer');
  await second.start({ dataRepo, deviceHandover: { role: 'receiver', localName: 'Second hub', peerName: 'Desk' } }, emptyLibraries);
  await until(async () => (await owner(controller)).active === 'remote', 'second candidate takes ownership');
  assert.equal((await owner(second)).active, 'local');
  assert.equal((await list()).canAdd, true, 'the controller keeps registration available while serving the receiver');
  const addedWhileRemote = await controller.call('POST', route, { name: 'Third hub', url: oldAddress });
  assert.equal(addedWhileRemote.status, 200);
  assert.equal(addedWhileRemote.data.selected, second.origin);
  assert.equal((await owner(controller)).active, 'remote');
  assert.equal((await select(oldAddress)).status, 409);
  assert.deepEqual(await checks(), [
    { url: first.origin, reachable: false }, { url: second.origin, reachable: true }, { url: oldAddress, reachable: false },
  ]);
  assert.equal((await controller.call('DELETE', route, { url: second.origin })).status, 409, 'cannot remove the inbox owner');
  assert.equal((await controller.call('GET', '/api/state')).status, 200, 'the selected receiver serves the inbox');
  assert.equal((await controller.call('POST', '/api/link/fetch-repos', {})).status, 200);
  assert.equal((await second.call('GET', route)).data.canAdd, false);
  assert.equal((await second.call('POST', route, { name: 'Other', url: first.origin })).status, 409);
  const tracked = execFileSync('git', ['--git-dir', dataRepo, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' });
  assert.doesNotMatch(tracked, /^link\.json$/m);
  assert.equal(fs.existsSync(path.join(second.data, 'link.json')), true);
  const receiverRecord = JSON.parse(fs.readFileSync(path.join(second.data, 'link.json'), 'utf8'));
  assert.equal(receiverRecord.candidates, undefined);

  await controller.stop();
  await controller.start(config, emptyLibraries);
  assert.equal((await owner(controller)).active, 'remote');
  assert.equal((await list()).selected, second.origin);
  assert.ok((await list()).candidates.some(candidate => candidate.url === oldAddress), 'registration survives a controller restart');
  const removedUnused = await controller.call('DELETE', route, { url: oldAddress });
  assert.equal(removedUnused.status, 200);
  assert.equal(removedUnused.data.selected, second.origin);
  assert.ok(!removedUnused.data.candidates.some(candidate => candidate.url === oldAddress));
  assert.equal((await owner(controller)).active, 'remote');
  assert.equal((await select(first.origin)).status, 409);
  assert.equal((await choose('local', second.origin)).status, 200);
  await until(async () => (await owner(controller)).active === 'local', 'controller takes ownership back');
  assert.equal((await owner(second)).active, 'remote');
  assert.equal((await controller.call('DELETE', route, { url: second.origin })).data.selected, first.origin);
  assert.deepEqual((await list()).candidates, [{ name: 'Existing hub', url: first.origin, configured: true }]);
  assert.equal((await edit(first.origin, 'Existing hub via new address', second.origin)).data.selected, second.origin);
  await controller.stop();
  await controller.start(config);
  assert.deepEqual((await list()).candidates, [{ name: 'Existing hub via new address', url: second.origin, configured: true }]);
  assert.equal((await list()).selected, second.origin);
  assert.deepEqual(await checks(), [{ url: second.origin, reachable: true }]);
  assert.equal((await controller.call('DELETE', route, { url: second.origin })).status, 200);
  await controller.stop();
  await controller.start(config);
  assert.deepEqual((await list()).candidates, [], 'the removed configured candidate stays out of the list');
});

test('a controller can register its first candidate in Connections without editing config.json', async () => {
  const app = await profile('new-devices-controller');
  const route = '/api/device-handover/candidates';
  await app.start();
  assert.equal((await app.call('GET', route)).data.selected, '');
  const added = await app.call('POST', route, { name: 'Workshop', url: 'http://127.0.0.1:9' });
  assert.equal(added.status, 200);
  assert.equal(added.data.role, 'controller');
  assert.equal((await app.call('GET', '/api/status')).data.show, true);
  await app.stop();
  await app.start();
  assert.equal((await app.call('GET', route)).data.selected, 'http://127.0.0.1:9');
  assert.equal((await app.call('DELETE', route, { url: 'http://127.0.0.1:9' })).data.role, null);
});
