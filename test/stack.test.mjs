// Stacks (Florian, 29-11-2026): a lead thread cuts the work into hidden subthreads, each in a
// worktree of its own; their branches go into the stack's branch one at a time (a clash fixed
// by the one that came second), and once all are in, the stack goes into main as one piece.
// The subthreads are only watched, never filed, and go once the lead is closed. Against the
// stand-in Claude and bare repos on disk playing GitHub.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { outside } from '../server/stack.js';
import { cleanup, freePort, until } from './helpers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('a task\'s files: paths, folders and globs', () => {
  const files = ['client/a.ts', 'client/ui/b.ts', 'server/talk.ts', 'server/engine.ts', 'README.md'];
  assert.deepEqual(outside(files, ['client/**', 'server/talk.ts']), ['server/engine.ts', 'README.md']);
  assert.deepEqual(outside(files, ['client/', 'server/*.ts']), ['README.md']);
  assert.deepEqual(outside(files, ['client']), ['server/talk.ts', 'server/engine.ts', 'README.md'], 'a folder named without a slash holds its files');
  assert.deepEqual(outside(files, []), [], 'no files named: nothing is outside');
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-stack-'));
const hub = path.join(dir, 'hub');
const data = path.join(dir, 'data');
const port = await freePort();
const base = `http://localhost:${port}`;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

function bare(name, files) {
  const remote = path.join(hub, 'fburgerdev', `${name}.git`);
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  git(dir, 'init', '--bare', '-b', 'main', remote);
  const seed = path.join(dir, `seed-${name}`);
  git(dir, 'clone', remote, seed);
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(seed, f)), { recursive: true });
    fs.writeFileSync(path.join(seed, f), text);
  }
  git(seed, 'checkout', '-B', 'main');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-m', 'seed');
  git(seed, 'push', 'origin', 'main');
  return remote;
}
const vault = bare('brain', { 'CLAUDE.md': '# vault\n', 'Claude/Instructions.md': '# Instructions\n', 'Core/Projects/Projects Index.md': '# Projects Index\n\n## No area\n' });
const game = bare('game', { 'README.md': '# game\n', '.gitignore': 'node_modules/\n' });

fs.mkdirSync(data, { recursive: true });
fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ port, brainRepo: vault, dataRepo: '', repoBase: hub, cards: { auto: false }, autoMerge: true, repoWaitMs: 1500, limits: { checkMs: 500 }, stack: { checkMs: 700 }, autoRetry: { mergeFixDelayMs: 300 } }));
const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
  env: { ...process.env, APP_AI_FAKE: '1', APP_AI_FAKE_SPEED: '0.05', APP_AI_DATA: data, APP_AI_FAKE_GITHUB: '1' },
  stdio: ['ignore', fs.openSync(path.join(dir, 'server.log'), 'w'), fs.openSync(path.join(dir, 'server.log'), 'a')],
});
test.after(async () => {
  server.kill();
  if (process.env.KEEP) console.log(fs.readFileSync(path.join(dir, 'server.log'), 'utf8'));
  return cleanup(dir, [server]);
});

const call = async (method, url, body) => {
  const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, data: parsed };
};
const thread = async (id) => (await call('GET', `/api/threads/${id}`)).data;
const ready = (id) => until(async () => { const t = await thread(id); return t.thread.state === 'ready' ? t : null; }, `thread ${id} ready`, 45000);
const send = (id, text) => call('POST', `/api/threads/${id}/messages`, { text });
const all = async () => (await call('GET', '/api/state')).data.threads;
const subsOf = async (id) => (await all()).filter((t) => t.stackOf === id && t.kind === 'stack-task');
const onBranch = (ref) => { try { return git(game, 'ls-tree', '--name-only', ref).split('\n').filter(Boolean); } catch { return []; } };
const branches = () => git(game, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean);
const said = async (id) => (await thread(id)).messages.map((m) => m.text || (m.parts || []).map((p) => p.text || '').join('')).join('\n');

