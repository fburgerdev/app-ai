// The queue: what Florian sees next.
//
// Instead of oldest-first, a small model orders what is waiting. It sees the waiting
// threads and cards, the mood line, the time of day, and a short profile learned from
// his earlier choices. The order is worked out in the background whenever something
// changes, so "next" never waits for a model.
//
// He can also drag a thread to where he wants it. It then stays at that place until he
// has dealt with it; the model orders the rest around it.
//
// Every choice he makes is written to queue/decisions.jsonl. Every so often a model
// rewrites queue/profile.md from that log. He can read and correct the profile.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, log } from './config.js';
import { runAgent } from './agent.js';
import * as store from './store.js';
import { focusNow, getState, readPad, writePad } from './state.js';
import { readPrompt } from './util.js';

const DIR = path.join(DATA_DIR, 'queue');
const DECISIONS = path.join(DIR, 'decisions.jsonl');
const META = path.join(DIR, 'meta.json');
const PINS = path.join(DIR, 'pins.json');

let config;
let order = []; // thread ids, best first
let why = '';
let lastKey = '';
let pins = new Map(); // thread id -> the place Florian dragged it to (0 is first)
let ranking = false;
let again = false;
let timer = null;
let learning = false;

export function initQueue(cfg) {
  config = cfg;
  fs.mkdirSync(DIR, { recursive: true });
  try { pins = new Map(Object.entries(JSON.parse(fs.readFileSync(PINS, 'utf8')))); } catch { pins = new Map(); }
  store.events.on('thread', (t) => {
    // A thread he answered, closed or put off is no longer held in its place.
    if (pins.has(t.id) && (t.state !== 'ready' || requeuedLately(t))) { pins.delete(t.id); savePins(); }
    if (t.state === 'ready' || order.includes(t.id)) schedule();
  });
  store.events.on('state', () => schedule());
  store.events.on('thread-deleted', ({ id }) => { if (pins.delete(id)) savePins(); schedule(); });
  // A profile from an older learner is relearned soon after the start, not at the next choice.
  setTimeout(() => maybeLearn().catch((err) => log(`queue: learning failed (${err.message})`)), 60_000).unref?.();
}

// The data folder changed on disk (the other computer's state came in).
export function reloadQueue() {
  try { pins = new Map(Object.entries(JSON.parse(fs.readFileSync(PINS, 'utf8')))); } catch { pins = new Map(); }
  lastKey = '';
  schedule();
}

// Pinned threads (events, and what he pinned himself) are not part of the queue.
// In focus, what does not belong to it waits outside the queue (store.isLater): what the
// app started, or for a project's focus everything of other projects.
const waiting = () => {
  const focus = focusNow();
  return store.listThreads().filter((t) => t.state === 'ready' && !t.hidden && !store.isPinned(t) && !(focus && store.isLater(t, focus))).sort((a, b) => a.queuedAt - b.queuedAt);
};

const requeuedLately = (t) => t.requeuedAt > Date.now() - (Number(config.queue.requeueMinutes) || 20) * 60_000;

function savePins() {
  try { fs.writeFileSync(PINS, JSON.stringify(Object.fromEntries(pins))); } catch { /* never in the way */ }
}

// The order to show: the model's ranking where it has one, new arrivals behind it,
// anything requeued a moment ago at the very back, and what he dragged at the place
// he dragged it to.
export function queueOrder() {
  const ready = waiting();
  const byId = new Map(ready.map((t) => [t.id, t]));
  const ranked = order.filter((id) => byId.has(id)).map((id) => byId.get(id));
  const rest = ready.filter((t) => !order.includes(t.id));
  const all = [...ranked, ...rest];
  const fresh = all.filter((t) => !requeuedLately(t));
  const requeued = all.filter(requeuedLately).sort((a, b) => a.requeuedAt - b.requeuedAt);
  const held = fresh.filter((t) => pins.has(t.id)).sort((a, b) => pins.get(a.id) - pins.get(b.id));
  // Deep work first, in the ranker's order, then everything else in its order. What he
  // put back a moment ago still goes to the very end, and what he dragged keeps its place.
  const free = fresh.filter((t) => !pins.has(t.id));
  const ids = [...free.filter((t) => store.isDeep(t)), ...free.filter((t) => !store.isDeep(t)), ...requeued].map((t) => t.id);
  for (const t of held) ids.splice(Math.min(pins.get(t.id), ids.length), 0, t.id);
  return ids;
}

