import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanup, freePort, until } from './helpers.mjs';

const server = fileURLToPath(new URL('../server/index.js', import.meta.url));
const appEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('APP_AI_')));
const scope = name => `https://www.googleapis.com/auth/${name}`;
const calendarScope = scope('calendar.events');
const gmailScope = scope('gmail.modify');
const gmailScopes = [scope('gmail.readonly'), scope('gmail.compose'), gmailScope];

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-feature-plugins-'));
  const data = path.join(dir, 'data');
  const libraries = path.join(dir, 'libraries');
  const tokenPath = path.join(data, 'google-token.json');
  const port = await freePort();
  let proc;
  fs.mkdirSync(data);
  t.after(() => cleanup(dir, [proc]));

  const request = (route, method = 'GET', body) => fetch(`http://127.0.0.1:${port}${route}`, {
    method, redirect: 'manual', headers: body && { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const state = async () => (await request('/api/state')).json();
  const toggle = async (id, enabled) => {
    const res = await request(`/api/plugins/${id}`, 'PUT', { enabled });
    assert.equal(res.status, 200, id);
    assert.equal((await res.json()).plugin.enabled, enabled);
  };
  const config = ({ auto = false } = {}) => fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
    cards: { auto }, google: { clientId: 'test-client', clientSecret: 'test-secret' }, selfUpdate: false, startGraceMs: 0,
  }));
  config();

  return {
    dir, data, tokenPath, config, request, state, toggle,
    stage: (library, id) => fs.cpSync(new URL(`./fixtures/plugin-batch/${library}/${id}/`, import.meta.url), path.join(libraries, library, id), { recursive: true }),
    async start({ fake = false, vault = '', preload } = {}) {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        const stopped = once(proc, 'exit');
        proc.kill();
        await stopped;
      }
      proc = spawn(process.execPath, [...(preload ? ['--import', preload] : []), server], {
        env: {
          ...appEnv, APP_AI_DATA: data, APP_AI_PLUGINS_DIR: libraries, APP_AI_PORT: String(port),
          APP_AI_FAKE: fake ? '1' : '0', APP_AI_FAKE_SPEED: '0.05', APP_AI_BRAIN_REPO: vault, APP_AI_DATA_REPO: '',
        },
        stdio: 'ignore',
      });
      await until(async () => (await request('/api/health')).ok, 'plugin inbox');
    },
    async scopes() {
      const response = await request('/auth/google');
      assert.equal(response.status, 302);
      return new URL(response.headers.get('location')).searchParams.get('scope').split(' ');
    },
    async make() {
      assert.equal((await request('/api/cards/make', 'POST', {})).status, 200);
      return until(async () => {
        const s = await state();
        return s.cards.running ? null : s;
      }, 'card run finished');
    },
  };
}

