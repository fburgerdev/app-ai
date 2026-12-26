import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanup, freePort, installFilingPlugin, until } from './helpers.mjs';

test('an installed Brain connection survives upgrade and can be turned off and on', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-vault-context-'));
  const data = path.join(dir, 'data');
  const libraries = path.join(dir, 'libraries');
  const source = path.join(dir, 'source');
  const checkout = path.join(data, 'brain');
  const plugin = path.join(libraries, 'test', 'vault-context');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(plugin, { recursive: true });
  installFilingPlugin(libraries);
  fs.mkdirSync(data, { recursive: true });
  git(source, 'init', '-b', 'main');
  fs.writeFileSync(path.join(source, 'Reference.md'), 'Notes from outside the app');
  fs.mkdirSync(path.join(source, 'Core', 'Projects'), { recursive: true });
  fs.writeFileSync(path.join(source, 'Core', 'Projects', 'Projects Index.md'), '## Active\n- [[Example project]]\n');
  fs.mkdirSync(path.join(source, 'Core', 'Planning'), { recursive: true });
  fs.writeFileSync(path.join(source, 'Core', 'Planning', 'Index.md'), '## Active\n- [[Custom project]]\n');
  fs.writeFileSync(path.join(source, 'Core', 'Planning', 'Actions.md'), '## Custom project\n- [ ] Call the office\n');
  git(source, 'add', '.');
  git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Add note');
  git(source, 'branch', 'context');
  git(data, 'clone', source, checkout);
  git(checkout, 'remote', 'set-url', 'origin', 'git@github.com:Example/Vault.git');
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ cards: { auto: false }, report: { auto: false }, readLog: true, selfUpdate: false,
    google: { clientId: 'test-client', clientSecret: 'test-secret' } }));
  fs.writeFileSync(path.join(data, 'google-token.json'), JSON.stringify({ refresh_token: 'test-grant', scope: 'https://www.googleapis.com/auth/gmail.readonly' }));
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ includeGmail: false, mailLevel: 42 }));
  fs.writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({ id: 'vault-context', name: 'Vault context', apiVersion: 1 }));
  fs.writeFileSync(path.join(plugin, 'browser.js'), 'export function mount() {}');
  fs.writeFileSync(path.join(plugin, 'server.mjs'), 'export function update(data, action, value) { if (action === "save") return value; }');

  const port = await freePort();
  const url = `http://localhost:${port}`;
  const env = { ...process.env, APP_AI_FAKE: '1', APP_AI_DATA: data, APP_AI_PLUGINS_DIR: libraries, APP_AI_PORT: String(port), APP_AI_DATA_REPO: '',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: `url.${source}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/example/vault.git',
    GIT_CONFIG_KEY_1: `url.${source}.insteadOf`, GIT_CONFIG_VALUE_1: 'git@github.com:Example/Vault.git' };
  delete env.APP_AI_BRAIN_REPO;
  const proc = spawn(process.execPath, [fileURLToPath(new URL('../server/index.js', import.meta.url))], { env, stdio: 'ignore' });
  t.after(() => cleanup(dir, [proc]));
  const get = (route) => fetch(url + route);
  const state = () => get('/api/state').then(r => r.json());
  const note = () => get('/api/vault?link=Reference');
  const put = async (body, id = 'vault-context') => {
    const result = await fetch(url + '/api/plugins/' + id, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(result.status, 200);
  };
  await until(async () => (await state()).brain.brain.ready, 'existing clone recovered');
  assert.equal((await state()).settings.plugins['vault-context'].enabled, true);
  assert.equal((await state()).config.vaultWritable, true);
  assert.equal((await state()).brain.available, false);
  assert.equal((await (await note()).json()).text, 'Notes from outside the app');

  await put({ enabled: false });
  assert.equal((await state()).config.vaultEnabled, false);
  assert.equal((await note()).status, 404);
  await put({ enabled: true });
  await until(async () => (await state()).brain.brain.ready, 'existing clone re-enabled');

  await put({ action: 'save', value: { repo: 'example/vault', branch: 'main', preload: ['Reference.md'] } });
  await until(async () => (await state()).brain.brain.ready, 'same Brain connection ready');
  assert.equal((await state()).config.vaultWritable, true);
  const tree = await (await get('/api/projects')).json();
  assert.ok(tree.groups.some(group => group.projects.some(project => project.name === 'Example project')));
  const start = () => fetch(url + '/api/brain/extract', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  }).then(r => r.json());
  assert.match((await start()).reason, /Enable Brain filing/);
  await put({ enabled: true }, 'brain-filing');
  assert.equal((await state()).brain.available, true);
  assert.equal((await state()).brain.mail, true);
  assert.equal((await state()).brain.includeGmail, false);
  assert.match((await start()).reason, /Nothing new to file/);
  await put({ enabled: false }, 'brain-filing');
  assert.equal((await state()).brain.available, false);
  assert.deepEqual(await (await get('/api/projects')).json(), tree);
  await put({ enabled: true }, 'brain-filing');

  const outlineDir = path.join(libraries, 'test', 'brain-outline');
  fs.mkdirSync(outlineDir, { recursive: true });
  fs.writeFileSync(path.join(outlineDir, 'plugin.json'), JSON.stringify({ id: 'brain-outline', name: 'Brain outline', apiVersion: 1 }));
  fs.writeFileSync(path.join(outlineDir, 'browser.js'), 'export function mount() {}');
  const outline = { projectIndex: 'Planning/Index.md', actions: 'Planning/Actions.md', projects: 'Planning', areas: 'Areas', wakePrompt: 'Prepare {{text}}' };
  fs.writeFileSync(path.join(outlineDir, 'server.mjs'), 'export const outline = ' + JSON.stringify(outline));
  const rescan = () => fetch(url + '/api/plugin-libraries', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: 'example/library', action: 'retry' }),
  });
  assert.equal((await rescan()).status, 200);
  assert.equal((await state()).settings.plugins['brain-outline'].enabled, true);
  const groups = async () => (await (await get('/api/projects')).json()).groups;
  assert.equal((await groups())[0].projects[0].name, 'Custom project');
  const actions = async () => (await (await get('/api/next-actions')).json()).actions;
  assert.equal((await actions())[0].path, 'Core/Planning/Actions.md');
  await put({ enabled: false }, 'brain-outline');
  assert.equal((await state()).brain.outline, false);
  assert.equal((await state()).brain.available, true);
  assert.deepEqual(await groups(), []);
  assert.deepEqual(await actions(), []);
  assert.equal((await note()).status, 200);
  assert.equal((await rescan()).status, 200);
  assert.equal((await state()).settings.plugins['brain-outline'].enabled, false);
  await put({ enabled: true }, 'brain-outline');
  assert.equal((await state()).brain.outline, true);
  assert.equal((await actions())[0].show, 'Call the office');

  const gmailDir = path.join(libraries, 'test', 'gmail');
  fs.mkdirSync(gmailDir, { recursive: true });
  fs.writeFileSync(path.join(gmailDir, 'plugin.json'), JSON.stringify({ id: 'gmail', name: 'Gmail', apiVersion: 1 }));
  fs.writeFileSync(path.join(gmailDir, 'browser.js'), 'export function mount() {}');
  // A run with mail unchecked must not call even the plugin's import query.
  fs.writeFileSync(path.join(gmailDir, 'server.mjs'), 'export const gmail = { scopes: ["gmail.readonly"], tools: ["search"], query() { throw new Error("Unexpected Gmail import"); } };');
  assert.equal((await rescan()).status, 200);
  assert.equal((await state()).settings.plugins.gmail.enabled, true);
  const saveNotes = await fetch(url + '/api/pads/notes', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'A note to file without Gmail' }),
  });
  assert.equal(saveNotes.status, 200);
  assert.equal((await start()).started, true);
  const run = await until(async () => (await state()).brain.last, 'Brain update without Gmail');
  assert.equal(run.status, 'updated');
  assert.equal(run.mailError, '');
  assert.equal((await state()).brain.mailLevel, 42);
  await put({ enabled: false }, 'gmail');
  assert.equal((await state()).brain.mail, false);
  assert.equal((await state()).connections.google.connected, true);
  await put({ enabled: true }, 'gmail');
  assert.equal((await state()).brain.mail, true);

  await put({ action: 'save', value: { repo: 'example/vault', branch: 'context', preload: ['Reference.md'] } });
  await until(async () => (await state()).brain.brain.ready, 'plugin clone ready');
  assert.equal((await state()).config.vaultWritable, false);
  assert.equal((await state()).brain.available, false);
  assert.equal((await state()).brain.outline, false);
  assert.equal((await (await note()).json()).text, 'Notes from outside the app');
  const post = (route, value) => fetch(url + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const { thread } = await (await post('/api/threads', { text: 'Read my vault context', tier: 'cheap' })).json();
  await until(async () => {
    const data = await (await get(`/api/threads/${thread.id}`)).json();
    return data.thread.state === 'ready';
  }, 'thread reply with context');
  const reads = fs.readFileSync(path.join(data, 'reads.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(reads.some(read => read.threadId === thread.id && read.by === 'preload' && read.path === 'Reference.md'));
  const extract = await post('/api/brain/extract', {});
  assert.equal((await extract.json()).started, false);
  assert.ok(fs.existsSync(path.join(checkout, 'Reference.md')));
});
