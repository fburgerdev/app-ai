// A thread on ChatGPT (providers/codexthread.js) against a stand-in for `codex app-server`
// that speaks its JSON lines: the app's answers to approvals follow policy.js, its tools
// are called back, text streams, a message added mid-turn goes in, a lost session reads
// as lost. And which AI a thread's turn runs on (runner.js threadProvider). No real model
// is asked anything.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { runThread, decide, innerCommand, readPaths, toDynamicTools } from '../server/providers/codexthread.js';
import { buildPolicy } from '../server/policy.js';
import { setSecrets } from '../server/secrets.js';
import { defineServer, defineTool, ok } from '../server/mcptools.js';
import { cleanQuick, allTiers } from '../server/state.js';
import { threadProvider } from '../server/providers/index.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-codexthread-'));
const vault = path.join(dir, 'vault');
const artifacts = path.join(dir, 'artifacts');
const work = path.join(dir, 'work');
for (const d of [vault, artifacts, work]) fs.mkdirSync(d, { recursive: true });
const outside = path.join(dir, 'secret-key.txt');

// The stand-in: after turn/start it changes a file in the artifacts folder, one in the
// vault, reads a file outside, calls the app's tool, streams a reply naming what the app
// allowed, and ends the turn. "SLOW" in the prompt: it waits for a steer first.
const server = path.join(dir, 'fake-app-server.cjs');
fs.writeFileSync(server, `
const rl = require('readline').createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let seq = 1000; const waits = new Map();
const ask = (method, params) => new Promise((r) => { const id = ++seq; waits.set(id, r); out({ id, method, params }); });
const note = (method, params) => out({ method, params });
let steered = null; let onSteer = null;
rl.on('line', async (line) => {
  const m = JSON.parse(line);
  if (m.id != null && !m.method) { const r = waits.get(m.id); waits.delete(m.id); r && r(m.result || m.error); return; }
  if (m.method === 'initialize') return out({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'initialized') return;
  if (m.method === 'thread/resume') {
    if (m.params.threadId === 'gone') return out({ id: m.id, error: { code: -32600, message: 'no rollout found for thread id gone' } });
    return out({ id: m.id, result: { thread: { id: m.params.threadId } } });
  }
  if (m.method === 'thread/start') {
    process.stderr.write('TOOLS ' + JSON.stringify(m.params.dynamicTools) + '\\n');
    return out({ id: m.id, result: { thread: { id: 'th-codex' } } });
  }
  if (m.method === 'turn/steer') { steered = steered || m.params.input[0].text; out({ id: m.id, result: { turnId: 'tu-1' } }); onSteer && onSteer(); return; }
  if (m.method === 'turn/interrupt') { out({ id: m.id, result: {} }); note('turn/completed', { threadId: 'th-codex', turn: { id: 'tu-1', status: 'interrupted', error: null } }); return; }
  if (m.method !== 'turn/start') return out({ id: m.id, result: {} });
  out({ id: m.id, result: { turn: { id: 'tu-1' } } });
  const tid = m.params.threadId;
  const prompt = m.params.input[0].text;
  note('turn/started', { threadId: tid, turn: { id: 'tu-1' } });
  if (/SLOW/.test(prompt)) await new Promise((r) => { onSteer = r; });
  const said = [];
  if (prompt === 'secret-check') {
    const invoke = async (script) => ask('item/tool/call', { threadId: tid, turnId: 'tu-1', callId: 'probe', namespace: 'app', tool: 'run_workbench_script', arguments: { script, secrets: ['dummy'] } });
    for (const script of ['probe.cjs', '../probe.cjs']) {
      const result = await invoke(script);
      said.push(String(result.success) + ' ' + result.contentItems[0].text);
    }
  }
  const change = async (id, file) => {
    note('item/started', { threadId: tid, item: { type: 'fileChange', id, changes: [{ path: file, kind: { type: 'add' }, diff: 'x' }], status: 'inProgress' } });
    const a = await ask('item/fileChange/requestApproval', { threadId: tid, turnId: 'tu-1', itemId: id });
    said.push(id + '=' + a.decision);
    note('item/completed', { threadId: tid, item: { type: 'fileChange', id, changes: [], status: 'completed' } });
  };
  await change('art', ${JSON.stringify(path.join(artifacts, 'Mail.md'))});
  await change('vault', ${JSON.stringify(path.join(vault, 'Core', 'Note.md'))});
  const read = await ask('item/commandExecution/requestApproval', { kind: 'command', threadId: tid, turnId: 'tu-1', itemId: 'rd', cwd: ${JSON.stringify(vault)}, command: "/bin/bash -lc 'cat ${outside.replace(/\\/g, '/')}'", commandActions: [{ type: 'read', command: 'cat ${outside.replace(/\\/g, '/')}', name: 'k', path: ${JSON.stringify(outside)} }] });
  said.push('read-outside=' + read.decision);
  const inside = await ask('item/commandExecution/requestApproval', { kind: 'command', threadId: tid, turnId: 'tu-1', itemId: 'rv', cwd: ${JSON.stringify(vault)}, command: 'cat Core/Next.md', commandActions: [{ type: 'read', command: 'cat Core/Next.md', name: 'Next.md', path: 'Core/Next.md' }] });
  said.push('read-vault=' + inside.decision);
  note('item/started', { threadId: tid, item: { type: 'dynamicToolCall', id: 'dt', namespace: 'app', tool: 'magic', arguments: { why: 'test' }, status: 'inProgress' } });
  const t = await ask('item/tool/call', { threadId: tid, turnId: 'tu-1', callId: 'dt', namespace: 'app', tool: 'magic', arguments: { why: 'test' } });
  note('item/completed', { threadId: tid, item: { type: 'dynamicToolCall', id: 'dt', namespace: 'app', tool: 'magic', status: 'completed' } });
  said.push('tool=' + t.contentItems[0].text);
  if (steered) said.push('steered=' + steered);
  note('item/started', { threadId: tid, item: { type: 'agentMessage', id: 'msg', text: '' } });
  for (const piece of ('Done: ' + said.join(', ')).match(/.{1,20}/g)) note('item/agentMessage/delta', { threadId: tid, turnId: 'tu-1', itemId: 'msg', delta: piece });
  note('item/completed', { threadId: tid, item: { type: 'agentMessage', id: 'msg', text: 'ignored' } });
  note('thread/tokenUsage/updated', { threadId: tid, turnId: 'tu-1', tokenUsage: { last: { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 50, cacheWriteInputTokens: 0 } } });
  note('turn/completed', { threadId: tid, turn: { id: 'tu-1', status: 'completed', error: null } });
});
`);

