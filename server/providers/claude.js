// The Claude provider: one turn of Claude through the Claude Agent SDK, which runs
// Claude Code. It reports what happens as the app's simple events (docs/providers.md),
// so the rest of the app never touches the SDK; an SDK change lands in this file.

import { log } from '../config.js';
import { fromEvent, limitOf } from '../limits.js';
import { notePlanEvent, planAfterRun } from '../plan.js';
import { allow, deny, NEVER, buildPolicy } from '../policy.js';
import { describeTool } from '../activity.js';
import { buildAppServer } from '../apptools.js';
import { isToolServer } from '../mcptools.js';

export const name = 'claude';
export const label = 'Claude';

// The app names its models by Claude's families (state.js MODELS); the SDK takes them
// as they are. Another provider maps the same names onto its own models.
export const models = { haiku: 'haiku', sonnet: 'sonnet', opus: 'opus', fable: 'fable' };
export const modelFor = (name) => (name ? models[name] || name : name);

// After every real run: the plan meter asks Claude Code again (plan.js).
export const afterRun = () => planAfterRun();

// The usage limit a run that threw ran into, or null (limits.js).
export const limitFromError = (message) => limitOf({ error: message });

// The app's tool servers (mcptools.js) as in-process SDK servers.
export async function toSdkServers(servers) {
  const { createSdkMcpServer, tool } = await import('@anthropic-ai/claude-agent-sdk');
  const out = {};
  for (const [key, s] of Object.entries(servers || {})) {
    out[key] = isToolServer(s)
      ? createSdkMcpServer({ name: s.name, version: s.version, instructions: s.instructions, tools: s.tools.map((t) => tool(t.name, t.description, t.shape, t.handler)) })
      : s;
  }
  return out;
}

export function friendlyError(text) {
  const t = String(text || 'Claude stopped with an error.');
  if (/login|api key|authenticat|unauthori[sz]ed|oauth|credential/i.test(t)) {
    return `Claude is not signed in on this computer. Run "npm run login" in the app's folder, then send your message again. (${t.trim()})`;
  }
  if (/rate limit|usage limit|overloaded|quota/i.test(t)) {
    return `Claude's usage limit was reached or the service is busy. Send your message again later. (${t.trim()})`;
  }
  return t.trim();
}