// He dragged a waiting thread to a place in the queue.
export function moveTo(thread, index) {
  const before = queueOrder();
  const from = before.indexOf(thread.id);
  const to = Math.max(0, Math.min(Number(index) || 0, before.length - 1));
  if (from < 0 || from === to) return queueStatus();
  recordDecision('moved', thread, { to: to + 1, ahead: before.slice(to, to + 1).map((id) => store.getThread(id)?.title || '')[0] || '' });
  if (thread.requeuedAt) store.updateThread(thread.id, { requeuedAt: 0 });
  pins.set(thread.id, to);
  savePins();
  store.events.emit('queue', queueStatus());
  return queueStatus();
}

export function queueStatus() {
  const ids = queueOrder();
  const deep = ids.filter((id) => store.isDeep(store.getThread(id)));
  // The ranker's reason only holds when its first choice is still first.
  const first = store.getThread(ids[0]);
  const reason = first && store.isDeep(first) && order[0] !== first.id ? 'deep work goes first' : why;
  return { order: ids, deep, why: reason, ranking };
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => rank().catch((err) => log(`queue: ${err.message}`)), 1200);
  timer.unref?.();
}

// Deep work is put first after the ranking, so the ranker orders each part by itself;
// it is told which is which so its reason fits.
function describe(t) {
  const mins = Math.round((Date.now() - t.queuedAt) / 60_000);
  const waited = mins < 90 ? `${mins} min` : mins < 2880 ? `${Math.round(mins / 60)} h` : `${Math.round(mins / 1440)} d`;
  let kind = 'thread';
  if (t.kind === 'card') kind = `${t.card?.type === 'chase' ? 'chase card' : 'opportunity card'} (${t.card?.channel})`;
  else if (t.kind === 'brain-update') kind = 'brain update (its questions or a problem)';
  else if (t.kind === 'mail-reply') kind = t.pressing ? 'mail to answer, has to go out today' : 'mail to answer';
  const bits = [`[${kind}${store.isDeep(t) ? ', deep work' : ''}]`, t.title];
  if (t.project) bits.push(`project: ${t.project}`);
  bits.push(`waiting ${waited}`);
  if (t.requeuedAt) bits.push('requeued before');
  if (t.error) bits.push('stopped with an error');
  if (t.gist) bits.push(`— ${t.gist}`);
  return bits.join(' · ');
}