const bin = { command: process.execPath, args: [server] };
const helpers = { friendlyError: (t) => t, limitFromError: () => null, unavailable: () => false, codexNote: 'NOTE' };
const tools = { test: defineServer({ name: 'app-test', tools: [defineTool('magic', 'The magic number', { why: z.string() }, async () => ok('4711'))] }) };
const params = (extra = {}) => ({ prompt: 'Go', cwd: vault, mode: 'thread', artifactsDir: artifacts, workDir: work, readDirs: [], protectedPaths: [], repoDir: () => null, repoShared: () => null, ...extra });

test('a Codex extraction can file in the vault and respects protected paths', async () => {
  const opts = params({ mode: 'extract', artifactsDir: null, workDir: undefined });
  const first = await runThread(opts, { bin, slug: 'test', ...helpers });
  assert.match(first.text, /art=decline/);
  assert.match(first.text, /vault=accept/);
  const second = await runThread({ ...opts, protectedPaths: ['Core'], resume: first.sessionId }, { bin, slug: 'test', ...helpers });
  assert.match(second.text, /vault=decline/);
});

test('a turn on ChatGPT: the policy answers, the tool is called, the text streams', async () => {
  const events = [];
  const tool = { app: tools.test };
  const out = await runThread(params({ mcpServers: tool, onEvent: (e) => events.push(e) }), { bin, slug: 'gpt-x', ...helpers });
  assert.equal(out.error, '');
  assert.equal(out.sessionId, 'th-codex');
  assert.match(out.text, /art=accept/);
  assert.match(out.text, /vault=decline/, 'the vault is read-only for a thread');
  assert.match(out.text, /read-outside=decline/, 'nothing outside the vault and its folders is read');
  assert.match(out.text, /read-vault=accept/);
  assert.match(out.text, /tool=4711/);
  assert.ok(events.filter((e) => e.type === 'text').length > 2, 'the reply streams in pieces');
  assert.ok(events.some((e) => e.type === 'session' && e.sessionId === 'th-codex'));
  assert.ok(events.some((e) => e.type === 'tool' && e.name === 'mcp__app__magic'));
  assert.ok(events.some((e) => e.type === 'tool-input' && e.name === 'Write' && e.input.file_path.endsWith('Mail.md')));
  assert.deepEqual(out.usage, { input_tokens: 600, output_tokens: 50, cache_read_input_tokens: 400, cache_creation_input_tokens: 0 });
  assert.equal(out.cost, 0);
});

