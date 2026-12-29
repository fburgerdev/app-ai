# Plugins

Open **Settings → Plugins**, enter the GitHub repository as `owner/repo`, then press **Add repository**. For shared plugins, add or update `fburgerdev/app-ai-plugins-shared`. New workflows start off on a fresh install.

app-ai saves the repository and its exact Git revision in `state.json` alongside the plugin switches and data. Handover sync carries those settings through app-ai-data. Each device downloads the same revision into a local cache that stays out of app-ai-data. For a private repository, each device needs Git access. If a download fails, **Retry download** tries the saved revision again. **Update** installs and syncs the latest revision, and **Remove** takes the library out of the setup while keeping plugin preferences.

For development, you can still put a local checkout under `plugins/` (or `APP_AI_PLUGINS_DIR`) and restart app-ai. Local checkouts are specific to their device. Use one copy of each plugin.

## Moving a plugin

Move the entire plugin directory and keep the `id` in its `plugin.json`. Update both registered repositories in Settings, or restart app-ai if you use local checkouts. app-ai stores the enabled switch and data by plugin ID, including while its library is absent. If both libraries declare the same ID, the plugin is unavailable until only one copy remains.

## Handoff

Update app-ai on both sides, then use **Settings → Plugins → Update** on the shared library. Installed libraries are pinned to an exact revision, so updating app-ai alone leaves the old Handoff form installed. Turn on **Handoff** and enter just the inbox name under **Settings → Plugins → Handoff**. app-ai supplies the address.

