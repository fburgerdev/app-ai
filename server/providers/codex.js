// The ChatGPT provider: one turn through OpenAI's Codex SDK (@openai/codex-sdk), which
// runs the Codex CLI that ships with it, signed in with Florian's ChatGPT subscription
// ("npm run login -- codex"). Florian's decision, 30-11-2026: the app should not depend on
// one AI provider, and ChatGPT runs through Codex.
//
// For now it runs only the small jobs without tools, `plain` and `lookup` (the queue's
// pick, the router, digests, labels, the daily report, the voice host's questions). A
// thread or a brain update needs what Codex does differently and the app has not mapped
// yet: Codex guards files with a sandbox rather than asking before every call (policy.js),
// takes no message in a running turn, and reaches the app's tools only over an MCP
// transport. Asked for one of those, it refuses, and runAgent stays on Claude.
//
// What it reports is the app's events (docs/providers.md). Codex sends a reply whole,
// not word by word, so the text arrives in larger pieces than Claude's.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { DATA_DIR, log } from '../config.js';
import { limitOf } from '../limits.js';
import { describeTool } from '../activity.js';

export const name = 'codex';
export const label = 'ChatGPT';
export const MODES = ['plain', 'lookup'];
const INLINE_MAX = 6000;

// The app's model names (Claude's families, state.js) onto Codex's catalog as of
// 30-11-2026 (`codex debug models`): Luna is the fast and cheap one, Sol the everyday one,
// Astra the most capable. Fable, the hardest, is Astra at a higher effort.
export const models = { haiku: 'gpt-6-luna', sonnet: 'gpt-6.2-sol', opus: 'gpt-6.2-astra', fable: 'gpt-6.2-astra' };
export const modelFor = (name) => (name ? models[name] || name : models.sonnet);
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export function effortFor(model, effort) {
  if (model === 'fable') return effort === 'low' ? 'medium' : 'xhigh';
  return EFFORTS.includes(effort) ? effort : undefined;
}

const SIGNED_OUT = /not (logged|signed) in|login|unauthori[sz]ed|authenticat|401|no auth|credential|api key/i;
const MISSING = /ENOENT|not found|Unable to locate Codex|unsupported platform|failed to connect|stream disconnected|network/i;

export function friendlyError(text) {
  const t = String(text || 'ChatGPT stopped with an error.').trim();
  if (SIGNED_OUT.test(t)) return `ChatGPT (Codex) is not signed in on this computer. Run "npm run login -- codex" in the app's folder. (${t})`;
  if (/rate limit|usage limit|limit reached|overloaded|quota|capacity/i.test(t)) return `ChatGPT's usage limit was reached or the service is busy. (${t})`;
  return t;
}

export const limitFromError = (message) => limitOf({ error: message });

// Whether a failed run means Codex cannot run here at all (not signed in, not installed),
// so the job is better done on Claude than not done.
export const unavailable = (text) => SIGNED_OUT.test(String(text || '')) || MISSING.test(String(text || ''));

