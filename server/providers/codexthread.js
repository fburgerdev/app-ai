// A thread on ChatGPT: one turn through Codex's app server (`codex app-server`, JSON lines
// over stdio), the richer of Codex's two interfaces. Florian's yes, 01-12-2026: ChatGPT as
// an option per thread, next to Claude. What it gives that `codex exec` does not:
//
// - Codex asks before every command and every file change (approval policy "untrusted"),
//   and the app answers with the same rules Claude is held to (policy.js): the vault stays
//   read-only, files go into the artifacts folder, the workbench or an opened repo.
//   Commands that only read (Codex parses them: read, list, search) are let through,
//   since Codex has no file-reading tool of its own.
// - What Florian adds while it works goes into the running turn (turn/steer).
// - The app's own tools (open_repo, show_file, Gmail …) are given as "dynamic tools":
//   Codex calls back into the app, no MCP server needed. They stay with the thread when
//   it is resumed in a new process (checked 01-12-2026).
// - Replies stream word by word.
//
// Checked against codex-cli 0.172.0 on the Pi, 01-12-2026 (docs/providers.md).

import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { z } from 'zod';
import { log } from '../config.js';
import { buildPolicy, killRefusal } from '../policy.js';
import { describeTool } from '../activity.js';
import { buildAppServer } from '../apptools.js';
import { isToolServer } from '../mcptools.js';
import { workbenchTool } from './workbench.js';

const WATCHDOG_MS = 20 * 60_000;
const APPROVED = new Set(['commandExecution', 'fileChange']); // what the app answers for first
const WATCHDOG_TOOL_MS = 70 * 60_000; // a tool may run long (pi_shell up to 60 minutes)

// The app's tool servers as Codex's dynamic tools, one namespace per server (app, google),
// so the agent calls them as app.open_repo, google.gmail_search.
export function toDynamicTools(servers) {
  const specs = [];
  const handlers = new Map(); // "ns/tool" -> handler
  for (const [key, s] of Object.entries(servers || {})) {
    if (!isToolServer(s)) continue;
    specs.push({
      type: 'namespace',
      name: key,
      description: (s.instructions || `${s.name} tools`).slice(0, 1000),
      tools: s.tools.map((t) => {
        handlers.set(`${key}/${t.name}`, t.handler);
        const schema = z.toJSONSchema(z.object(t.shape || {}), { io: 'input', unrepresentable: 'any' });
        delete schema.$schema;
        return { type: 'function', name: t.name, description: t.description, inputSchema: schema };
      }),
    });
  }
  return { specs, handlers };
}

// What Codex runs is the shell around the command ("/bin/bash -lc '…'", PowerShell on
// Windows); the command itself is in its parsed actions.
export function innerCommand(params) {
  const acts = Array.isArray(params?.commandActions) ? params.commandActions : [];
  const parts = acts.map((a) => a?.command).filter(Boolean);
  if (parts.length) return parts.join(' && ');
  const raw = String(params?.command || '');
  const m = /^\S*(?:bash|sh|zsh)(?:\.exe)?"?\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(raw) || /^\S*(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+(['"]?)([\s\S]*)\1\s*$/i.exec(raw);
  return m ? m[2] : raw;
}

// Only reads: every parsed action is a read, a listing or a search.
export const onlyReads = (params) => {
  const acts = Array.isArray(params?.commandActions) ? params.commandActions : [];
  return acts.length > 0 && acts.every((a) => ['read', 'listFiles', 'search'].includes(a?.type));
};

