// Signs this computer in to Claude with your Claude subscription, using the copy of
// Claude Code that ships inside the Agent SDK. Run once:  npm run login
// "npm run login -- status" shows whether you are signed in.
//
// ChatGPT through Codex, with your ChatGPT
// subscription:  npm run login -- codex      (a link and a code to enter in the browser,
// so it works on the Pi too);  "npm run login -- codex status" shows whether it is.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function run(command, args) {
  const child = spawn(command, args, { stdio: 'inherit' });
  child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
}

if (process.argv[2] === 'codex') {
  let script;
  try { script = require.resolve('@openai/codex/bin/codex.js'); } catch {
    console.error('The Codex program that comes with the app was not found. Run "npm install" first.');
    process.exit(1);
  }
  const action = process.argv[3] === 'status' ? ['login', 'status'] : ['login', '--device-auth'];
  run(process.execPath, [script, ...action]);
} else {
  const file = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const candidates = [
    `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/${file}`,
    `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}-musl/${file}`,
  ];

  let bin = null;
  for (const candidate of candidates) {
    try {
      bin = require.resolve(candidate);
      break;
    } catch {
      // try the next one
    }
  }
  if (!bin) {
    console.error('The Claude program that comes with the app was not found. Run "npm install" first.');
    process.exit(1);
  }

  const action = process.argv[2] === 'status' ? ['auth', 'status'] : ['auth', 'login', '--claudeai'];
  run(bin, action);
}
