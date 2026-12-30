import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { getState, savedPlugins, setState, setPomodoroAvailable } from './state.js';
import { libraryName } from './plugin-libraries.js';
import { DATA_DIR, THREADS_DIR } from './config.js';
import * as store from './store.js';

const ID = /^[a-z][a-z0-9-]{0,39}$/;
const STORAGE_KEY = /^[a-z0-9][a-z0-9_-]{0,99}$/;
const JPEG = /^\.jpe?g$/i;
const MAX_FILE = 25 * 1024 * 1024;
const MAX_JSON = 256 * 1024;
const ERRORS = {
  invalid_request: [400, 'Invalid plugin request.'],
  invalid_state: [400, 'This connection request expired or was already used. Start again in Settings.'],
  forbidden: [403, 'Open the plugin from the inbox.'],
  not_found: [404, 'Plugin or file is unavailable.'],
  conflict: [409, 'Plugin state changed. Refresh and try again.'],
  unavailable: [503, 'Plugin is temporarily unavailable.'],
  upstream: [502, 'The plugin service could not complete the request.'],
};

class PluginError extends Error {
  constructor(code) {
    super(code);
    this.code = Object.hasOwn(ERRORS, code) ? code : 'invalid_request';
  }
}

export const isPluginRequest = (pathname) => /^\/api\/plugins\/[^/]+\/request\/?$/i.test(pathname);
export const isPluginCallback = (pathname) => /^\/api\/plugins\/[^/]+\/oauth\/callback\/?$/i.test(pathname);

function isFileName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 &&
    !/[\\/:*?"<>|\u0000-\u001f]/.test(name) && !/[. ]$/.test(name);
}

function detectImage(bytes) {
  if (bytes.length >= 4 && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

// Inspect directories before opening the file, and never follow a link at the leaf.
function plainDirectories(root, dir) {
  const relative = path.relative(root, dir);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false;
  let current = root;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    if (!fs.lstatSync(current, { throwIfNoEntry: false })?.isDirectory()) return false;
  }
  return true;
}

function readRegular(root, filename, limit, isPrivate = false) {
  if (!plainDirectories(root, path.dirname(filename))) return null;
  const before = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!before?.isFile() || before.nlink !== 1 || before.size > limit) return null;
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev || stat.size > limit ||
        !plainDirectories(root, path.dirname(filename))) return null;
    if (isPrivate && process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))
      throw new PluginError('unavailable');
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (!read) break;
      length += read;
    }
    return length === stat.size ? bytes.subarray(0, length) : null;
  } finally { fs.closeSync(fd); }
}

function threadDirectory(id) {
  if (typeof id !== 'string' || !/^[a-z0-9]{6,40}$/.test(id) || !store.getThread(id))
    throw new PluginError('not_found');
  const dir = path.join(THREADS_DIR, id);
  if (!plainDirectories(DATA_DIR, dir)) throw new PluginError('not_found');
  return dir;
}

function threadFiles(id) {
  const dir = threadDirectory(id);
  const uploads = plainDirectories(DATA_DIR, path.join(dir, 'uploads')) ?
    fs.readdirSync(path.join(dir, 'uploads'), { withFileTypes: true })
      .filter(entry => entry.isFile() && isFileName(entry.name) && /\.(jpe?g|png|webp)$/i.test(entry.name))
      .map(({ name }) => ({ kind: 'upload', name })) : [];
  const index = readRegular(DATA_DIR, path.join(dir, 'artifacts.json'), MAX_FILE);
  const artifacts = index ? Object.entries(JSON.parse(index.toString('utf8')))
    .filter(([name, entry]) => isFileName(name) && /\.(jpe?g|json)$/i.test(name) && Array.isArray(entry?.versions))
    .map(([name, { versions }]) => ({ name, versions: versions.map(({ v }) => v) })) : [];
  return { uploads, artifacts };
}

function readThreadFile(id, ref, format) {
  const dir = threadDirectory(id);
  if (!ref || !isFileName(ref.name)) throw new PluginError('invalid_request');
  const ext = path.extname(ref.name);
  let filename;
  if (ref.kind === 'upload' && format === 'image' && /\.(jpe?g|png|webp)$/i.test(ext)) {
    filename = path.join(dir, 'uploads', ref.name);
  } else if (ref.kind === 'artifact' && Number.isSafeInteger(ref.version) && ref.version > 0 &&
      (format === 'image' ? JPEG.test(ext) : ext.toLowerCase() === '.json')) {
    const { artifacts } = threadFiles(id);
    if (artifacts.some(file => file.name === ref.name && file.versions.includes(ref.version)))
      filename = path.join(dir, 'versions', `v${ref.version}__${ref.name}`);
  } else throw new PluginError('invalid_request');
  const bytes = filename && readRegular(DATA_DIR, filename, format === 'image' ? MAX_FILE : MAX_JSON);
  if (!bytes) throw new PluginError('not_found');
  if (format === 'json') {
    try { return JSON.parse(bytes.toString('utf8')); }
    catch { throw new PluginError('invalid_request'); }
  }
  const contentType = detectImage(bytes);
  if (!contentType || (JPEG.test(ext) && contentType !== 'image/jpeg') ||
      (ext.toLowerCase() === '.png' && contentType !== 'image/png') ||
      (ext.toLowerCase() === '.webp' && contentType !== 'image/webp')) throw new PluginError('invalid_request');
  return { bytes, contentType };
}

