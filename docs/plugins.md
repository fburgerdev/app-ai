# Plugins

Each library is an ordinary Git checkout under `plugins/` in the app-ai checkout. For Wellbeing, clone `fburgerdev/app-ai-plugins-shared` into `plugins/shared` on the machine running app-ai. The shared repository currently requires GitHub access. If you switch the active app between machines, install the library on both. You can also set `APP_AI_PLUGINS_DIR` to an absolute directory that contains the libraries.

Restart app-ai after installing, updating or moving a library, then open **Settings → Plugins**. New plugins start off. Once Wellbeing is on, the Pomodoro button appears in the top bar.

## Moving a plugin

Move the entire plugin directory to the destination library and keep the `id` in its `plugin.json`. Remove the source copy and restart app-ai. The app stores the enabled switch and data in its own state, using the plugin ID as the key. It keeps that state even when a library is absent. If two libraries contain the same ID, the plugin is unavailable until one copy is removed. Its saved state remains available after the conflict is resolved.

## Plugin files

- `plugin.json` declares a stable `id`, a `name`, `apiVersion: 1` and an optional `description`. An optional `toolbar` object declares its button's `id`, `label` and the existing button ID to place it `after`. Use stable IDs for both the plugin and its button.
- `browser.js` exports `mount(context)` and returns an object with `update()` and `dispose()`. The context includes the toolbar `button` if declared, `read()` for current plugin data and `dispatch(action, value)` for a server action. Dispose removes the plugin's timers, listeners and DOM.
- `style.css` is optional and loads with the plugin.
- `server.mjs` is optional. Its synchronous `update(data, action, value)` returns serializable data, or `undefined` for no change. Optional `disable(data)` can stop active work while preserving preferences. Data is visible to the app's browser, so store preferences there and keep credentials in the installation's secret storage.

Install libraries you trust. Enabled plugin code runs inside the app's browser and any plugin server module runs in the app's Node process.
