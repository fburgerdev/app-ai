// The vault's areas and projects, as the app shows them.
//
// The outline supplies the list from the vault. The app keeps no list of its own.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as brain from './brain.js';
import * as store from './store.js';
import { labelOf, labelMissing } from './labels.js';
import { directory, outline, outlinePath, parseOutline, schemaKey } from './brain-outline.js';

export { parseIndex, parseRanks } from './outline-parsers.js';

const indexFile = () => {
  const rel = outlinePath('projectIndex');
  return rel ? brain.readVaultFile(rel) : null;
};
// The folder was called Brain/ until 17-11-2026: its history is read under both names.
const OLD_CORE = 'Brain';
const coreNames = () => [...new Set([brain.coreName(), OLD_CORE])];
const asCore = (p) => (p.startsWith(`${OLD_CORE}/`) ? `${brain.coreName()}/${p.slice(OLD_CORE.length + 1)}` : p);
const parseIndexFile = (file) => parseOutline('parseIndex', fs.readFileSync(file.full, 'utf8'));

function statusOf(name) {
  const f = brain.resolveWikilink(name);
  if (!f) return 'active';
  try {
    return parseOutline('parseProjectStatus', fs.readFileSync(f.full, 'utf8'));
  } catch { return 'active'; }
}

// When each note was last changed in the vault, from git. Read once per vault state.
let noteTimes = { head: null, byPath: new Map() };
function noteChanged(name) {
  const head = schemaKey();
  if (noteTimes.head !== head) {
    const byPath = new Map();
    try {
      // Only a note that was added or edited counts: one that was merely moved (the
      // whole folder was renamed once) was not dealt with that day.
      const { projects, areas } = outline();
      const folders = coreNames().flatMap((c) => [`${c}/${projects}`, `${c}/${areas}`]);
      const out = execFileSync('git', ['-c', 'core.quotepath=off', 'log', '-M', '--diff-filter=AM', '--format=@%ct', '--name-only', '--', ...folders],
        { cwd: brain.brainDir(), encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
      let ts = 0;
      for (const line of out.split('\n')) {
        if (line.startsWith('@')) ts = Number(line.slice(1)) * 1000;
        else if (line && !byPath.has(asCore(line))) byPath.set(asCore(line), ts);
      }
    } catch { /* no history: threads alone decide */ }
    noteTimes = { head, byPath };
  }
  const f = brain.resolveWikilink(name);
  return f ? noteTimes.byPath.get(f.path) || 0 : 0;
}

// The areas and projects with what the app knows on top: whether a project is paused,
// whether it has open threads, and when Florian last dealt with it (his latest message
// in one of its threads, or the last change to its note in the vault).
export function projectTree() {
  const file = indexFile();
  if (!file) return { groups: [], missing: true };
  try { followRenames(); } catch { /* the outline shows what it can */ }
  const groups = withAreaFiles(parseIndexFile(file));
  const threads = store.listThreads().filter((t) => t.project && t.kind !== 'card');
  const stats = (name) => {
    const mine = threads.filter((t) => t.project === name);
    return {
      open: mine.filter((t) => t.state !== 'done').length,
      touched: Math.max(noteChanged(name), mine.reduce((max, t) => Math.max(max, t.lastUserTs || 0), 0)),
    };
  };
  for (const g of groups) {
    if (g.isArea) Object.assign(g, stats(g.name));
    for (const p of g.projects) {
      const status = statusOf(p.name);
      Object.assign(p, stats(p.name), { status, paused: status === 'paused' || status === 'blocked' });
    }
    if (g.isArea) g.touched = Math.max(g.touched, ...g.projects.map((p) => p.touched));
  }
  // 30,000 ft: the order of the areas, and what each should have reached in a year or two.
  // A name in the list that matches no area is passed over; the ranks of the others are
  // counted without it, so the numbers shown have no gap.
  const ranks = areaRanks();
  const byLower = new Map([...ranks].map(([name, r]) => [name.toLowerCase(), r]));
  const ranked = groups.filter((g) => g.isArea && byLower.has(g.name.toLowerCase())).sort((a, b) => byLower.get(a.name.toLowerCase()).rank - byLower.get(b.name.toLowerCase()).rank);
  for (const g of groups) if (g.isArea) { g.rank = 0; g.goal = ''; }
  ranked.forEach((g, i) => { g.rank = i + 1; g.goal = byLower.get(g.name.toLowerCase()).goal; });
  // Someday, each line with its short label (made in the background the first time).
  const someday = somedayList();
  labelMissing(someday.map((x) => x.text));
  const areaNames = new Map(groups.filter((g) => g.isArea).map((g) => [g.name.toLowerCase(), g.name]));
  const causes = causeList().map((cause) => ({
    ...cause,
    areas: [...new Set(cause.areas.map((name) => areaNames.get(name.toLowerCase())).filter(Boolean))],
  }));
  return { groups, causes, people: peopleList(), someday: someday.map((x) => ({ ...x, label: labelOf(x.text) || 'View Someday item' })) };
}

let causeCache = { head: null, list: [] };
export function causeList() {
  const rel = outlinePath('causes');
  if (!rel) return [];
  const head = schemaKey();
  if (causeCache.head === head && head) return causeCache.list;
  let names = [];
  try { names = fs.readdirSync(directory('causes')); } catch { /* optional directory */ }
  const causes = new Map();
  for (const file of names.sort()) {
    if (!file.endsWith('.md')) continue;
    try {
      const note = brain.readVaultFile(`${rel}/${file}`);
      if (!note) continue;
      const cause = parseOutline('parseCause', fs.readFileSync(note.full, 'utf8'));
      if (cause && !causes.has(cause.id)) causes.set(cause.id, { ...cause, name: file.slice(0, -3) });
    } catch { /* note unavailable during a vault update */ }
  }
  causeCache = { head, list: [...causes.values()] };
  return causeCache.list;
}

let funCache = { head: null, members: null };
export function funFocusMembers() {
  const head = schemaKey();
  if (funCache.head === head) return funCache.members;
  const fun = causeList().find((cause) => cause.id === 'fun');
  if (!fun) {
    funCache = { head, members: null };
    return null;
  }
  const areas = new Set(fun.areas.map((name) => name.toLowerCase()));
  const members = new Set([fun.name, ...fun.areas]);
  const file = indexFile();
  let groups;
  try { groups = file ? parseIndexFile(file) : []; } catch { return null; }
  for (const group of groups) {
    if (group.isArea && areas.has(group.name.toLowerCase())) {
      members.add(group.name);
      for (const project of group.projects) members.add(project.name);
    }
  }
  funCache = { head, members: [...members] };
  return funCache.members;
}

// Every note in Core/Areas is an area, whether or not the Projects Index has a heading
// for it: one that is missing there is added, without projects, so it is never hidden.
function areaFiles() {
  const dir = directory('areas');
  if (!dir) return [];
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3));
  } catch { return []; }
}
function withAreaFiles(groups) {
  const have = new Set(groups.filter((g) => g.isArea).map((g) => g.name.toLowerCase()));
  for (const name of areaFiles()) if (!have.has(name.toLowerCase())) groups.push({ name, isArea: true, projects: [] });
  return groups;
}

