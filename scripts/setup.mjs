import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkoutDataDir, installedRemote, INSTANCE_FILE, platformDataDir } from '../server/config.js';
import { githubRepoFromRemote } from '../server/git.js';
import { libraryName } from '../server/plugin-libraries.js';
import { replaceFile } from '../server/util.js';

const usage = 'Usage: npm run setup -- [owner/repo] [--port 4318] [--provider claude|chatgpt]';
const interactive = Boolean(process.stdin.isTTY);

function providerFrom(input) {
  const choice = input.trim().toLowerCase();
  if (choice === '1' || choice === 'claude') return 'claude';
  if (['2', 'chatgpt', 'codex'].includes(choice)) return 'codex';
  throw new Error('Choose Claude or ChatGPT.');
}

async function ask(question) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try { return await prompt.question(question); }
  finally { prompt.close(); }
}

const providerName = (provider) => provider === 'codex' ? 'ChatGPT' : 'Claude';
const loginScript = fileURLToPath(new URL('./login.mjs', import.meta.url));

function signIn(provider) {
  if (!fs.existsSync(new URL('../node_modules/express/package.json', import.meta.url)) && process.env.npm_execpath) {
    const install = spawnSync(process.execPath, [process.env.npm_execpath, 'ci'], { stdio: 'inherit' });
    if (install.error) throw install.error;
    if (install.status !== 0) throw new Error('Dependency installation did not finish. Run npm ci, then rerun setup.');
  }
  const args = provider === 'codex' ? ['codex'] : [];
  const status = spawnSync(process.execPath, [loginScript, ...args, 'status'], { stdio: 'ignore' });
  if (status.status === 0) {
    console.log('Already signed in to ' + providerName(provider) + '.');
    return;
  }
  const login = spawnSync(process.execPath, [loginScript, ...args], { stdio: 'inherit' });
  if (login.error) throw login.error;
  if (login.status !== 0) throw new Error(providerName(provider) + ' sign-in did not finish. Rerun setup to try again.');
}

function writeConfig(file, value) {
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  replaceFile(temp, file);
}

async function setup() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { help: { type: 'boolean', short: 'h' }, port: { type: 'string' }, provider: { type: 'string' } },
  });
  if (values.help) return console.log(usage);
  if (positionals.length > 1) throw new Error(usage);
  let provider = values.provider === undefined ? '' : providerFrom(values.provider);
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!/^\d+$/.test(values.port) || port < 1 || port > 65535)) {
    throw new Error('Port must be a whole number from 1 to 65535.');
  }

  const binding = checkoutDataDir();
  const override = process.env.APP_AI_DATA;
  let dir = override ? path.resolve(override) : binding;
  const file = dir ? path.join(dir, 'config.json') : '';
  const config = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('The instance config must be a JSON object.');
  const origin = dir ? installedRemote(dir) : '';
  let input = positionals[0] || githubRepoFromRemote(config.dataRepo || origin);
  if (!input && interactive) input = await ask('Private GitHub data repository (owner/repo): ');
  if (!input) throw new Error(usage);
  const repo = libraryName(input);
  if (process.env.APP_AI_DATA_REPO !== undefined && githubRepoFromRemote(process.env.APP_AI_DATA_REPO).toLowerCase() !== repo) {
    throw new Error('APP_AI_DATA_REPO overrides the selected repository. Clear it before running setup.');
  }
  if (!dir) {
    const profiles = path.join(path.dirname(platformDataDir()), 'app-ai-instances');
    fs.mkdirSync(profiles, { recursive: true });
    dir = fs.mkdtempSync(path.join(profiles, 'instance-'));
  }
  fs.mkdirSync(dir, { recursive: true });
  const remotes = [config.dataRepo, origin].filter(Boolean);
  const hasData = fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, 'state.json')) ||
    (fs.existsSync(path.join(dir, 'threads')) && fs.readdirSync(path.join(dir, 'threads')).length > 0);
  if (remotes.some(remote => githubRepoFromRemote(remote).toLowerCase() !== repo) || (!remotes.length && hasData)) {
    throw new Error('This instance already has a data profile. Set up a separate checkout with a fresh data folder for another repository.');
  }

  if (interactive && !provider) {
    const previous = config.defaultChatProvider === 'codex' ? 'codex' : 'claude';
    const answer = await ask('AI for new chats [1 Claude, 2 ChatGPT] (' + providerName(previous) + '): ');
    provider = answer.trim() ? providerFrom(answer) : previous;
  }
  config.dataRepo ||= origin || 'https://github.com/' + repo + '.git';
  if (port !== undefined) config.port = port;
  const configFile = path.join(dir, 'config.json');
  writeConfig(configFile, config);
  if (!override && !binding) {
    fs.writeFileSync(INSTANCE_FILE, JSON.stringify({ dataDir: dir }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  console.log('Data repository: ' + repo);
  console.log('Data directory: ' + dir);
  console.log('App address: http://localhost:' + (process.env.APP_AI_PORT || config.port || 4317));
  if (provider) {
    if (interactive) signIn(provider);
    config.defaultChatProvider = provider;
    writeConfig(configFile, config);
    console.log('Default for new chats: ' + providerName(provider));
  }
  console.log(interactive ? 'Run npm start.' : 'Run npm ci if needed, then npm start.');
}

try { await setup(); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
