import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  HANDOVER_PLUGIN, handoverBootState, handoverProtocolConfig,
  normalizeHandoverConfig, selectHandoverPolicy,
} from '../server/handover-policy.js';
import { mount } from './fixtures/plugin-batch/shared/device-handover/browser.js';

const controller = normalizeHandoverConfig({
  deviceHandover: { role: 'controller', peerUrl: 'HTTPS://inbox.example.net:443/' },
});
const receiver = normalizeHandoverConfig({
  deviceHandover: { role: 'receiver', localName: '  Study  ', peerName: 'Workshop' },
});
const pluginReady = { preference: true, installed: true, dataSyncEnabled: true };

test('controller and receiver use device-local topology with generic defaults', () => {
  assert.equal(controller.role, 'controller');
  assert.equal(receiver.role, 'receiver');
  assert.deepEqual(handoverProtocolConfig(controller), {
    hubHandover: true, remote: 'https://inbox.example.net',
    localName: 'This device', remoteName: 'Other device',
  });
  assert.deepEqual(handoverProtocolConfig(receiver), {
    hubHandover: true, remote: '', localName: 'Study', remoteName: 'Workshop',
  });
  for (const peerUrl of ['http://10.12.0.4:4319', 'https://[fd00::4]:4319', 'http://127.0.0.1:4912']) {
    assert.equal(normalizeHandoverConfig({ deviceHandover: { role: 'controller', peerUrl } }).peerUrl, peerUrl);
  }
});

test('malformed or conflicting settings fail without returning standalone topology', () => {
  for (const peerUrl of [undefined, 7, '', 'peer.test', 'file:///peer', 'https:/peer.test',
    'https://user:pass@peer.test', 'http://peer.test/home', 'http://peer.test/?', 'http://peer.test/#',
    'https://peer.test\\path', 'http://peer.test:98765']) {
    assert.throws(() => normalizeHandoverConfig({ deviceHandover: { role: 'controller', peerUrl } }), /peerUrl.*origin/);
  }
  assert.throws(() => normalizeHandoverConfig({ deviceHandover: null }), /configuration object/);
  assert.throws(() => normalizeHandoverConfig({ deviceHandover: { role: 'worker' } }), /role/);
  assert.throws(() => normalizeHandoverConfig({ deviceHandover: { role: 'receiver', peerUrl: '' } }), /belongs on the controller/);
  assert.throws(() => normalizeHandoverConfig({ deviceHandover: { role: 'receiver', localName: 3 } }), /localName/);
  assert.throws(() => normalizeHandoverConfig({ deviceHandover: { role: 'receiver', peerURL: 'https://peer.test' } }), /Unknown/);
  assert.throws(() => normalizeHandoverConfig({ deviceHandover: { role: 'receiver' }, remote: 'https://peer.test' }), /conflicts/);
  assert.throws(() => normalizeHandoverConfig({ deviceHandover: { role: 'receiver' }, hubHandover: false }), /conflicts/);
});

test('legacy topology keeps names, protocol mode, and initial opt-in', () => {
  const old = normalizeHandoverConfig({ remote: ' https://peer.test/// ', localName: 'Laptop', remoteName: 'Pi' });
  assert.equal(old.source, 'legacy');
  assert.deepEqual(handoverProtocolConfig(old), {
    hubHandover: false, remote: 'https://peer.test', localName: 'Laptop', remoteName: 'Pi',
  });
  assert.equal(selectHandoverPolicy(old, { dataSyncEnabled: true }).canStart, true);
  assert.equal(selectHandoverPolicy(old, { ...pluginReady, preference: false }).canStart, false);
  assert.equal(selectHandoverPolicy(old, { ...pluginReady, preference: null }).canStart, false);
  const takingBack = handoverBootState(old, { choice: 'local', handedOverAt: 123 });
  assert.equal(takingBack.startsAsBridge, true);
  assert.equal(takingBack.inProgress, true);
  const oldHub = normalizeHandoverConfig({ hubHandover: true, remote: '' });
  assert.equal(oldHub.role, 'receiver');
  assert.equal(oldHub.durable, true);
  assert.equal(handoverBootState(oldHub, { hubActive: true }).receiverActive, true);
  const migrated = normalizeHandoverConfig({
    hubHandover: true, remote: 'https://peer.test', localName: 'Laptop',
    deviceHandover: { role: 'controller', peerUrl: 'https://peer.test', peerName: 'Peer' },
  });
  assert.equal(migrated.localName, 'Laptop');
  assert.equal(migrated.peerName, 'Peer');
});

