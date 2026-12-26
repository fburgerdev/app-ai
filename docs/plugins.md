# Plugins

Open **Settings → Plugins**, enter the GitHub repository as `owner/name` or paste its HTTPS URL, then press **Add repository**. For Wellbeing use `fburgerdev/app-ai-plugins-shared`. Turn on **Wellbeing** when it appears to get the Pomodoro button. New plugins start off.

app-ai saves the repository and its exact Git revision in `state.json` alongside the plugin switches and data. Handover sync carries those settings through app-ai-data. Each device downloads the same revision into a local cache that stays out of app-ai-data. For a private repository, each device needs Git access. If a download fails, **Retry download** tries the saved revision again. **Update** installs and syncs the latest revision, and **Remove** takes the library out of the setup while keeping plugin preferences.

For development, you can still put a local checkout under `plugins/` (or `APP_AI_PLUGINS_DIR`) and restart app-ai. Local checkouts are specific to their device. Use one copy of each plugin.

## Moving a plugin

Move the entire plugin directory and keep the `id` in its `plugin.json`. Update both registered repositories in Settings, or restart app-ai if you use local checkouts. app-ai stores the enabled switch and data by plugin ID, including while its library is absent. If both libraries declare the same ID, the plugin is unavailable until only one copy remains.

## Companion apps

Update the shared plugin library, enable **Companion apps**, then select **Add Video Kit** or **Add Code Kit**. Each entry has its own switch and keeps the familiar icon in the top bar. You can also add a GitHub repository by entering a name, local port and icon. The custom app needs a standalone Node `server.mjs` that uses `HOST` and `PORT`. Pick a free port on the laptop.

The repo, port, icon and switches follow app-ai-data. The actual apps run on the laptop in their own local checkouts and update from the default branch. The inbox can be handed to the hub while those apps stay open. Turning off an entry or the plugin stops the processes app-ai started. Code Kit's review data and Video Kit's existing working copies are reused.

The controls in **Settings → Plugins** take over from the old Kit switches in `config.json`. If you used a custom port, use the app form with the same repository and port. Existing `codeKit.dir` and `videoKit.dir` checkout locations are still used by their respective Kit entries.

## Plugin files

- `plugin.json` declares a stable `id`, a `name`, `apiVersion: 1` and an optional `description`. An optional `toolbar` object declares its button's `id`, `label` and the existing button ID to place it `after`. Use stable IDs for both the plugin and its button.
- `browser.js` exports `mount(context)` and returns an object with `update()` and `dispose()`. The context includes the toolbar `button` if declared, `read()` for current plugin data and `dispatch(action, value)` for a server action. Dispose removes the plugin's timers, listeners and DOM.
- `style.css` is optional and loads with the plugin.
- `server.mjs` is optional. Its synchronous `update(data, action, value)` returns serializable data, or `undefined` for no change. Optional `disable(data)` can stop active work while preserving preferences. Data is visible to the app's browser, so store preferences there and keep credentials in the installation's secret storage.

Install libraries you trust. Enabled plugin code runs inside the app's browser and any plugin server module runs in the app's Node process.
