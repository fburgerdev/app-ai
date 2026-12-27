import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { checkoutDataDir, installedRemote, INSTANCE_FILE, platformDataDir } from '../server/config.js';
import { githubRepoFromRemote } from '../server/git.js';
import { libraryName } from '../server/plugin-libraries.js';
import { replaceFile } from '../server/util.js';

const usage = 'Usage: npm run setup -- [owner/repo] [--port 4318]';

function writeConfig(file, value) {
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  replaceFile(temp, file);
}

async function setup() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { help: { type: 'boolean', short: 'h' }, port: { type: 'string' } },
  });
  if (values.help) return console.log(usage);
  if (positionals.length > 1) throw new Error(usage);
  let [input] = positionals;
  if (!input && process.stdin.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { input = await prompt.question('Private GitHub data repository (owner/repo): '); }
    finally { prompt.close(); }
  }
  if (!input) throw new Error(usage);
  const repo = libraryName(input);
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!/^\d+$/.test(values.port) || port < 1 || port > 65535)) {
    throw new Error('Port must be a whole number from 1 to 65535.');
  }

  const binding = checkoutDataDir();
  const override = process.env.APP_AI_DATA;
  if (process.env.APP_AI_DATA_REPO !== undefined && githubRepoFromRemote(process.env.APP_AI_DATA_REPO).toLowerCase() !== repo) {
    throw new Error('APP_AI_DATA_REPO overrides the selected repository. Clear it before running setup.');
  }
  let dir = override ? path.resolve(override) : binding;
  if (!dir) {
    const profiles = path.join(path.dirname(platformDataDir()), 'app-ai-instances');
    fs.mkdirSync(profiles, { recursive: true });
    dir = fs.mkdtempSync(path.join(profiles, 'instance-'));
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('The instance config must be a JSON object.');
  const origin = installedRemote(dir);
  const remotes = [config.dataRepo, origin].filter(Boolean);
  const hasData = fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, 'state.json')) ||
    (fs.existsSync(path.join(dir, 'threads')) && fs.readdirSync(path.join(dir, 'threads')).length > 0);
  if (remotes.some(remote => githubRepoFromRemote(remote).toLowerCase() !== repo) || (!remotes.length && hasData)) {
    throw new Error('This instance already has a data profile. Set up a separate checkout with a fresh data folder for another repository.');
  }

  config.dataRepo ||= origin || 'https://github.com/' + repo + '.git';
  if (port !== undefined) config.port = port;
  writeConfig(file, config);
  if (!override && !binding) {
    fs.writeFileSync(INSTANCE_FILE, JSON.stringify({ dataDir: dir }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  console.log('Data repository: ' + repo);
  console.log('Data directory: ' + dir);
  console.log('App address: http://localhost:' + (process.env.APP_AI_PORT || config.port || 4317));
  console.log('Run npm ci, then npm start.');
}

try { await setup(); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
