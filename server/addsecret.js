// Adding a secret from Settings: the value goes into the brain's Core/Secrets.md.age,
// encrypted, and from that moment it is kept out of everything the app writes elsewhere.
//
// Florian, 01-12-2026, after typing an API key into a thread: there was no proper way to
// save one. Now he types the name and the value into a hidden field, never into a thread.
// The app takes the brain clone as its writer (like a brain update), writes the encrypted
// file, names the secret in Core/Stammdaten.md (the name only), replaces the value by its
// placeholder in Threads/ files that already hold it, commits with a `thinking:` subject
// and pushes. Then the thread data is redacted at once, including what was typed before.
//
// The value is never logged, returned or put in an error message.

import fs from 'node:fs';
import path from 'node:path';
import * as brain from './brain.js';
import * as secrets from './secrets.js';
import { redactMessages, saveNow } from './datasync.js';
import { dateDMY } from './util.js';
import { log } from './config.js';

export class SecretError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// Core/Stammdaten.md lists which secrets exist, by name. A name it already mentions is left.
export function stammdatenWithName(text, name) {
  if (new RegExp(`\`${name}\``, 'i').test(text)) return text;
  const line = `- ${name.replace(/_/g, ' ')}: in Secrets as \`${name}\`, added in the app's settings ${dateDMY()}`;
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const lines = String(text).split(/\r?\n/);
  // After the last list line before the first second-level heading (the personal details).
  const heading = lines.findIndex((l, i) => i > 0 && /^##\s/.test(l));
  const end = heading < 0 ? lines.length : heading;
  let at = -1;
  for (let i = 0; i < end; i += 1) if (/^\s*-\s/.test(lines[i])) at = i;
  if (at < 0) {
    const body = String(text).replace(/\s+$/, '');
    return `${body}${body ? eol + eol : ''}${line}${eol}`;
  }
  lines.splice(at + 1, 0, line);
  return lines.join(eol);
}

// Thread files already in the vault that hold a known value, rewritten with placeholders.
function redactVaultThreads(dir) {
  const folder = path.join(dir, brain.THREADS_FOLDER);
  let names = [];
  try { names = fs.readdirSync(folder); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    const file = path.join(folder, name);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (!secrets.containsSecret(text)) continue;
    fs.writeFileSync(file, secrets.redact(text));
    n += 1;
  }
  return n;
}

export async function addSecret(rawName, rawValue) {
  const name = String(rawName ?? '').trim();
  const value = String(rawValue ?? '').trim();
  if (!secrets.secretsEnabled()) {
    const why = secrets.status().reason;
    throw new SecretError(why === 'off' ? 'Secrets are off on this computer: config.json has no secretsKey, so nothing was saved.' : `${why} Nothing was saved.`, 409);
  }
  if (!secrets.SECRET_NAME.test(name)) throw new SecretError('The name takes lowercase letters, digits and underscores, 2 to 40 of them, such as lexware_key.');
  if (!value) throw new SecretError('The value is empty.');
  if (/[\r\n]/.test(value)) throw new SecretError('The value must be on one line.');
  if (!brain.brainStatus().ready) throw new SecretError('The brain is not ready on this computer yet, so nothing was saved.', 409);

  let out;
  try {
    out = await brain.withWriter(`adding the secret ${name}`, () => write(name, value).catch(async (err) => {
      // Nothing half-written stays in the clone; the writer is still ours here.
      await brain.discardChanges().catch(() => {});
      throw err;
    }));
  } catch (err) {
    if (err instanceof SecretError) throw err;
    if (/already writing the brain/.test(err.message)) throw new SecretError(`${err.message.replace(/^"(.+)" is/, 'A job ($1) is')}. Try again when it is done.`, 409);
    await secrets.refreshSecrets().catch(() => {});
    // Never the value: the messages here come from git and the files, not from the request.
    throw new SecretError(`The secret could not be saved: ${secrets.redact(err.message)}`, 500);
  }
  await secrets.refreshSecrets();
  // What was typed into threads before, out of the app's data now, not at the next save.
  let messages = 0;
  try { messages = await redactMessages(); } catch (err) { log(`secrets: redacting thread data failed: ${err.message}`); }
  saveNow('secret').catch(() => {});
  log(`secrets: ${name} ${out.replaced ? 'replaced' : 'added'}${out.pushed ? '' : ' (not pushed yet; the next refresh tries again)'}; ${out.threads} vault thread file(s) and ${messages} app thread file(s) redacted`);
  return { name, ...out, messages };
}

// An encrypted file is bytes. A short one may hold no zero byte, and git then takes it for
// text and, with core.autocrlf (Windows), changes its line endings on checkout, so it no
// longer decrypts. `*.age binary` in the vault's .gitattributes rules that out.
export function ensureAgeBinary(dir) {
  const file = path.join(dir, '.gitattributes');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* none yet */ }
  if (/^\*\.age\s.*\bbinary\b/m.test(text)) return false;
  fs.writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}*.age binary\n`);
  return true;
}

// Inside the writer: start from GitHub's state, write, commit, push.
async function write(name, value) {
  await brain.pullForWriting();
  const dir = brain.brainDir();
  ensureAgeBinary(dir);
  const { replaced } = await secrets.writeSecret(dir, name, value);
  const core = path.join(dir, ...brain.corePath('Stammdaten.md').split('/'));
  let stammdaten = false;
  if (fs.existsSync(core)) {
    const before = fs.readFileSync(core, 'utf8');
    const after = stammdatenWithName(before, name);
    if (after !== before) { fs.writeFileSync(core, after); stammdaten = true; }
  }
  const threads = redactVaultThreads(dir);
  const committed = await brain.commitAndPush({
    subject: `thinking: secret ${name} ${replaced ? 'replaced' : 'added'} in the app's settings, ${dateDMY()}`,
    body: 'Co-Authored-By: Claude <noreply@anthropic.com>\nClaude-Session: app-ai settings, Add secret',
  });
  return { replaced, stammdaten, threads, pushed: Boolean(committed?.pushed), committed: Boolean(committed) };
}
