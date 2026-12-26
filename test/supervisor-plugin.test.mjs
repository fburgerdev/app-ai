import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-supervisor-plugin-'));
process.env.APP_AI_DATA = path.join(root, 'data');
fs.mkdirSync(process.env.APP_AI_DATA);
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const { mountPlugins } = await import('../server/plugins.js');
const { getState } = await import('../server/state.js');
const { setStandIn } = await import('../server/providers/index.js');
const { supervise } = await import('../server/supervise.js');
const { SUPERVISOR_PLUGIN, initSupervisor, legacySupervisor, supervisorProfile } = await import('../server/supervisor-policy.js');

const noAction = { verdict: 'done', next: 'run', why: '' };
const verdict = { verdict: 'goahead', next: 'hold', why: 'Fixture reason' };
const turn = { reply: 'Assistant reply {{queued}}', queued: ['Queued request'] };

test('the distributable plugin keeps independent preferences in app data and selects which checks run', async (t) => {
  const libraries = path.join(root, 'libraries');
  const fixture = new URL('./fixtures/plugin-batch/shared/supervisor/', import.meta.url);
  fs.cpSync(fixture, path.join(libraries, 'shared', 'supervisor'), { recursive: true });
  const app = express();
  app.use(express.json());
  const plugins = mountPlugins(app, libraries, assert.fail, {
    settingsChanged: (id) => plugins.prepareBackend(id),
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const update = async (patch, expected = 200) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/plugins/supervisor', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    assert.equal(response.status, expected);
    return response.json();
  };

  assert.equal(plugins.catalog().entries[0].id, SUPERVISOR_PLUGIN);
  assert.equal(supervisorProfile(), legacySupervisor);
  initSupervisor(() => plugins.backend(SUPERVISOR_PLUGIN)?.supervisor(getState().plugins[SUPERVISOR_PLUGIN]?.data) ?? null);
  t.after(() => initSupervisor());
  assert.equal(supervisorProfile(), null);
  await update({ enabled: true });
  const backend = plugins.backend(SUPERVISOR_PLUGIN);
  assert.equal(supervisorProfile().prompt, legacySupervisor.prompt);
  assert.deepEqual(backend.normalizeSettings(), { continueWhenNoDecision: true, reviewQueuedNext: true });
  assert.equal(backend.update({}, 'continueWhenNoDecision', 'false'), undefined);
  assert.equal(backend.update({}, 'unknown', false), undefined);

  const calls = [];
  setStandIn('claude', { run: async params => {
    calls.push(params);
    return { finalText: JSON.stringify(verdict) };
  } });
  t.after(() => setStandIn('claude', null));

  assert.deepEqual(await supervise(turn), verdict);
  assert.match(calls[0].prompt, /Checks requested: continuation and queued messages/);
  assert.match(calls[0].prompt, /Assistant reply \{\{queued\}\}/, 'substitution does not rewrite quoted data');
  assert.match(calls[0].prompt, /already authorized work/);
  assert.match(calls[0].prompt, /approve any external action still needs the user's decision/);
  assert.match(calls[0].prompt, /a queued message answers the question/);
  assert.doesNotMatch(calls[0].prompt, /Florian|Gmail|vault/);
  assert.equal(calls[0].mode, 'plain');
  assert.equal(calls[0].mcpServers, undefined);

  await update({ action: 'continueWhenNoDecision', value: false });
  assert.deepEqual(await supervise(turn), { ...verdict, verdict: 'done' });
  assert.match(calls.at(-1).prompt, /Checks requested: queued messages\./);
  assert.match(calls.at(-1).prompt, /Queued request/);
  assert.deepEqual(await supervise({ reply: turn.reply }), noAction);
  assert.equal(calls.length, 2, 'queue review has no call when the queue is empty');

  await update({ action: 'reviewQueuedNext', value: false });
  assert.deepEqual(await supervise(turn), noAction);
  assert.equal(calls.length, 2, 'neither setting is on');

  await update({ action: 'continueWhenNoDecision', value: true });
  assert.deepEqual(await supervise(turn), { ...verdict, next: 'run' });
  assert.match(calls.at(-1).prompt, /Checks requested: continuation\./);
  assert.doesNotMatch(calls.at(-1).prompt, /Queued request/);
  assert.deepEqual(await supervise({ ...turn, continueWhenNoDecision: false }), noAction);
  assert.equal(calls.length, 3, 'the runner can rule out a check for this turn');

  await update({ enabled: false });
  await update({ action: 'reviewQueuedNext', value: true }, 409);
  assert.equal(supervisorProfile(), null);
  assert.deepEqual(await supervise(turn), noAction);
  assert.equal(calls.length, 3, 'no model call while the plugin is off');
  const saved = JSON.parse(fs.readFileSync(path.join(process.env.APP_AI_DATA, 'state.json'), 'utf8'));
  assert.deepEqual(saved.plugins.supervisor, {
    enabled: false,
    data: { continueWhenNoDecision: true, reviewQueuedNext: false },
  });
  await update({ enabled: true });
  assert.equal(supervisorProfile().reviewQueuedNext, false);
});

test('Supervisor falls back to ordinary queue handling when selection or model evaluation fails', async (t) => {
  const text = JSON.stringify(verdict);
  let result;
  setStandIn('claude', {
    friendlyError: message => message,
    async run() {
      if (result instanceof Error) throw result;
      return result;
    },
  });
  t.after(() => setStandIn('claude', null));
  t.after(() => initSupervisor());

  for (const failed of [
    { finalText: 'cannot classify this' },
    { finalText: '{"verdict":["goahead"],"next":["hold"]}' },
    { finalText: text, error: 'model stopped' },
    { finalText: text, aborted: true },
    { finalText: text, limit: { until: Date.now() + 1000 } },
    new Error('test model unavailable'),
  ]) {
    result = failed;
    assert.deepEqual(await supervise(turn), noAction);
  }

  initSupervisor(() => { throw new Error('backend unavailable'); });
  assert.equal(supervisorProfile(), null);
  assert.deepEqual(await supervise(turn), noAction);
});
