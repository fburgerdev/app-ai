import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mountLegacySleep } from '../public/sleep-legacy.js';
import { inSleepWindow, mount } from './fixtures/plugin-batch/shared/wellbeing/browser.js';
import { cleanup, freePort, until } from './helpers.mjs';

const overnight = { on: true, from: '23:00', to: '07:00' };
const local = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute);

test('sleep hours start inclusively, cross midnight and end at the wake time', () => {
  for (const [when, expected] of [
    [local(26, 22, 59), false], [local(26, 23), true], [local(27, 0), true],
    [local(27, 6, 59), true], [local(27, 7), false],
  ]) assert.equal(inSleepWindow(overnight, when), expected, when.toString());
  assert.equal(inSleepWindow({ ...overnight, on: false }, local(27, 0)), false);
  assert.equal(inSleepWindow({ ...overnight, to: '23:00' }, local(26, 23)), false);
  assert.equal(inSleepWindow({ ...overnight, from: '25:00' }, local(27, 0)), false);
  assert.equal(inSleepWindow({ on: true, from: '00:00', to: '08:00' }, local(27, 0)), true);
});

function browser(t) {
  const h = (tag, attrs, ...children) => ({
    tag, children, classList: { add() {}, toggle() {} }, dataset: {},
    ...attrs, replaceChildren(...next) { this.children = next; },
    focus() {}, remove() { this.removed = true; }, addEventListener() {}, removeEventListener() {},
    querySelector(tag) { return this.children.flatMap(child => child?.tag === tag ? [child] : child?.querySelector?.(tag) || [])[0]; },
  });
  const nodes = [];
  const dom = new EventTarget();
  dom.body = { append: (...els) => nodes.push(...els), classList: { add() {}, remove() {} } };
  dom.querySelector = () => null;
  const previous = globalThis.document;
  globalThis.document = dom;
  t.after(() => { globalThis.document = previous; });
  return { h, nodes, dom };
}

test('the sleep screen wins over a due Pomodoro and leaves Settings reachable', async t => {
  const { h, nodes, dom } = browser(t);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: local(27, 0) });
  let schedule = { ...overnight };
  let data = { phase: 'work', until: Date.now() - 10_000, count: 0 };
  let opened = 0;
  const actions = [];
  const sleepSchedule = {
    read: () => schedule, show: (screen, visible) => { screen.hidden = !visible; },
    openSettings: () => { opened++; },
    save: async (patch) => { schedule = { ...schedule, ...patch }; },
  };
  const context = {
    h, clock: () => '00:00', toast: assert.fail, canCover: () => true, closePickers() {},
    read: () => data, dispatch: async (action, value) => {
      actions.push(action);
      data = { ...data, [action]: value };
    },
  };
  const plugin = mount({ ...context, sleepSchedule });
  const [pomo, sleep] = nodes;
  assert.equal(sleep.hidden, false);
  assert.equal(pomo.hidden, true);
  const control = sleep.querySelector('button');
  assert.deepEqual(control.children, ['Settings']);
  control.onclick();
  assert.equal(opened, 1);
  const body = h('div', {}, { remove() {} });
  body.append = (panel) => body.replaceChildren(panel);
  plugin.settings(body);
  await body.querySelector('input').onchange({ target: { checked: false } });
  assert.deepEqual(actions, ['sleepScreen']);
  assert.deepEqual(schedule, overnight);
  assert.equal(sleep.hidden, true);
  assert.equal(pomo.hidden, false);

  data = { ...data, sleepScreen: true };
  dom.dispatchEvent(new Event('visibilitychange'));
  assert.equal(sleep.hidden, false);
  t.mock.timers.setTime(local(27, 7).getTime() - 1000);
  t.mock.timers.tick(1000);
  assert.equal(sleep.hidden, true);
  assert.equal(pomo.hidden, false);
  t.mock.timers.setTime(local(27, 23).getTime());
  plugin.update();
  plugin.dispose();
  assert.equal(sleep.hidden, true);
  assert.equal(sleep.removed, true);
  assert.equal(pomo.removed, true);
  dom.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(1000);
  assert.equal(sleep.hidden, true);

  const olderHost = mount(context);
  assert.equal(nodes.length, 3, 'a host with no sleep capability still mounts Pomodoro');
  olderHost.dispose();
});

test('legacy coverage ends when the old package is replaced', t => {
  const { h, nodes } = browser(t);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: local(27, 0) });
  const plugin = mountLegacySleep({
    h, clock: () => '00:00', toast: assert.fail,
    sleepSchedule: { read: () => overnight, show: (screen, visible) => { screen.hidden = !visible; } },
  });
  plugin.update();
  assert.equal(nodes[0].hidden, false);
  plugin.dispose();
  assert.equal(nodes[0].hidden, true);
  assert.equal(nodes[0].removed, true);
});

test('the shared Wellbeing package keeps its timer and sleep settings across a restart', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-wellbeing-'));
  const data = path.join(dir, 'data');
  const plugins = path.join(dir, 'plugins');
  const port = await freePort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('APP_AI_')));
  const url = `http://127.0.0.1:${port}`;
  let proc;
  t.after(() => cleanup(dir, [proc]));
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ cards: { auto: false }, report: { auto: false }, selfUpdate: false }));
  fs.cpSync(new URL('./fixtures/plugin-batch/shared/wellbeing/', import.meta.url), path.join(plugins, 'shared', 'wellbeing'), { recursive: true });

  const call = (route, body) => fetch(url + route, body === undefined ? undefined : {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  async function start() {
    proc = spawn(process.execPath, [fileURLToPath(new URL('../server/index.js', import.meta.url))], {
      env: { ...env, APP_AI_FAKE: '1', APP_AI_DATA: data, APP_AI_PLUGINS_DIR: plugins,
        APP_AI_PORT: String(port), APP_AI_BRAIN_REPO: '', APP_AI_DATA_REPO: '' },
      stdio: 'ignore',
    });
    await until(async () => (await call('/api/health')).ok, 'app start');
  }
  const plugin = '/api/plugins/wellbeing';
  await start();
  let state = await (await call('/api/state')).json();
  assert.equal(state.plugins.entries.find(({ id }) => id === 'wellbeing')?.sleepSchedule, true);
  assert.equal((await call('/api/settings', { sleep: overnight })).status, 200);
  assert.equal((await call(plugin, { enabled: true })).status, 200);
  assert.equal((await call(plugin + '/browser.js')).status, 200);
  assert.equal((await call(plugin + '/style.css')).status, 200);
  const timer = (await (await call(plugin, { action: 'start' })).json()).plugin.data;
  assert.equal(timer.phase, 'work');
  const quiet = (await (await call(plugin, { action: 'sleepScreen', value: false })).json()).plugin.data;
  assert.deepEqual(quiet, { ...timer, sleepScreen: false });

  const exit = once(proc, 'exit');
  proc.kill();
  await exit;
  await start();
  state = await (await call('/api/state')).json();
  assert.deepEqual(state.settings.sleep, overnight);
  assert.deepEqual(state.settings.plugins.wellbeing, { enabled: true, data: quiet });
  const off = (await (await call(plugin, { enabled: false })).json()).plugin;
  assert.equal(off.data.phase, 'off');
  assert.equal(off.data.sleepScreen, false);
  assert.equal((await call(plugin + '/browser.js')).status, 404);
  assert.deepEqual((await (await call('/api/state')).json()).settings.sleep, overnight);
});