async function rank() {
  if (ranking) { again = true; return; }
  const ready = waiting();
  const mood = getState().mood.trim();
  const key = crypto.createHash('sha1').update(JSON.stringify([ready.map((t) => [t.id, t.requeuedAt]), mood, focusNow()])).digest('hex');
  if (key === lastKey) return;
  if (ready.length < 2) {
    order = ready.map((t) => t.id);
    why = '';
    lastKey = key;
    store.events.emit('queue', queueStatus());
    return;
  }
  ranking = true;
  store.events.emit('queue', queueStatus());
  try {
    const now = new Date();
    const prompt = [
      `Now: ${now.toLocaleDateString('en-GB', { weekday: 'long' })}, ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
      `Mood line: ${mood || '(empty)'}`,
      '',
      'Profile:',
      (readPad('profile') || '').trim() || '(nothing learned yet)',
      '',
      'Waiting:',
      ...ready.map((t, i) => `${i + 1}. ${describe(t)}`),
    ].join('\n');
    const result = await runAgent({
      prompt,
      cwd: DATA_DIR,
      systemAppend: readPrompt('pick.md'),
      model: config.queue.pickModel,
      mode: 'plain',
      fake: config.fake,
    });
    const json = /\{[\s\S]*\}/.exec(result.finalText || result.text || '');
    const parsed = json ? JSON.parse(json[0]) : null;
    if (!parsed || !Array.isArray(parsed.order)) throw new Error(result.error || 'the picker gave no usable order');
    const seen = new Set();
    const ids = [];
    for (const n of parsed.order) {
      const t = ready[Number(n) - 1];
      if (t && !seen.has(t.id)) { seen.add(t.id); ids.push(t.id); }
    }
    order = ids;
    why = String(parsed.why || '').slice(0, 120);
    lastKey = key;
  } catch (err) {
    // Without a ranking the queue falls back to oldest first.
    log(`queue: ranking failed, using oldest first (${err.message})`);
    order = [];
    why = '';
    lastKey = key;
  } finally {
    ranking = false;
    store.events.emit('queue', queueStatus());
    if (again) { again = false; schedule(); }
  }
}

// ---------- learning ----------

// One choice. `action` is replied | requeued | done | opened | moved | spun off | accepted | declined | opened-chat.
export function recordDecision(action, thread, extra = {}) {
  const now = new Date();
  const entry = {
    id: thread.id,
    ts: now.getTime(),
    hour: now.getHours(),
    weekday: now.toLocaleDateString('en-GB', { weekday: 'short' }),
    action,
    kind: thread.kind === 'card' ? `${thread.card?.type}:${thread.card?.channel}` : thread.kind,
    title: thread.title,
    project: thread.project || '',
    mood: getState().mood.trim(),
    position: queueOrder().indexOf(thread.id) + 1, // where the queue had put it
    ...extra,
  };
  try {
    fs.appendFileSync(DECISIONS, JSON.stringify(entry) + '\n');
  } catch { /* never in the way */ }
  maybeLearn().catch((err) => log(`queue: learning failed (${err.message})`));
}

function readDecisions() {
  try {
    return fs.readFileSync(DECISIONS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

// The learner's way of reading the log. Version 1 (until 01-12-2026) handed the model the
// last 250 raw choices: two thirds of them "opened", one line per message in a long chat,
// so the profile filled with the titles of the last day's threads, which had left the
// queue by the time the ranker read them. Version 2 reads the whole log, one line per
// thread, with the counts worked out here, and asks for patterns of kinds, projects and
// times instead of names. A profile from an older version is relearned once.
const LEARN_VERSION = 2;
const DAY = 86_400_000;

const kindName = (k) => String(k || 'thread').split(':')[0] || 'thread';
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '–');

// The log, one list of choices per thread. Choices from before 01-12-2026 carry no thread
// id; kind and title stand in for it.
function byThread(all) {
  const by = new Map();
  for (const d of all) {
    const key = d.id || `${d.kind}|${d.title}`;
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(d);
  }
  return [...by.values()];
}

// Per kind, from each thread's first touch: did he take it when the queue put it first,
// or open it by hand while something else was first? And what became of it.
function kindStats(threads) {
  const by = new Map();
  for (const list of threads) {
    const k = kindName(list[0].kind);
    if (!by.has(k)) by.set(k, { n: 0, first: 0, byHand: 0, outside: 0, requeued: 0, done: 0, accepted: 0, declined: 0, hours: new Array(24).fill(0) });
    const s = by.get(k);
    s.n++;
    const start = list[0];
    if (!start.position) s.outside++;
    else if (start.action === 'opened') s.byHand++;
    else if (start.position === 1) s.first++;
    s.hours[start.hour] = (s.hours[start.hour] || 0) + 1;
    if (list.some((d) => d.action === 'requeued')) s.requeued++;
    if (list.some((d) => d.action === 'done' || d.action === 'replied and closed')) s.done++;
    if (list.some((d) => d.action === 'accepted')) s.accepted++;
    else if (list.some((d) => d.action === 'declined')) s.declined++;
  }
  return [...by.entries()].sort((a, b) => b[1].n - a[1].n).map(([k, s]) => {
    const busy = s.hours.map((n, h) => [h, n]).sort((a, b) => b[1] - a[1]).slice(0, 3).filter(([, n]) => n).map(([h]) => `${h}h`).join(', ');
    const bits = [`${k}: ${s.n} threads`, `taken when the queue put it first ${pct(s.first, s.n)}`, `opened by hand while something else was first ${pct(s.byHand, s.n)}`];
    if (s.outside) bits.push(`not in the queue when first touched (pinned, or opened from elsewhere) ${pct(s.outside, s.n)}`);
    if (s.requeued) bits.push(`requeued at least once ${pct(s.requeued, s.n)}`);
    if (s.accepted + s.declined) bits.push(`accepted ${s.accepted}, declined ${s.declined}`);
    else bits.push(`closed ${pct(s.done, s.n)}`);
    if (busy) bits.push(`first touched mostly at ${busy}`);
    return `- ${bits.join(', ')}`;
  });
}

// One line per thread: what it was and what he did with it, in order of its last choice.
function threadLines(threads, since) {
  const lines = [];
  for (const list of threads) {
    const last = list[list.length - 1];
    if (last.ts < since) continue;
    const first = list[0];
    const count = (a) => list.filter((d) => d.action === a).length;
    const bits = [`${kindName(first.kind)}${first.kind?.includes(':') ? ` (${first.kind.split(':')[1]})` : ''}`, `"${last.title}"`];
    if (first.project) bits.push(`project ${first.project}`);
    bits.push(`first touched ${first.weekday} ${first.hour}h at queue place ${first.position || 'outside the queue'}${first.action === 'opened' ? ' (opened by hand)' : ''}`);
    const acts = [];
    for (const a of ['opened', 'replied', 'requeued', 'moved', 'spun off']) if (count(a)) acts.push(`${a} ${count(a)}×`);
    if (acts.length) bits.push(acts.join(', '));
    const end = [...list].reverse().find((d) => ['done', 'replied and closed', 'accepted', 'declined', 'opened-chat'].includes(d.action));
    const span = Math.round((last.ts - first.ts) / 3_600_000);
    if (end) bits.push(`${end.action === 'replied and closed' ? 'closed' : end.action} ${end.weekday} ${end.hour}h${span ? `, ${span < 48 ? `${span} h` : `${Math.round(span / 24)} d`} after first touch` : ''}`);
    else bits.push('still open');
    if (list.some((d) => d.mood)) bits.push(`mood line "${list.find((d) => d.mood).mood}"`);
    lines.push({ ts: last.ts, text: `- ${bits.join(', ')}` });
  }
  return lines.sort((a, b) => a.ts - b.ts).slice(-300).map((l) => l.text);
}

// Lines in the profile the app did not write itself are his: they are kept as he wrote them.
export function ownLines(profile, lastWritten) {
  const machine = new Set(String(lastWritten || '').split('\n').map((l) => l.trim()).filter(Boolean));
  return String(profile || '').split('\n').map((l) => l.trim()).filter((l) => l && !machine.has(l) && !/^#+\s/.test(l));
}

export function learnInput(all, { now = Date.now(), own = [] } = {}) {
  const threads = byThread(all);
  const from = all.length ? new Date(all[0].ts).toLocaleDateString('en-GB').replaceAll('/', '-') : '';
  const reasons = all.filter((d) => d.reason || d.edited).slice(-80).map((d) => {
    const bits = [`${d.action} ${kindName(d.kind)}${d.kind?.includes(':') ? ` (${d.kind.split(':')[1]})` : ''}`, `"${d.title}"`];
    if (d.project) bits.push(`project ${d.project}`);
    if (d.edited) bits.push(`edited first: ${d.edited}`);
    if (d.reason) bits.push(`his reason: ${d.reason}`);
    return `- ${bits.join(', ')}`;
  });
  return [
    `His own lines in the profile (the app keeps them as they are; do not repeat them, and drop a learned line that contradicts one):`,
    own.length ? own.map((l) => (l.startsWith('-') ? l : `- ${l}`)).join('\n') : '(none)',
    '',
    `By kind, over all ${threads.length} threads and ${all.length} choices since ${from}:`,
    ...kindStats(threads),
    '',
    'His reasons and edits when deciding on cards and proposals, oldest first:',
    ...(reasons.length ? reasons : ['(none)']),
    '',
    'Threads of the last 21 days, one line each, by their last choice:',
    ...threadLines(threads, now - 21 * DAY),
  ].join('\n');
}

async function maybeLearn() {
  if (learning) return;
  const all = readDecisions();
  let meta = { learnedAt: 0 };
  try { meta = JSON.parse(fs.readFileSync(META, 'utf8')); } catch { /* first time */ }
  const every = Number(config.queue.learnEvery) || 30;
  const stale = meta.learnedCount && (meta.version || 1) < LEARN_VERSION;
  if (all.length < every) return;
  if (!stale && all.length - (meta.learnedCount || 0) < every) return;
  learning = true;
  try {
    // A profile from the old learner was all its own writing; nothing in it is his.
    const own = stale ? [] : ownLines(readPad('profile'), meta.written);
    const result = await runAgent({
      prompt: learnInput(all, { own }),
      cwd: DATA_DIR,
      systemAppend: readPrompt('learn.md'),
      model: config.queue.learnModel,
      mode: 'plain',
      fake: config.fake,
    });
    const text = (result.finalText || result.text || '').trim();
    if (!text) throw new Error(result.error || 'no profile came back');
    const profile = [...own.map((l) => (l.startsWith('-') ? l : `- ${l}`)), text].join('\n');
    writePad('profile', `${profile}\n`);
    fs.writeFileSync(META, JSON.stringify({ version: LEARN_VERSION, learnedAt: Date.now(), learnedCount: all.length, written: text }));
    lastKey = '';
    schedule();
  } finally {
    learning = false;
  }
}