// Where Codex works for the jobs without tools: an empty folder of the app's own, so it
// reads no repo and no AGENTS.md there.
function plainDir() {
  const dir = path.join(DATA_DIR, 'codex-plain');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The Codex CLI inside the SDK's package, for signing in and the status line.
export function codexBin() {
  if (process.env.APP_AI_CODEX_BIN) return { command: process.env.APP_AI_CODEX_BIN, args: [] };
  const require = createRequire(import.meta.url);
  return { command: process.execPath, args: [require.resolve('@openai/codex/bin/codex.js')] };
}

// Whether this computer is signed in to Codex: { signedIn, how, at }. Asked again after five minutes.
let status = null;
let asking = null;
export const forgetLoginStatus = () => { status = null; };
export function loginStatus({ maxAgeMs = 5 * 60_000 } = {}) {
  if (status && Date.now() - status.at < maxAgeMs) return Promise.resolve(status);
  if (asking) return asking;
  asking = askLogin().finally(() => { asking = null; });
  return asking;
}
function askLogin() {
  return new Promise((resolve) => {
    let out = '';
    let bin;
    try { bin = codexBin(); } catch (err) { status = { signedIn: false, how: `Codex is not installed (${err.message})`, at: Date.now() }; return resolve(status); }
    const child = spawn(bin.command, [...bin.args, 'login', 'status'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => child.kill(), 20_000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (err) => { out += err.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = out.trim().split('\n').filter(Boolean).at(-1) || '';
      status = { signedIn: code === 0 && /logged in/i.test(out) && !/not logged in/i.test(out), how: line.slice(0, 200), at: Date.now() };
      resolve(status);
    });
  });
}

// A plain job's session is of no use afterwards: its file is removed, so the hundreds of
// small jobs a day do not pile up in ~/.codex/sessions.
function forgetSession(id) {
  if (!id) return;
  const root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  for (const back of [0, 1]) {
    const d = new Date(Date.now() - back * 86400_000);
    const dir = path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) if (n.includes(id)) { try { fs.rmSync(path.join(dir, n), { force: true }); } catch { /* left */ } }
  }
}

export async function run({ prompt, systemAppend, model, effort, mode, signal, onEvent }) {
  if (!MODES.includes(mode)) throw new Error(`ChatGPT (Codex) runs only the small jobs without tools so far (${MODES.join(', ')}), not "${mode}".`);
  const slug = modelFor(model);
  // Not signed in here: said at once, so runAgent hands the job to Claude, instead of
  // after Codex has tried to reach OpenAI for several seconds.
  const login = await loginStatus();
  if (!login.signedIn) {
    const error = friendlyError(`Not logged in: ${login.how}`);
    return { sessionId: null, text: '', finalText: '', error, aborted: false, usage: null, cost: 0, limit: null, context: 0, model: slug, unavailable: true };
  }
  const { Codex } = await import('@openai/codex-sdk');
  const instructions = String(systemAppend || '');
  const inline = instructions.length <= INLINE_MAX;
  const input = inline || !instructions ? String(prompt || '') : `<instructions>\n${instructions}\n</instructions>\n\n${prompt || ''}`;
  const codex = new Codex({
    ...(process.env.APP_AI_CODEX_BIN ? { codexPathOverride: process.env.APP_AI_CODEX_BIN } : {}),
    // The app's instructions for the job; no AGENTS.md from anywhere, no command history.
    // They go on the command line, which Windows keeps short: long ones go into the input.
    config: { ...(inline ? { developer_instructions: instructions } : {}), project_doc_max_bytes: 0, history: { persistence: 'none' } },
  });
  const thread = codex.startThread({
    model: slug,
    modelReasoningEffort: effortFor(model, effort),
    sandboxMode: 'read-only',
    approvalPolicy: 'never',
    workingDirectory: plainDir(),
    skipGitRepoCheck: true,
    networkAccessEnabled: false,
    webSearchMode: mode === 'lookup' ? 'live' : 'disabled',
  });

  let sessionId = null;
  let text = '';
  let lastText = '';
  let error = '';
  let usage = null;
  let context = 0;
  const shown = new Map(); // agent_message id -> how much of its text is on screen
  const toolSeen = new Set();
  const say = (item) => {
    const had = shown.get(item.id);
    const now = String(item.text || '');
    if (had === undefined) {
      if (text) text += '\n\n';
      onEvent?.({ type: 'text-start' });
      shown.set(item.id, 0);
      lastText = '';
    }
    const from = shown.get(item.id);
    if (now.length > from) {
      const delta = now.slice(from);
      text += delta;
      lastText += delta;
      shown.set(item.id, now.length);
      onEvent?.({ type: 'text', delta });
    }
  };
  const tool = (item) => {
    if (toolSeen.has(item.id)) return;
    toolSeen.add(item.id);
    const [toolName, input] = item.type === 'command_execution' ? ['Bash', { command: item.command }]
      : item.type === 'web_search' ? ['WebSearch', { query: item.query }]
      : item.type === 'mcp_tool_call' ? [`mcp__${item.server}__${item.tool}`, item.arguments || {}]
      : item.type === 'file_change' ? ['Edit', { file_path: item.changes?.[0]?.path || '' }]
      : [null, null];
    if (!toolName) return;
    onEvent?.({ type: 'tool-input', name: toolName, input });
    const summary = describeTool(toolName, input, '');
    if (summary) onEvent?.({ type: 'tool', name: toolName, summary, helper: false });
  };

  try {
    const { events } = await thread.runStreamed(input, { signal });
    for await (const ev of events) {
      if (ev.type === 'thread.started') {
        sessionId = ev.thread_id;
        onEvent?.({ type: 'session', sessionId });
      } else if (ev.type === 'item.started' || ev.type === 'item.updated' || ev.type === 'item.completed') {
        const item = ev.item || {};
        if (item.type === 'agent_message') say(item);
        else if (item.type === 'reasoning' && ev.type === 'item.started') onEvent?.({ type: 'activity', text: 'Thinking' });
        else if (item.type === 'error') log(`codex: ${item.message}`);
        else if (item.type !== 'todo_list') {
          tool(item);
          if (ev.type === 'item.completed') onEvent?.({ type: 'tool-result' });
        }
      } else if (ev.type === 'turn.completed') {
        const u = ev.usage || {};
        usage = { input_tokens: (u.input_tokens || 0) - (u.cached_input_tokens || 0), output_tokens: u.output_tokens || 0, cache_read_input_tokens: u.cached_input_tokens || 0, cache_creation_input_tokens: u.cache_write_input_tokens || 0 };
        context = (u.input_tokens || 0) + (u.output_tokens || 0);
      } else if (ev.type === 'turn.failed') {
        error = ev.error?.message || 'The turn failed.';
      } else if (ev.type === 'error') {
        error = ev.message || 'Codex reported an error.';
      }
    }
  } catch (err) {
    if (signal?.aborted) return { sessionId, text, finalText: lastText, error: '', aborted: true, usage, cost: 0, limit: null, context, model: slug };
    error = err.message || String(err);
  } finally {
    forgetSession(sessionId);
  }
  if (error) log(`codex error: ${error.slice(0, 400)}`);
  return {
    sessionId,
    text,
    finalText: lastText,
    error: error ? friendlyError(error) : '',
    aborted: Boolean(signal?.aborted),
    usage,
    cost: 0, // on the ChatGPT subscription; no price per run
    limit: error ? limitFromError(error) : null,
    context,
    model: slug,
    unavailable: Boolean(error) && (unavailable(error) || Boolean(limitFromError(error))),
  };
}
