// A project's working documents: kept live in the app's data, written into the vault's
// Work/<Project>/ by the brain update, dropped once the project's folder is archived.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup } from './helpers.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-workfiles-'));
process.env.APP_AI_DATA = path.join(root, 'data');
const vault = path.join(root, 'vault');
fs.mkdirSync(vault, { recursive: true });

const { loadConfig } = await import('../server/config.js');
loadConfig();
const store = await import('../server/store.js');
const work = await import('../server/workfiles.js');
work.initWorkFiles();

test.after(() => cleanup(root));

const write = (id, name, text, by = 'claude') => {
  fs.mkdirSync(store.artifactsDir(id), { recursive: true });
  fs.writeFileSync(path.join(store.artifactsDir(id), name), text);
  store.scanArtifacts(id, by, { serve: [name] });
};
const live = (project, name) => fs.readFileSync(path.join(work.projectFilesDir(project), name), 'utf8');

test('a project thread\'s documents become the project\'s copies; mails, cards and project-less threads do not', () => {
  const t = store.createThread({ title: 'Briefing', project: 'NRW Taste Testing' });
  write(t.id, 'Briefing.md', '# Briefing\n\nDraft.\n');
  write(t.id, 'Mail an Wiese.md', '---\ntype: mail\nto: a@b.de\nsubject: Dank\n---\nHallo\n');
  write(t.id, 'Liste.pdf', '%PDF stand-in');
  assert.deepEqual(work.listProjectFiles('NRW Taste Testing').map((f) => f.name), ['Briefing.md']);

  const loose = store.createThread({ title: 'No project' });
  write(loose.id, 'Notes.md', 'x');
  const card = store.createThread({ title: 'Card', kind: 'card', project: 'NRW Taste Testing' });
  write(card.id, 'Pitch.md', 'x');
  assert.deepEqual(work.listProjectFiles('NRW Taste Testing').map((f) => f.name), ['Briefing.md']);

  // A later thread revises it in place, and Florian's own edit counts too.
  const later = store.createThread({ title: 'Briefing, round two', project: 'NRW Taste Testing' });
  write(later.id, 'Briefing.md', '# Briefing\n\nSharpened.\n');
  assert.match(live('NRW Taste Testing', 'Briefing.md'), /Sharpened/);
  store.saveArtifact(later.id, 'Briefing.md', '# Briefing\n\nHis words.\n');
  assert.match(live('NRW Taste Testing', 'Briefing.md'), /His words/);

  const note = work.projectFilesNote('NRW Taste Testing').join('\n');
  assert.match(note, /"Briefing\.md"/);
  assert.match(note, /Work\/NRW Taste Testing\//);
});

test('the brain update writes Work/<Project>/ and drops the live copy of an archived project', () => {
  const t = store.createThread({ title: 'Plan', project: 'Old Project' });
  write(t.id, 'Plan.md', '# Plan\n');

  const done = work.exportWorkFiles(vault);
  assert.equal(fs.readFileSync(path.join(vault, 'Work', 'NRW Taste Testing', 'Briefing.md'), 'utf8'), '# Briefing\n\nHis words.\n');
  assert.ok(fs.existsSync(path.join(vault, 'Work', 'Old Project', 'Plan.md')));
  assert.equal(done.written, 2);
  assert.equal(work.exportWorkFiles(vault).written, 0, 'nothing changed, nothing written');

  // The project ended: its folder was moved to Archive/Work/ with its note.
  fs.mkdirSync(path.join(vault, 'Archive', 'Work'), { recursive: true });
  fs.renameSync(path.join(vault, 'Work', 'Old Project'), path.join(vault, 'Archive', 'Work', 'Old Project'));
  assert.equal(work.exportWorkFiles(vault).folded, 1);
  assert.equal(fs.existsSync(work.projectFilesDir('Old Project')), false);
  assert.equal(fs.existsSync(path.join(vault, 'Work', 'Old Project')), false, 'not written again');
});
