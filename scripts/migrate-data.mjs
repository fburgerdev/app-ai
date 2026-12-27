import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { CHECKOUT_DATA_DIR, INSTANCE_FILE, checkoutDataDir, platformDataDir } from '../server/config.js';

function within(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Keep the app's listener port reserved for the duration of the offline copy.
async function reservePort(port) {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(port, '127.0.0.1', resolve);
  }).catch(error => {
    if (error.code === 'EADDRINUSE') throw new Error('Port ' + port + ' is in use. Stop the instance before migrating.');
    throw error;
  });
  return socket;
}

function copyProfile(source, staging, destination) {
  const rebase = target => within(source, target) ? path.join(destination, path.relative(source, target)) : target;
  const entries = [];
  fs.cpSync(source, staging, {
    recursive: true,
    preserveTimestamps: true,
    filter(from, to) {
      const stat = fs.lstatSync(from);
      if (stat.isSymbolicLink() || (stat.isFile() && path.basename(from) === '.git') ||
        (stat.isFile() && /[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]gitdir$/.test(from))) {
        entries.push({ from, to, link: stat.isSymbolicLink() });
        return !stat.isSymbolicLink();
      }
      return true;
    },
  });

  for (const { from, to, link } of entries) {
    if (link) {
      const linkPath = fs.readlinkSync(from);
      const target = path.resolve(path.dirname(from), linkPath);
      const newTarget = !path.isAbsolute(linkPath) && within(source, target) ? linkPath : rebase(target);
      const type = process.platform === 'win32' && fs.statSync(from, { throwIfNoEntry: false })?.isDirectory() ? 'junction' : undefined;
      fs.symlinkSync(type === 'junction' ? rebase(target) : newTarget, to, type);
    } else {
      const contents = fs.readFileSync(from, 'utf8');
      const prefix = path.basename(from) === '.git' ? 'gitdir: ' : '';
      if (!contents.startsWith(prefix)) continue;
      const ref = contents.slice(prefix.length).trimEnd();
      const target = path.resolve(path.dirname(from), ref);
      if (!within(source, target)) {
        throw new Error('A Git worktree crosses the data folder boundary. Move that worktree into the profile before migrating.');
      }
      if (path.isAbsolute(ref)) fs.writeFileSync(to, prefix + rebase(target) + '\n');
    }
  }

  const configFile = path.join(staging, 'config.json');
  if (fs.existsSync(configFile) && !fs.lstatSync(configFile).isSymbolicLink()) {
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    let changed = false;
    for (const [group, key] of [[config, 'brainDir'], [config, 'reposDir'], [config, 'worktreesDir'],
      [config, 'sharedDir'], [config.videoKit, 'dir'], [config.codeKit, 'dir']]) {
      if (typeof group?.[key] !== 'string' || !group[key]) continue;
      const absolute = path.resolve(group[key]);
      if (!within(source, absolute)) continue;
      group[key] = rebase(absolute);
      changed = true;
    }
    if (changed) fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n');
  }
}

export async function migrateData() {
  if (process.env.APP_AI_DATA) {
    throw new Error('This instance uses APP_AI_DATA. Checkout migration supports the saved checkout profile or the platform default.');
  }
  const binding = checkoutDataDir();
  const destination = CHECKOUT_DATA_DIR;
  if (binding === destination) return console.log('This checkout already uses ' + destination);
  if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
    throw new Error('The checkout data folder already exists. Migration will not overwrite it.');
  }

  const original = binding || platformDataDir();
  if (!fs.statSync(original, { throwIfNoEntry: false })?.isDirectory() ||
      !['config.json', 'state.json', 'threads', '.git'].some(name => fs.existsSync(path.join(original, name)))) {
    throw new Error('No existing app-ai data was found for this checkout.');
  }
  const source = fs.realpathSync(original);
  const realDestination = path.join(fs.realpathSync(path.dirname(destination)), path.basename(destination));
  if (within(source, realDestination)) {
    throw new Error('The checkout is inside the current data folder. Move the checkout out of that folder before migrating.');
  }
  const configFile = path.join(source, 'config.json');
  const config = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {};
  const port = Number(process.env.APP_AI_PORT || config.port || 4317);
  const socket = await reservePort(port);
  try {
    const staging = fs.mkdtempSync(destination + '.migrate-');
    let published = false;
    try {
      copyProfile(source, staging, destination);
      if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
        throw new Error('The checkout data folder appeared during migration. Migration will not overwrite it.');
      }
      fs.renameSync(staging, destination);
      published = true;
      if (binding) fs.unlinkSync(INSTANCE_FILE);
    } catch (error) {
      if (published) fs.renameSync(destination, staging);
      throw error;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  } finally {
    socket.close();
  }
  console.log('Data directory: ' + destination);
  console.log('Original data kept at: ' + original);
}