function cardStandIn(app) {
  const filename = path.join(app.dir, 'stand-in.mjs');
  const start = new Date(Date.now() + 26 * 3600_000).toISOString();
  const record = path.join(app.dir, 'card-run.json');
  fs.writeFileSync(filename, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { setHttp } from ${JSON.stringify(new URL('../server/google.js', import.meta.url).href)};
    import { setStandIn } from ${JSON.stringify(new URL('../server/providers/index.js', import.meta.url).href)};

    setHttp(async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.match(url, /\\/calendars\\/primary\\/events\\?/);
      return Response.json({ items: [{ id: 'conference', start: { dateTime: ${JSON.stringify(start)} } }] });
    });

    setStandIn('claude', {
      friendlyError: message => message,
      async run({ prompt, cwd, artifactsDir, mcpServers }) {
        const tools = mcpServers?.google?.tools.map(tool => tool.name) || [];
        fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ prompt, cwd, artifactsDir, tools }));
        const cards = [
          { type: 'proposal', title: 'Plan the workshop', key: 'proposal:workshop' },
          { type: 'opportunity', channel: 'linkedin', title: 'Outreach', key: 'opportunity:contact' },
          { type: 'chase', channel: 'mail', title: 'Chase', key: 'chase:contact' },
          { type: 'prep', title: 'Conference', key: 'prep:conference', start: ${JSON.stringify(start)} },
        ];
        for (const card of cards) fs.writeFileSync(path.join(artifactsDir, card.type + '.json'), JSON.stringify({ text: 'Fixture brief.', ...card }));
        return { text: 'Made test cards.', error: '' };
      },
    });
  `);
  return { preload: filename, readRun: () => JSON.parse(fs.readFileSync(record, 'utf8')), start };
}

test('Calendar discovers an existing grant, preserves an off switch and leaves Gmail usable', async t => {
  const app = await fixture(t);
  const token = JSON.stringify({ refresh_token: 'fixture-grant', scope: `${calendarScope} ${gmailScope}` });
  fs.writeFileSync(app.tokenPath, token);
  await app.start();
  let s = await app.state();
  assert.equal(s.connections.google.calendarConnected, true, 'old grant works before library update');
  assert.equal(s.settings.plugins.calendar, undefined);

  app.stage('shared', 'calendar');
  await app.start();
  s = await until(async () => {
    const current = await app.state();
    return current.settings.plugins.calendar?.enabled && current.connections.google.calendarConnected ? current : null;
  }, 'existing grant migrated');
  assert.deepEqual(s.plugins.entries.map(entry => entry.id), ['calendar']);
  assert.deepEqual(await app.scopes(), [...gmailScopes, calendarScope]);

  await app.toggle('calendar', false);
  assert.deepEqual(await app.scopes(), gmailScopes);
  await app.start();
  s = await app.state();
  assert.equal(s.settings.plugins.calendar.enabled, false);
  assert.equal(s.connections.google.calendarEnabled, false);
  assert.equal(s.connections.google.gmailConnected, true);
  assert.equal(fs.readFileSync(app.tokenPath, 'utf8'), token);
  await app.toggle('calendar', true);
  assert.equal((await app.state()).connections.google.calendarConnected, true);
});

test('standalone plugins opt in, and Calendar discovers events independently of Opportunities', async t => {
  const app = await fixture(t);
  const { preload, readRun, start } = cardStandIn(app);
  app.stage('shared', 'calendar');
  app.stage('shared', 'opportunities');
  app.stage('personal', 'opportunity-rules');
  await app.start({ preload });
  let s = await app.state();
  assert.equal(s.config.vaultWritable, false);
  assert.deepEqual(s.plugins.entries.map(entry => entry.id).sort(), ['calendar', 'opportunities', 'opportunity-rules']);
  assert.deepEqual(s.plugins.errors, []);
  assert.deepEqual(s.settings.plugins, {});
  const signIn = await app.request('/auth/google');
  assert.equal(signIn.status, 409);
  assert.match(await signIn.text(), /Enable Calendar or Gmail/);
  assert.equal((await app.request('/api/cards/make', 'POST', {})).status, 409);
  await app.toggle('calendar', true);
  assert.deepEqual(await app.scopes(), [calendarScope]);
  await app.toggle('calendar', false);

  await app.toggle('opportunities', true);
  await app.toggle('opportunity-rules', true);
  s = await app.make();
  assert.equal(s.cards.opportunities, true);
  assert.equal(s.cards.chases, false, 'personal policy requires a compatible vault');
  assert.deepEqual(s.threads.map(thread => thread.card?.type), ['proposal']);
  const sharedOnly = readRun();
  assert.equal(sharedOnly.cwd, sharedOnly.artifactsDir);
  assert.deepEqual(sharedOnly.tools, []);
  assert.match(sharedOnly.prompt, /Skip outreach this run/);
  assert.match(sharedOnly.prompt, /calendar is not available/);
  await app.toggle('opportunities', false);
  await app.toggle('calendar', true);
  fs.writeFileSync(app.tokenPath, JSON.stringify({
    refresh_token: 'fixture-grant', access_token: 'fixture-access', expires: Date.now() + 3600_000, scope: calendarScope,
  }));
  app.config({ auto: true });
  await app.start({ preload });
  s = await until(async () => {
    const current = await app.state();
    return !current.cards.running && current.threads.some(thread => thread.kind === 'event') ? current : null;
  }, 'automatic calendar-only run');
  assert.equal(s.cards.opportunities, false);
  assert.equal(s.threads.filter(thread => thread.kind === 'card').length, 1, 'only the prior proposal remains');
  const events = s.threads.filter(thread => thread.kind === 'event').map(thread => thread.id);
  const persisted = JSON.parse(fs.readFileSync(path.join(app.data, 'cards', 'state.json'), 'utf8'));
  assert.ok(persisted.lastLook >= persisted.lastRun);
  assert.deepEqual(persisted.seenEntries, [`conference ${start}`]);
  assert.deepEqual(readRun().tools, ['calendar_list']);
  assert.match(readRun().prompt, /List Google Calendar/);
  await app.toggle('calendar', false);
  await app.start({ preload });
  assert.deepEqual((await app.state()).threads.filter(thread => thread.kind === 'event').map(thread => thread.id), events);
});

function seedVault(app) {
  const vault = path.join(app.dir, 'seed');
  fs.mkdirSync(vault);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: vault, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'test vault');
  return vault;
}

const readyBrain = app => until(async () => {
  const current = await app.state();
  return current.brain.brain.ready ? current : null;
}, 'writable Brain ready');

test('a writable Brain retains legacy cards while the libraries are updated in stages', async t => {
  const app = await fixture(t);
  const vault = seedVault(app);
  const start = () => app.start({ fake: true, vault });
  await start();
  assert.equal((await readyBrain(app)).cards.chases, true);
  app.stage('shared', 'opportunities');
  await start();
  let s = await readyBrain(app);
  assert.equal(s.settings.plugins.opportunities.enabled, true);
  assert.equal(s.cards.chases, true, 'shared library can be updated first');
  const chaseOnly = await app.request('/api/settings', 'PUT', { seekOpportunities: false });
  assert.equal(chaseOnly.status, 200);
  s = await app.make();
  assert.deepEqual(s.threads.filter(thread => thread.kind === 'card').map(thread => thread.card.type), ['chase']);

  app.stage('personal', 'opportunity-rules');
  await start();
  s = await readyBrain(app);
  assert.equal(s.settings.plugins['opportunity-rules'].enabled, true);
  await app.toggle('opportunity-rules', false);
  await app.toggle('opportunities', false);
  await app.toggle('opportunities', true);
  await start();
  s = await readyBrain(app);
  assert.equal(s.settings.plugins['opportunity-rules'].enabled, false);
  assert.equal(s.cards.chases, false);
  assert.equal((await app.request('/api/cards/make', 'POST', {})).status, 409);
});

test('personal off takes precedence before shared Opportunities is first discovered', async t => {
  const app = await fixture(t);
  const vault = seedVault(app);
  app.stage('personal', 'opportunity-rules');
  await app.start({ fake: true, vault });
  let s = await readyBrain(app);
  assert.equal(s.settings.plugins.opportunities, undefined);
  assert.equal(s.settings.plugins['opportunity-rules'].enabled, true);
  await app.toggle('opportunity-rules', false);
  assert.equal((await app.state()).cards.chases, false);

  app.stage('shared', 'opportunities');
  await app.start({ fake: true, vault });
  s = await readyBrain(app);
  assert.equal(s.settings.plugins.opportunities.enabled, true);
  assert.equal(s.settings.plugins['opportunity-rules'].enabled, false);
  assert.equal(s.cards.chases, false);
});