export async function run({ prompt, cwd, resume, systemAppend, model, effort, mode, artifactsDir, readDirs, protectedPaths, shell, artifactsShell, workDir, showFile, piShell, moveEvent, signal, title, onEvent, mcpServers: givenServers, spinOff, stackTools, repoTools, repoDir, reposDir, repoRoots, repoShared, secretsKey, useDocument, continueLater, steer, markPressing, vaultWrite, rerunBrain }) {
  const mcpServers = spinOff && mode === 'thread' ? { ...(givenServers || {}), app: await buildAppServer({ spinOff, stackTools, repoTools, showFile, piShell, moveEvent, useDocument, continueLater, markPressing, rerunBrain }) } : givenServers;
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const abortController = new AbortController();
  if (signal) {
    if (signal.aborted) abortController.abort();
    else signal.addEventListener('abort', () => abortController.abort(), { once: true });
  }

  const disallowedTools = [...NEVER];
  if (mode === 'extract') disallowedTools.push('WebSearch', 'WebFetch');
  // A thread that can open a repo keeps the shell tools: the policy allows them only once
  // a repo is open (tests, builds, running the app). Taking them away
  // here would leave repo threads able to change code but never run it.
  if (mode === 'thread' && !shell && !repoTools) disallowedTools.push('Bash', 'PowerShell');

  // "plain" is Claude with no tools and no vault: text in, text out. "lookup" adds the web.
  const plain = mode === 'plain' || mode === 'lookup';
  const web = mode === 'lookup' ? ['WebSearch', 'WebFetch'] : [];
  const google = Boolean(mcpServers?.google);
  const options = plain ? {
    cwd,
    abortController,
    settingSources: [],
    systemPrompt: systemAppend,
    tools: web,
    permissionMode: 'default',
    canUseTool: async (name, input) => (web.includes(name) ? allow(input) : deny(`${name} is not available here.`)),
    persistSession: false,
  } : {
    cwd,
    abortController,
    includePartialMessages: true,
    // 'project' loads the vault's CLAUDE.md (which imports AGENTS.md). The user's own Claude Code settings,
    // plugins and MCP servers stay out, so a thread behaves the same every time.
    settingSources: ['project'],
    systemPrompt: { type: 'preset', preset: 'claude_code', append: systemAppend },
    permissionMode: 'default',
    canUseTool: buildPolicy({ mode, cwd, artifactsDir, workDir, readDirs, protectedPaths, shell, artifactsShell, google, odysseus: mcpServers?.odysseus, repoDir, reposDir, repoRoots, repoShared, secretsKey: mode === 'thread' ? secretsKey : '', vaultWrite: mode === 'thread' && Boolean(vaultWrite) }),
    additionalDirectories: [artifactsDir, workDir, ...(readDirs || [])].filter(Boolean),
    disallowedTools,
  };
  if (!plain && mcpServers) options.mcpServers = await toSdkServers(mcpServers);
  if (resume) options.resume = resume;
  else if (title && !plain) options.title = title;
  if (model) options.model = modelFor(model);
  if (effort && !plain) options.effort = effort;

  // Background jobs Claude started (a render, a long build) keep the turn going: Claude
  // Code wakes Claude when one ends. The SDK stops waiting for that after 10 minutes and
  // closes the line to Claude Code, after which every tool call failed with "Stream
  // closed" (22-11-2026, hour-long renders). Its ceiling goes up, and the line is kept open
  // by the app itself until Claude Code says the session is idle (input() below).
  //
  // What still closed it (found 25-11-2026 with a real run): Claude Code does not say
  // "idle" unless asked to, so the app took every reply for the end and closed the line
  // while a job still ran. Any word from Claude before a job ended did that, and the next
  // tool call after the job failed with "Stream closed". And "idle" itself comes right
  // after the reply, jobs or not. So: the state reports are asked for, and the line closes
  // only when the reply is in AND no background job is left (turnOver below).
  if (!plain) options.env = { ...process.env, CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(BG_WAIT_MS), CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', ...(options.env || {}) };

  // The prompt as a stream that stays open while the turn runs: what Florian adds
  // mid-turn ("Add") goes in here, and Claude reads it at its next step.
  const queue = [];
  let wake = null;
  let closed = false;
  const close = () => { closed = true; wake?.(); };
  async function* input() {
    yield { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, session_id: resume || '' };
    while (true) {
      while (queue.length) yield queue.shift();
      if (closed) return;
      await new Promise((r) => { wake = r; });
      wake = null;
    }
  }
  if (abortController.signal.aborted) close();
  else abortController.signal.addEventListener('abort', close, { once: true });
  if (steer) {
    steer.push = (text) => {
      if (closed || plain) return false;
      queue.push({ type: 'user', message: { role: 'user', content: String(text) }, parent_tool_use_id: null, session_id: sessionId || resume || '', priority: 'next' });
      resultSeen = false; // the session runs on with it
      wake?.();
      return true;
    };
  }

  let sessionId = resume || null;
  let text = '';
  let lastText = '';
  let error = '';
  let sawDelta = false;
  let usage = null;
  let cost = 0;
  let raw = ''; // the error as Claude Code worded it
  let code = ''; // its kind, e.g. 'rate_limit'
  let rejected = null; // the last limit Claude Code reported as reached
  let context = 0; // how many tokens the conversation held at Claude's last step
  let resultSeen = false; // Claude's reply is in and it has not started on anything since
  let broken = ''; // set when the app ends the run itself: the line broke, or nothing moved
  let lastAt = Date.now();
  const began = Date.now();
  const inFlight = new Set(); // tool calls Claude is waiting on
  const outputs = new Map(); // tool_use_id -> the file a background command writes to
  const taskFiles = new Map(); // task_id -> that file
  const taskOfTool = new Map(); // tool_use_id -> the task it started
  let background = [];
  const reportBackground = () => onEvent?.({ type: 'background', tasks: background.map((t) => ({ ...t, outputFile: taskFiles.get(t.id) || '' })) });
  const endRun = (why) => { if (broken) return; broken = why; log(`run ended by the app: ${why}`); abortController.abort(); };

  // Nothing at all from Claude Code for a long time, while it waits on no tool and no
  // background job: it hangs. Ended, so the app tries again (retry.js).
  const watchdog = plain ? null : setInterval(() => {
    const quiet = Date.now() - lastAt;
    // The reply is in and the last background job has ended, but Claude Code did not wake
    // Claude for it (it does within a second when it is going to): the turn is over.
    if (turnOver({ resultSeen, background: background.length, inFlight: inFlight.size, queued: queue.length, quietMs: quiet })) close();
    // Background jobs that never end (a watch nobody stopped) do not hold the turn forever.
    const limit = background.length ? (resultSeen ? BG_WAIT_MS : Infinity) : inFlight.size ? WATCHDOG_TOOL_MS : WATCHDOG_MS;
    if (quiet > limit) endRun(`No sign of life from Claude Code for ${Math.round(quiet / 60_000)} minutes, so the app ended the run.`);
  }, 15_000);
  watchdog?.unref?.();

  try {
  for await (const msg of query({ prompt: input(), options })) {
    lastAt = Date.now();
    if (msg.session_id && msg.session_id !== sessionId) {
      sessionId = msg.session_id;
      onEvent?.({ type: 'session', sessionId });
    }
    if (msg.type === 'system') {
      if (msg.subtype === 'init' || (msg.subtype === 'session_state_changed' && msg.state !== 'idle')) {
        // Claude Code starts on something again (a job ended and woke Claude, or he added
        // a message): the reply seen before is no longer the last word.
        resultSeen = false;
      } else if (msg.subtype === 'session_state_changed') {
        // Idle after the reply, and no job left that could wake Claude: the turn is over.
        if (turnOver({ resultSeen, background: background.length, inFlight: inFlight.size, queued: queue.length, idle: true })) close();
      } else if (msg.subtype === 'background_tasks_changed' && Array.isArray(msg.tasks)) {
        background = msg.tasks.filter((t) => !t.ambient && !t.parent_task_id).map((t) => ({ id: t.task_id, description: t.description || t.task_type || 'a job', type: t.task_type || '' }));
        reportBackground();
      } else if (msg.subtype === 'task_started' && msg.tool_use_id) {
        // The task and the tool result that names its file arrive in either order.
        taskOfTool.set(msg.tool_use_id, msg.task_id);
        if (outputs.has(msg.tool_use_id)) { taskFiles.set(msg.task_id, outputs.get(msg.tool_use_id)); reportBackground(); }
      }
      continue;
    }
    if (msg.type === 'rate_limit_event') {
      // Which limit, and exactly when it lifts. A later "allowed" takes it back.
      rejected = fromEvent(msg.rate_limit_info);
      notePlanEvent(msg.rate_limit_info);
    } else if (msg.type === 'stream_event') {
      if (msg.parent_tool_use_id) continue; // a helper's own text is not shown
      resultSeen = false; // Claude is writing again
      const ev = msg.event;
      if (ev.type === 'content_block_start' && ev.content_block?.type === 'text') {
        lastText = '';
        onEvent?.({ type: 'text-start' });
      } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        sawDelta = true;
        text += ev.delta.text;
        lastText += ev.delta.text;
        onEvent?.({ type: 'text', delta: ev.delta.text });
      } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') {
        onEvent?.({ type: 'activity', text: 'Thinking' });
      }
    } else if (msg.type === 'assistant') {
      if (msg.error) {
        error = friendlyError(msg.error);
        code = msg.error;
        raw = (msg.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(' ') || msg.error;
      } else if (!msg.parent_tool_use_id) {
        code = '';
      }
      // What Claude read for this step plus what it wrote: the size of the conversation now.
      const u = !msg.parent_tool_use_id && msg.message?.usage;
      if (u) context = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
      for (const block of msg.message?.content || []) {
        if (block.type === 'tool_use') {
          if (!msg.parent_tool_use_id) inFlight.add(block.id);
          const summary = describeTool(block.name, block.input, cwd);
          onEvent?.({ type: 'tool-input', name: block.name, input: block.input || {} });
          if (summary) onEvent?.({ type: 'tool', name: block.name, summary, helper: Boolean(msg.parent_tool_use_id) });
        } else if (block.type === 'text' && !msg.parent_tool_use_id && !sawDelta) {
          // No partial messages arrived for this block: show it whole.
          text += block.text;
          lastText = block.text;
          onEvent?.({ type: 'text-start' });
          onEvent?.({ type: 'text', delta: block.text });
        }
      }
      sawDelta = false;
    } else if (msg.type === 'user' && !msg.parent_tool_use_id) {
      for (const block of Array.isArray(msg.message?.content) ? msg.message.content : []) {
        if (block.type !== 'tool_result') continue;
        inFlight.delete(block.tool_use_id);
        const said = resultText(block.content);
        // A command sent to the background says where its output goes.
        const file = backgroundOutput(said);
        if (file) {
          outputs.set(block.tool_use_id, file);
          const task = taskOfTool.get(block.tool_use_id);
          if (task) { taskFiles.set(task, file); reportBackground(); }
        }
        // The line to Claude Code broke: nothing Claude does from here can work. The run
        // ends as an error, and the app starts it again by itself (retry.js).
        if (block.is_error && STREAM_CLOSED.test(said)) {
          // Logged with what the app knew at that moment: why the line breaks is still open (24-11-2026).
          log(`stream closed: "${said.slice(0, 200)}" after ${Math.round((Date.now() - began) / 1000)} s; reply seen: ${resultSeen}, input closed by the app: ${closed}, background jobs: ${background.length}, tools in flight: ${inFlight.size}`);
          endRun('Stream closed: the line between the app and Claude Code broke mid-turn.');
        }
      }
      onEvent?.({ type: 'tool-result' });
    } else if (msg.type === 'result') {
      resultSeen = true;
      // Nothing runs in the background: the reply is the end. With a job still running the
      // line stays open, Claude is woken when it ends, and the next reply comes back here.
      if (turnOver({ resultSeen, background: background.length, inFlight: inFlight.size, queued: queue.length, idle: true })) close();
      if (msg.is_error || msg.subtype !== 'success') {
        raw = msg.result || (msg.errors || []).join(' ') || raw || msg.subtype;
        error = friendlyError(raw);
      } else {
        // A turn whose last word was "limit reached" did not finish, whatever the result says.
        if (code !== 'rate_limit') { error = ''; raw = ''; }
        if (!lastText && msg.result) lastText = msg.result;
      }
      usage = msg.usage || null;
      cost = msg.total_cost_usd || 0;
    }
  }
  } catch (err) {
    if (!broken) throw err;
  } finally {
    clearInterval(watchdog);
    close();
    if (steer) steer.push = () => false;
  }
  if (broken) return { sessionId, text, finalText: lastText, error: broken, aborted: false, usage, cost, limit: null, context };
  const limit = error ? limitOf({ error: raw, code, seen: rejected }) : null;
  return { sessionId, text, finalText: lastText, error, aborted: abortController.signal.aborted, usage, cost, limit, context };
}

