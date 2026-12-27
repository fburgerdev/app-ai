import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { git } from './git.js';
import { libraryName } from './plugin-libraries.js';

export const COMPANION_PLUGIN = 'companion-apps';

async function checkoutIcon(dir) {
  try {
    const root = await fs.realpath(dir);
    const file = path.join(root, 'public', 'icon.svg');
    if (await fs.realpath(file) !== file) return null;
    const info = await fs.stat(file);
    if (info.isFile() && info.size > 0 && info.size <= 64 * 1024)
      return { file, version: String(info.mtimeMs) };
  } catch { /* the checkout may still be downloading */ }
  return null;
}

export function companionEntries(plugin, installed, appPort) {
  if (!installed || plugin?.enabled !== true || !Array.isArray(plugin.data?.apps)) return [];
  const entries = [];
  const ids = new Set();
  const ports = new Set([Number(appPort)]);
  for (const app of plugin.data.apps) {
    try {
      const { id, name, port, icon, enabled } = app;
      const repo = libraryName(app.repo);
      if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,30}$/.test(id) || ids.has(id)) continue;
      if (typeof name !== 'string' || !name.trim() || !Number.isInteger(port) || port < 1024 || port > 65535) continue;
      if (enabled !== false && ports.has(port)) continue;
      ids.add(id);
      if (enabled !== false) ports.add(port);
      entries.push({ id, name: name.trim().slice(0, 60), repo, port,
        icon: ['code', 'video'].includes(icon) ? icon : 'app', enabled: enabled !== false });
    } catch { /* malformed saved descriptor */ }
  }
  return entries;
}

export async function updateCompanionCheckout(dir, url) {
  await fs.mkdir(path.dirname(dir), { recursive: true });
  if (!(await fs.stat(path.join(dir, '.git')).catch(() => null))) {
    await git(path.dirname(dir), ['clone', '--quiet', '--no-recurse-submodules', '--', url, dir], { timeout: 120_000 });
    return true;
  }
  const origin = (await git(dir, ['remote', 'get-url', 'origin'])).trim();
  if (origin !== url) throw new Error('The checkout belongs to another repository.');
  await git(dir, ['fetch', '--quiet', '--prune', '--no-recurse-submodules', 'origin'], { timeout: 60_000 });
  await git(dir, ['remote', 'set-head', 'origin', '--auto'], { timeout: 15_000 }).catch(() => {});
  const branch = (await git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => 'origin/main')).trim();
  const want = (await git(dir, ['rev-parse', branch])).trim();
  if ((await git(dir, ['rev-parse', 'HEAD'])).trim() === want) return false;
  await git(dir, ['checkout', '--quiet', '--no-recurse-submodules', '--detach', want]);
  return true;
}

export function createCompanionRuntime({ resolve, log, fake = false, intervalMs = 180_000 }) {
  const running = new Map();
  const checkouts = new Map();
  let definitions = [];
  let chain = Promise.resolve();

  function terminate(child) {
    return new Promise(resolve => {
      const deadline = setTimeout(() => child.kill('SIGKILL'), 5000);
      deadline.unref();
      child.once('close', () => { clearTimeout(deadline); resolve(); });
      child.kill();
    });
  }

  function stop(record) {
    record.active = false;
    clearTimeout(record.retry);
    return record.child ? terminate(record.child) : Promise.resolve();
  }

  function retry(record, update = false, delay = intervalMs) {
    if (!record.active) return;
    clearTimeout(record.retry);
    record.retry = setTimeout(() => void start(record, update), delay);
    record.retry.unref();
  }

  async function start(record, update = true) {
    if (!record.active || record.starting) return;
    record.starting = true;
    const app = record.app;
    try {
      if (update) {
        const previous = checkouts.get(app.dir) || Promise.resolve();
        const checkout = previous.catch(() => {}).then(() => record.active && updateCompanionCheckout(app.dir, app.url));
        checkouts.set(app.dir, checkout);
        const changed = await checkout.catch(error => {
          log(`${app.name}: ${error.message}`);
          return false;
        });
        if (checkouts.get(app.dir) === checkout) checkouts.delete(app.dir);
        if (record.active && changed && record.child) await terminate(record.child);
      }
      if (!record.active) return;
      if (record.child) { retry(record, true); return; }
      const address = `http://127.0.0.1:${app.port}${app.healthPath || '/'}`;
      if (await fetch(address, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)) {
        // A server started outside app-ai belongs to its operator.
        retry(record, true);
        return;
      }
      if (!record.active) return;
      await fs.access(path.join(app.dir, 'server.mjs'));
      if (!record.active) return;
      const child = spawn(process.execPath, ['server.mjs', ...(app.args || [])], {
        cwd: app.dir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(app.port), ...app.env },
      });
      record.child = child;
      let stderr = '';
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
      child.on('error', error => log(`${app.name}: ${error.message}`));
      child.on('close', code => {
        record.child = null;
        if (!record.active || record.starting) return;
        if (code && stderr) log(`${app.name}: ${stderr.trim().split('\n').at(-1)}`);
        retry(record, true, 15_000);
      });
      retry(record, true);
    } catch (error) {
      if (record.active) log(`${app.name}: ${error.message}`);
      retry(record, true);
    } finally { record.starting = false; }
  }

  return {
    list: () => definitions.filter(app => app.enabled),
    icon: id => {
      const record = running.get(id);
      return record?.active ? checkoutIcon(record.app.dir) : Promise.resolve(null);
    },
    reconcile(entries) {
      const work = chain.then(async () => {
        definitions = entries;
        const wanted = new Map(entries.filter(app => app.enabled).map(app => [app.id, resolve(app)]));
        for (const [id, record] of running) {
          if (JSON.stringify(wanted.get(id)) === record.key) continue;
          running.delete(id);
          await stop(record);
        }
        if (fake) return;
        for (const [id, app] of wanted) {
          if (running.has(id)) continue;
          const record = { active: true, app, key: JSON.stringify(app) };
          running.set(id, record);
          void start(record);
        }
      });
      chain = work.catch(() => {});
      return work;
    },
    stop() {
      for (const record of running.values()) {
        record.active = false;
        clearTimeout(record.retry);
        record.child?.kill();
      }
    },
  };
}
