import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanup, freePort, installFilingPlugin, until } from './helpers.mjs';

test('a registered outline supplies project and action interpretation on an older vault', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-outline-'));
  const data = path.join(dir, 'data');
  const vault = path.join(dir, 'vault');
  const libraries = path.join(dir, 'libraries');
  const plugin = path.join(libraries, 'test', 'brain-outline');
  let proc;
  t.after(() => cleanup(dir, [proc]));
  installFilingPlugin(libraries);

  const notes = {
    'Projects/Projects Index.md': 'Fieldwork/Report',
    'Projects/Report.md': 'on hold',
    'Areas/Fieldwork.md': 'Area note',
    'People/Contact.md': 'Collect feedback',
    'People/People Index.md': 'Exclude this file',
    'Someday.md': 'Later\nReview the old maps',
    'Horizons/30,000 ft Goals.md': 'Fieldwork/Visit three sites',
    'Next Actions.md': 'Report/Phone Alex [[Project contact]]/Phone Alex about the report',
  };
  for (const [name, text] of Object.entries(notes)) {
    const file = path.join(vault, 'Brain', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text + '\n');
  }
  const git = (...args) => execFileSync('git', args, { cwd: vault, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Add old vault notes');

  fs.cpSync(fileURLToPath(new URL('./fixtures/plugin-batch/personal/brain-outline/', import.meta.url)), plugin, { recursive: true });
  fs.renameSync(path.join(plugin, 'server.mjs'), path.join(plugin, 'personal.mjs'));
  fs.writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({ id: 'brain-outline', name: 'Brain outline', apiVersion: 1 }));
  fs.writeFileSync(path.join(plugin, 'browser.js'), 'export function mount() {}');
  fs.writeFileSync(path.join(plugin, 'server.mjs'), `
    import { outline as personal } from './personal.mjs';
    export const outline = { ...personal, parsers: {
      ...personal.parsers,
      parseIndex(text) {
        const [name, project] = text.trim().split('/');
        return [{ name, isArea: true, projects: [{ name: project, about: 'Site report' }] }];
      },
      parseProjectStatus: (text) => text.trim() === 'on hold' ? 'paused' : 'active',
      parsePerson: (text) => ({ about: text.trim(), open: true, group: 'warm', waitsFor: '', contacted: 123 }),
      parseSomeday(text) {
        const item = text.trim().split('\\n')[1];
        return [{ text: item, short: 'Old maps', parked: true, lineIndex: 1 }];
      },
      parseRanks(text) {
        const [name, goal] = text.trim().split('/');
        return new Map([[name, { rank: 1, goal }]]);
      },
      parseNextActions(text) {
        const [project, raw, show] = text.trim().split('/');
        return [{ project, text: raw, show }];
      },
    } };
  `);

  const port = await freePort();
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ port, brainRepo: vault, dataRepo: '', cards: { auto: false }, report: { auto: false } }));
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({
    plugins: { 'brain-outline': { enabled: true }, 'brain-filing': { enabled: true } },
  }));
  proc = spawn(process.execPath, [fileURLToPath(new URL('../server/index.js', import.meta.url))], {
    env: { ...process.env, APP_AI_FAKE: '1', APP_AI_FAKE_SPEED: '0.05', APP_AI_DATA: data, APP_AI_PLUGINS_DIR: libraries, APP_AI_PORT: String(port), APP_AI_BRAIN_REPO: vault, APP_AI_DATA_REPO: '' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const request = (route, method = 'GET', body) => fetch(`http://localhost:${port}/api/${route}`, {
    method, headers: body && { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const get = async (route) => (await request(route)).json();
  await until(async () => (await get('state')).brain.brain.ready, 'old vault checkout ready', 5000);

  const tree = await get('projects');
  assert.equal(tree.groups[0].name, 'Fieldwork');
  assert.equal(tree.groups[0].goal, 'Visit three sites');
  assert.equal(tree.groups[0].projects[0].name, 'Report');
  assert.equal(tree.groups[0].projects[0].paused, true);
  assert.deepEqual(tree.people.map(({ name, about, group }) => ({ name, about, group })), [
    { name: 'Contact', about: 'Collect feedback', group: 'warm' },
  ]);
  const [someday] = tree.someday;
  assert.equal(someday.short, 'Old maps');
  assert.equal(someday.parked, true);
  assert.ok(someday.touched > 0);
  assert.equal('lineIndex' in someday, false);

  const [action] = (await get('next-actions')).actions;
  assert.equal(action.path, 'Brain/Next Actions.md');
  assert.equal(action.show, 'Phone Alex about the report');
  assert.equal((await request('plugins/brain-outline', 'PUT', { enabled: false })).status, 200);
  assert.deepEqual(await get('projects'), { groups: [], missing: true });
  assert.deepEqual(await get('next-actions'), { actions: [], deferred: [] });
  assert.equal((await request('plugins/brain-outline', 'PUT', { enabled: true })).status, 200);

  const response = await request('next-actions/wake', 'POST', { project: action.project, text: action.text });
  assert.equal(response.status, 200);
  const { thread } = await response.json();
  assert.equal(thread.project, 'Report');
  assert.equal(thread.nextAction.text, 'Phone Alex [[Project contact]]');
  assert.equal(thread.nextAction.path, action.path);
  assert.deepEqual((await get('next-actions')).actions, []);
});