// ---------- people and Someday, shown like projects ----------
//
// So that they come back to Florian the way projects do: who has something open, when
// he last dealt with them; and each Someday item with how long it has sat there.

let peopleCache = { head: null, list: [] };
export function peopleList() {
  const dir = directory('people');
  if (!dir) return [];
  const head = schemaKey();
  if (peopleCache.head === head && head) return peopleCache.list;
  const excluded = new Set(outline().peopleExcluded);
  const list = [];
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')); } catch { /* no people yet */ }
  for (const file of names) {
    const name = file.slice(0, -3);
    if (name === 'README' || excluded.has(name)) continue;
    let text = '';
    try { text = fs.readFileSync(path.join(dir, file), 'utf8'); } catch { continue; }
    list.push({ name, ...parseOutline('parsePerson', text) });
  }
  peopleCache = { head, list };
  return list;
}

let somedayCache = { head: null, list: [] };
export function somedayList() {
  const SOMEDAY = outlinePath('someday');
  if (!SOMEDAY) return [];
  const head = schemaKey();
  if (somedayCache.head === head && head) return somedayCache.list;
  const file = brain.readVaultFile(SOMEDAY);
  if (!file) return [];
  const items = parseOutline('parseSomeday', fs.readFileSync(file.full, 'utf8'));
  // When each line last changed, from git.
  const times = [];
  try {
    const out = execFileSync('git', ['blame', '--line-porcelain', '--', SOMEDAY], { cwd: brain.brainDir(), encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    for (const line of out.split('\n')) if (line.startsWith('author-time ')) times.push(Number(line.slice(12)) * 1000);
  } catch { /* no history */ }
  const list = items.map(({ lineIndex, ...item }) => ({ ...item, touched: times[lineIndex] || 0 }));
  somedayCache = { head, list };
  return list;
}

// The files a thread on this project starts with: the project's own note and, for a
// project, the note of the area it belongs to.
export function projectContext(name) {
  if (!name) return [];
  const out = [];
  const add = (note) => {
    const f = brain.resolveWikilink(note);
    if (!f || !f.path.endsWith('.md') || out.some((o) => o.path === f.path)) return;
    // A brain update may move the note between finding it and reading it: then the
    // thread starts without it, rather than not at all.
    try { out.push({ path: f.path, text: fs.readFileSync(f.full, 'utf8') }); } catch { /* gone this moment */ }
  };
  add(name);
  const file = indexFile();
  if (file) {
    const area = parseIndexFile(file).find((g) => g.isArea && g.projects.some((p) => p.name === name));
    if (area) add(area.name);
  }
  return out;
}

// ---------- a renamed project keeps its threads ----------
//
// A thread belongs to a project by the note's name. When the note is renamed in the
// vault (a brain update, or Florian in a conversation), the name on the thread points
// at nothing: the thread starts without its project note and drops out of its folder.
// The rename is in the vault's history, so the thread follows it: a thread whose
// project is no longer known is moved to what git says the note is called now. Only
// a rename git recognises counts (the same note under a new name); a project that was
// deleted or folded into another one stays as it is on the thread.

let renameCache = { head: null, map: new Map() };
const noteName = (p) => (/\.md$/i.test(p) ? p.split('/').pop().replace(/\.md$/i, '') : '');

// Old note name -> the name it was renamed to, most recent rename of each name.
function noteRenames() {
  if (!outline()) return new Map();
  const head = schemaKey();
  if (renameCache.head === head && head) return renameCache.map;
  const map = new Map();
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=off', 'log', '-M', '--diff-filter=R', '--name-status', '--format=', '--', ...coreNames()],
      { cwd: brain.brainDir(), encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    for (const line of out.split('\n')) {
      const m = /^R\d*\t([^\t]+)\t([^\t]+)$/.exec(line.trim());
      if (!m) continue;
      const [from, to] = [noteName(m[1]), noteName(m[2])];
      if (from && to && from !== to && !map.has(from)) map.set(from, to); // newest first
    }
  } catch { /* no history to read: nothing follows */ }
  renameCache = { head, map };
  return map;
}

// What a project that is no longer in the vault is called now, or '' if git knows of no rename.
export function renamedTo(name) {
  const map = noteRenames();
  let now = name;
  for (let hop = 0; hop < 8 && map.has(now); hop += 1) {
    now = map.get(now);
    if (isKnownProject(now)) return now;
  }
  return '';
}

// Moves every thread filed under a renamed project to the project's new name. Cheap
// when nothing changed: it looks at the history once per vault state.
let followedAt = null;
export function followRenames() {
  if (!outline() || !brain.brainStatus().head) return 0;
  const head = schemaKey();
  if (followedAt === head) return 0;
  followedAt = head;
  let moved = 0;
  for (const t of store.listThreads()) {
    if (!t.project || t.kind === 'card' || isKnownProject(t.project)) continue;
    const to = renamedTo(t.project);
    if (!to) continue;
    store.updateThread(t.id, { project: to });
    moved += 1;
  }
  return moved;
}

// The GitHub repo a project or area note names, or ''.
export function repoOf(name) {
  if (!name) return '';
  const f = brain.resolveWikilink(name);
  if (!f) return '';
  try {
    return parseOutline('parseProjectRepo', fs.readFileSync(f.full, 'utf8'));
  } catch { return ''; }
}

// Threads can also belong to a cause, a person, or Someday.
export function isKnownProject(name) {
  if (!name || !outline()) return false;
  if (name === 'Someday' || causeList().some((c) => c.name === name) || peopleList().some((p) => p.name === name)) return true;
  const file = indexFile();
  if (!file) return false;
  return withAreaFiles(parseIndexFile(file)).some((g) => (g.isArea && g.name === name) || g.projects.some((p) => p.name === name));
}

// Every project and area with the area it belongs to (an area with itself).
export function areaOfProject() {
  const file = indexFile();
  const out = new Map();
  if (!file) return out;
  for (const g of withAreaFiles(parseIndexFile(file))) {
    if (g.isArea) out.set(g.name, g.name);
    for (const p of g.projects) if (!out.has(p.name)) out.set(p.name, g.isArea ? g.name : '');
  }
  return out;
}

// Every project and area by name, with what the index says about it, for telling which
// one a thread is about.
export function projectChoices() {
  const file = indexFile();
  if (!file) return [];
  const out = [];
  for (const g of withAreaFiles(parseIndexFile(file))) {
    if (g.isArea) out.push({ name: g.name, line: `${g.name} (area)` });
    for (const p of g.projects) out.push({ name: p.name, line: `${p.name}${p.about ? `: ${p.about}` : ''}${g.isArea ? ` (in ${g.name})` : ''}` });
  }
  return out;
}

export function areaRanks() {
  const rel = outlinePath('ranks');
  const file = rel ? brain.readVaultFile(rel) : null;
  if (!file) return new Map();
  try { return parseOutline('parseRanks', fs.readFileSync(file.full, 'utf8')); } catch { return new Map(); }
}