test('a configured controller starts transfers only when enabled and ready', () => {
  const standalone = normalizeHandoverConfig({ dataRepo: 'ssh://private.example/backup.git' });
  assert.equal(handoverBootState(standalone).restoreOnBoot, true);
  assert.equal(selectHandoverPolicy(standalone, pluginReady).canStart, false);
  assert.equal(selectHandoverPolicy(controller, pluginReady).canStart, true);
  for (const missing of [{ preference: false }, { preference: undefined }, { installed: false }, { dataSyncEnabled: false }]) {
    assert.equal(selectHandoverPolicy(controller, { ...pluginReady, ...missing }).canStart, false);
  }
  assert.equal(selectHandoverPolicy(controller, { ...pluginReady, switching: true }).canTurnOff, false);
});

test('saved bridge and pending requests survive missing settings or libraries', () => {
  for (const record of [
    { choice: 'remote', handedOverAt: 123 },
    { choice: 'local', handedOverAt: 123 },
    { choice: 'remote', handedOverAt: 0 },
  ]) {
    const boot = handoverBootState(controller, record);
    assert.equal(boot.startsAsBridge, record.handedOverAt > 0);
    assert.equal(boot.restoreOnBoot, false);
    assert.equal(boot.inProgress, boot.choice !== boot.active);
    for (const preference of [undefined, false, true]) {
      assert.deepEqual(selectHandoverPolicy(controller, { ...boot, preference }), {
        canStart: false, keepRecovery: true, canTakeBack: record.choice === 'remote' && !boot.inProgress, canTurnOff: false,
      });
    }
  }
  const returned = handoverBootState(controller, { choice: 'local', handedOverAt: 0 });
  assert.equal(returned.restoreOnBoot, true);
  assert.equal(selectHandoverPolicy(controller, returned).canTurnOff, true);
  const oldTimestamp = handoverBootState(controller, { handedOverAt: 123 });
  assert.equal(oldTimestamp.choice, 'remote');
  assert.equal(oldTimestamp.restoreOnBoot, false);
});

test('a configured receiver stays in standby until activated and keeps its saved ownership', () => {
  for (const record of [{}, { hubActive: false }, { hubActive: true }]) {
    const active = record.hubActive === true;
    const boot = handoverBootState(receiver, record);
    assert.equal(boot.receiverActive, active);
    assert.equal(boot.active, active ? 'local' : 'remote');
    assert.equal(boot.restoreOnBoot, active);
    for (const preference of [undefined, false, true]) {
      const policy = selectHandoverPolicy(receiver, { ...boot, ...pluginReady, preference });
      assert.equal(policy.canStart, false);
      assert.equal(policy.canTurnOff, !active);
    }
  }
});

test('incompatible and malformed saved owners stop startup', () => {
  for (const record of [null, [], { hubActive: 'false' }, { choice: 'auto' }, { handedOverAt: null },
    { choice: 'local', hubActive: false }]) {
    assert.throws(() => handoverBootState(controller, record), /Invalid link.json/);
  }
  assert.throws(() => handoverBootState(receiver, { choice: 'local' }), /conflicts/);
  assert.throws(() => handoverBootState(controller, { hubActive: false }), /conflicts/);
  assert.throws(() => handoverBootState(normalizeHandoverConfig({}), { hubActive: false }), /conflicts/);
  assert.throws(() => handoverBootState(normalizeHandoverConfig({}), { choice: 'remote', handedOverAt: 123 }), /conflicts/);
});

test('the browser-only API v1 package displays local pairing status and opens Connections', async () => {
  const manifest = JSON.parse(readFileSync(new URL('./fixtures/plugin-batch/shared/device-handover/plugin.json', import.meta.url), 'utf8'));
  assert.equal(manifest.apiVersion, 1);
  assert.equal(manifest.id, HANDOVER_PLUGIN);
  const h = (tag, props, ...children) => Object.assign({ tag, children }, props);
  const body = { append(...children) { this.children = children; } };
  let endpoint, opened;
  const view = mount({
    h, openSettings: tab => { opened = tab; },
    readLocal: async route => {
      endpoint = route;
      return { role: 'controller', localName: 'Studio', peerName: 'Desk',
        active: 'remote', online: false, sharedDataConfigured: true };
    },
  });
  view.settings(body);
  await Promise.resolve();
  assert.equal(endpoint, '/api/device-handover');
  assert.equal(body.children[0].textContent, 'Desk owns the inbox. Desk is unreachable.');
  assert.match(body.children[1].textContent, /controller’s inbox status menu/);
  body.children[2].children[1].onclick();
  assert.equal(opened, 'connections');
  view.dispose();
});