// The paths a reading command touches: what Codex parsed (relative to the command's
// folder), every absolute or home path written in it, and the folder itself.
export function readPaths(params, command) {
  const base = params?.cwd || '.';
  const out = new Set([path.resolve(base)]);
  for (const a of params?.commandActions || []) if (a?.path) out.add(path.resolve(base, String(a.path).replace(/^~(?=[\\/])/, os.homedir())));
  for (const m of String(command || '').matchAll(/(?:^|[\s"'=<>(])((?:~|[A-Za-z]:)?[\\/][^\s"'|;&<>)]*)/g)) {
    const p = m[1].replace(/^~(?=[\\/])/, os.homedir());
    if (p.length > 1 && !/^\/dev\/(null|stdin|stdout|stderr)$/.test(p)) out.add(path.resolve(base, p));
  }
  return [...out];
}

// The answer to one of Codex's approval requests, from the app's policy. `items` holds what
// Codex announced (item/started), since a file-change request names only the item.
export async function decide({ method, params, policy, items }) {
  if (method === 'item/commandExecution/requestApproval') {
    if (params.kind && params.kind !== 'command') return { decision: 'decline' };
    const command = innerCommand(params);
    // A command that only reads may read where Claude's Read may (policy.js), not the
    // rest of the disk, where the key to his secrets is: every path it names is checked.
    if (onlyReads(params) && !killRefusal(command)) {
      for (const file of readPaths(params, command)) {
        const verdict = await policy('Read', { file_path: file });
        if (verdict.behavior !== 'allow') return { decision: 'decline', why: verdict.message };
      }
      return { decision: 'accept' };
    }
    // Codex gives the folder separately; the policy reads it from a leading cd.
    const full = params.cwd ? `cd "${params.cwd}" && ${command}` : command;
    const verdict = await policy('Bash', { command: full });
    if (verdict.behavior === 'allow') {
      // The policy may want to change the command (secrets for a script): Codex cannot
      // run a changed command, so it is refused with the reason rather than run without.
      if (verdict.updatedInput?.command && verdict.updatedInput.command !== full) return { decision: 'decline', why: 'Codex cannot run a modified shell command.' };
      return { decision: 'accept' };
    }
    return { decision: 'decline', why: verdict.message };
  }
  if (method === 'item/fileChange/requestApproval') {
    const changes = items.get(params.itemId)?.changes || [];
    if (!changes.length) return { decision: 'decline', why: 'The app could not see which files this changes.' };
    for (const c of changes) {
      for (const file of [c.path, c.kind?.move_path].filter(Boolean)) {
        const verdict = await policy('Write', { file_path: file });
        if (verdict.behavior !== 'allow') return { decision: 'decline', why: verdict.message };
      }
    }
    return { decision: 'accept' };
  }
  return null; // not an approval
}

// The app's event for an item Codex started, as Claude Code's tool names (activity.js).
function toolOf(item) {
  if (item.type === 'commandExecution') return ['Bash', { command: innerCommand(item) }];
  if (item.type === 'fileChange') {
    const c = item.changes?.[0] || {};
    return [c.kind?.type === 'add' ? 'Write' : 'Edit', { file_path: c.path || '', ...(c.kind?.type === 'add' ? { content: c.diff || '' } : {}) }];
  }
  if (item.type === 'dynamicToolCall') return [`mcp__${item.namespace || 'app'}__${item.tool}`, item.arguments || {}];
  if (item.type === 'mcpToolCall') return [`mcp__${item.server}__${item.tool}`, item.arguments || {}];
  if (item.type === 'webSearch') return ['WebSearch', { query: item.query || item.action?.query || '' }];
  return [null, null];
}

// A JSON-lines connection to `codex app-server`: requests, their answers, and what the
// server sends by itself (notifications, and its own requests, answered by `onRequest`).
export function connect({ command, args, env, cwd, onNotification, onRequest, onExit }) {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let seq = 0;
  let stderr = '';
  const pending = new Map();
  const send = (m) => { try { child.stdin.write(`${JSON.stringify(m)}\n`); } catch { /* gone */ } };
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
  child.on('error', (err) => { for (const p of pending.values()) p.reject(err); pending.clear(); onExit?.(err.message); });
  child.on('close', (code) => {
    const why = `Codex stopped (exit ${code}). ${stderr.trim().split('\n').slice(-3).join(' ')}`.trim();
    for (const p of pending.values()) p.reject(new Error(why));
    pending.clear();
    onExit?.(why);
  });
  readline.createInterface({ input: child.stdout }).on('line', async (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id != null && !m.method) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p?.reject(new Error(m.error.message || JSON.stringify(m.error)));
      else p?.resolve(m.result);
    } else if (m.id != null && m.method) {
      let result;
      try { result = await onRequest(m.method, m.params || {}); } catch (err) { result = { error: err.message }; }
      if (result && result.error && Object.keys(result).length === 1) send({ id: m.id, error: { code: -32000, message: result.error } });
      else send({ id: m.id, result: result ?? { decision: 'decline' } });
    } else if (m.method) {
      onNotification(m.method, m.params || {});
    }
  });
  return {
    request: (method, params) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); send({ id, method, params }); }),
    notify: (method, params) => send({ method, ...(params ? { params } : {}) }),
    close: () => { try { child.stdin.end(); } catch { /* gone */ } setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 2000).unref?.(); },
    kill: () => { try { child.kill(); } catch { /* gone */ } },
    get stderr() { return stderr; },
  };
}

