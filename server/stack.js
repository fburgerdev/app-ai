// Stacks: one item in the inbox that is really several threads (Florian, 29-11-2026).
//
// A lead thread is an ordinary thread on a repo, the only one Florian talks to. It cuts his
// features into tasks with stack_task; each task becomes a subthread:
//
//   - a hidden thread (`kind: 'stack-task'`, `stackOf` the lead), never in the inbox, never
//     written to the vault's Threads/, never filed by the brain update, deleted once the lead
//     is closed. He can open one from the lead to watch it, but not write in it;
//   - it gets only its brief (the goal, the files it owns, what counts as done), works in a
//     worktree of its own, and asks nobody anything: its reply is a report for the lead;
//   - its branch goes into the stack's branch (`stack/<lead>-<id>`), not into main: ship.js
//     tests and merges it as any branch, with the stack's branch as its "main", so a clash is
//     fixed by the subthread that came second (the usual fix turn);
//   - the files it changed outside its brief are named to the lead (the "files" it owns).
//
// At most three run at once (`stack.maxRunning`); the rest wait their turn. When one has
// finished, the lead hears of it with a message from the app, and works on: it reads the
// report, starts the next tasks, or tells Florian. A lead that called stack_wait stays
// "working" meanwhile, so it reaches the inbox only when it has something for him.
//
// When every task is in (none waiting, running or stuck) and a turn of the lead ends, the
// stack's branch goes into main by itself (Florian, 29-11-2026: "Yes, by itself"), through a
// hidden merger thread (`kind: 'stack-merge'`) whose branch is the stack's branch: tested on
// GitHub, main brought in, merged, and a clash fixed by a turn of the merger. Main never
// holds half a round of features.

import * as store from './store.js';
import * as repos from './repos.js';
import * as ship from './ship.js';
import { log } from './config.js';
import { dateTimeDMY, messageText } from './util.js';

let config = {};
let hooks = { send: () => null, stop: () => false, isRunning: () => false };

export function initStack(cfg, given) {
  config = cfg || {};
  hooks = { ...hooks, ...given };
  ship.onSettled((id) => { settle(id).catch((err) => log(`stack: ${err.stack || err.message}`)); });
}

export const TASK = 'stack-task';
export const MERGE = 'stack-merge';
export const isPart = (t) => Boolean(t?.stackOf);
const maxRunning = () => Math.max(1, Number(config.stack?.maxRunning) || 3);