const BG_WAIT_MS = 3 * 3600_000;
const WATCHDOG_MS = 20 * 60_000;
const WATCHDOG_TOOL_MS = 70 * 60_000; // a tool may run long (pi_shell up to 60 minutes)
const STREAM_CLOSED = /stream closed|Tool permission (stream closed|request failed)/i;
const WAKE_GRACE_MS = 30_000;

// Whether the app may close its line to Claude Code: Claude's reply is in, he has nothing
// waiting to go in, no tool call is open and no background job is left that would wake
// Claude again. Right after the reply (or on "idle") that is enough. When the last job
// ended after the reply, Claude Code wakes Claude within a second; only when nothing has
// come for a while was there no wake, and the turn is over.
export function turnOver({ resultSeen, background = 0, inFlight = 0, queued = 0, idle = false, quietMs = 0 }) {
  if (!resultSeen || background || inFlight || queued) return false;
  return idle || quietMs > WAKE_GRACE_MS;
}

// Where a command sent to the background writes its output, from what the tool said.
export function backgroundOutput(said) {
  const m = /Output is being written to:?\s*(\S+)/i.exec(said) || /((?:[A-Za-z]:[\\/]|\/)[^\s"'`]*?\.output)\b/.exec(said);
  return m ? m[1].replace(/[.,;)`]+$/, '') : '';
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join(' ');
  return '';
}