// One turn of a thread. `bin` is Codex's program, `slug` and `reasoning` the model and
// effort already mapped (codex.js), `codexNote` what the app tells ChatGPT on top.
export async function runThread(params, { bin, slug, reasoning, friendlyError, limitFromError, unavailable, codexNote }) {
  const { prompt, cwd, resume, systemAppend, mode, artifactsDir, workDir, readDirs, protectedPaths, shell, artifactsShell, repoDir, reposDir, repoRoots, repoShared, secretsKey, vaultWrite, signal, onEvent, steer, mcpServers: given, spinOff, stackTools, repoTools, showFile, piShell, moveEvent, useDocument, continueLater, markPressing, rerunBrain } = params;
  const servers = { ...(given || {}), ...(spinOff ? { app: await buildAppServer({ spinOff, stackTools, repoTools, showFile, piShell, moveEvent, useDocument, continueLater, markPressing, rerunBrain }) } : {}) };
  if (mode === 'thread' && secretsKey && workDir && artifactsShell && servers.app) {
    servers.app = { ...servers.app, tools: [...servers.app.tools, workbenchTool({ workDir, repoDir, signal })] };
  }
  const { specs, handlers } = toDynamicTools(servers);
  const policy = buildPolicy({ mode, cwd, artifactsDir, workDir, readDirs, protectedPaths, shell, artifactsShell, google: Boolean(servers.google), odysseus: servers.odysseus, repoDir, reposDir, repoRoots, repoShared, vaultWrite: Boolean(vaultWrite) });

  let sessionId = resume || null;
  let turnId = null;
  let text = '';
  let lastText = '';
  let error = '';
  let errorInfo = null;
  let usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  let context = 0;
  let lastAt = Date.now();
  let ended = false;
  let finish;
  const done = new Promise((r) => { finish = r; });
  const end = (why) => { if (ended) return; ended = true; if (why && !error) error = why; finish(); };
  const items = new Map();
  const streamed = new Set(); // agent messages whose text came as deltas
  const inFlight = new Set();
  const refused = new Map(); // item id -> why the app declined it

  const onNotification = (method, p) => {
    lastAt = Date.now();
    if (p.threadId && sessionId && p.threadId !== sessionId) return; // another thread's
    if (method === 'turn/started') {
      turnId = p.turn?.id || turnId;
    } else if (method === 'item/started') {
      const item = p.item || {};
      items.set(item.id, item);
      if (item.type === 'agentMessage') {
        if (text) text += '\n\n';
        lastText = '';
        onEvent?.({ type: 'text-start' });
      } else if (item.type === 'reasoning') {
        onEvent?.({ type: 'activity', text: 'Thinking' });
      } else {
        const [name, input] = toolOf(item);
        if (name) {
          inFlight.add(item.id);
          const summary = describeTool(name, input, cwd);
          // A command or a file change may still be declined by the app: shown as what
          // it is doing now, and in the list only once it went through (item/completed).
          if (APPROVED.has(item.type)) {
            if (summary) onEvent?.({ type: 'activity', text: summary });
          } else {
            onEvent?.({ type: 'tool-input', name, input });
            if (summary) onEvent?.({ type: 'tool', name, summary, helper: false });
          }
        }
      }
    } else if (method === 'item/agentMessage/delta') {
      streamed.add(p.itemId);
      text += p.delta;
      lastText += p.delta;
      onEvent?.({ type: 'text', delta: p.delta });
    } else if (method === 'item/completed') {
      const item = p.item || {};
      const before = items.get(item.id) || {};
      items.set(item.id, item);
      if (item.type === 'agentMessage') {
        if (!streamed.has(item.id) && item.text) {
          text += item.text;
          lastText += item.text;
          onEvent?.({ type: 'text', delta: item.text });
        }
      } else if (inFlight.delete(item.id)) {
        if (APPROVED.has(item.type) && item.status !== 'declined') {
          const [name, input] = toolOf({ ...before, ...item, changes: item.changes?.length ? item.changes : before.changes });
          if (name) {
            onEvent?.({ type: 'tool-input', name, input });
            const summary = describeTool(name, input, cwd);
            if (summary) onEvent?.({ type: 'tool', name, summary, helper: false });
          }
        }
        onEvent?.({ type: 'tool-result' });
      }
    } else if (method === 'thread/tokenUsage/updated') {
      const l = p.tokenUsage?.last || {};
      usage = {
        input_tokens: usage.input_tokens + Math.max(0, (l.inputTokens || 0) - (l.cachedInputTokens || 0)),
        output_tokens: usage.output_tokens + (l.outputTokens || 0),
        cache_read_input_tokens: usage.cache_read_input_tokens + (l.cachedInputTokens || 0),
        cache_creation_input_tokens: usage.cache_creation_input_tokens + (l.cacheWriteInputTokens || 0),
      };
      context = (l.inputTokens || 0) + (l.outputTokens || 0);
    } else if (method === 'error') {
      if (!p.willRetry) { error = p.error?.message || 'Codex reported an error.'; errorInfo = p.error?.codexErrorInfo || errorInfo; }
    } else if (method === 'turn/completed') {
      if (p.turn?.id && turnId && p.turn.id !== turnId) return;
      if (p.turn?.status === 'failed') { error = p.turn.error?.message || error || 'The turn failed.'; errorInfo = p.turn.error?.codexErrorInfo || errorInfo; }
      end();
    }
  };

  const onRequest = async (method, p) => {
    lastAt = Date.now();
    if (method === 'item/tool/call') {
      const handler = handlers.get(`${p.namespace || 'app'}/${p.tool}`);
      if (!handler) return { contentItems: [{ type: 'inputText', text: `No tool ${p.namespace}.${p.tool} in this app.` }], success: false };
      const verdict = await policy(`mcp__${p.namespace || 'app'}__${p.tool}`, p.arguments || {});
      if (verdict.behavior !== 'allow') return { contentItems: [{ type: 'inputText', text: verdict.message }], success: false };
      inFlight.add(p.callId);
      try {
        const out = await handler(p.arguments || {}, {});
        const contentItems = (out?.content || []).map((c) => (c.type === 'image' && c.data ? { type: 'inputImage', imageUrl: `data:${c.mimeType || 'image/png'};base64,${c.data}` } : { type: 'inputText', text: String(c.text ?? '') }));
        return { contentItems: contentItems.length ? contentItems : [{ type: 'inputText', text: 'Done.' }], success: !out?.isError };
      } catch (err) {
        return { contentItems: [{ type: 'inputText', text: err.message || String(err) }], success: false };
      } finally {
        inFlight.delete(p.callId);
        lastAt = Date.now();
      }
    }
    const answer = await decide({ method, params: p, policy, items });
    if (answer) {
      if (answer.decision === 'decline' && answer.why) {
        refused.set(p.itemId, answer.why);
        // Codex tells the model only that it was declined; the reason goes in beside it.
        if (turnId && sessionId) setTimeout(() => conn.request('turn/steer', { threadId: sessionId, expectedTurnId: turnId, input: [{ type: 'text', text: `[The app declined that: ${answer.why}]`, text_elements: [] }] }).catch(() => {}), 0);
      }
      return { decision: answer.decision };
    }
    // Asking Florian for input, an MCP form, more permissions: nobody is at a prompt.
    if (method === 'item/tool/requestUserInput') return { error: 'Nobody can answer questions mid-turn here: ask Florian in your reply instead.' };
    if (method === 'item/permissions/requestApproval') return { decision: 'decline' };
    if (method === 'mcpServer/elicitation/request') return { action: 'decline' };
    return { decision: 'decline' };
  };

  const conn = connect({
    command: bin.command,
    args: [...bin.args, 'app-server'],
    cwd,
    env: process.env,
    onNotification,
    onRequest,
    onExit: (why) => end(ended ? '' : why),
  });

  const interrupt = () => {
    if (turnId && sessionId) conn.request('turn/interrupt', { threadId: sessionId, turnId }).catch(() => {});
    setTimeout(() => end(''), 3000).unref?.();
  };
  const aborted = () => Boolean(signal?.aborted);
  if (signal) signal.addEventListener('abort', interrupt, { once: true });

  const watchdog = setInterval(() => {
    const quiet = Date.now() - lastAt;
    if (quiet > (inFlight.size ? WATCHDOG_TOOL_MS : WATCHDOG_MS)) {
      log(`codex thread: no sign of life for ${Math.round(quiet / 60_000)} minutes; ended`);
      error = `No sign of life from Codex for ${Math.round(quiet / 60_000)} minutes, so the app ended the run.`;
      interrupt();
    }
  }, 15_000);
  watchdog.unref?.();

  const instructions = [systemAppend, codexNote].filter(Boolean).join('\n\n');
  const threadSettings = {
    model: slug,
    cwd,
    approvalPolicy: 'untrusted',
    sandbox: mode === 'extract' ? 'workspace-write' : 'danger-full-access',
    developerInstructions: instructions,
    config: { web_search: mode === 'extract' ? 'disabled' : 'live', history: { persistence: 'none' } },
  };
  try {
    await conn.request('initialize', { clientInfo: { name: 'app-ai', title: 'app-ai', version: '1' }, capabilities: { experimentalApi: true } });
    conn.notify('initialized');
    if (resume) {
      try {
        await conn.request('thread/resume', { threadId: resume, ...threadSettings });
      } catch (err) {
        // runner.js starts the thread again from its own text on this wording.
        if (/no rollout found|not found/i.test(err.message)) throw new Error(`No conversation found with session ID ${resume} (${err.message})`);
        throw err;
      }
    } else {
      const started = await conn.request('thread/start', { ...threadSettings, dynamicTools: specs });
      sessionId = started?.thread?.id || null;
      if (sessionId) onEvent?.({ type: 'session', sessionId, codexWorkbenchTool: handlers.has('app/run_workbench_script'),
        codexOdysseusTools: handlers.has('odysseus/create_tab') ? 'tabs-v2' : handlers.has('odysseus/observe') ? 'input-v1' : null });
    }
    const t = await conn.request('turn/start', { threadId: sessionId, input: [{ type: 'text', text: String(prompt || ''), text_elements: [] }], ...(reasoning ? { effort: reasoning } : {}) });
    turnId = t?.turn?.id || turnId;
    if (steer) {
      steer.push = (msg) => {
        if (ended || !turnId) return false;
        conn.request('turn/steer', { threadId: sessionId, expectedTurnId: turnId, input: [{ type: 'text', text: String(msg), text_elements: [] }] }).catch((err) => log(`codex steer: ${err.message}`));
        return true;
      };
    }
    if (aborted()) interrupt();
    await done;
  } catch (err) {
    if (!aborted()) error = err.message || String(err);
  } finally {
    clearInterval(watchdog);
    if (steer) steer.push = () => false;
    conn.close();
  }
  if (aborted()) return { sessionId, text, finalText: lastText, error: '', aborted: true, usage, cost: 0, limit: null, context, model: slug };
  if (error) log(`codex thread error: ${error.slice(0, 400)}`);
  const limit = error ? (limitFromError(error) || (['usageLimitExceeded', 'rateLimitExceeded'].includes(errorInfo) ? { until: 0, type: 'codex' } : null)) : null;
  return {
    sessionId,
    text,
    finalText: lastText,
    error: error ? friendlyError(error) : '',
    aborted: false,
    usage,
    cost: 0, // on the ChatGPT subscription
    limit,
    context,
    model: slug,
    unavailable: Boolean(error) && (unavailable(error) || Boolean(limit) || errorInfo === 'unauthorized'),
  };
}
