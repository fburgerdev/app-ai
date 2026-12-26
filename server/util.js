import { vaultRulesFolder } from './config.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Puts a freshly written temp file in the place of the real one. On Windows the rename
// fails (EPERM, EBUSY, EACCES) while anything else holds the target open for a moment: a
// virus scanner, the search indexer, a git or a script reading it. That passes within
// milliseconds, so it is tried again for about two seconds before it counts as an error;
// a turn once failed over it (30-11-2026).
const HELD = new Set(['EPERM', 'EBUSY', 'EACCES']);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function replaceFile(tmp, file, { rename = fs.renameSync, tries = 12, wait = pause } = {}) {
  for (let n = 1; ; n += 1) {
    try {
      return rename(tmp, file);
    } catch (err) {
      if (!HELD.has(err.code) || n >= tries) {
        try { fs.unlinkSync(tmp); } catch { /* nothing left to clear away */ }
        throw err;
      }
      wait(Math.min(20 * 2 ** (n - 1), 300));
    }
  }
}

const pad = (n) => String(n).padStart(2, '0');

// The vault writes dates as DD-MM-YYYY, so the app does too.
export function dateDMY(ts = Date.now()) {
  const d = new Date(ts);
  return `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()}`;
}

export function dateTimeDMY(ts = Date.now()) {
  const d = new Date(ts);
  return `${dateDMY(ts)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// A coloured block of a reply, as Claude writes one (prompts/thread.md, "Blocks").
export function block(kind, title, text) {
  return [`> [!${kind}]${title ? ` ${title}` : ''}`, ...String(text).trim().split('\n').map((l) => (l.trim() ? `> ${l}` : '>'))].join('\n');
}

export function todayLine() {
  const weekday = new Date().toLocaleDateString('en-GB', { weekday: 'long' });
  return `${weekday}, ${dateDMY()}`;
}

export function readPrompt(name, values = {}) {
  return renderPrompt(fs.readFileSync(path.join(ROOT, 'prompts', name), 'utf8'), values);
}

export function renderPrompt(text, values) {
  if (text.includes('Agent/')) text = text.replaceAll('Agent/', vaultRulesFolder() + '/');
  for (const [key, value] of Object.entries(values)) {
    text = text.split(`{{${key}}}`).join(value);
  }
  return text;
}

// A file name that is safe on Windows, macOS and Linux.
export function safeFileName(name, max = 80) {
  const cleaned = String(name)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  return (cleaned || 'untitled').slice(0, max).trim();
}

// The text of an assistant message, without tool lines.
export function messageText(message) {
  if (message.role === 'user') return message.text || '';
  return (message.parts || [])
    .map((p) => {
      if (p.type === 'text') return p.text;
      if (p.type === 'artifact') return `[made the file "${p.name}", version ${p.v}]`;
      return '';
    })
    .filter(Boolean)
    .join('\n\n');
}

// When the host was last talked to, and in which language. A thread that becomes ready
// soon after gets its spoken version prepared at once, so a walk does not wait for it.
export const voiceActivity = { at: 0, lang: 'en' };
