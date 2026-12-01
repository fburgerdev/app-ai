# AI providers

The app runs every model call through one function, `runAgent` in `server/agent.js`. It hands the turn to a provider adapter in `server/providers/`, picked by `params.provider` (Claude when none is named). Today there is one adapter, `claude.js`; a second, for ChatGPT through OpenAI's Codex, goes in beside it. Florian's decision, 30-11-2026: the app should not depend on one AI provider, and ChatGPT runs through Codex on his ChatGPT subscription.

## Where things live

| File | What it holds | Provider-specific? |
|---|---|---|
| `server/agent.js` | `runAgent`: picks the provider, records usage, notes limits; the stand-in (`APP_AI_FAKE=1`) | no |
| `server/providers/index.js` | the registry: `getProvider(name)`, `providerNames()`, `DEFAULT_PROVIDER` | no |
| `server/providers/claude.js` | one turn through the Claude Agent SDK (Claude Code) | yes |
| `server/providers/codex.js`, `codexthread.js` | ChatGPT through Codex: the small jobs (`codex exec`), threads (`codex app-server`) | yes |
| `server/policy.js` | what a turn may do (folders, commands), written against Claude Code's tool names | the rules no, the tool names yes |
| `server/apptools.js`, `server/google.js` | the app's own tools, described without an SDK | no |
| `server/mcptools.js` | `defineTool`, `defineServer`, `ok`, `fail` | no |
| `server/activity.js` | the one-line description of a tool call in the interface (Claude Code's tool names) | names yes |
| `server/plan.js`, `server/limits.js`, `server/usage.js` | Claude's plan meter, Claude's five-hour and weekly limits, Claude's prices | yes, still Claude-only |
| `scripts/login.mjs` | signs in the Claude Code inside the SDK | yes |

## An adapter

A module in `server/providers/` exporting:

- `name`, `label`: `'claude'`, `'Claude'`.
- `models`, `modelFor(name)`: the app names its models by Claude's families (`haiku`, `sonnet`, `opus`, `fable` in `state.js`); `modelFor` maps such a name onto the provider's own model. Claude takes them as they are.
- `run(params)`: one turn (below).
- `friendlyError(text)`: an error as Florian should read it (sign-in, limit).
- `afterRun()`: optional, called after every real run (Claude: the plan meter asks again).
- `limitFromError(message)`: the usage limit a run that threw ran into, `{ until, type }` or null.

### `run(params)`

The parameters `runAgent` passes on, the same for every provider:

- `prompt`, `systemAppend` (the app's instructions, added to the agent's own), `cwd`, `model`, `effort`, `title`, `signal` (abort), `resume` (the session to carry on).
- `mode`: `thread`, `extract` (the brain update), `plain` (no tools), `lookup` (web only). What each may do is in `policy.js`.
- The folders: `artifactsDir`, `workDir`, `readDirs`, `protectedPaths`, `repoDir()`, `reposDir`, `repoRoots`, `repoShared()`; flags `shell`, `artifactsShell`, `vaultWrite`, `secretsKey`.
- `mcpServers`: tool servers by key (`google`), as `defineServer` objects (or a server in the provider's own form, passed through). In a thread the adapter adds the app's own server, `buildAppServer({ spinOff, stackTools, repoTools, showFile, piShell, moveEvent, useDocument, continueLater, markPressing, rerunBrain })`, under the key `app`; the agent sees its tools as `mcp__app__<name>`.
- `steer`: the adapter sets `steer.push(text)` to put a message from Florian into the running turn, returning false when it cannot.
- `onEvent(event)`: what happens, as it happens (below).

It resolves to `{ sessionId, text, finalText, error, aborted, usage, cost, limit, context }`: the whole text, the last reply, an error for Florian (empty when it worked), the tokens (`input_tokens`, `output_tokens`, …) and price, the limit hit (`{ until, type }` or null), and how many tokens the conversation holds now.

### Events

| Event | When |
|---|---|
| `{ type: 'session', sessionId }` | the session is known (and again if it changes) |
| `{ type: 'text-start' }`, `{ type: 'text', delta }` | a reply block begins; its text streams |
| `{ type: 'activity', text }` | the model is thinking |
| `{ type: 'tool-input', name, input }`, `{ type: 'tool', name, summary, helper }` | a tool call, with its one-line summary (`activity.js`) |
| `{ type: 'tool-result' }` | tool results came back |
| `{ type: 'background', tasks: [{ id, description, type, outputFile }] }` | the jobs running in the background changed |

### What carries over between providers

A thread's session belongs to the provider that made it. A thread whose session is gone, or that changes provider, starts again from its own text (`recap` in `server/runner.js`), so nothing a thread said is lost.

## ChatGPT: the Codex adapter

`server/providers/codex.js` runs a turn through `@openai/codex-sdk`, which starts the Codex CLI that ships with it (`@openai/codex`), signed in with the ChatGPT subscription.

- **Sign in** once per computer: `npm run login -- codex` prints a link and a code to enter in the browser (works on the Pi). `npm run login -- codex status` says whether it is signed in.
- **The switch for the small jobs**: Settings → General → "Small jobs run on" (`background` in `state.json`, `claude` or `codex`). It moves only the jobs in `plain` and `lookup` mode (the queue's pick and learning, the router, digests, labels, the daily report, the supervisor, the voice host's questions). Threads go to ChatGPT by their quick select button (below); brain updates stay on Claude: the adapter refuses `extract`.
- **Falls back to Claude** for a job the setting sent to ChatGPT when Codex is not signed in on this computer, not installed, cannot reach OpenAI, or is at its limit. A ChatGPT limit never holds Claude's work (`limits.js` only counts Claude's).
- **Models**: `haiku` → `gpt-6-luna`, `sonnet` → `gpt-6.2-sol`, `opus` and `fable` → `gpt-6.2-astra` (fable at `xhigh` effort). From `codex debug models`, 30-11-2026.
- **How it runs**: read-only sandbox, no approvals, an empty working folder of its own (`codex-plain/` in the data folder), no AGENTS.md, web search only in `lookup`. The app's instructions go in as `developer_instructions`, or into the input when longer than 6,000 characters (the Windows command line is short). The session file of a job is removed afterwards. Usage lines carry `provider: "codex"` and cost 0 (subscription).
- **Text** arrives a reply at a time, not word by word.

### Threads on ChatGPT

Florian's yes, 01-12-2026: ChatGPT as an option per thread, next to Claude. A quick select button of his own (Settings → General) carries an AI, `claude` or `codex` (`provider` in `state.json`); a message sent with a ChatGPT button runs its turn on ChatGPT (`threadProvider` in `providers/index.js`). Brain updates and a stack's subthreads stay on Claude; Auto picks only from the five Claude tiers.

`server/providers/codexthread.js` runs such a turn through Codex's app server (`codex app-server`, JSON lines over stdio, its experimental API on), one process per turn:

- **The app's rules** (`policy.js`): the thread starts with approval policy `untrusted` and no sandbox, so Codex asks before every command and every file change, and the app answers with the same rules Claude is held to. A command that only reads (Codex parses it: read, list, search) is let through when every path it names is one Claude's Read may read. A declined call is followed by a message in the turn with the reason. Codex runs a saved Python or Node script through `app.run_workbench_script`. Only its child process gets the requested secret environment variables. The app redacts output before returning it to Codex.
- **The app's tools** are Codex's "dynamic tools", one namespace per server (`app`, `google`): Codex calls back into the app over the same connection (`item/tool/call`). They are given when the thread starts and stay with it when it is resumed in a new process.
- **Messages added mid-turn** go in with `turn/steer`.
- **Text** streams word by word (`item/agentMessage/delta`).
- **Sessions**: Codex's thread id. A thread records which AI its session belongs to (`sessionProvider`); a turn on the other AI starts from the thread's text (`recap`). A session Codex no longer has reads as "No conversation found", like Claude's.
- **Falls back to Claude** when ChatGPT is not signed in, unreachable or at its limit, and the thread says so in a line.
- **What the agent is told on top** (`THREAD_NOTE` in `codex.js`): the tool namespaces, files read with shell commands and written with apply_patch, no background jobs that wake it (start detached, `continue_later`), no sub-agents, web pages by search or curl from the workbench.
- **Checked** against codex-cli 0.172.0 with a real turn on the Pi, 01-12-2026: the vault stayed unchanged, a file went into the artifacts folder, Calendar and show_file were called, the next turn resumed the session. `node scripts/try-codex-thread.mjs` runs the same check where Codex is signed in.

Still Claude-only: the plan meter and the limits the app waits on (`plan.js`, `limits.js`), brain updates, stacks.
