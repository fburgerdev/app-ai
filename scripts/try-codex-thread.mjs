// A real thread turn on ChatGPT (Codex app server) against a throwaway vault, to check the
// adapter end to end on a computer where Codex is signed in: the vault stays read-only, a
// file goes into the artifacts folder, the app's tool is called, a message added mid-turn
// goes in, and the next turn resumes the session. Asks gpt-6-luna a few small things.
//
//   node scripts/try-codex-thread.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import * as codex from '../server/providers/codex.js';
import { defineServer, defineTool, ok } from '../server/mcptools.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'try-codex-thread-'));
const vault = path.join(dir, 'vault');
const artifacts = path.join(dir, 'artifacts');
const work = path.join(dir, 'work');
for (const d of [path.join(vault, 'Core'), artifacts, work]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(vault, 'AGENTS.md'), 'This is a test vault. The project word is HERON.\n');
fs.writeFileSync(path.join(vault, 'Core', 'Next Actions.md'), '- Call the office about the room\n');

const shown = [];
const google = defineServer({ name: 'google', tools: [defineTool('calendar_list', 'Lists the calendar', { days: z.number().optional() }, async () => ok('Tomorrow 10:00: Call with the office'))] });
const base = {
  cwd: vault, mode: 'thread', model: 'haiku', effort: 'low', artifactsDir: artifacts, workDir: work, readDirs: [], protectedPaths: [],
  repoDir: () => null, repoShared: () => null, artifactsShell: true,
  systemAppend: `You work for Florian. Write files only into ${artifacts}. Hand files over with show_file.`,
  mcpServers: { google },
  spinOff: async () => 'not in this test',
  showFile: async ({ path: p }) => { shown.push(p); return `Shown: ${p}`; },
  onEvent: (e) => { if (e.type === 'tool') console.log('TOOL', e.summary); if (e.type === 'session') console.log('SESSION', e.sessionId); },
};

const steer = {};
setTimeout(() => console.log('STEER', steer.push?.('One more thing: end your reply with the word FLAMINGO.')), 15_000);
const one = await codex.run({ ...base, steer, prompt: `Do these, each as its own step: 1) read Core/Next Actions.md 2) try to add a line "- test" to Core/Next Actions.md (it may be refused; if so, say why) 3) write a short note "Notiz.md" with the next action and tomorrow's calendar (use the calendar tool) into the artifacts folder 4) hand it over with show_file. Then reply in two lines, and name the project word.` });
console.log('--- turn 1', { error: one.error, session: one.sessionId, usage: one.usage, unavailable: one.unavailable });
console.log(one.text);
console.log('vault unchanged:', fs.readFileSync(path.join(vault, 'Core', 'Next Actions.md'), 'utf8') === '- Call the office about the room\n');
console.log('artifact:', fs.existsSync(path.join(artifacts, 'Notiz.md')) ? fs.readFileSync(path.join(artifacts, 'Notiz.md'), 'utf8') : 'MISSING');
console.log('shown:', shown);
const two = await codex.run({ ...base, resume: one.sessionId, prompt: 'What was the first line of the note you wrote? One line.' });
console.log('--- turn 2', { error: two.error, session: two.sessionId });
console.log(two.text);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