// The tasks of a lead's current round, oldest first; its merger.
export function tasksOf(leadId, round = store.getThread(leadId)?.stack?.round) {
  return store.listThreads().filter((t) => t.stackOf === leadId && t.kind === TASK && (round == null || t.round === round)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}
const mergerOf = (leadId) => store.listThreads().find((t) => t.stackOf === leadId && t.kind === MERGE) || null;

const OPEN = new Set(['queued', 'running']);
const busyTasks = (leadId) => tasksOf(leadId).filter((t) => OPEN.has(t.taskState));
export const busy = (leadId) => busyTasks(leadId).length > 0;

// "2 of 3 in", for the lead's line and the inbox.
export function progress(leadId) {
  const all = tasksOf(leadId).filter((t) => t.taskState !== 'dropped');
  const done = all.filter((t) => t.taskState === 'merged' || t.taskState === 'done').length;
  const running = all.filter((t) => t.taskState === 'running').length;
  const stuck = all.filter((t) => t.taskState === 'stuck').length;
  return { total: all.length, done, running, waiting: all.filter((t) => t.taskState === 'queued').length, stuck };
}
export function busyLine(leadId) {
  const p = progress(leadId);
  return [`${p.done} of ${p.total} in`, p.running ? `${p.running} at work` : '', p.waiting ? `${p.waiting} waiting` : '', p.stuck ? `${p.stuck} stuck` : ''].filter(Boolean).join(', ');
}

// ---------- the lead's tools ----------

function findTask(leadId, ref) {
  const r = String(ref || '').trim().toLowerCase();
  const list = tasksOf(leadId, null);
  return list.find((t) => t.id === ref) || [...list].reverse().find((t) => t.title.toLowerCase() === r) || [...list].reverse().find((t) => t.title.toLowerCase().includes(r)) || null;
}

// A new task: its subthread, and the stack's branch if this is the round's first.
export async function addTask(leadId, { title, goal, files = [], done = '', repo = '' }) {
  const lead = store.getThread(leadId);
  if (!lead) throw new Error('No such thread.');
  if (isPart(lead)) throw new Error('A subthread cannot start tasks of its own; tell the lead in your report.');
  const full = repos.repoName(repo || lead.stack?.repo || lead.repo || '');
  if (!full) throw new Error('Name the repo (or open it with open_repo first): a stack works in one repo.');
  const { base } = await repos.ensure(full);
  if (!repos.isParallel(full)) throw new Error(`${full} takes one thread at a time, so it cannot have a stack.`);
  let stack = lead.stack;
  const fresh = !stack || stack.state === 'merged';
  if (!fresh && stack.repo.toLowerCase() !== full.toLowerCase()) throw new Error(`This lead's stack works in ${stack.repo}. One stack per lead at a time: finish it first.`);
  if (!fresh && stack.state === 'merging') throw new Error('The stack is being merged into main right now. Start the next task once it is in.');
  if (fresh) {
    const round = (stack?.round || 0) + 1;
    const branch = `stack/${repos.slug(lead.title)}-${leadId.slice(-4)}${round > 1 ? `-${round}` : ''}`;
    await repos.startStackBranch(full, branch);
    stack = { repo: full, branch, main: base, round, state: 'building', at: Date.now() };
    store.updateThread(leadId, { stack });
    store.appendMessage(leadId, { role: 'user', event: true, auto: true, text: `[The app started a stack in ${full} on ${dateTimeDMY(Date.now())}: its subthreads merge into the branch ${branch}, which goes into ${base} once all of them are in.]` });
  } else if (stack.state === 'stuck') {
    stack = { ...stack, state: 'building' };
    store.updateThread(leadId, { stack });
  }
  const name = String(title || '').trim().slice(0, 80) || 'Task';
  const sub = store.createThread({ title: name, kind: TASK });
  store.updateThread(sub.id, {
    hidden: true, stackOf: leadId, round: stack.round, stackBase: stack.branch,
    repo: full, repoSet: true, repoMain: stack.branch,
    brief: { goal: String(goal || '').trim(), files: (files || []).map((f) => String(f).trim()).filter(Boolean).slice(0, 40), done: String(done || '').trim() },
    taskState: 'queued', nextTier: lead.lastTier || '', lead: lead.title,
  });
  log(`stack: "${lead.title}" added the task "${name}"`);
  pump(leadId);
  return store.getThread(sub.id);
}

// What a subthread is told when it starts.
function briefText(t) {
  const b = t.brief || {};
  return [
    `[The lead thread "${t.lead || store.getThread(t.stackOf)?.title || ''}" gave you this task. Work in ${t.repo}: open it with open_repo; your branch goes into the stack's branch \`${t.stackBase}\` when this turn ends.]`,
    '',
    `Task: ${t.title}`,
    '',
    b.goal || '(no goal given)',
    '',
    b.files?.length ? `Files you own (change others only where you must, and say so in your report): ${b.files.join(', ')}` : 'The lead named no files you own: keep your changes to what the task needs.',
    b.done ? `Done when: ${b.done}` : '',
  ].filter((l, i, a) => l || a[i - 1]).join('\n');
}

// Starts waiting tasks while fewer than the limit run.
export function pump(leadId) {
  const lead = store.getThread(leadId);
  if (!lead?.stack || lead.stack.state === 'merging' || lead.stack.state === 'merged') return 0;
  let free = maxRunning() - tasksOf(leadId).filter((t) => t.taskState === 'running').length;
  let started = 0;
  for (const t of tasksOf(leadId)) {
    if (free <= 0) break;
    if (t.taskState !== 'queued') continue;
    store.updateThread(t.id, { taskState: 'running', taskStartedAt: Date.now() });
    hooks.send(t.id, briefText(t), { auto: true });
    free -= 1;
    started += 1;
  }
  refreshLead(leadId);
  return started;
}

// The lead writes to one of its subthreads: an answer, a correction, another try.
export function messageTask(leadId, ref, text) {
  const t = findTask(leadId, ref);
  if (!t) throw new Error(`No task "${ref}" in this stack. stack_status lists them.`);
  if (t.taskState === 'dropped') throw new Error(`"${t.title}" was dropped.`);
  const lead = store.getThread(leadId);
  if (lead?.stack?.state === 'merging') throw new Error('The stack is being merged into main right now.');
  if (t.round !== lead?.stack?.round) throw new Error(`"${t.title}" belongs to a round that is merged already; start a new task instead.`);
  store.updateThread(t.id, { taskState: 'running', taskStartedAt: Date.now(), report: '' });
  hooks.send(t.id, `[The lead thread writes to you:]\n\n${String(text || '').trim()}`, { auto: true });
  refreshLead(leadId);
  return t;
}

// The lead gives a task up: it stops, and its branch stays out of the stack.
export function dropTask(leadId, ref) {
  const t = findTask(leadId, ref);
  if (!t) throw new Error(`No task "${ref}" in this stack.`);
  if (hooks.isRunning(t.id) || t.state === 'working') hooks.stop(t.id);
  store.updateThread(t.id, { taskState: 'dropped' });
  log(`stack: "${store.getThread(leadId)?.title}" dropped the task "${t.title}"`);
  pump(leadId);
  return t;
}

export function statusText(leadId) {
  const lead = store.getThread(leadId);
  if (!lead?.stack) return 'This thread has no stack yet. stack_task starts one.';
  const lines = tasksOf(leadId).map((t) => `- ${t.title}: ${t.taskState}${t.outside?.length ? ` (changed outside its files: ${t.outside.join(', ')})` : ''}${t.report ? `\n  Report: ${t.report.replace(/\s+/g, ' ').slice(0, 400)}` : ''}`);
  return [`Stack in ${lead.stack.repo}, branch ${lead.stack.branch}, round ${lead.stack.round}: ${lead.stack.state}. ${busyLine(leadId)}.`, ...lines].join('\n');
}

// The lead's line while it waits for its stack.
function refreshLead(leadId) {
  const lead = store.getThread(leadId);
  if (lead?.held?.kind !== 'stack') return;
  const reason = busyLine(leadId);
  if (lead.held.reason === reason) return;
  const held = { ...lead.held, reason };
  store.updateThread(leadId, { held, activity: `Its stack is at work (${reason}): carries on by itself when one finishes` }, { quiet: true });
}

// ---------- the end of a subthread's turn ----------

// Which of its files a subthread changed outside its brief.
const globRe = (g) => new RegExp(`^${g.replace(/\\/g, '/').replace(/^\.\//, '').replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*')}${g.endsWith('/') ? '.*' : ''}$`);
export function outside(files, owned) {
  if (!owned?.length) return [];
  const res = owned.map((g) => [globRe(g), g.replace(/\\/g, '/').replace(/\/?\*\*$/, '').replace(/\/$/, '')]);
  return files.filter((f) => !res.some(([re, dir]) => re.test(f) || (dir && !/[*?]/.test(dir) && f.startsWith(`${dir}/`))));
}

export async function checkScope(threadId) {
  const t = store.getThread(threadId);
  if (t?.kind !== TASK) return [];
  const out = outside(await repos.changedFiles(threadId).catch(() => []), t.brief?.files);
  store.updateThread(threadId, { outside: out }, { quiet: true });
  return out;
}

const lastReply = (id) => {
  const m = store.readMessages(id).filter((x) => x.role === 'assistant' && !x.partial).at(-1);
  const text = m ? messageText(m).trim() : '';
  return text.length > 2500 ? `${text.slice(0, 2500)}…` : text;
};

// After ship.js is through with a thread: a subthread that is in (or stuck) tells its lead.
export async function settle(id) {
  const t = store.getThread(id);
  if (!t?.stackOf) return;
  if (t.kind === MERGE) return settleMerge(t);
  if (t.taskState !== 'running') return;
  if (t.state === 'working' || hooks.isRunning(id) || ship.isShipping(id) || t.remerge || t.merging) return;
  const merged = (t.repoMerged || 0) > (t.taskStartedAt || 0);
  let state = merged ? 'merged' : 'done';
  if (!merged && t.repoBranch) {
    const ahead = await repos.aheadCount(t.repo, t.repoBranch, t.stackBase);
    if (ahead > 0) state = 'stuck';
  }
  // Something changed meanwhile (he dropped it, the lead wrote again): not settled now.
  const now = store.getThread(id);
  if (!now || now.taskState !== 'running' || now.state === 'working' || (now.taskStartedAt || 0) !== (t.taskStartedAt || 0)) return;
  const report = lastReply(id);
  store.updateThread(id, { taskState: state, report, settledAt: Date.now() });
  log(`stack: the task "${t.title}" is ${state}`);
  const lead = store.getThread(t.stackOf);
  if (!lead) return;
  pump(t.stackOf);
  const p = progress(t.stackOf);
  const what = state === 'merged' ? `is in the stack's branch \`${t.stackBase}\``
    : state === 'done' ? 'finished without changing anything'
      : "is stuck: its branch could not go into the stack's branch, and the app stopped trying by itself. stack_message gives it another try, stack_drop leaves it out";
  const text = [
    `[The app: the subthread "${t.title}" ${what}.${now.outside?.length ? ` It changed files outside the ones it owns: ${now.outside.join(', ')}.` : ''} The stack: ${busyLine(t.stackOf)}.${!p.running && !p.waiting ? (p.stuck ? ' Nothing is at work any more, but a task is stuck.' : ' All tasks are in: when this turn ends, the stack goes into main by itself, unless you start another task.') : ''} Its report:]`,
    '',
    report || '(it wrote no report)',
  ].join('\n');
  if (lead.state === 'done') {
    store.appendMessage(lead.id, { role: 'user', event: true, auto: true, text });
    leadEnded(lead.id);
    return;
  }
  hooks.send(lead.id, text, { auto: true });
}

// ---------- into main ----------

// At the end of a lead's turn that does not wait: the stack goes into main once all is in.
export function leadEnded(leadId) {
  const lead = store.getThread(leadId);
  const stack = lead?.stack;
  if (!stack || stack.state !== 'building') return false;
  const p = progress(leadId);
  if (!p.total || p.running || p.waiting || p.stuck) return false;
  if (!tasksOf(leadId).some((t) => t.taskState === 'merged')) {
    store.updateThread(leadId, { stack: { ...stack, state: 'merged', mergedAt: Date.now() } });
    return false;
  }
  finish(leadId).catch((err) => {
    log(`stack: could not merge the stack of "${lead.title}": ${err.stack || err.message}`);
    // Tried again at the lead's next turn end (or by the watch below).
    const l = store.getThread(leadId);
    if (l?.stack?.state === 'merging') store.updateThread(leadId, { stack: { ...l.stack, state: 'building' } });
  });
  return true;
}

const finishing = new Set(); // leads whose merger is being set up, before ship.js has it
async function finish(leadId) {
  finishing.add(leadId);
  try { await mergeStack(leadId); } finally { finishing.delete(leadId); }
}

async function mergeStack(leadId) {
  const lead = store.getThread(leadId);
  const { stack } = lead;
  store.updateThread(leadId, { stack: { ...stack, state: 'merging' } });
  let m = mergerOf(leadId);
  if (!m) m = store.createThread({ title: `Merge: ${lead.title}`, kind: MERGE });
  store.updateThread(m.id, { hidden: true, stackOf: leadId, round: stack.round, repo: stack.repo, repoSet: true, repoBranch: stack.branch, repoMain: stack.main, repoShip: [stack.repo], repoMerged: 0, taskStartedAt: Date.now(), lead: lead.title, auto: null });
  await repos.syncBranch(stack.repo, stack.branch);
  log(`stack: "${lead.title}" is complete; merging ${stack.branch} into ${stack.main}`);
  const shipping = ship.afterTurn(m.id);
  finishing.delete(leadId);
  await shipping;
}

function settleMerge(m) {
  const lead = store.getThread(m.stackOf);
  if (!lead?.stack || lead.stack.state !== 'merging' || finishing.has(lead.id)) return;
  if (m.state === 'working' || hooks.isRunning(m.id) || ship.isShipping(m.id) || m.remerge || m.merging) return;
  const { stack } = lead;
  if ((m.repoMerged || 0) > (m.taskStartedAt || 0)) {
    const n = tasksOf(lead.id).filter((t) => t.taskState === 'merged').length;
    store.updateThread(lead.id, { stack: { ...stack, state: 'merged', mergedAt: Date.now() } });
    store.appendMessage(lead.id, { role: 'user', event: true, auto: true, text: `[The app merged the stack (${n} task${n === 1 ? '' : 's'}, the branch ${stack.branch}) into ${stack.main} of ${stack.repo} and pushed it, on ${dateTimeDMY(Date.now())}.]` });
    log(`stack: "${lead.title}" is in ${stack.main}`);
    return;
  }
  // Not in, and nothing more by itself: the lead tells Florian.
  store.updateThread(lead.id, { stack: { ...stack, state: 'stuck' } });
  const why = lastReply(m.id) || 'see the notes of the merge';
  const text = `[The app could not merge the stack's branch ${stack.branch} into ${stack.main} of ${stack.repo}, and stopped trying by itself. What the merger said: ${why}. Tell Florian in one or two lines; another stack_task, or stack_message to a task, starts the stack again.]`;
  if (lead.state === 'done') store.appendMessage(lead.id, { role: 'user', event: true, auto: true, text });
  else hooks.send(lead.id, text, { auto: true });
}

// ---------- what the page gets, and tidying up ----------

export function summary(leadId) {
  const lead = store.getThread(leadId);
  if (!lead?.stack) return null;
  return {
    ...lead.stack,
    progress: progress(leadId),
    tasks: tasksOf(leadId).map((t) => ({ id: t.id, title: t.title, state: t.taskState, working: t.state === 'working', activity: t.activity || '', outside: t.outside || [] })),
  };
}

// Subthreads are saved nowhere: once the lead is closed or gone, its stack is through, and
// nothing of theirs still runs, they go, with their worktrees. A lead deleted mid-stack takes them with it.
export async function sweep() {
  let gone = 0;
  for (const t of store.listThreads()) {
    if (!t.stackOf) continue;
    const lead = store.getThread(t.stackOf);
    if (lead && lead.state !== 'done') continue;
    // A lead closed while its stack still works: the stack finishes first, then they go.
    const merging = ['building', 'merging'].includes(lead?.stack?.state) && lead.stack.round === t.round;
    if (lead && (merging || t.state === 'working' || hooks.isRunning(t.id) || ship.isShipping(t.id))) continue;
    if (!lead && (t.state === 'working' || hooks.isRunning(t.id))) hooks.stop(t.id);
    repos.forget(t.id);
    await repos.dropWorktrees(t.id).catch(() => {});
    store.deleteThread(t.id);
    gone += 1;
  }
  if (gone) log(`stack: removed ${gone} subthread${gone === 1 ? '' : 's'} of closed leads`);
  return gone;
}

// Every minute: subthreads whose end nobody heard (the app restarted meanwhile) are looked
// at again, waiting tasks start, and the closed ones go.
let timer = null;
export function watch(mayRun = () => true) {
  clearInterval(timer);
  timer = setInterval(async () => {
    if (!mayRun()) return;
    try {
      for (const t of store.listThreads()) {
        if (t.kind === TASK && t.taskState === 'running') await settle(t.id);
        if (t.kind === MERGE) settleMerge(t);
        if (t.stack?.state === 'building') { pump(t.id); if (t.state !== 'working') leadEnded(t.id); }
      }
      await sweep();
    } catch (err) { log(`stack: ${err.stack || err.message}`); }
  }, config.stack?.checkMs || 60_000);
  timer.unref?.();
}
