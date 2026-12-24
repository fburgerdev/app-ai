// The ChatGPT provider (providers/codex.js) against a stand-in Codex program that speaks
// the Codex CLI's JSONL, and runAgent's choice between Claude and ChatGPT. No real model
// is asked anything.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as codex from '../server/providers/codex.js';
import { chooseProvider, setStandIn } from '../server/providers/index.js';
import { automaticJobLimited, runAgent } from '../server/agent.js';
import { noteLimit } from '../server/limits.js';
import { getState, setState } from '../server/state.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-codex-'));
const bin = path.join(dir, 'codex');
const seen = path.join(dir, 'seen.json');
fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
if (process.argv[2] === 'login') {
  if (process.env.FAKE_CODEX === 'signedout') { console.log('Not logged in'); process.exit(1); }
  console.log('Logged in using ChatGPT'); process.exit(0);
}
let input = '';
process.stdin.on('data', (d) => { input += d; }).on('end', () => {
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), input }));
  const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
  if (process.env.FAKE_CODEX === 'signedout') { process.stderr.write('Error: Not logged in. Run codex login.'); process.exit(1); }
  out({ type: 'thread.started', thread_id: 'th-1' });
  out({ type: 'turn.started' });
  out({ type: 'item.started', item: { id: 'r1', type: 'reasoning', text: '' } });
  if (process.env.FAKE_CODEX === 'search') out({ type: 'item.started', item: { id: 'w1', type: 'web_search', query: 'mensa köln' } });
  out({ type: 'item.updated', item: { id: 'm1', type: 'agent_message', text: 'Hello' } });
  out({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Hello there' } });
  if (process.env.FAKE_CODEX === 'failed') out({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again at 5:00 PM." } });
  else out({ type: 'turn.completed', usage: { input_tokens: 900, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 30, reasoning_output_tokens: 5 } });
});
`);
fs.chmodSync(bin, 0o755);
process.env.APP_AI_CODEX_BIN = bin;
const skip = process.platform === 'win32' ? 'the stand-in is a shebang script' : false;

test('Codex runs a plain job: the reply, the model, the sandbox and the instructions', { skip }, async () => {
  delete process.env.FAKE_CODEX;
  const events = [];
  const out = await codex.run({ mode: 'plain', model: 'haiku', effort: 'medium', systemAppend: 'Answer in JSON.', prompt: 'PICK-NEXT', onEvent: (e) => events.push(e) });
  assert.equal(out.error, '');
  assert.equal(out.finalText, 'Hello there');
  assert.equal(out.sessionId, 'th-1');
  assert.equal(out.model, 'gpt-6-luna');
  assert.deepEqual(out.usage, { input_tokens: 500, output_tokens: 30, cache_read_input_tokens: 400, cache_creation_input_tokens: 0 });
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), 'Hello there', 'the text streams once, in pieces');
  assert.ok(events.some((e) => e.type === 'activity'));
  const { args, input } = JSON.parse(fs.readFileSync(seen, 'utf8'));
  const joined = args.join(' ');
  assert.match(joined, /--model gpt-6-luna/);
  assert.match(joined, /--sandbox read-only/);
  assert.match(joined, /approval_policy="never"/);
  assert.match(joined, /web_search="disabled"/);
  assert.match(joined, /developer_instructions="Answer in JSON."/);
  assert.match(joined, /project_doc_max_bytes=0/);
  assert.equal(input, 'PICK-NEXT');
});

test('a lookup may search the web, and long instructions go into the input', { skip }, async () => {
  process.env.FAKE_CODEX = 'search';
  const events = [];
  const long = 'x'.repeat(7000);
  await codex.run({ mode: 'lookup', model: 'sonnet', systemAppend: long, prompt: 'Who runs the Mensa?', onEvent: (e) => events.push(e) });
  const { args, input } = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.match(args.join(' '), /web_search="live"/);
  assert.doesNotMatch(args.join(' '), /developer_instructions/);
  assert.ok(input.startsWith('<instructions>\nxxx') && input.endsWith('Who runs the Mensa?'));
  assert.ok(events.some((e) => e.type === 'tool' && e.name === 'WebSearch'));
});

test('a limit and a missing sign-in are said plainly and mark Codex unavailable', { skip }, async () => {
  process.env.FAKE_CODEX = 'failed';
  const limited = await codex.run({ mode: 'plain', prompt: 'x' });
  assert.match(limited.error, /ChatGPT's usage limit/);
  assert.equal(limited.unavailable, true);
  process.env.FAKE_CODEX = 'signedout';
  codex.forgetLoginStatus();
  const out = await codex.run({ mode: 'plain', prompt: 'x' });
  assert.match(out.error, /not signed in.*npm run login -- codex/);
  assert.equal(out.unavailable, true);
  delete process.env.FAKE_CODEX;
  codex.forgetLoginStatus();
});

test('opportunity runs and daily reports can use ChatGPT during a Claude hold', async () => {
  const calls = [];
  const previous = getState();
  setStandIn('codex', { ...codex, run: async p => {
    calls.push(p.usageKind);
    return { text: 'ready', error: '', aborted: false };
  } });
  try {
    noteLimit({ until: Date.now() + 60000 });
    setState({ followChat: false, background: 'claude' });
    assert.equal(automaticJobLimited('thread'), true);
    setState({ background: 'codex' });
    assert.equal(automaticJobLimited('thread'), false);
    assert.equal(automaticJobLimited('plain'), false);
    assert.equal((await runAgent({ mode: 'thread', usageKind: 'cards' })).provider, 'codex');
    assert.deepEqual(calls, ['cards']);
    setStandIn('codex', { ...codex, run: async () => ({
      unavailable: true, sessionId: 'started', error: 'limit reached', aborted: false,
    }) });
    const partial = await runAgent({ mode: 'thread', usageKind: 'cards' });
    assert.equal(partial.provider, 'codex');
    assert.equal(partial.sessionId, 'started');
  } finally {
    setStandIn('codex', null);
    noteLimit(null);
    setState({ background: previous.background, followChat: previous.followChat });
  }
});

test('the automatic provider routes brain updates and small jobs', async () => {
  assert.equal(setState({ followChat: true, background: 'claude', lastChatProvider: 'codex' }).automaticProvider, 'codex');
  assert.equal(setState({ followChat: false }).automaticProvider, 'claude');
  assert.deepEqual(chooseProvider({ mode: 'plain', background: 'codex' }), { name: 'codex', chosen: true });
  assert.deepEqual(chooseProvider({ mode: 'lookup', background: 'codex' }), { name: 'codex', chosen: true });
  assert.equal(chooseProvider({ mode: 'thread', background: 'codex' }).name, 'codex');
  assert.equal(chooseProvider({ mode: 'thread', background: 'codex', provider: 'claude' }).name, 'claude');
  assert.equal(chooseProvider({ mode: 'extract', background: 'codex' }).name, 'codex');
  assert.equal(chooseProvider({ mode: 'plain', background: 'claude' }).name, 'claude');
  assert.equal(chooseProvider({ mode: 'thread', provider: 'codex' }).name, 'codex', 'a turn that names one gets it');
  assert.equal(codex.effortFor('fable', 'high'), 'xhigh');
  assert.equal(codex.modelFor('haiku'), 'gpt-6-luna');
  assert.equal(codex.modelFor('sonnet'), 'gpt-6.1-terra');
  assert.equal(codex.modelFor('opus'), 'gpt-6.2-sol');
  assert.equal(codex.modelFor('fable'), 'gpt-6.2-astra');
});

test('runAgent sends small jobs to ChatGPT when set, and to Claude when ChatGPT cannot run here', { skip }, async () => {
  const claudeRuns = [];
  setStandIn('claude', { name: 'claude', label: 'Claude', friendlyError: (t) => t, run: async (p) => { claudeRuns.push(p.mode); return { sessionId: null, text: 'from claude', finalText: 'from claude', error: '', aborted: false }; } });
  try {
    setState({ background: 'codex' });
    delete process.env.FAKE_CODEX;
    const a = await runAgent({ mode: 'plain', model: 'haiku', prompt: 'x' });
    assert.equal(a.finalText, 'Hello there');
    assert.deepEqual(claudeRuns, []);

    process.env.FAKE_CODEX = 'signedout';
    codex.forgetLoginStatus();
    const b = await runAgent({ mode: 'plain', model: 'haiku', prompt: 'x' });
    assert.equal(b.finalText, 'from claude', 'not signed in: the job is done on Claude');
    assert.deepEqual(claudeRuns, ['plain']);

    await runAgent({ mode: 'thread', prompt: 'x' });
    assert.deepEqual(claudeRuns, ['plain', 'thread'], 'signed-out automatic thread falls back');

    setState({ background: 'claude' });
    delete process.env.FAKE_CODEX;
    codex.forgetLoginStatus();
    await runAgent({ mode: 'plain', prompt: 'x' });
    assert.deepEqual(claudeRuns, ['plain', 'thread', 'plain']);
    setState({ background: 'nobody' });
    assert.equal(JSON.parse(JSON.stringify(setState({}))).background, 'claude', 'an unknown provider is not saved');
  } finally {
    setStandIn('claude', null);
    delete process.env.FAKE_CODEX;
    codex.forgetLoginStatus();
  }
});
