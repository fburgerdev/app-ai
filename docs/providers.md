# AI providers

The app runs every model call through one function, `runAgent` in `server/agent.js`. It hands the turn to a provider adapter in `server/providers/`, picked by `params.provider` (Claude when none is named). Today there is one adapter, `claude.js`; a second, for ChatGPT through OpenAI's Codex, goes in beside it. Florian's decision, 30-11-2026: the app should not depend on one AI provider, and ChatGPT runs through Codex on his ChatGPT subscription.

## Where things live

| File | What it holds | Provider-specific? |
|---|---|---|
| `server/agent.js` | `runAgent`: picks the provider, records usage, notes limits; the stand-in (`APP_AI_FAKE=1`) | no |
| `server/providers/index.js` | the registry: `getProvider(name)`, `providerNames()`, `DEFAULT_PROVIDER` | no |
| `server/providers/claude.js` | one turn through the Claude Agent SDK (Claude Code) | yes |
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
- **The switch**: Settings → General → "Small jobs run on" (`background` in `state.json`, `claude` or `codex`). It moves only the jobs in `plain` and `lookup` mode (the queue's pick and learning, the router, digests, labels, the daily report, the supervisor, the voice host's questions). Threads and brain updates stay on Claude: the adapter refuses other modes.
- **Falls back to Claude** for a job the setting sent to ChatGPT when Codex is not signed in on this computer, not installed, cannot reach OpenAI, or is at its limit. A ChatGPT limit never holds Claude's work (`limits.js` only counts Claude's).
- **Models**: `haiku` → `gpt-6-luna`, `sonnet` → `gpt-6.2-sol`, `opus` and `fable` → `gpt-6.2-astra` (fable at `xhigh` effort). From `codex debug models`, 30-11-2026.
- **How it runs**: read-only sandbox, no approvals, an empty working folder of its own (`codex-plain/` in the data folder), no AGENTS.md, web search only in `lookup`. The app's instructions go in as `developer_instructions`, or into the input when longer than 6,000 characters (the Windows command line is short). The session file of a job is removed afterwards. Usage lines carry `provider: "codex"` and cost 0 (subscription).
- **Text** arrives a reply at a time, not word by word.

### Still to do for threads on ChatGPT

- The folder rules of `policy.js`: Codex has no check before each call, only its sandbox (`workspace-write` with `--add-dir` for the artifacts folder, workbench and an opened repo). The vault cannot be made read-only that way while it is the working folder; a thread would work from the workbench and get the vault as a read-only copy, or the app runs the shell itself.
- The app's tools: Codex takes MCP servers from its config (`mcp_servers.<name>.url`), so `defineServer` objects need an MCP transport, e.g. a local HTTP endpoint of the app per run.
- Messages in a running turn (`steer`): Codex has no input for them; they would wait for the next turn.
- Background jobs that outlive a reply, and a meter for ChatGPT's limits.