For two standalone inboxes on the same computer, use separate checkouts and ports as described in [Set up a new instance](../README.md#set-up-a-new-instance). app-ai uses their loopback addresses when no Tailscale route is verified.

Across computers, open app-ai over localhost on each device and use **Settings → Connections → Tailscale for Handoff** to enable or verify its private route. The setup also works on a standby. If Tailscale needs authorization, run the command shown on that device and choose **Verify**. The verified route grants access only to the peer endpoint and needs no **Allowed hosts** entry. Follow the [per-device setup steps](laptop.md#tailscale-for-handoff).

Pair two inboxes once by creating a pairing code on either inbox and pasting it into the other's Handoff settings within 15 minutes. Both sides save the pairing. In a shared inbox with equal devices, the inbox keeps its pairing across ownership changes. It advertises the owner's route first, and a reachable registered standby can forward to the owner if the direct route fails. The devices still use their registered full app origins for ownership and forwarding.

Open an idle conversation and choose **Handoff** next to **Send**, then click a reachable recipient. Any reply in the composer travels as the last message. Once the recipient confirms delivery, the reply is saved on the original without starting another assistant turn, and the original becomes **Done**. The copying and filing rules treat received history as context. **Return to [name]** sends the conversation back to its source.

Composer attachments, previous uploads and the latest version of each shown artifact travel with the thread, up to 24 MB total. Git work needs to be pushed separately. Each receiving installation uses its own provider session and connections.

## Companion apps

Update the shared plugin library, enable **Companion apps**, then select an app to add. Each entry has its own switch. App-ai uses `public/icon.svg` from the companion's checkout in the top bar, with a default icon while the asset is unavailable. You can also add a GitHub repository by entering a name and a free local port. The custom app needs a standalone Node `server.mjs` that uses `HOST` and `PORT`.

The repo, port, icon and switches follow app-ai-data. The actual apps run on the laptop in their own local checkouts and update from the default branch. The inbox can be handed to the hub while those apps stay open. Turning off an entry or the plugin stops the processes app-ai started. Code Kit's review data and Video Kit's existing working copies are reused.

The controls in **Settings → Plugins** take over from the old Kit switches in `config.json`. If you used a custom port, use the app form with the same repository and port. Existing `codeKit.dir` and `videoKit.dir` checkout locations are still used by their respective Kit entries.

To use **Odysseus**, add `fburgerdev/app-browser` with the name **Odysseus** and a free port, such as **4323**. Install Chrome or Edge on the laptop, then choose **Open browser** in a thread. The agent can open pages, inspect visible text and HTML, take screenshots, click, move the pointer, scroll, type and press keys in the linked tab.

With the current Odysseus Desktop, a thread can prepare an Instagram photo post using its own attachments (JPEG, PNG or WebP) or shown JPEG artifact versions. Attach the photos in App‑AI and ask the thread to prepare the post in Odysseus and stop for review. Leave the tab open after reviewing the screenshot and caption. Approve the exact draft in the same thread when ready to publish. The laptop must stay awake while the thread uses its browser, even when the Hub owns the inbox. This workflow does not require the Instagram API plugin.

On paired devices, the inbox owner relays commands over the registered device connection. The visible tab and its profile stay on the laptop. Both devices need the relay update. You can hand over with a tab open, or open a tab from the laptop after the Hub takes over. The laptop must be awake and reachable for browser commands. Closing the linked tab ends its connection.

## Vault context

Update the shared library and turn on **Vault context**. Enter a GitHub repository, its branch and the Markdown paths to include in each thread. The settings and switch follow handover. Private vaults need Git access on each device. A vault connected this way supplies context and note links.

If you already use Brain, app-ai keeps the current connection and adopts it when the plugin is installed. Leave the repository field blank or enter your existing repository and branch to keep using each device's existing checkout and the Brain view. If an older installation omitted the repo settings, app-ai recovers the remotes from the existing Brain and app data checkouts. Explicit empty repo settings still turn those connections off.

Turning the plugin off keeps its settings. Changes apply when the inbox is idle so a running turn or Brain update keeps its vault until it finishes.

## Brain filing

Install your personal library and turn on **Brain filing** to use **Update brain**, **Update Gmail**, and wake or defer Next Actions. The switch follows handover. The existing vault, update history, and filing progress stay in place. The Brain view remains available while filing is off.

The plugin runs the filing and note shortening steps and supplies the action rules and instructions for answering the update's questions. The host collects the inputs, controls writes and exports, and maintains progress across restarts and handover. The workflow requires the existing writable Brain connection. A vault connected only for context stays read-only.

## Brain outline

Update the personal library to get **Brain outline**. It supplies the existing Brain layout, including the project index, areas, People, Someday and Next Actions. Writable Brain connections adopt it when it first appears. Its switch follows handover. Turning it off leaves note browsing and **Brain filing** available. Waking and deferring actions use both plugins.

The Next Actions and Someday labels are generated in English, with up to four words. The underlying text stays available in the vault.

## Gmail

Update the shared library to get **Gmail**. Turn it on and connect Google under **Settings → Connections**. An existing Gmail grant adopts the plugin automatically. Gmail and Calendar have separate switches and permissions. Connections shows which service needs access, and turning either plugin off preserves the saved sign-in and the other service's access.

With **Brain filing** and Gmail enabled and connected, use **Include Gmail in Brain updates** to choose whether regular updates should import new mail. That preference follows handover. **Update Gmail** can still file mail by itself. A Brain update that skips Gmail leaves the mailbox's filing progress in place.

## Calendar

In **Settings → Plugins**, add or update `fburgerdev/app-ai-plugins-shared`, then enable **Calendar**. Under **Settings → Connections**, connect Google to grant Calendar access. Calendar works with or without a vault and can use Gmail conversation history when Gmail is connected.

Existing Calendar grants use the built-in workflow until the library offers Calendar. The first discovery adopts the existing grant automatically. A saved off switch takes precedence. The Calendar package supplies the preparation, briefing and debrief instructions and event timing. The app preserves event threads and discovery history when the plugin is switched off. Re-enable it to resume preparation.

## Opportunities

Add or update the shared library and turn on **Opportunities**. It offers editable work proposals based on your inbox context and drafts replies when Gmail is connected. It works without a vault. Edit, accept, decline or open a card as a chat from the inbox. Sending remains a separate action.

Update the personal library to add **Opportunity rules**. Enable it alongside **Opportunities** with the existing writable Brain connection to use the vault's outreach, reply and Waiting For rules. On existing Brain installations, the built-in workflow stays available until the packages arrive, and first discovery adopts them while respecting saved switches. You can update the app before updating either library.

**Settings → General → Look for opportunities** pauses reply drafts, proposals and outreach. Due chases remain available when the personal workflow is active. Turning off the **Opportunities** plugin pauses both kinds of cards. Calendar preparation continues independently.

## Wellbeing

Turn on **Wellbeing** for the Pomodoro timer and sleep screen. Set sleep hours in the plugin's settings. Settings is available from the sleep screen so you can change the hours or turn the feature off. Existing sleep settings and Pomodoro preferences carry over to the updated package.

## Daily reports

Turn on **Daily reports** to open Reports from the top bar or command palette. Enter a local time in the plugin settings for automatic reports, or leave it empty to write on request. The app uses recorded inbox activity and available connections. You can add your own lines. With a writable Brain, the lines also go to the notes pad for filing in the next update.

The first discovery adopts an explicitly enabled legacy schedule from `config.json`. Turning the plugin off cancels report generation and leaves saved reports available in read-only history.

## Supervisor

Turn on **Supervisor** and choose **Continue when no decision is needed** and **Review queued Next messages** independently. The first can carry on a finished reply that only asks for a go-ahead. The second can hold a queued Next message when a decision is needed. A scheduled go-ahead checks the switch again before it runs. Ordinary retries, explicit continuations and Next remain available.

Existing profiles use their prior go-ahead and Next review behavior until first discovery. Discovery adopts those choices. The saved switches control subsequent runs. Model and effort settings continue to travel in app-ai-data with the rest of the profile.

## Device handover

For a private pair, configure the receiver and shared data repository as in [Device handover](laptop.md#device-handover). Install or update the shared library and turn on **Device handover** on the controller. Register and select receivers in **Settings → Connections** on the controller. Transfer and take-back are in its inbox status menu. The controller must own the inbox to change candidates or this shared switch.

Legacy pairs keep their saved owner and adopt the plugin on discovery. The local ownership record also allows recovery if the library cannot load. Git backup and restore are configured separately, and work on a single installation.

## Plugin files

- `plugin.json` declares a stable `id`, a `name`, `apiVersion: 1` and an optional `description`. An optional `toolbar` object declares its button's `id`, `label` and the existing button ID to place it `after`. Use stable IDs for both the plugin and its button.
- `browser.js` exports `mount(context)` and returns an object with `update()` and `dispose()`. The context includes the toolbar `button` if declared, `read()` for current plugin data and `dispatch(action, value)` for a server action. Dispose removes the plugin's timers, listeners and DOM.
- `style.css` is optional and loads with the plugin.
- `server.mjs` is optional. Its synchronous `update(data, action, value)` returns serializable data, or `undefined` for no change. Optional `disable(data)` can stop active work while preserving preferences. Data is visible to the app's browser, so store preferences there and keep credentials in the installation's secret storage.

Install libraries you trust. Enabled plugin code runs inside the app's browser and any plugin server module runs in the app's Node process.

### Settings fields

Use the Agora settings as the model for text fields. Put a visible label above each field and let the host supply the theme surface, rounded border, padding and keyboard focus outline. Plain inputs and textareas inside plugin settings inherit that treatment, including password fields and read-only URLs. Use `githubRepoField(input)` for a GitHub repository to get the same field with a GitHub mark and the `owner/repo` format.

### Toolbar dialogs

Use a native `dialog.plugin-dialog` with a `.plugin-dialog-header` for its title and close button, a scrolling `.plugin-dialog-body`, and an optional `.plugin-dialog-footer` for the final action and status. Reuse `.btn`, `.btn-quiet`, `.btn-brain`, `.select` and `.panel-note` for controls and feedback. Keep plugin-specific styles for content such as an image grid.

## Inbox extension v1

The optional manifest field below adds capabilities to plugin API 1. Omit capabilities you do not use. Each flag defaults to false, and `oauth` requires `requests`. This extension works without a vault.

```json
{
  "id": "instagram",
  "name": "Instagram",
  "apiVersion": 1,
  "toolbar": { "id": "instagram-btn", "label": "Instagram", "after": "settings" },
  "inbox": { "version": 1, "requests": true, "oauth": true, "drafting": true }
}
```

### Browser requests

Set `inbox.background` to true to export an async `background(host)` hook. The inbox owner calls it every five minutes while the plugin is enabled, including when the browser is closed. It has the same installation-private storage, activity guard and error helper as a browser request. Use it to prepare review data. Publication belongs in a browser action.

- With `requests` enabled, `mount(context)` also receives `currentThreadId()` and `request(action, value)`. Call `currentThreadId()` at click time. It returns the displayed inbox thread's ID or `null`. The plugin can use its toolbar button to open its own drafts view filtered by that ID and use its existing `settings(body)` function for account configuration. The request returns JSON or a JPEG `Blob`. Use an object URL for a thumbnail and revoke it when the preview closes.
- The wire endpoint is `POST /api/plugins/<id>/request` with `Content-Type: application/json` and a JSON body `{action, value}` (64 KiB maximum). Actions match `[a-z][a-z0-9-]{0,39}`. Only the app's same-origin page may call it. The ingress checks `Sec-Fetch-Site: same-origin` and compares any supplied `Origin` to the exact inbox origin before device forwarding. There is no cross-origin browser support.
- Export `async request({action, value}, host)` in `server.mjs`, returning `{json: value}` or `{jpeg: buffer}`. The JPEG response supports re-encoded preview thumbnails up to 2 MiB. The host checks JPEG markers and sets the content type, nosniff, sandbox and no-store headers. Decode and re-encode thumbnails in the plugin. Return only browser-safe fields in JSON.
- Host errors are JSON `{code, error}`. The browser request rejects with those fields exposed as `Error.code` and `Error.message`, plus `Error.status`. Call `host.fail(code)` with `invalid_request` (400), `invalid_state` (400), `forbidden` (403), `not_found` (404), `conflict` (409), `upstream` (502) or `unavailable` (503). Unexpected exceptions are reported as `internal_error` (500) without the exception text. The existing forwarding layer can also report owner or connection errors. Unavailable capabilities and disabled plugins return 404 on valid requests.
- The handler runs on the inbox's current owner. Handover counts an accepted request as active until the handler finishes. Call `host.assertActive()` immediately before an external side effect, especially after an await. It throws if the capability or ownership has been lost. Perform authorization, preview token checks and replay protection in the plugin. A publish action should require deliberate browser confirmation of the snapshotted account, caption and media. Keep it out of agent tools and the synchronous settings update hook.

### OAuth callback

With `oauth` enabled the browser context also provides `callbackUrl`, built from the inbox page's origin and the fixed path `/api/plugins/<id>/oauth/callback`. For Instagram the path is `/api/plugins/instagram/oauth/callback`. Register the full URL at the provider and use the exact same URL when starting and completing OAuth. The browser can pass this URL in the start action. The plugin should accept only its configured private inbox redirect URI and bind it to the attempt. For HTTPS use a private inbox hostname already allowed by app-ai, with a loopback TLS proxy preserving the host and setting `X-Forwarded-Host` and `X-Forwarded-Proto: https`. The handoff-only Tailscale endpoint is not an inbox hostname. Open the inbox on the registered origin before connecting. The redirect is followed by the user's browser, so the endpoint can stay on the private network.

- The only callback is a top-level GET with one `state` (16–512 base64url characters) and either one `code` or one `error` from the provider. It sends `Cache-Control: no-store`. This route allows cross-site navigation, remains subject to the inbox Host and owner checks, and counts as a write for handover. HEAD cannot run the callback.
- Export `async consumeOAuthState(state, host)`. Generate state with a secure random generator when starting the flow, store a short-lived record bound to the exact redirect URI and attempt, and atomically take the record in this function. Return the validated record or a falsy value. `host.storage.take(key)` supplies the one-use primitive. A lowercase hex hash of the state with an OAuth-specific prefix fits the storage key grammar. The host will only call the exchange function after a truthy return.
- Export `async oauthCallback({code, error, pending}, host)`. It receives the consumed record as `pending`. Handle cancellation and exchange the code in the plugin, then return normally for a fixed 303 redirect to `/` or throw a safe error with `host.fail(code)`. Do not send tokens, provider errors or OAuth state back to the browser. The callback and any private data remain local to the inbox owner; a new owner needs its own connection.

### Server storage and thread files

- `host.storage.get(key)`, `set(key, buffer)`, `delete(key)` and `take(key)` are synchronous. Reads and takes return a new `Buffer` or `null`. Each entry is limited to 25 MiB. Keys match `[a-z0-9][a-z0-9_-]{0,99}`. Files are namespaced by plugin ID in the current installation's Git-ignored private storage, with 0700 directories and 0600 files on POSIX. On Windows the app data directory must be protected by the user's profile ACL. Storage stays out of app state, the vault, Git backup and handover. Use it for account credentials, one-use state and local snapshots. It persists across restart and plugin disable/enable.
- `host.threadFiles(threadId)` returns `{uploads, artifacts}`. Uploads are image refs `{kind: "upload", name}`. Artifacts are `{name, versions: [number, ...]}` for shown JPEG and JSON artifacts. Names are exact single filenames. The request's thread ID comes from the inbox, never from a path embedded in a draft.
- `host.readImage(threadId, ref)` returns `{bytes: Buffer, contentType}`. It accepts a JPEG, PNG or WebP thread upload by exact name, or a shown JPEG artifact with `{kind: "artifact", name, version}` and an explicit positive integer version. The host checks the applicable signature and limits each file to 25 MiB. The plugin should enforce its own decoded-pixel and output limits.
- `host.readJsonArtifact(threadId, ref)` takes the same versioned artifact ref for a shown `.json` file and returns parsed JSON (256 KiB maximum). Validate the schema in the plugin. Only resolve subsequent image references inside that same thread. These APIs keep paths on the server, reject symlinks and never fill secret placeholders. Snapshot validated bytes with the caption and selected account before presenting them for approval.

### Drafting hook and Instagram draft manifest

With `drafting` enabled, export the synchronous `draftingInstruction({threadId, uploads, artifacts})` from `server.mjs`. Return a short string or nothing. The host appends up to 12,000 characters to ordinary conversation turns even without a vault. The inputs have the same ref shapes as `host.threadFiles`. Instruct the model to create an artifact only when asked to draft for this workflow. The hook receives filenames as untrusted data and should format them as data. It receives no plugin credentials.

For Instagram, show a JSON artifact with a filename ending in `.instagram.json` and this versioned shape. A single image uses one entry. A carousel uses multiple entries in publish order. The plugin selects and binds the account during review. A manifest is a draft and carries no publish approval.

```json
{
  "version": 1,
  "caption": "Photos from our first plant-based lunch.",
  "images": [
    { "kind": "upload", "name": "lunch.jpg" },
    { "kind": "artifact", "name": "Team photo.jpg", "version": 2 }
  ]
}
```