export const readThreadImage = (id, ref) => readThreadFile(id, ref, 'image');

function privateStorage(id, assertActive) {
  const root = path.join(DATA_DIR, 'plugin-private');
  const dir = path.join(root, id);
  function location(key) {
    assertActive();
    if (typeof key !== 'string' || !STORAGE_KEY.test(key)) throw new PluginError('invalid_request');
    for (const folder of [root, dir]) {
      try { fs.mkdirSync(folder, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const stat = fs.lstatSync(folder);
      if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
        throw new PluginError('unavailable');
    }
    return path.join(dir, key);
  }
  return Object.freeze({
    get(key) { return readRegular(DATA_DIR, location(key), MAX_FILE, true); },
    set(key, bytes) {
      const filename = location(key);
      if (!Buffer.isBuffer(bytes) || bytes.length > MAX_FILE) throw new PluginError('invalid_request');
      const temp = path.join(dir, '.tmp-' + randomUUID());
      try {
        fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
        fs.renameSync(temp, filename);
      } finally { fs.rmSync(temp, { force: true }); }
    },
    delete(key) { fs.rmSync(location(key), { force: true }); },
    take(key) {
      const filename = location(key);
      const taken = path.join(dir, '.tmp-' + randomUUID());
      try { fs.renameSync(filename, taken); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      try { return readRegular(DATA_DIR, taken, MAX_FILE, true); }
      finally { fs.rmSync(taken, { force: true }); }
    },
  });
}

function pluginState(id) {
  const states = savedPlugins();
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

export function mountPlugins(app, root, log, {
  checkout, projectTree, changed = () => {}, settingsChanged = () => {}, beforeChange = () => {},
  ownsInbox = () => false, beginRequest = () => () => {},
} = {}) {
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
          const { id, name, description, apiVersion, toolbar, sleepSchedule, causeFocus, inbox } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
          if (typeof id !== 'string' || !ID.test(id) || typeof name !== 'string' || !name.trim()) throw new Error('plugin.json needs a valid id and name');
          if (apiVersion !== 1) throw new Error('Unsupported plugin API version');
          const browser = file(dir, 'browser.js');
          if (!browser) throw new Error('browser.js is missing');
          const server = file(dir, 'server.mjs');
          if (inbox !== undefined && (!server || inbox?.version !== 1 ||
              ['requests', 'oauth', 'drafting', 'background'].some(key => Object.hasOwn(inbox, key) && typeof inbox[key] !== 'boolean') ||
              inbox.oauth && !inbox.requests))
            throw new Error('Invalid inbox plugin contract');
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
              ...(id === 'wellbeing' && causeFocus === true && { causeFocus: true }),
              ...(inbox && { inbox: { version: 1, requests: inbox.requests === true, oauth: inbox.oauth === true, drafting: inbox.drafting === true,
                ...(inbox.background && { background: true }) } }) },
            browser, style, server,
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

  function failure(res, error, id) {
    if (!(error instanceof PluginError)) {
      log(`Plugin ${id}: inbox operation failed`);
      return res.status(500).json({ code: 'internal_error', error: 'Plugin could not complete the request.' });
    }
    const [status, message] = ERRORS[error.code];
    return res.status(status).json({ code: error.code, error: message });
  }

  function inboxRoute(capability, fn) {
    return async (req, res) => {
      const { id } = req.params;
      res.set('Cache-Control', 'no-store');
      const plugin = plugins.get(id);
      const state = pluginState(id);
      const assertActive = () => {
        const current = plugins.get(id);
        if (!plugin || !current?.info.inbox?.[capability] || current.server !== plugin.server || pluginState(id).enabled !== true)
          throw new PluginError('not_found');
        if (!ownsInbox()) throw new PluginError('unavailable');
        if (pluginState(id) !== state) throw new PluginError('conflict');
      };
      let end;
      try {
        assertActive();
        end = beginRequest();
        const host = Object.freeze({
          assertActive,
          fail: (code) => { throw new PluginError(code); },
          storage: privateStorage(id, assertActive),
          threadFiles: (threadId) => { assertActive(); return threadFiles(threadId); },
          readImage: (threadId, ref) => { assertActive(); return readThreadImage(threadId, ref); },
          readJsonArtifact: (threadId, ref) => { assertActive(); return readThreadFile(threadId, ref, 'json'); },
        });
        const backend = await import(pathToFileURL(plugin.server).href);
        assertActive();
        await fn(req, res, backend, host);
      } catch (error) { failure(res, error, id); }
      finally { end?.(); }
    };
  }

  const inboxJson = express.json({ limit: '64kb', inflate: false });
  app.post('/api/plugins/:id/request', (req, res, next) => {
    if (req.get('Sec-Fetch-Site') !== 'same-origin') return failure(res, new PluginError('forbidden'), req.params.id);
    return inboxJson(req, res, error => error ? failure(res, new PluginError('invalid_request'), req.params.id) : next());
  }, inboxRoute('requests', async (req, res, backend, host) => {
    const { action, value } = req.body || {};
    if (typeof action !== 'string' || !ID.test(action)) host.fail('invalid_request');
    const result = await backend.request({ action, value }, host);
    host.assertActive();
    if (result?.jpeg !== undefined) {
      const jpeg = result.jpeg;
      if (!Buffer.isBuffer(jpeg) || jpeg.length > 2 * 1024 * 1024 || detectImage(jpeg) !== 'image/jpeg' ||
          jpeg.at(-2) !== 0xff || jpeg.at(-1) !== 0xd9) throw new Error('Invalid JPEG thumbnail');
      return res.status(200).set('Content-Security-Policy', "sandbox; default-src 'none'")
        .set('Cross-Origin-Resource-Policy', 'same-origin').type('image/jpeg').send(jpeg);
    }
    if (!result || !Object.hasOwn(result, 'json') || result.json === undefined) throw new Error('Invalid plugin response');
    res.json(result.json);
  }));

  app.head('/api/plugins/:id/oauth/callback', (_req, res) => res.set('Cache-Control', 'no-store').sendStatus(405));
  app.get('/api/plugins/:id/oauth/callback', inboxRoute('oauth', async (req, res, backend, host) => {
    const { state, code, error } = req.query;
    if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{16,512}$/.test(state)) host.fail('invalid_state');
    if ((code !== undefined && (typeof code !== 'string' || !code || code.length > 4096)) ||
        (error !== undefined && (typeof error !== 'string' || !error || error.length > 128)) ||
        Boolean(code) === Boolean(error)) host.fail('invalid_request');
    const pending = await backend.consumeOAuthState(state, host);
    if (!pending) host.fail('invalid_state');
    host.assertActive();
    await backend.oauthCallback({ code, error, pending }, host);
    host.assertActive();
    res.redirect(303, '/');
  }));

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
  const backgroundJobs = new Set();
  async function runBackground() {
    for (const [id, plugin] of plugins) {
      if (!ownsInbox() || !plugin.info.inbox?.background || !enabledServer(id) || backgroundJobs.has(id)) continue;
      const state = pluginState(id);
      const assertActive = () => {
        if (!ownsInbox() || enabledServer(id) !== plugin.server || pluginState(id) !== state)
          throw new PluginError('unavailable');
      };
      backgroundJobs.add(id);
      const end = beginRequest();
      try {
        const backend = await import(pathToFileURL(plugin.server).href);
        assertActive();
        await backend.background({ assertActive, storage: privateStorage(id, assertActive),
          fail: code => { throw new PluginError(code); } });
      } catch { log(`Plugin ${id}: background refresh failed`); }
      finally { end(); backgroundJobs.delete(id); }
    }
  }
  return {
    runBackground,
    catalog: () => catalog,
    reconcile: () => serial(reconcile),
    backend: (id) => backends.get(enabledServer(id)),
    async draftingInstructions(threadId) {
      if (!ownsInbox()) return '';
      const instructions = [];
      for (const [id, plugin] of plugins) {
        if (!plugin.info.inbox?.drafting || pluginState(id).enabled !== true) continue;
        try {
          const backend = await import(pathToFileURL(plugin.server).href);
          if (enabledServer(id) !== plugin.server || !ownsInbox()) continue;
          const text = backend.draftingInstruction({ threadId, ...threadFiles(threadId) });
          if (typeof text === 'string' && text.trim()) instructions.push(text.trim().slice(0, 12_000));
        } catch { log(`Plugin ${id}: drafting instruction failed`); }
      }
      return instructions.join('\n\n');
    },
    async prepareBackend(id) {
      const server = enabledServer(id);
      if (!server || backends.has(server)) return;
      try { backends.set(server, await import(pathToFileURL(server).href)); }
      catch (error) { log(id + ': ' + error.message); }
    },
  };
}
