import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getState, setState, setPomodoroAvailable } from './state.js';
import { libraryName } from './plugin-libraries.js';

const ID = /^[a-z][a-z0-9-]{0,39}$/;

function pluginState(id) {
  const states = getState().plugins;
  return Object.hasOwn(states, id) ? states[id] || {} : {};
}

function directories(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => path.join(dir, entry.name));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

function file(dir, name) {
  const filename = path.join(dir, name);
  return fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile() ? filename : null;
}

export function mountPlugins(app, root, log, { checkout, projectTree, changed = () => {}, settingsChanged = () => {}, beforeChange = () => {} } = {}) {
  const plugins = new Map();
  const backends = new Map();
  let catalog;
  let chain = Promise.resolve();
  const serial = (fn) => {
    const task = chain.then(fn);
    chain = task.catch(() => {});
    return task;
  };
  function discover(libraries, installed) {
    plugins.clear();
    const duplicates = new Set();
    const errors = [];
    const scan = (dir) => {
      try { return directories(dir); }
      catch (error) {
        errors.push(`Could not read the plugins in ${path.basename(dir)} (${error.code || 'read error'}).`);
        return [];
      }
    };
    const sources = [...scan(path.resolve(root)).map(dir => ({ dir })), ...installed];
    for (const { dir: library, repo, revision } of sources) {
      for (const dir of scan(library)) {
        try {
          const manifest = file(dir, 'plugin.json');
          if (!manifest) continue;
          const { id, name, description, apiVersion, toolbar, sleepSchedule, causeFocus } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
          if (typeof id !== 'string' || !ID.test(id) || typeof name !== 'string' || !name.trim()) throw new Error('plugin.json needs a valid id and name');
          if (apiVersion !== 1) throw new Error('Unsupported plugin API version');
          const browser = file(dir, 'browser.js');
          if (!browser) throw new Error('browser.js is missing');
          if (toolbar && (typeof toolbar.id !== 'string' || !ID.test(toolbar.id) || typeof toolbar.label !== 'string')) throw new Error('Invalid toolbar button');
          if (duplicates.has(id) || plugins.has(id)) {
            duplicates.add(id);
            plugins.delete(id);
            continue;
          }
          const style = file(dir, 'style.css');
          plugins.set(id, {
            info: { id, name, repo, revision, description: typeof description === 'string' ? description : '',
              toolbar: toolbar ? { id: toolbar.id, label: toolbar.label, after: typeof toolbar.after === 'string' ? toolbar.after : '' } : null,
              style: Boolean(style), ...(id === 'wellbeing' && sleepSchedule === true && { sleepSchedule: true }),
              ...(id === 'wellbeing' && causeFocus === true && { causeFocus: true }) },
            browser, style, server: file(dir, 'server.mjs'),
          });
        } catch (error) {
          errors.push(`${path.basename(library)}/${path.basename(dir)}: ${error.message}`);
        }
      }
    }
    for (const id of duplicates) errors.push(`More than one plugin uses "${id}". Keep one copy and restart app-ai.`);
    for (const error of errors) log(error);
    setPomodoroAvailable(plugins.get('wellbeing')?.info.causeFocus === true);
    return { entries: [...plugins.values()].map(({ info }) => info), errors, libraries };
  }

  catalog = discover([], []);
  async function reconcile() {
    const entries = getState().pluginLibraries;
    const installed = await Promise.all(entries.map(async ({ repo, revision }) => {
      try { return { repo, ...await checkout(repo, revision) }; }
      catch { return { repo, revision, error: 'Could not download this revision. Check this device’s GitHub access and retry.' }; }
    }));
    catalog = discover(installed.map(({ repo, revision, error }) => ({ repo, revision, error })),
      installed.filter(entry => entry.dir));
    await changed(catalog);
    return catalog;
  }

  app.get('/api/plugin-libraries', (req, res) => res.json(catalog));
  app.put('/api/plugin-libraries', async (req, res) => {
    let repo;
    try { repo = libraryName(req.body?.repo); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    const action = req.body?.action || 'add';
    if (!['add', 'update', 'remove', 'retry'].includes(action)) return res.status(400).json({ error: 'Unknown library action' });
    try {
      const result = await serial(async () => {
        const previous = getState().pluginLibraries.find(entry => entry.repo === repo);
        if (action === 'retry' || (action === 'add' && previous)) return reconcile();
        const revision = action === 'remove' ? '' : (await checkout(repo)).revision;
        const entries = getState().pluginLibraries.filter(entry => entry.repo !== repo);
        if (revision) entries.push({ repo, revision });
        setState({ pluginLibraries: entries });
        return reconcile();
      });
      res.json(result);
    } catch {
      res.status(502).json({ error: `Could not download ${repo}. Check this device’s GitHub access and try again.` });
    }
  });

  app.get('/api/plugins/:id/:asset', (req, res) => {
    const plugin = plugins.get(req.params.id);
    if (!plugin || pluginState(req.params.id).enabled !== true) return res.sendStatus(404);
    const asset = req.params.asset === 'browser.js' ? plugin.browser : req.params.asset === 'style.css' ? plugin.style : null;
    if (!asset) return res.sendStatus(404);
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(asset, { dotfiles: 'allow' });
  });

  app.put('/api/plugins/:id', async (req, res) => {
    const { id } = req.params;
    const plugin = plugins.get(id);
    if (!plugin) return res.status(404).json({ error: 'Plugin is unavailable' });
    const { enabled, action } = req.body || {};
    const toggle = typeof enabled === 'boolean';
    if (!toggle && typeof action !== 'string') return res.status(400).json({ error: 'Expected a plugin toggle or action' });
    if (!toggle && pluginState(id).enabled !== true) return res.status(409).json({ error: 'Plugin is off' });
    try {
      let backend;
      if (plugin.server && (enabled !== false || pluginState(id).enabled === true)) {
        try { backend = await import(pathToFileURL(plugin.server).href); }
        catch (error) { if (enabled !== false) throw error; log(`${id}: ${error.message}`); }
      }
      // Read after loading the module so concurrent requests act on the latest state.
      const current = pluginState(id);
      let data = current.data;
      if (toggle) {
        if (!enabled && current.enabled && backend?.disable) {
          try { data = backend.disable(data); }
          catch (error) { log(`${id}: ${error.message}`); }
        }
      } else {
        if (current.enabled !== true) return res.status(409).json({ error: 'Plugin is off' });
        if (!backend?.update) return res.status(400).json({ error: 'Plugin does not accept actions' });
        data = backend.update(data, action, req.body.value, plugin.info.causeFocus ? { projectTree } : undefined);
        if (data === undefined) return res.json({ plugin: current });
      }
      const next = { ...current, enabled: toggle ? enabled : current.enabled, data };
      beforeChange(id);
      setState({ plugins: { ...getState().plugins, [id]: next } });
      await settingsChanged(id);
      res.json({ plugin: next, ...(plugin.info.causeFocus && { focus: getState().focus }) });
    } catch (error) {
      log(`${id}: ${error.message}`);
      if (error.code === 'PLUGIN_INPUT') return res.status(400).json({ error: error.message });
      if (error.status) return res.status(error.status).json({ error: error.message });
      res.status(500).json({ error: 'Plugin could not complete the request' });
    }
  });
  const enabledServer = (id) => pluginState(id).enabled === true ? plugins.get(id)?.server : null;
  return {
    catalog: () => catalog,
    reconcile: () => serial(reconcile),
    backend: (id) => backends.get(enabledServer(id)),
    async prepareBackend(id) {
      const server = enabledServer(id);
      if (!server || backends.has(server)) return;
      try { backends.set(server, await import(pathToFileURL(server).href)); }
      catch (error) { log(id + ': ' + error.message); }
    },
  };
}
