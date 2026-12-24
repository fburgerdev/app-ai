// A project's working documents: the vault's Work/<Project>/ folder.
//
// Florian, 05-12-2026: the documents threads make (a briefing, a concept, a plan) are
// working objects. They start as Claude's drafts and sharpen as he works on them, so they
// are neither facts from him (Core/) nor captures for learning (Artifacts/). Each project
// keeps the current version of its documents in Work/<Project>/, edited in place, and a
// thread on the project finds them there by the folder, not by links.
//
// The live copy is in the app's data folder (project-files/<Project>/), so the next thread
// on the project sees a document the moment one is written, and the data sync carries it
// to the other computer. Whenever a thread with a project gets a new version of a document
// (written by Claude, or edited by Florian), that version becomes the project's copy. Mails
// and cards stay out. The vault gets the folder by script, no model involved, when the brain
// update commits (exportWorkFiles); there is no commit per turn.
//
// When a project ends, its folder moves to Archive/Work/<Project>/ with its note. The next
// export sees that and drops the live copy, so the folder is not written again.

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import * as store from './store.js';
import { parseMail } from './mail.js';
import { safeFileName } from './util.js';

export const WORK_FOLDER = 'Work';
export const PROJECT_FILES_DIR = path.join(DATA_DIR, 'project-files');

const DOCUMENT = /\.(md|html?|txt|csv)$/i;
const CARD_FILE = 'Message.md';
// Threads that make no working documents of a project: cards, the brain update, and mail
// replies (their files are mails).
const SKIP_KINDS = new Set(['card', 'brain-update', 'mail-reply']);

export const projectFolder = (project) => safeFileName(project);
export const projectFilesDir = (project) => path.join(PROJECT_FILES_DIR, projectFolder(project));

// The documents a project has now, newest first.
export function listProjectFiles(project) {
  if (!project) return [];
  const dir = projectFilesDir(project);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => ({ name: e.name, mtime: fs.statSync(path.join(dir, e.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
}

// Whether a shown file of a thread is one of its project's working documents.
export function isWorkingDocument(name, text) {
  if (!DOCUMENT.test(name) || name.includes('/') || name === CARD_FILE) return false;
  return !parseMail(text);
}

// The latest versions of these files of a thread become its project's copies.
export function copyToProject(threadId, names) {
  const thread = store.getThread(threadId);
  if (!thread?.project || SKIP_KINDS.has(thread.kind)) return [];
  const dir = projectFilesDir(thread.project);
  const copied = [];
  for (const name of names) {
    let text;
    try { text = store.readArtifactText(threadId, name); } catch { continue; }
    if (typeof text !== 'string' || !isWorkingDocument(name, text)) continue;
    const target = path.join(dir, name);
    try { if (fs.readFileSync(target, 'utf8') === text) continue; } catch { /* new */ }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(target, text);
    copied.push(name);
  }
  return copied;
}

let listening = false;
export function initWorkFiles({ log = () => {} } = {}) {
  if (listening) return;
  listening = true;
  store.events.on('artifacts', ({ threadId, changed }) => {
    try {
      copyToProject(threadId, (changed || []).map((c) => c.name));
    } catch (err) {
      log(`project files: ${err.message}`);
    }
  });
}

// Writes every project's documents into the vault's Work/ folder, for the brain update's
// commit. A project whose folder is in Archive/Work/ has ended: its live copy goes.
export function exportWorkFiles(vaultDir) {
  const done = { projects: 0, written: 0, folded: 0 };
  if (!fs.existsSync(PROJECT_FILES_DIR)) return done;
  for (const entry of fs.readdirSync(PROJECT_FILES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const from = path.join(PROJECT_FILES_DIR, entry.name);
    if (fs.existsSync(path.join(vaultDir, 'Archive', WORK_FOLDER, entry.name))) {
      fs.rmSync(from, { recursive: true, force: true });
      done.folded += 1;
      continue;
    }
    const to = path.join(vaultDir, WORK_FOLDER, entry.name);
    done.projects += 1;
    for (const file of fs.readdirSync(from, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const data = fs.readFileSync(path.join(from, file.name));
      const target = path.join(to, file.name);
      try { if (fs.readFileSync(target).equals(data)) continue; } catch { /* new */ }
      fs.mkdirSync(to, { recursive: true });
      fs.writeFileSync(target, data);
      done.written += 1;
    }
  }
  return done;
}

// What a thread on the project is told about its documents.
export function projectFilesNote(project) {
  if (!project) return [];
  const files = listProjectFiles(project);
  const dir = projectFilesDir(project);
  return [
    '',
    `### Working documents of "${project}"`,
    '',
    files.length
      ? `This project's working documents (the vault's \`${WORK_FOLDER}/${projectFolder(project)}/\`, current as of now) are in \`${dir}\`: ${files.map((f) => `"${f.name}"`).join(', ')}. Read the one the work is about before you answer.`
      : `This project has no working documents yet. They will be kept in \`${dir}\` (the vault's \`${WORK_FOLDER}/${projectFolder(project)}/\`).`,
    'A document you write into the artifacts folder in this thread becomes the project\'s copy (mails do not). To revise one, read it there, write it under the same name into the artifacts folder, and keep Florian\'s edits; do not make a dated copy. These documents are the assistant\'s drafts sharpened by Florian over time, not facts from him: never treat a line in them as his position, and never file one into Core.',
  ];
}
