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

## Next: the Codex adapter

To be verified against the Codex SDK before building: that it streams text and tool events finely enough for the events above, that it takes a message in a running turn (`steer`), how far its sandbox can make single folders writable and the vault read-only (`policy.js` checks every call; Codex guards by sandbox), how it reaches the app's tools (MCP over a transport, since `defineServer` objects are in-process), and how its sign-in and limits are read.