test('the app is up', async () => {
  await until(async () => { try { return (await call('GET', '/api/state')).data.brain.brain.ready; } catch { return false; } }, 'brain cloned', 45000);
});

let lead;
test('a lead starts two subthreads and waits; their work goes into the stack\'s branch, then into main as one', async () => {
  lead = (await call('POST', '/api/threads', { text: 'Lead of the game' })).data.thread;
  await ready(lead.id);
  await send(lead.id, 'STACK-REPO=game STACK-TASKS=alpha,beta STACK-WAIT build');
  const subs = await until(async () => { const s = await subsOf(lead.id); return s.length === 2 ? s : null; }, 'two subthreads', 30000);
  for (const s of subs) {
    assert.equal(s.hidden, true, 'not in the inbox');
    assert.match(s.stackBase, /^stack\/lead-of-the-game-/);
  }
  const branch = subs[0].stackBase;
  assert.ok(branches().includes(branch), 'the stack\'s branch is on GitHub');
  // The lead waits, out of the inbox, until a subthread finishes.
  const waiting = await until(async () => { const t = (await thread(lead.id)).thread; return t.held?.kind === 'stack' || /subthread "(alpha|beta)"/.test(await said(lead.id)) ? t : null; }, 'the lead waits for its stack', 30000);
  assert.equal(waiting.state, 'working');
  // He cannot write into a subthread: he tells the lead.
  assert.equal((await send(subs[0].id, 'hello')).status, 409);
  // Both tasks land in the stack's branch, and from there in main, with one merge of the stack.
  await until(async () => ['CHANGED-BY-alpha.md', 'CHANGED-BY-beta.md'].every((f) => onBranch('main').includes(f)), 'both tasks in main', 120000);
  const log = git(game, 'log', '--format=%s', 'main');
  assert.match(log, /Merge "Merge: Lead of the game"/, 'the stack went into main as one merge');
  assert.match(log, /Merge "alpha"/);
  assert.match(log, /Merge "beta"/);
  assert.ok(!git(game, 'log', '--first-parent', '--format=%s', 'main').includes('Merge "alpha"'), 'no task went into main on its own');
  await until(async () => /merged the stack \(2 tasks/.test(await said(lead.id)), 'the lead is told', 30000);
  const text = await said(lead.id);
  assert.match(text, /The app: the subthread "(alpha|beta)" is in the stack's branch/, 'the lead hears of each subthread with its report');
  assert.ok(!branches().includes(branch), 'the stack\'s branch is gone once merged');
  const t = await thread(lead.id);
  assert.equal(t.stack.state, 'merged');
  assert.deepEqual(t.stack.tasks.map((x) => x.state).sort(), ['merged', 'merged']);
});

test('a clash between two subthreads is fixed by the one that came second', async () => {
  const L = (await call('POST', '/api/threads', { text: 'Clash lead' })).data.thread;
  await ready(L.id);
  await send(L.id, 'STACK-REPO=game STACK-CLASH STACK-TASKS=one,two STACK-WAIT build');
  await until(async () => onBranch('main').includes('CHANGED-BY-STACK.md') && (await thread(L.id)).stack?.state === 'merged', 'the clashing stack in main', 150000);
  const subs = await subsOf(L.id);
  const notes = (await Promise.all(subs.map((s) => said(s.id)))).join('\n');
  assert.match(notes, /clashes with this branch/, 'the second one clashed');
  assert.match(notes, /merged the branch .* into stack\//, 'and went into the stack\'s branch after its fix');
});

test('the subthreads are saved nowhere: closing the lead removes them', async () => {
  const before = await subsOf(lead.id);
  assert.equal(before.length, 2);
  await ready(lead.id);
  assert.equal((await call('POST', `/api/threads/${lead.id}/state`, { state: 'done' })).status, 200);
  await until(async () => (await subsOf(lead.id)).length === 0, 'the subthreads go with the closed lead', 30000);
  for (const s of before) assert.ok(!fs.existsSync(path.join(data, 'threads', s.id)), 'their folders too');
});