test('a Codex workbench call injects only requested secrets and redacts both streams before returning', async () => {
  const dummy = 'DummyKey1234';
  setSecrets(new Map([['dummy', dummy], ['other', 'unused-test-value']]));
  try {
    fs.writeFileSync(path.join(work, 'probe.cjs'), `if (process.env.APP_SECRET_OTHER || !process.env.APP_SECRET_DUMMY) process.exit(1);
      console.log('stdout', process.env.APP_SECRET_DUMMY);
      console.error('stderr', process.env.APP_SECRET_DUMMY);`);
    const options = params({ prompt: 'secret-check', artifactsShell: true, secretsKey: 'thread', mcpServers: { app: tools.test } });
    const events = [];
    const run = (extra) => runThread({ ...options, onEvent: e => events.push(e), ...extra }, { bin, slug: 'gpt-x', ...helpers });
    const out = await run({});
    assert.match(out.text, /true stdout \{\{secret:dummy\}\}/);
    assert.match(out.text, /stderr \{\{secret:dummy\}\}/);
    assert.match(out.text, /false Use a/);
    assert.ok(!JSON.stringify([out, events]).includes(dummy));
    const repo = await run({ repoDir: () => vault });
    assert.match(repo.text, /false Requires a workbench/);
  } finally {
    setSecrets(new Map());
  }
});

test('a message added mid-turn goes into the running turn', async () => {
  const steer = {};
  const running = runThread(params({ prompt: 'SLOW', steer }), { bin, slug: 'gpt-x', ...helpers });
  for (let i = 0; i < 100 && !steer.push; i += 1) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(steer.push('Also this'), true);
  const out = await running;
  assert.match(out.text, /steered=Also this/);
  assert.equal(steer.push('late'), false, 'after the turn nothing more goes in');
});

test('a session Codex no longer has reads as lost, so runner.js starts from the text', async () => {
  const out = await runThread(params({ resume: 'gone' }), { bin, slug: 'gpt-x', ...helpers });
  assert.match(out.error, /no conversation found/i);
});

test('commands: the shell around them is taken off, reads are held to the readable folders', async () => {
  assert.equal(innerCommand({ command: "/bin/bash -lc 'ls -la'" }), 'ls -la');
  assert.equal(innerCommand({ commandActions: [{ type: 'unknown', command: 'python x.py' }] }), 'python x.py');
  const paths = readPaths({ cwd: vault, commandActions: [{ type: 'read', path: 'Core/a.md' }] }, 'cat Core/a.md /etc/passwd 2>/dev/null');
  assert.ok(paths.includes(path.join(vault, 'Core', 'a.md')));
  assert.ok(paths.some((p) => p.endsWith(`${path.sep}etc${path.sep}passwd`)));
  assert.ok(!paths.some((p) => p.endsWith('null')));
  const policy = buildPolicy({ mode: 'thread', cwd: vault, artifactsDir: artifacts, workDir: work, artifactsShell: true });
  const items = new Map();
  const onBench = await decide({ method: 'item/commandExecution/requestApproval', params: { kind: 'command', cwd: work, command: 'python fill.py', commandActions: [{ type: 'unknown', command: 'python fill.py' }] }, policy, items });
  assert.equal(onBench.decision, 'accept', 'a script runs on the workbench');
  const inVault = await decide({ method: 'item/commandExecution/requestApproval', params: { kind: 'command', cwd: vault, command: 'python fill.py', commandActions: [{ type: 'unknown', command: 'python fill.py' }] }, policy, items });
  assert.equal(inVault.decision, 'decline');
  assert.match(inVault.why, /workbench/);
  const kill = await decide({ method: 'item/commandExecution/requestApproval', params: { kind: 'command', cwd: work, command: 'pkill node', commandActions: [{ type: 'unknown', command: 'pkill node' }] }, policy, items });
  assert.equal(kill.decision, 'decline');
});

test('the app\'s tools become namespaced dynamic tools with a JSON schema', () => {
  const { specs, handlers } = toDynamicTools(tools);
  assert.equal(specs[0].name, 'test');
  assert.equal(specs[0].tools[0].name, 'magic');
  assert.equal(specs[0].tools[0].inputSchema.type, 'object');
  assert.deepEqual(specs[0].tools[0].inputSchema.required, ['why']);
  assert.ok(handlers.has('test/magic'));
});

test('a ChatGPT button works in ordinary, filing and stack threads', () => {
  const [q, c] = cleanQuick([{ label: 'GPT', model: 'opus', effort: 'medium', provider: 'codex' }, { label: 'Think', model: 'sonnet', effort: 'medium', provider: 'nonsense' }]);
  assert.equal(q.provider, 'codex');
  assert.equal(c.provider, undefined, 'an unknown AI is Claude');
  const tiers = allTiers([q, c]);
  assert.equal(tiers[q.id].provider, 'codex');
  assert.match(tiers[q.id].about, /ChatGPT Astra/);
  assert.equal(threadProvider(tiers[q.id], { kind: 'thread' }), 'codex');
  assert.equal(threadProvider(tiers[c.id], { kind: 'thread' }), 'claude');
  assert.equal(threadProvider(tiers[q.id], { filesItself: true }), 'codex');
  assert.equal(threadProvider(tiers[q.id], { stackOf: 'lead' }), 'codex');
});
