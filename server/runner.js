// Moves threads through their states.
//
//   ready    Claude has finished; the thread waits in the inbox for Florian
//   working  Claude is on it
//   done     Florian closed it
//
// A turn cut off by Claude's usage limit keeps its thread "working", with `held` on it:
// it runs again by itself once the limit has lifted (limits.js, "held turns" below).
//
// A message Florian sends makes a thread "working"; the end of Claude's turn makes it
// "ready" again and puts it at the back of the inbox.

import { runAgent } from './agent.js';
import * as brain from './brain.js';
import * as store from './store.js';
import { checkReply } from './served.js';
import { DATA_DIR, log } from './config.js';
import * as google from './google.js';
import { logRead, logToolRead } from './reads.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { messageText, readPrompt, todayLine, dateDMY, dateTimeDMY, voiceActivity } from './util.js';
import { getState, setState, MODELS, TIERS, TIER_NAMES, isTier, allTiers, quickNames } from './state.js';
import { projectContext, repoOf, projectChoices, followRenames } from './projects.js';
import { lastThreadOn } from './threadexport.js';
import { projectFilesDir, projectFilesNote } from './workfiles.js';
import * as repos from './repos.js';
import * as secrets from './secrets.js';
import * as repair from './repair.js';
import * as ship from './ship.js';
import { piShell } from './pi.js';
import { moveEvent } from './events.js';
import { calendarProfile } from './calendar-policy.js';
import { limitLabel, resumeAt, clock } from './limits.js';
import * as retry from './retry.js';
import { supervise } from './supervise.js';
import * as gate from './gate.js';
import * as stack from './stack.js';
import { threadProvider } from './providers/index.js';
import { planNow } from './plan.js';
import { isOwnPin, pingLine } from './pings.js';

let config;
const running = new Map(); // threadId -> { abort: AbortController, parts: [] }
const waiting = []; // threadIds waiting for a free slot
const heldPrompt = new Map(); // threadId -> the message a turn started again after a hold is really about

export function initRunner(cfg) {
  config = cfg;
  ship.onMergeFailed(mergeFailed);
  repos.onGranted((full, threadId) => resumeParked(full, threadId));
  stack.initStack(cfg, { send: sendMessage, stop: stopTurn, isRunning });
}

// "Run it again" in a brain update's thread: extract.js says how (it imports this file,
// so it hands the function over instead of being imported here).
let rerunBrain = null;
export const onRerunBrain = (fn) => { rerunBrain = fn; };
let brainFilingPolicy = () => null;
export const setBrainFilingPolicy = (fn) => { brainFilingPolicy = fn; };

// What he wrote into a thread while something other than a turn worked on it (a brain
// update running in its own thread) is answered once that is over.
export function runPending(threadId) {
  const t = store.getThread(threadId);
  const pending = t?.pending || [];
  if (!pending.length || isRunning(threadId)) return false;
  store.updateThread(threadId, { pending: [] }, { quiet: true });
  startTurn(threadId, pending.join('\n\n'));
  return true;
}

// ---------- a brain update's thread files what he says in it ----------
//
// Florian, 23-11-2026: the update runs in a thread of its own, and his answers there go
// into the brain right away, not with the next press. Such a turn takes the vault the way
// the brain update does (the vault's repo lock, then the working tree), writes into it,
// and the app commits and pushes when the turn ends. If the turn fails, what it wrote is
// thrown away and the conversation stays unfiled, so the next brain update files it.

const FILING_PROMPT = [
  '[The app: this is the thread of a brain update (or of the night prune), so unlike other threads this turn writes the vault itself. What Florian says below answers the update\'s questions, corrects it, or adds something. File it now, directly in the vault (the folder you work in), with your file tools, under the vault\'s rules in the Instructions.md file named by AGENTS.md: attribution, edit in place, and the four action files only with his confirmation; his answer to a question that proposed a line is that confirmation.',
  '`Threads/` and `Archive/` are not yours to edit. You cannot move or delete files here; if something needs that, say so in one line and leave it for the next brain update. Do not commit or push: the app commits and pushes when this turn ends.',
  'If he wants the update run again ("retry", "try again"), call run_brain_update_again and end the turn. If he asks you to look into why it failed, do that like any thread (open the app\'s repo to fix code).',
  'Reply in one short sentence, plus a question only if one is still open. Do not say that the next brain update will file it: this turn does.]',
].join(' ');

const FILING_SYSTEM = [
  '## This thread is a brain update',
  '',
  'This thread is a brain update Florian started with the button (or the report of the night prune). Unlike every other thread, its turns write into the vault directly, as the brain update does, and the app commits and pushes when a turn ends. Where the rules above say that a thread never writes the vault or that the next brain update files what he says, that does not hold here.',
].join('\n');

async function beginFiling(threadId, thread, activity) {
  const vault = repos.vaultRepo(config.brainRepo);
  if (vault) {
    if (repos.holder(vault) && repos.holder(vault) !== threadId) activity(`Waiting for ${repos.holderName(vault)}, which is changing the vault`);
    await repos.acquire(vault, threadId);
  }
  const giveBack = await brain.takeWriter(`the thread "${thread.title}"`, { onWait: (who) => activity(`Waiting for ${who}`) });
  try {
    activity('Getting the vault up to date');
    await brain.pullForWriting();
  } catch (err) {
    giveBack();
    if (vault) repos.release(vault, threadId);
    throw err;
  }
  let ended = false;
  return {
    // ok: commit what the turn wrote, and count the conversation up to `upTo` as filed.
    async end(ok, upTo = 0) {
      if (ended) return null;
      ended = true;
      let out = null;
      try {
        if (ok) {
          activity('Filing into the brain');
          out = await brain.commitAndPush({
            subject: `thinking: answers in the brain update, ${dateDMY()}`,
            body: store.getThread(threadId)?.sessionProvider === 'codex' ? '' : `Co-Authored-By: Claude <noreply@anthropic.com>\nClaude-Session: app-ai thread ${threadId}`,
          }) || { nothing: true };
          const t = store.getThread(threadId);
          if (t) store.updateThread(threadId, { extractedCount: Math.max(t.extractedCount || 0, upTo), extractedAt: Date.now() });
        } else {
          await brain.discardChanges();
        }
      } catch (err) {
        log(`thread "${thread.title}": what it filed could not be committed: ${err.stack || err.message}`);
        await brain.discardChanges().catch(() => {});
        out = { error: err.message };
      } finally {
        giveBack();
        if (vault) repos.release(vault, threadId);
      }
      return out;
    },
  };
}

// Whether a turn of this thread runs in this process right now.
export const isRunning = (threadId) => running.has(threadId) || waiting.some((w) => w.threadId === threadId);

export function liveParts(threadId) {
  return running.get(threadId)?.parts || null;
}

export function titleFrom(text) {
  const line = String(text).trim().split('\n').find((l) => l.trim() && !l.trim().startsWith('>')) || 'New thread';
  const clean = line.replace(/[#*_`>\[\]]/g, '').trim();
  return clean.length > 64 ? `${clean.slice(0, 63).trim()}…` : clean || 'New thread';
}

// What Claude gets for a message: its text, and where the attached files are.
function promptFor(threadId, text, files) {
  if (!files?.length) return text;
  const lines = files.map((f) => `- ${path.join(store.uploadsDir(threadId), f.name)}`);
  const author = brain.vaultWritable() ? 'Florian' : 'The user';
  return `${text || '(no text, only the files)'}\n\n[${author} attached ${files.length === 1 ? 'this file' : 'these files'}. Read the attachments before answering:\n${lines.join('\n')}\n]`;
}

// Florian sends a message. Returns the stored message.
// `auto` marks a message the app wrote itself to start a thread (a mail to answer).
// `files` are attachments already moved into the thread. `doneAfter` is "send and done":
// the message is kept and the thread closes, without a turn. He is closing it, so an
// answer would only cost usage; the brain update reads the message like any other, and
// if he reopens the thread, Claude gets it with his next message.
// `answers` are the ones he picked with buttons; `typed` is what he wrote besides them.
// `text` holds both already (answersText), so everything that reads a message reads them;
// the two are kept only to show the message as answers.
export function sendMessage(threadId, text, { auto = false, files = [], doneAfter = false, tier = '', mode = '', answers = [], typed = '' } = {}) {
  const thread = store.getThread(threadId);
  if (!thread) throw new Error('No such thread');
  // Claude is on it right here: "Add" goes into the running turn, "Next" waits for its end.
  if (!auto && !doneAfter) {
    const choice = tier || thread.keepTier;
    const provider = isTier(choice) ? threadProvider(allTiers()[choice]) : (getState().quickByProvider && thread.preferredProvider) || thread.sessionProvider || (thread.sessionId ? 'claude' : '');
    if (provider && provider !== getState().lastChatProvider) setState({ lastChatProvider: provider });
  }
  const run = running.get(threadId);
  if (!auto && !doneAfter && thread.state === 'working' && !thread.held && run?.steer) return addMidTurn(threadId, thread, run, { text, files, tier, mode, answers, typed });
  // What he had queued as "Next" and the supervisor held: he writes again, so it goes in
  // first, before this message, as he sent it.
  const heldQueued = !auto && !doneAfter && thread.state !== 'working' && thread.queued?.length ? takeQueued(threadId) : [];
  const stored = { role: 'user', text, ...(answers.length ? { answers, typed } : {}) };
  if (auto) stored.auto = true;
  if (files.length) stored.files = files;
  if (doneAfter && !auto) stored.unanswered = true;
  const message = store.appendMessage(threadId, stored);
  // Only for a message Claude answers: one that just closes the thread starts no turn.
  if (tier && isTier(tier) && !doneAfter) store.updateThread(threadId, { nextTier: tier }, { quiet: true });
  const prompt = promptFor(threadId, text, files);
  if (doneAfter && !auto) {
    const unsent = [...(thread.unsent || []), prompt];
    // Mid-turn: the thread closes when that turn ends; this message starts no turn of its own.
    if (thread.state === 'working') store.updateThread(threadId, { unsent, doneAfter: true });
    else store.updateThread(threadId, { unsent, doneAfter: false, state: 'done', doneAt: Date.now(), activity: '', requeuedAt: 0 });
    sign(threadId, { again: true }).catch(() => {});
    return message;
  }
  // A plain message after "send and done" means he wants to see the answer after all.
  // A message into a deferred thread wakes it again. A message of his also sets the
  // count of what the app retried by itself back (retry.js).
  // A turn that broke a repo's shared folders is merged once he has written (repos.saveWork).
  if (!auto) store.updateThread(threadId, { doneAfter: false, deferred: false, auto: null, remerge: null, interrupted: 0, repoBreach: '' });
  // His first message after an event ended is the debrief: the event leaves Events and
  // goes on as an ordinary thread, until the follow-ups are out (Florian, 23-11-2026). A
  // pin he set himself stays.
  if (!auto && thread.kind === 'event' && thread.event && Date.now() >= thread.event.end && thread.pinned == null) store.updateThread(threadId, { pinned: false, debriefAt: Date.now() });
  // What he sent with "send and done" goes in first, so Claude has it too.
  const withUnsent = [...(thread.unsent || []), ...heldQueued, prompt].join('\n\n');
  if (thread.unsent?.length) store.updateThread(threadId, { unsent: [] });
  // Waiting to carry on by itself (not for the usage limit): his message starts the turn now.
  if (thread.state === 'working' && thread.held?.kind && thread.held.kind !== 'limit' && !isRunning(threadId)) {
    const { held } = thread;
    const added = thread.pending || [];
    heldPrompt.set(threadId, { prompt: held.prompt, tries: 0, kind: held.kind });
    store.updateThread(threadId, { held: null, pending: [], nextTier: thread.nextTier || (isTier(held.tier) ? held.tier : '') }, { quiet: true });
    log(`thread "${thread.title}": he wrote while it waited to carry on by itself; starting now`);
    startTurn(threadId, retry.interruptedText(held, [...added, withUnsent].join('\n\n')));
    return message;
  }
  if (thread.state === 'working') {
    // Claude is still on the previous message: this one goes in as soon as that turn ends.
    store.updateThread(threadId, { pending: [...(thread.pending || []), withUnsent] });
    return message;
  }
  startTurn(threadId, withUnsent, auto);
  return message;
}

// Florian answers a proposed line with its Yes or No button (Florian, 23-11-2026: "they
// should be taken into account for the next response as well as for brain updates").
// The click starts no turn. It goes into the thread as a note, which the brain update
// reads as his answer, and it goes in first with his next message, so Claude knows it
// too. A second click on the same line is his new answer; an empty answer takes the last
// one back. `mid` is the message the line stands in: the same words may come up again in
// a later reply, and are a new line then.
export function recordConfirm(threadId, { line, group = '', answer = '', mid = '' }) {
  const thread = store.getThread(threadId);
  if (!thread) throw new Error('No such thread');
  const yes = answer === 'yes';
  const what = `the proposed line${group ? ` under "${group}"` : ''}: ${line}]`;
  const text = answer
    ? `[Florian ${yes ? 'confirmed' : 'declined'} with the ${yes ? 'Yes' : 'No'} button, ${dateTimeDMY(Date.now())}, ${what}`
    : `[Florian took back his Yes or No, ${dateTimeDMY(Date.now())}, on ${what}`;
  const message = store.appendMessage(threadId, { role: 'user', event: true, text, confirm: { line, group, answer, ...(mid ? { mid } : {}) } });
  // An earlier click on the same line is replaced, not stacked.
  const unsent = (thread.unsent || []).filter((u) => !isConfirm(u) || !u.endsWith(what));
  // Taking back an answer Claude has not seen leaves nothing to tell; the page offers no
  // taking back of one that was sent.
  store.updateThread(threadId, { unsent: answer ? [...unsent, text] : unsent });
  return message;
}

const isConfirm = (u) => u.startsWith('[Florian confirmed with') || u.startsWith('[Florian declined with');
// The Yes and No clicks that have not gone to Claude yet.
export const unsentConfirms = (thread) => (thread?.unsent || []).filter(isConfirm);

// What Claude, the brain update and `Threads/` read for a message sent with buttons
// (Florian, 24-11-2026: "a button to just send without me having to type something").
// Yes and No on proposed lines go in by themselves (recordConfirm), so they are only named.
export function answersText(answers, typed = '') {
  const own = answers.filter((a) => !a.confirm);
  const head = own.length
    ? `[Florian answered with the buttons:\n${own.map((a) => `- ${a.group ? `${a.group}: ` : ''}${a.line} → ${a.answer}`).join('\n')}\n]`
    : typed ? '' : '[Florian sent the Yes and No answers he gave with the buttons.]';
  return [head, typed].filter(Boolean).join('\n\n');
}

// ---------- what he adds while Claude works ----------
//
// Two ways, his choice when sending (23-11-2026):
//   add   Claude reads it at its next step, in the running turn, as in the Claude app.
//         In the conversation it stands where Claude read it: what Claude had written
//         so far is kept as an answer of its own above it, and the rest follows below.
//   next  a command for after the turn. It waits on the thread (`queued`), shown under
//         the live reply, and goes into the conversation only when it starts. When the
//         turn ends, the supervisor (supervise.js) reads the reply: the command runs,
//         unless the reply asks him something first or the turn went wrong; then it
//         waits (`queuedHeld`) until he runs it, changes it or writes again.
// "Add" falls back to "next" when the turn cannot take it in (it is just starting or
// already ending).

const qid = () => `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function addMidTurn(threadId, thread, run, { text, files, tier, mode, answers = [], typed = '' }) {
  store.updateThread(threadId, { doneAfter: false, deferred: false, auto: null, remerge: null, interrupted: 0 }, { quiet: true });
  const prompt = promptFor(threadId, text, files);
  const shown = answers.length ? { answers, typed } : {};
  // Yes and No clicks that wait go along with it.
  const clicks = unsentConfirms(thread);
  if (mode !== 'next' && run.steer.push?.(`[Florian added this while you were working. Take it into account from your next step on:]\n\n${[...clicks, prompt].join('\n\n')}`)) {
    if (clicks.length) store.updateThread(threadId, { unsent: thread.unsent.filter((u) => !clicks.includes(u)) });
    splitLive(threadId, run);
    const stored = { role: 'user', text, ...shown, steered: true };
    if (files.length) stored.files = files;
    return store.appendMessage(threadId, stored);
  }
  const item = { id: qid(), text, ...shown, files, prompt, tier: isTier(tier) ? tier : '', ts: Date.now() };
  store.updateThread(threadId, { queued: [...(thread.queued || []), item], queuedHeld: '' });
  return null;
}

// What Claude wrote so far in this turn becomes an answer of its own, so his message
// shows where Claude read it, and the live reply starts again below it.
function splitLive(threadId, run) {
  const parts = run.parts.filter((p) => p.type !== 'text' || p.text.trim());
  if (parts.length) store.appendMessage(threadId, { role: 'assistant', parts, partial: true, durationMs: Date.now() - run.segStart, tier: run.tier || '' });
  run.parts = [];
  run.segStart = Date.now();
  store.events.emit('live', { threadId, op: 'parts', parts: [] });
}

// The queued commands go into the conversation, in the order he sent them, and leave
// the queue. `into: 'pending'` hands them to the turn that comes next; otherwise their
// prompts are returned.
function takeQueued(threadId, { into = '' } = {}) {
  const t = store.getThread(threadId);
  const items = t?.queued || [];
  if (!items.length) return [];
  for (const q of items) {
    const stored = { role: 'user', text: q.text, ...(q.answers?.length ? { answers: q.answers, typed: q.typed || '' } : {}), queuedAt: q.ts };
    if (q.files?.length) stored.files = q.files;
    store.appendMessage(threadId, stored);
  }
  // Yes and No clicks that wait go in ahead of them.
  const clicks = unsentConfirms(t);
  const prompts = [...clicks, ...items.map((q) => q.prompt)];
  store.updateThread(threadId, { ...(clicks.length ? { unsent: t.unsent.filter((u) => !clicks.includes(u)) } : {}), queued: [], queuedHeld: '', ...(into === 'pending' ? { pending: [...(store.getThread(threadId).pending || []), ...prompts] } : {}) });
  return prompts;
}

// "Run it": what the supervisor held starts now, as he queued it.
export function runQueued(threadId) {
  const t = store.getThread(threadId);
  if (!t) throw new Error('No such thread');
  if (!t.queued?.length) throw new Error('Nothing is queued here.');
  if (t.state === 'working') throw new Error('The assistant is still working on this thread; it runs when the turn ends.');
  const tierPick = t.queued.find((q) => q.tier)?.tier || '';
  store.updateThread(threadId, { doneAfter: false, deferred: false, auto: null, remerge: null, interrupted: 0, ...(tierPick ? { nextTier: tierPick } : {}) }, { quiet: true });
  const prompts = takeQueued(threadId);
  startTurn(threadId, prompts.join('\n\n'));
  return store.getThread(threadId);
}

// Takes one queued command back (to change it, or because it is no longer wanted).
export function dropQueued(threadId, id) {
  const t = store.getThread(threadId);
  if (!t) throw new Error('No such thread');
  const item = (t.queued || []).find((q) => q.id === id);
  if (!item) throw new Error('That is no longer queued.');
  const left = t.queued.filter((q) => q.id !== id);
  store.updateThread(threadId, { queued: left, ...(left.length ? {} : { queuedHeld: '' }) });
  return { thread: store.getThread(threadId), item };
}

// What the app did by itself, as the supervisor: shown in the thread in its own colour,
// with what Claude got when it started a turn. Not something Florian said.
function supervisorNote(threadId, text, prompt = '') {
  return store.appendMessage(threadId, { role: 'user', event: true, auto: true, supervisor: true, text, ...(prompt ? { prompt } : {}) });
}

// How many turns may run at once. Work the app started by itself (`background`) leaves
// one slot free, so a message of Florian's never waits behind it for long.
const slotFree = (background) => running.size < (background ? Math.max(1, config.maxParallel - 1) : config.maxParallel);

function startTurn(threadId, prompt, background = false) {
  // Locked for an update or a handover (gate.js): nothing new starts. It waits as it was
  // sent and starts once the app has restarted or the Pi has taken over.
  if (gate.isLocked()) { waitForGate(threadId, prompt); return; }
  // The prompt is kept with the thread, so a turn cut off by the app closing can be started
  // again by itself (retryInterrupted).
  store.updateThread(threadId, { state: 'working', runningTier: null, error: '', archived: false, activity: 'Starting', workingOn: os.hostname(), held: null, interrupted: 0, turnPrompt: prompt, turnStartedAt: Date.now() });
  if (!slotFree(background)) {
    waiting.push({ threadId, prompt, background });
    store.updateThread(threadId, { activity: background ? 'Waiting its turn (your own messages go first)' : 'Waiting for a free slot' }, { quiet: true });
    return;
  }
  running.set(threadId, { abort: new AbortController(), parts: [] }); // holds the slot until runTurn takes over
  runTurn(threadId, prompt).catch((err) => {
    log(`turn failed unexpectedly: ${err.stack || err.message}`);
    if (store.getThread(threadId)?.kind !== 'repair' && !repair.isAway(err)) repair.report('a turn', err.stack || err.message);
    running.delete(threadId);
    heldPrompt.delete(threadId);
    // What a turn trips over before Claude even starts (GitHub away while the vault is
    // brought up to date) is tried again like any other error, not handed to him.
    const t = store.getThread(threadId);
    const plan = t ? retry.turnPlan({ auto: t.auto, error: err.message, didWork: false, opts: config.autoRetry }) : null;
    if (plan?.kind === 'retry') {
      store.updateThread(threadId, { auto: plan.auto }, { quiet: true });
      holdAuto(threadId, { kind: 'retry', until: plan.until, reason: plan.reason || err.message, prompt, tier: t.lastTier || '', tries: plan.tries });
      return;
    }
    store.updateThread(threadId, { state: 'ready', queuedAt: Date.now(), activity: '', error: err.message, ...(plan?.stop ? { auto: plan.auto } : {}) });
  });
}

export function stopTurn(threadId) {
  const idx = waiting.findIndex((w) => w.threadId === threadId);
  if (idx >= 0) {
    waiting.splice(idx, 1);
    store.updateThread(threadId, { state: 'ready', queuedAt: Date.now(), activity: '', pending: [], stoppedAt: Date.now() });
    return true;
  }
  const run = running.get(threadId);
  if (!run) {
    // Held by the usage limit: stopping it cancels the hold, and it is his again.
    const thread = store.getThread(threadId);
    if (!thread?.held) return false;
    heldPrompt.delete(threadId);
    // Parked for a repo: its place in the queue goes too.
    if (thread.held.kind === 'repo') repos.forget(threadId);
    store.updateThread(threadId, { state: 'ready', queuedAt: Date.now(), activity: '', pending: [], held: null, workingOn: '', doneAfter: false, stoppedAt: Date.now() });
    log(`thread "${thread.title}": hold cancelled`);
    return true;
  }
  run.abort.abort();
  return true;
}

// ---------- held turns: cut off by the usage limit, run again when it lifts ----------
//
// `held` on the thread: { until (when it runs again), type (which limit), prompt (the
// message the turn was about), at, tier, tries }. The thread stays "working", so what
// Florian adds meanwhile waits in `pending` like any message sent mid-turn, and "Stop"
// cancels the hold. Nothing here keeps a timer per thread: the hold is data, and
// resumeHeld() looks at the clock, on whichever computer does the work at that moment.

const holdLine = (held) => (held.kind && held.kind !== 'limit' ? retry.holdLine(held) : `Held by the ${limitLabel(held.type)}: carries on by itself at ${clock(held.until)}`);

function hold(threadId, limit, { prompt, tier, tries = 0 }) {
  const until = resumeAt(limit, { marginMs: config.limits?.marginMs, fallbackMs: config.limits?.fallbackMs });
  const held = { until, type: limit.type || '', prompt, at: Date.now(), tier, tries: tries + 1 };
  store.updateThread(threadId, { state: 'working', held, activity: holdLine(held), workingOn: '', error: '' });
  log(`thread "${store.getThread(threadId)?.title}": held by the ${limitLabel(held.type)} until ${new Date(until).toISOString()}`);
  return held;
}

// Held to carry on by itself (retry.js): after an error, when Claude asked to look again,
// or to fix a merge. The same data as a hold for the usage limit, with its `kind`.
function holdAuto(threadId, { kind, until, reason = '', prompt, tier = '', tries = 1, extra = {} }) {
  const held = { ...extra, until, type: '', kind, reason, prompt, at: Date.now(), tier, tries };
  store.updateThread(threadId, { state: 'working', held, activity: holdLine(held), workingOn: '', error: '' });
  log(`thread "${store.getThread(threadId)?.title}": ${kind}, carries on by itself at ${new Date(until).toISOString()}`);
  return held;
}

// Waiting for the lock: a hold like the others, with nothing to wait for but the lock.
// resumeHeld starts it on whichever computer works once that one is not locked.
function waitForGate(threadId, prompt) {
  const t = store.getThread(threadId);
  heldPrompt.delete(threadId);
  // Queued again (he wrote into it while it waited): it keeps its place in the line.
  const at = t?.held?.kind === 'gate' ? t.held.at : Date.now();
  const held = { until: 0, type: '', kind: 'gate', reason: gate.reason(), prompt, at, tier: t?.nextTier || t?.held?.tier || '', tries: 0 };
  store.updateThread(threadId, { state: 'working', held, activity: holdLine(held), workingOn: '', error: '', archived: false, interrupted: 0, turnPrompt: prompt });
  log(`thread "${t?.title}": queued for the ${held.reason}`);
}

// Starts every held turn whose limit has lifted. `mayRun` says whether this computer is
// the one doing the work; the other one leaves the hold alone.
export function resumeHeld({ mayRun = () => true, now = Date.now() } = {}) {
  let started = 0;
  // Turns parked for a repo carry on when the repo is free for them, not by the clock. After
  // a restart they join the queue again, in the order they were parked.
  const parked = store.listThreads().filter((t) => t.held?.kind === 'repo' && t.state === 'working' && !isRunning(t.id)).sort((a, b) => a.held.at - b.held.at);
  for (const t of parked) {
    if (!mayRun() || gate.isLocked()) return started;
    if (repos.holds(t.held.repo, t.id)) { startHeld(t, now); started += 1; }
    else if (!repos.queued(t.held.repo, t.id)) repos.park(t.held.repo, t.id, t.held.mode, t.held.at);
  }
  // Oldest first, so what waited for the lock (gate.js) starts in the order it came.
  for (const t of store.listThreads().filter((x) => x.held).sort((a, b) => (a.held.at || 0) - (b.held.at || 0))) {
    if (!t.held || t.held.kind === 'repo' || t.state !== 'working' || isRunning(t.id) || now < t.held.until) continue;
    if (!mayRun() || gate.isLocked()) return started;
    startHeld(t, now);
    started += 1;
  }
  return started;
}

function startHeld(t, now = Date.now()) {
  const { held } = t;
  const added = t.pending || [];
  const kind = held.kind || 'limit';
  const own = kind === 'limit' ? null : retry.resumeText(held, now);
  const prompt = [
    own ? own.prompt : `[The app: this turn was cut off by Claude's usage limit (the ${limitLabel(held.type)}) at ${dateTimeDMY(held.at)}. The limit has lifted now and the app started the turn again by itself; Florian has not written anything since, unless a message follows below. Carry on where you stopped and finish the work. Do not start over: look first at what is already there (what you wrote above, the files in the artifacts folder, commits on the thread's branch), and open the repo again if you were working in one. The message the turn was about:]`,
    ...(own ? [] : [held.prompt]),
    ...(added.length ? ['[While the turn was held, Florian added:]', added.join('\n\n')] : []),
  ].join('\n\n');
  supervisorNote(t.id, own ? own.note : `[The ${limitLabel(held.type)} lifted; the app carried on with this turn by itself on ${dateTimeDMY(now)}.]`, prompt);
  heldPrompt.set(t.id, { prompt: added.length ? `${held.prompt}\n\n${added.join('\n\n')}` : held.prompt, tries: kind === 'limit' ? held.tries || 1 : 0, kind });
  store.updateThread(t.id, { pending: [], nextTier: isTier(held.tier) ? held.tier : '' }, { quiet: true });
  log(`thread "${t.title}": ${kind === 'limit' ? `the ${limitLabel(held.type)} lifted` : `the ${kind} hold is over`}, carrying on`);
  startTurn(t.id, prompt);
}

// The lock of a repo was given to a parked turn (repos.js): it starts now. True when the
// thread takes the lock: started, about to carry on (its parked turn is still ending), or
// already running again (his message started a turn, which opens the repo next).
// False lets the lock go on to the next in the queue.
function resumeParked(full, threadId) {
  const t = store.getThread(threadId);
  if (!t) return false;
  const r = running.get(threadId);
  if (r?.park && r.park.repo.toLowerCase() === String(full).toLowerCase()) { r.parkGranted = true; return true; }
  if (isRunning(threadId)) return true;
  if (t.held?.kind !== 'repo' || t.state !== 'working' || String(t.held.repo).toLowerCase() !== String(full).toLowerCase()) return false;
  if (!mayRunHere()) return false;
  startHeld(t);
  return true;
}

// Merges that failed for a reason a turn cannot fix (GitHub not reachable) are tried
// again by themselves once `remerge.at` has come (retry.js).
export function retryMerges({ mayRun = () => true, now = Date.now() } = {}) {
  let started = 0;
  for (const t of store.listThreads()) {
    if (!t.remerge || now < t.remerge.at || t.state === 'working' || isRunning(t.id) || ship.isShipping(t.id)) continue;
    if (!mayRun()) return started;
    store.updateThread(t.id, { remerge: null }, { quiet: true });
    log(`thread "${t.title}": trying the merge again by itself`);
    ship.afterTurn(t.id).catch(() => {});
    started += 1;
  }
  return started;
}

// Turns cut off because the app closed (or restarted) in the middle of them: started
// again by itself, as after an error, with the same safety handles (retry.js).
export function retryInterrupted({ mayRun = () => true, now = Date.now() } = {}) {
  let started = 0;
  for (const t of store.listThreads()) {
    if (!t.interrupted || t.state !== 'ready' || isRunning(t.id)) continue;
    if (!mayRun()) return started;
    store.updateThread(t.id, { interrupted: 0 }, { quiet: true });
    if (!t.turnPrompt) continue; // from before the app kept the prompt
    const reason = 'the app restarted in the middle of the turn';
    // A restart is no failure of the turn: it counts as a run of the app's own (`maxRuns`),
    // never towards the errors in a row that stop a thread (`didWork`).
    const plan = retry.turnPlan({ auto: t.auto, error: reason, didWork: true, opts: config.autoRetry, now });
    if (!plan?.kind) {
      // Not carried on by itself after all (switched off, or it ran by itself too often): then it is his.
      store.updateThread(t.id, { error: 'The app was closed while the assistant was working on this. Send a message to pick it up again.', pending: [], ...(plan?.stop ? { auto: plan.auto } : {}) });
      if (plan?.stop) supervisorNote(t.id, `[The app stopped carrying on by itself: ${plan.stop}. Send a message to pick it up again.]`);
      continue;
    }
    store.updateThread(t.id, { auto: { ...plan.auto, fails: t.auto?.fails || 0 } }, { quiet: true });
    holdAuto(t.id, { kind: 'retry', until: now, reason, prompt: t.turnPrompt, tier: t.lastTier || '', tries: plan.tries, extra: { restart: true } });
    started += 1;
  }
  return started;
}

let holdTimer = null;
let mayRunHere = () => true; // whether this computer does the work now (watchHolds)
export function watchHolds(mayRun) {
  mayRunHere = () => { try { return mayRun ? Boolean(mayRun()) : true; } catch { return false; } };
  clearInterval(holdTimer);
  const tick = () => {
    try { retryInterrupted({ mayRun }); } catch (err) { log(`interrupted turns: ${err.stack || err.message}`); }
    try { resumeHeld({ mayRun }); } catch (err) { log(`held turns: ${err.stack || err.message}`); }
    try { retryMerges({ mayRun }); } catch (err) { log(`merges to try again: ${err.stack || err.message}`); }
  };
  holdTimer = setInterval(tick, config.limits?.checkMs || 20_000);
  holdTimer.unref?.();
  // Once right after the start too: a turn the restart cut off carries on at once, instead
  // of its thread sitting in the inbox with a note for twenty seconds.
  setTimeout(tick, 1500).unref?.();
}

// ---------- messages no turn took up ----------
//
// A message sent into a thread that says "working" waits for that turn to end. When the
// turn was the other computer's, or was already over and only its last state had not
// arrived yet (the laptop just took the work back from the Pi), nothing here ever picks
// the message up: the thread comes back "ready" with the message in it and no answer
// (18-11-2026: "start again, read my latest messages"). The conversation itself is never
// lost, since both computers' lines are kept, so that is what this looks at: a message
// of Florian's that no turn started after is still owed an answer.

// The messages of his in `messages` that no turn took up, oldest first. A turn took a
// message up when it started after the message was sent (its answer's time minus how
// long it ran); the two computers' clocks may differ by a few seconds. Not counted:
// what the app wrote itself, notes about what he did, messages sent with "send and
// done" (they wait for his next one), and anything from before he pressed Stop.
export function leftOver(messages, { stoppedAt = 0, slackMs = 5000, turnStartedAt = 0 } = {}) {
  // A turn that left no answer in the thread (Claude had nothing to say, or only an error
  // went in) took the messages before it up all the same: the thread knows when its last
  // turn started.
  let lastStart = turnStartedAt;
  for (const m of messages) if (m.role === 'assistant') lastStart = Math.max(lastStart, (m.ts || 0) - (m.durationMs || 0));
  return messages.filter((m) => m.role === 'user' && !m.auto && !m.event && !m.unanswered && !m.steered && !m.queuedAt && (m.ts || 0) > stoppedAt && (m.ts || 0) - slackMs > lastStart);
}

// Starts a turn for every waiting thread that holds such messages. Only on the computer
// that does the work, only for messages of the last hours, and once per message: a turn
// that fails says so in the thread, and trying again is his call then.
export function answerLeftOver({ mayRun = () => true, now = Date.now() } = {}) {
  const { minAgeMs = 60_000, maxAgeMs = 6 * 3600_000, slackMs = 5000 } = config.leftOver || {};
  let started = 0;
  for (const t of store.listThreads()) {
    if (t.state !== 'ready' || t.held || t.deferred || t.archived || t.error || t.kind === 'card' || isRunning(t.id)) continue;
    // Cheap first: nothing of his since the thread was last looked at.
    if (!t.lastUserTs || now - t.lastUserTs > maxAgeMs || t.leftOverAt === t.lastUserTs) continue;
    if (!mayRun()) return started;
    const owed = leftOver(store.readMessages(t.id), { stoppedAt: t.stoppedAt || 0, slackMs, turnStartedAt: t.turnStartedAt || 0 });
    const newest = owed.at(-1);
    if (newest && now - newest.ts < minAgeMs) continue; // too fresh to tell: looked at again
    store.updateThread(t.id, { leftOverAt: t.lastUserTs }, { quiet: true });
    if (!newest || now - newest.ts > maxAgeMs) continue;
    const prompt = [
      `[The app: Florian sent the message${owed.length > 1 ? 's' : ''} below ${owed.length > 1 ? 'between' : 'at'} ${owed.length > 1 ? `${clock(owed[0].ts)} and ${clock(newest.ts)}` : clock(newest.ts)}, while the work was moving between his two computers, and no turn took ${owed.length > 1 ? 'them' : 'it'} up. The app noticed and started this turn by itself; he has not written anything since. Answer ${owed.length > 1 ? 'them' : 'it'} now, in the light of everything said before.]`,
      ...owed.map((m) => promptFor(t.id, m.text || '', m.files || [])),
    ].join('\n\n');
    supervisorNote(t.id, `[${owed.length > 1 ? `${owed.length} messages` : 'A message'} here had not been answered; the app started the turn by itself on ${dateTimeDMY(now)}.]`, prompt);
    log(`thread "${t.title}": ${owed.length} message(s) no turn took up; answering now`);
    startTurn(t.id, prompt);
    started += 1;
  }
  return started;
}

// A step as the live line shows it while it runs. The list of steps says what was done
// ("Ran npm test"); on the line that says what Claude is doing now, a ten-minute command
// read as finished ("Ran npm test · 9 min"), so there it is in the present.
const DOING = { Ran: 'Running', Read: 'Reading', Wrote: 'Writing', Edited: 'Editing', Searched: 'Searching', Opened: 'Opening', Looked: 'Looking', Listed: 'Listing', Started: 'Starting', Downloaded: 'Downloading', Added: 'Adding', Moved: 'Moving', Renamed: 'Renaming', Created: 'Creating', Described: 'Describing', Marked: 'Marking' };
export const nowDoing = (summary) => String(summary || '').replace(/^([A-Z][a-z]+)\b/, (w) => DOING[w] || w);

// ---------- background jobs: their last line, for the page ----------
//
// While Claude waits on a job it runs in the background (a render), the thread shows the
// last line the job wrote, so he can see it is alive and how far it is.

export function lastLine(file, max = 160) {
  if (!file) return '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 8192);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      // eslint-disable-next-line no-control-regex
      const lines = buf.toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
      const last = lines.at(-1) || '';
      return last.length > max ? `${last.slice(0, max - 1)}…` : last;
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
}

let bgTimer = null;
export function watchBackground(everyMs = 15_000) {
  clearInterval(bgTimer);
  bgTimer = setInterval(() => {
    for (const id of running.keys()) {
      const t = store.getThread(id);
      if (!t?.background?.length) continue;
      let changed = false;
      const jobs = t.background.map((j) => {
        const tail = lastLine(j.outputFile) || j.tail || '';
        if (tail !== j.tail) changed = true;
        return { ...j, tail };
      });
      if (changed) store.updateThread(id, { background: jobs }, { quiet: true });
    }
  }, everyMs);
  bgTimer.unref?.();
}

let leftOverTimer = null;
export function watchLeftOver(mayRun) {
  clearInterval(leftOverTimer);
  leftOverTimer = setInterval(() => { try { answerLeftOver({ mayRun }); } catch (err) { log(`unanswered messages: ${err.stack || err.message}`); } }, config.leftOver?.checkMs || 60_000);
  leftOverTimer.unref?.();
}

// The last thread on this thread's project, as the vault holds it: named, so that a new
// thread reads it once, in full. Everything else in Threads/ is only searched.
function lastThreadNote(thread) {
  let last = null;
  try { last = lastThreadOn(brain.brainDir(), thread.project, { exceptId: thread.id, cacheKey: brain.brainStatus().head }); } catch { /* starts without it */ }
  if (!last) return [];
  return [
    '',
    `The last thread on "${thread.project}" before this one is \`${last.path}\` ("${last.title}", last written in ${dateTimeDMY(last.last)}). If you have not read it in this thread yet, read it in full before you answer: it holds where the work stood, in more detail than the note's \`Left off:\` line. What the assistant said in it is what the assistant proposed then, not what Florian decided.`,
  ];
}

function threadInstructions(thread, usingVault) {
  const preload = usingVault ? brain.readPreload() : [];
  for (const f of preload) logRead({ by: 'preload', threadId: thread.id, path: f.path });
  const standalone = () => readPrompt('thread-standalone.md', {
    vault: usingVault ? 'The configured Markdown vault provides the notes included below.' : 'This turn has no connected vault.',
    repo: thread.repo ? `This thread is assigned to ${thread.repo}.` : '',
    today: todayLine(),
    artifactsDir: store.artifactsDir(thread.id),
    workDir: store.workDir(thread.id),
    mail: [google.calendarConnected() ? 'Use the connected Google tools for calendar events.' : '',
      google.gmailConnected() ? 'You can read Gmail and prepare drafts for the user to review and send.' : ''].filter(Boolean).join(' '),
  });
  const preloadText = preload.length
    ? [
        '## Vault rules, current as of this turn',
        '',
        `These vault files are included here in full, so do not read them again: ${preload.map((f) => `\`${f.path}\``).join(', ')}.`,
        '',
        ...preload.map((f) => `<vault-file path="${f.path}">\n${f.text.trim()}\n</vault-file>`),
      ].join('\n')
    : '';
  if (!usingVault || !brain.vaultWritable()) return [standalone(), preloadText].filter(Boolean).join('\n\n');
  const project = projectContext(thread.project);
  const projectText = project.length
    ? [
        `## This thread belongs to "${thread.project}"`,
        '',
        `Its notes are included here in full, current as of this turn, so do not read them again: ${project.map((f) => `\`${f.path}\``).join(', ')}. Work from them; they are where this project's state lives.`,
        '',
        ...project.map((f) => `<vault-file path="${f.path}">\n${f.text.trim()}\n</vault-file>`),
        ...lastThreadNote(thread),
        ...projectFilesNote(thread.project),
      ].join('\n')
    : (thread.project ? projectFilesNote(thread.project).join('\n').trim() : '');
  const g = google.googleStatus();
  const repo = thread.repo
    ? `This thread's repo is ${thread.repo}${thread.repoBranch ? `; its work so far is on the branch \`${thread.repoBranch}\`` : ''}. Call \`open_repo\` before you read or change its code in this turn.`
    : 'This thread has no repo yet.';
  return readPrompt('thread.md', {
    repo,
    today: todayLine(),
    artifactsDir: store.artifactsDir(thread.id),
    workDir: store.workDir(thread.id),
    mail: g.gmailConnected ? readPrompt('mail-connected.md', { email: g.email || 'his Gmail account' }) : readPrompt('mail-offline.md').trim(),
    preload: [projectText, preloadText].filter(Boolean).join('\n\n'),
  });
}

// When Claude Code has no session for a thread that already has a conversation, the
// conversation so far is handed over as text, so the thread carries on. That is the case
// when the session is gone from disk, and for a spin-off, which starts as a copy of
// another thread's conversation.
function recap(threadId, newPrompt) {
  const thread = store.getThread(threadId);
  const earlier = store.readMessages(threadId).slice(0, -1);
  const lines = earlier.map((m) => `### ${m.role === 'user' ? (m.auto ? 'The app' : 'Florian') : 'The assistant'}, ${dateTimeDMY(m.ts)}\n\n${messageText(m)}${m.files?.length ? `\n\n[He attached: ${m.files.map((f) => path.join(store.uploadsDir(threadId), f.name)).join(', ')}]` : ''}`);
  // A long conversation keeps its beginning (what the thread is for) and its end (where
  // it stands); only the middle is left out. Until 19-11-2026 everything but the last
  // 60,000 characters was cut, so a long thread that changed computers lost its task.
  let body = lines.join('\n\n');
  const HEAD = 40_000;
  const TAIL = 260_000;
  if (body.length > HEAD + TAIL) body = `${body.slice(0, HEAD)}\n\n[… the middle of the conversation is left out here: ${Math.round((body.length - HEAD - TAIL) / 1000)}k characters. The files made on the way are in the artifacts folder, and the thread's branch holds the commits. …]\n\n${body.slice(-TAIL)}`;
  const lead = thread?.spunFrom && earlier.length <= (thread.spunAt || 0)
    ? `This thread was spun off from the thread "${thread.spunTitle}". Below is that conversation up to that moment; the files made and attached there are copied into this thread's folders. The original thread carries on separately and does not see what happens here. The message at the end is the task for this spin-off: do that, not the original thread's work.`
    : 'This thread\'s earlier session could not be reopened, so here is the conversation so far.';
  return `${lead}\n\n${body}\n\n---\n\nThe new message:\n\n${newPrompt}`;
}

async function runTurn(threadId, prompt) {
  const thread = store.getThread(threadId);
  const abort = new AbortController();
  // steer: what he adds mid-turn goes in through it (agent.js). text: everything Claude
  // wrote this turn, for the supervisor. segStart: when the live reply last started.
  const run = { abort, parts: [], steer: {}, text: '', didWork: false, segStart: Date.now(), tier: '' };
  running.set(threadId, run);
  const emitLive = (payload) => store.events.emit('live', { threadId, ...payload });
  // What it is doing, and since when: the page shows how long that has been going on.
  const activity = (text) => {
    const t = store.getThread(threadId);
    if (t && t.activity === text) return;
    store.updateThread(threadId, { activity: text, activityAt: Date.now() }, { quiet: true });
  };

  // Which new files Claude means to show: those it writes into the artifacts folder with
  // its file tools, and those it hands over with show_file. Anything else a script leaves
  // there is not shown, and is moved to the workbench when the turn ends.
  const artifactsDir = store.artifactsDir(threadId);
  const served = new Set();
  const serveName = (file) => {
    const rel = path.relative(artifactsDir, path.resolve(artifactsDir, String(file || '')));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) served.add(rel.split(path.sep).join('/'));
  };
  const recordArtifacts = () => {
    for (const { name, v } of store.scanArtifacts(threadId, 'claude', { serve: [...served] })) {
      const existing = run.parts.find((p) => p.type === 'artifact' && p.name === name);
      if (existing) existing.v = v;
      else run.parts.push({ type: 'artifact', name, v });
      emitLive({ op: 'parts', parts: run.parts });
    }
  };

  // Which AI this turn runs on: a session belongs to the one that made it.
  let turnProvider = 'claude';
  let usingVault = false;
  let sessionVault = '';
  const onEvent = (ev) => {
    if (ev.type === 'session') {
      store.updateThread(threadId, { sessionId: ev.sessionId, sessionProvider: turnProvider, sessionWithVault: usingVault, sessionVault, codexWorkbenchTool: Boolean(ev.codexWorkbenchTool) });
    } else if (ev.type === 'text-start') {
      run.parts.push({ type: 'text', text: '' });
      activity('Writing');
    } else if (ev.type === 'text') {
      let last = run.parts.at(-1);
      if (!last || last.type !== 'text') {
        last = { type: 'text', text: '' };
        run.parts.push(last);
      }
      last.text += ev.delta;
      run.text += ev.delta;
      emitLive({ op: 'text', index: run.parts.length - 1, delta: ev.delta });
    } else if (ev.type === 'tool') {
      run.parts.push({ type: 'tool', name: ev.name, summary: ev.summary });
      run.didWork = true;
      emitLive({ op: 'parts', parts: run.parts });
      activity(nowDoing(ev.summary));
    } else if (ev.type === 'tool-input') {
      if (usingVault && brain.vaultWritable()) logToolRead({ vaultDir: brain.brainDir(), by: 'thread', threadId, tool: ev.name, input: ev.input });
      if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(ev.name)) serveName(ev.input?.file_path || ev.input?.notebook_path);
    } else if (ev.type === 'tool-result') {
      recordArtifacts();
    } else if (ev.type === 'activity') {
      activity(ev.text);
    } else if (ev.type === 'background') {
      // Jobs Claude runs in the background (a render): the page shows them, with the last
      // line each one wrote (watchBackground below).
      const before = store.getThread(threadId)?.background || [];
      const jobs = (ev.tasks || []).map((j) => ({ id: j.id, description: String(j.description || 'a job').slice(0, 120), outputFile: j.outputFile || '', since: before.find((b) => b.id === j.id)?.since || Date.now(), tail: before.find((b) => b.id === j.id)?.tail || '' }));
      store.updateThread(threadId, { background: jobs }, { quiet: true });
      if (jobs.length) activity(`Running in the background: ${jobs.map((j) => j.description).join(', ')}`);
      else if (before.length) activity('Working');
    }
  };

  // show_file: a file a script made goes into the artifacts folder and is shown.
  // The workbench exists from the start, so the first `cd` into it works.
  const workDir = store.workDir(threadId);
  try { fs.mkdirSync(workDir, { recursive: true }); } catch { /* a command makes it later */ }
  const showFile = async ({ path: given, name }) => {
    const from = path.resolve(workDir, String(given || ''));
    const inside = (root) => { if (!root) return false; const rel = path.relative(root, from); return rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
    // A deliverable built in the repo this turn opened can be shown too: it is only copied.
    const repo = repoDir();
    if (!inside(workDir) && !inside(artifactsDir) && !inside(repo)) throw new Error(`Only files on the workbench (${workDir}), in the artifacts folder${repo ? ` or in the repo this turn opened (${repo})` : ''} can be shown. Pass such a file to show_file; copying it into the artifacts folder with a command does not show it.`);
    if (inside(repo) && path.relative(repo, from).split(path.sep)[0] === '.git') throw new Error('Files inside .git cannot be shown.');
    if (!fs.existsSync(from) || !fs.statSync(from).isFile()) throw new Error(`There is no file at ${from}.`);
    const shown = String(name || path.basename(from)).replace(/[\\/:*?"<>|]/g, '-').trim() || path.basename(from);
    let target = inside(artifactsDir) && !name ? from : path.join(artifactsDir, shown);
    if (target !== from) { fs.mkdirSync(artifactsDir, { recursive: true }); fs.copyFileSync(from, target); }
    serveName(target);
    recordArtifacts();
    return `Shown to Florian as "${path.relative(artifactsDir, target).split(path.sep).join('/')}".`;
  };

  // use_document: one of his encrypted documents, decrypted onto the workbench for a
  // script; the copy goes when the turn ends (see the finally below).
  const decryptedDir = path.join(workDir, 'decrypted');
  const useDocument = async ({ path: given }) => {
    const doc = await secrets.decryptDocument(String(given || ''));
    if (!doc) throw new Error(`There is no encrypted document "${given}" in the vault's Files/ folder.`);
    fs.mkdirSync(decryptedDir, { recursive: true });
    const target = path.join(decryptedDir, doc.name);
    fs.writeFileSync(target, doc.data, { mode: 0o600 });
    return `Decrypted to ${target}. It is deleted when this turn ends.`;
  };

  // continue_later: something still runs (a render, a build) and the turn ends before it
  // is done. The app starts a turn by itself when Claude asked, instead of Claude asking
  // Florian to say "go on" (retry.js).
  const continueLater = async ({ minutes, why }) => {
    run.carryOn = { minutes: Number(minutes) || 10, why: String(why || '').trim() };
    const o = { ...retry.DEFAULTS, ...(config.autoRetry || {}) };
    const m = Math.max(1, Math.round(Math.min(Math.max(run.carryOn.minutes, o.continueMinMin), o.continueMaxMin)));
    return `The app starts a new turn in this thread by itself in about ${m} minute${m === 1 ? '' : 's'}, to look again. End this turn now, with one or two lines for Florian on where it stands; do not ask him to say "go on". What you leave on a repo's branch is not merged into main before the work is done.`;
  };

  // Claude starts a spin-off when Florian asks for one in his message: a new thread that
  // begins as a copy of this one and works on the task by itself.
  let spun = 0;
  const spinOff = async ({ title, task }) => {
    if (spun >= 4) throw new Error('That is enough spin-offs for one turn.');
    spun += 1;
    const copy = store.copyThread(threadId, { title: String(title || '').trim().slice(0, 100) || titleFrom(task) });
    sendMessage(copy.id, `Florian asked in the thread "${thread.title}" for this to be spun off into a thread of its own. The task for this thread:\n\n${String(task).trim()}`, { auto: true });
    log(`thread "${thread.title}" spun off "${copy.title}"`);
    return `Started the thread "${copy.title}". It works by itself from here, and Florian finds it in his inbox when it is ready. Do not do that task in this thread.`;
  };

  // A stack (stack.js): the lead cuts the work into subthreads. Not for a subthread itself,
  // nor for a brain update's thread.
  const stackTools = stack.isPart(thread) || thread.filesItself ? undefined : {
    task: async (args) => {
      const t = await stack.addTask(threadId, args);
      return `Started the subthread "${t.title}" (${t.taskState === 'running' ? 'at work now' : 'waits for a free place: at most three run at once'}). Its branch goes into the stack's branch ${t.stackBase}. ${stack.busyLine(threadId)}.`;
    },
    message: async ({ task, text }) => `Sent to "${stack.messageTask(threadId, task, text).title}"; it works on it now.`,
    drop: async ({ task }) => `Dropped "${stack.dropTask(threadId, task).title}". ${stack.busyLine(threadId)}.`,
    status: async () => stack.statusText(threadId),
    wait: async () => {
      if (!stack.busy(threadId)) return 'Nothing in the stack is at work or waiting, so there is nothing to wait for.';
      run.stackWait = true;
      return 'End this turn now, with one line at most, unless you have a question for Florian. The thread stays at work until a subthread finishes; then the app starts a turn here with its report.';
    },
  };

  // Code. A thread on a project with a `repo:` line starts out with that repo; Claude
  // opens it (or any other repo of Florian's) when the work needs the code. Opening it
  // takes it for this turn: alone, or, in a repo that lets threads work side by side,
  // shared with the others unless Claude asks for it alone (repos.js).
  const repoDir = () => {
    const t = store.getThread(threadId);
    return t?.repo && repos.holds(t.repo, threadId) ? repos.dirFor(threadId, t.repo) : null;
  };
  // What the file tools may do in the shared folders of the repo this turn holds (agent.js).
  const repoShared = () => {
    const t = store.getThread(threadId);
    if (!t?.repo || !repos.holds(t.repo, threadId)) return null;
    const dir = repos.dirFor(threadId, t.repo);
    const { readonly, addonly } = repos.repoSettings(t.repo).shared;
    const at = (p) => [path.join(dir, ...p.split('/')), path.join(repos.sharedRoot(t.repo), ...p.split('/'))];
    return {
      exclusive: repos.holdsExclusive(t.repo, threadId),
      parallel: repos.isParallel(t.repo),
      readonly: readonly.flatMap(at),
      addonly: addonly.flatMap(at),
      settingsFile: path.join(dir, ...repos.SETTINGS_FILE.split('/')),
    };
  };
  // A wait for a repo longer than this parks the turn instead (repos.js, "the lock").
  const waitMs = Number(config.repoWaitMs ?? 3 * 60_000);
  const repoTools = {
    open: async (input, { exclusive = false } = {}) => {
      const full = repos.repoName(input || store.getThread(threadId)?.repo);
      if (!full) throw new Error(input ? `"${input}" is not a repo name. Give it as owner/name or just the name.` : 'Name the repo to open.');
      const before = store.getThread(threadId);
      if (before.repo && repos.holds(before.repo, threadId) && before.repo.toLowerCase() !== full.toLowerCase()) {
        await repos.saveWork(threadId);
        await repos.autoPush(threadId);
        repos.release(before.repo, threadId);
      }
      // The last turn's branch is being tested and merged (ship.js) under this thread's name:
      // this turn starts on what that leaves, and does not share the lock with it.
      if (ship.isShipping(threadId)) {
        activity(`Waiting for the merge of this thread's last turn in ${full}`);
        while (ship.isShipping(threadId) && !abort.signal.aborted) await new Promise((r) => setTimeout(r, 500));
      }
      // Cloned or fetched first, so the lock knows whether the repo lets threads work side by side.
      await repos.ensure(full);
      const mode = exclusive ? 'exclusive' : 'shared';
      const got = await repos.acquire(full, threadId, { mode, wait: false });
      if (!got) {
        const who = repos.holderName(full, threadId) || 'a thread that asked before';
        activity(`Waiting for ${full}${exclusive ? ' (alone)' : ''}: ${who} ${repos.holders(full).length ? 'is working in it' : 'goes first'}`);
        const later = await repos.acquire(full, threadId, { mode, timeoutMs: waitMs, park: true });
        if (!later) {
          // Parked: the turn ends now, keeps its place in the queue, and the app starts it
          // again by itself the moment the repo is free for it (the end of runTurn).
          run.park = { repo: full, mode, holder: repos.holderName(full, threadId) || 'another thread' };
          throw new Error(`${full} is still in use by ${run.park.holder}. This turn is parked: end it now, with one line for Florian saying it waits for ${full}. The app keeps this thread's place in the queue and starts the next turn by itself the moment the repo is free; do not call continue_later and do not ask him to say "go on". Do not change anything in the meantime.`);
        }
      }
      if (abort.signal.aborted) { repos.release(full, threadId); throw new Error('Stopped.'); }
      const alone = repos.holdsExclusive(full, threadId);
      activity(`Opening ${full}${alone && repos.isParallel(full) ? ' alone' : ''}`);
      try {
        const { dir, branch, base } = await repos.openFor(threadId, full, { exclusive: alone });
        store.updateThread(threadId, { repoSet: true });
        // Merged at the end of the turn even if the turn goes on to another repo (ship.js).
        repos.addShip(threadId, full);
        if (alone && exclusive && repos.isParallel(full)) store.appendMessage(threadId, { role: 'user', event: true, auto: true, text: `[The assistant took ${full} alone (the exclusive lock) on ${dateTimeDMY(Date.now())}; other threads wait until this turn ends.]` });
        return { dir, branch, base, full, parallel: repos.isParallel(full), exclusive: alone, shared: repos.repoSettings(full).shared };
      } catch (err) {
        repos.release(full, threadId);
        throw err;
      }
    },
    rename: async ({ repo, new_name: name }) => {
      const to = await repos.rename(repo, name);
      store.appendMessage(threadId, { role: 'user', event: true, auto: true, text: `[The assistant renamed the GitHub repo ${repos.repoName(repo)} to ${to} on ${dateTimeDMY(Date.now())}. Notes in the vault that name the old repo need the new name.]` });
      return to;
    },
    create: async ({ name, private: isPrivate, description }) => {
      const full = await repos.create(name, { isPrivate, description });
      store.appendMessage(threadId, { role: 'user', event: true, auto: true, text: `[The assistant created the GitHub repo ${full} (${isPrivate === false ? 'public' : 'private'}) on ${dateTimeDMY(Date.now())}.]` });
      return full;
    },
    describe: ({ repo, description }) => repos.describe(repo, description),
    list: () => repos.list(),
  };

  // What he added while Claude was working: started only once this turn has cleaned up,
  // so the cleanup below never takes the new turn's slot, repo or secrets with it.
  let followUp = '';
  let filing = null;
  const turnStart = Date.now();
  try {
    if (brain.vaultEnabled()) {
      activity('Getting the vault up to date');
      usingVault = (await brain.refresh()).ready;
      if (usingVault && !brain.vaultWritable()) sessionVault = path.basename(brain.brainDir());
      if (usingVault && brain.vaultWritable()) {
        await secrets.refreshSecrets();
        // A project renamed in the vault keeps its threads, this one included.
        try { followRenames(); } catch { /* the thread runs without it */ }
      }
    }
    // The project's repo, once: after that the thread's own choice counts.
    if (brain.vaultWritable() && !thread.repoSet && thread.project) {
      const r = repos.repoName(repoOf(thread.project));
      store.updateThread(threadId, { repoSet: true, ...(r ? { repo: r } : {}) });
    }
    activity('Starting');
    const tier = await tierFor(threadId, prompt);
    run.tier = tier.name;
    store.updateThread(threadId, { lastTier: tier.name }, { quiet: true });
    const updateThread = thread.filesItself && typeof thread.brainOnly === 'string';
    const filingPolicy = updateThread ? brainFilingPolicy() : null;
    if (thread.filesItself) {
      if (updateThread && !filingPolicy) throw new Error('Enable Brain filing in Settings → Plugins to answer this update.');
      if (!usingVault || !brain.vaultWritable()) throw new Error('The filing thread needs a ready writable vault.');
      filing = await beginFiling(threadId, thread, activity);
    }

    const instructions = threadInstructions(store.getThread(threadId), usingVault);
    const base = {
      cwd: usingVault && brain.vaultWritable() ? brain.brainDir() : workDir,
      systemAppend: thread.filesItself ? `${instructions}\n\n${filingPolicy?.followUpSystem || FILING_SYSTEM}`
        : stack.isPart(thread) ? `${instructions}\n\n${readPrompt(thread.kind === stack.MERGE ? 'stack-merge.md' : 'stack-task.md', { lead: thread.lead || '', branch: thread.stackBase || thread.repoBranch || '', repo: thread.repo || '' })}`
          : instructions,
      repoDir,
      reposDir: config.reposDir,
      repoRoots: [repos.dirsForPolicy().worktrees, repos.dirsForPolicy().shared],
      repoTools,
      model: tier.model,
      effort: tier.effort,
      mode: 'thread',
      artifactsDir,
      workDir,
      showFile,
      readDirs: [store.uploadsDir(threadId), ...(thread.project ? [projectFilesDir(thread.project)] : [])],
      protectedPaths: thread.filesItself ? [...config.protectedPaths, brain.THREADS_FOLDER, brain.ARCHIVE_FOLDER] : config.protectedPaths,
      vaultWrite: Boolean(filing),
      rerunBrain: thread.kind === 'brain-update' && typeof thread.brainOnly === 'string' && rerunBrain ? async () => {
        run.rerun = true;
        return 'The app runs the brain update again in this thread as soon as this turn ends. End the turn now, with one short line.';
      } : undefined,
      shell: config.threadShell,
      artifactsShell: config.artifactsShell !== false,
      repoShared,
      piShell: (config.pi?.enabled ?? (usingVault && brain.vaultWritable())) ? piShell : undefined,
      moveEvent: calendarProfile()?.event ? (args) => moveEvent({ ref: args.event, start: args.start, end: args.end, where: args.where, fromThreadId: threadId }) : undefined,
      signal: abort.signal,
      title: thread.title,
      fake: config.fake,
      onEvent,
      spinOff,
      stackTools,
      continueLater,
      steer: run.steer,
      // A reply to a mail says whether it has to go out today, so it reaches him in Focus.
      ...(store.getThread(threadId)?.kind === 'mail-reply' ? { markPressing: ({ pressing, why }) => {
        store.updateThread(threadId, { pressing: Boolean(pressing), pressingWhy: pressing ? String(why || '').trim().slice(0, 120) : '' });
        return pressing ? 'Marked pressing: it reaches Florian in Focus too.' : 'Marked not pressing: in Focus it waits for Catch-up.';
      } } : {}),
      // His secrets reach a script on the workbench as APP_SECRET_<NAME>, and his
      // encrypted documents through use_document. Only when this computer has the key.
      ...(usingVault && secrets.secretsEnabled() ? { secretsKey: threadId, useDocument } : {}),
      mcpServers: !config.fake && (google.gmailConnected() || google.calendarConnected()) ? { google: await google.buildGoogleServer({
        // An invitation went out to other people: the thread says so, for him and for the brain update.
        onInvite: ({ title, start, invited }) => store.appendMessage(threadId, { role: 'user', event: true, auto: true, text: `[The assistant added "${title}" (${String(start).slice(0, 16).replace('T', ' ')}) to the calendar on ${dateTimeDMY(Date.now())}, and Google sent an invitation to: ${invited.join(', ')}.]` }),
        // A mail attachment goes onto this thread's workbench, never into the vault.
        saveAttachment: async (file, where) => {
          const { file: saved, again } = store.saveMailFile(threadId, file, where);
          return {
            path: saved,
            name: path.basename(saved),
            type: file.type,
            size: file.data.length,
            mail: `"${file.mail.subject}" from ${file.mail.from}, ${file.mail.date}`,
            note: `${again ? 'Already downloaded in this thread. ' : ''}On the workbench, not shown to Florian: show_file hands it to him (and makes it usable as an attach: line). It goes into the vault's Files/ only when he asks for that; the brain update does it.`,
          };
        },
      }) } : undefined,
    };
    // No session yet but a conversation already: start from its text.
    // So a thread can change between Claude and ChatGPT without losing what was said: a
    // session belongs to the AI that made it, and on the other one the turn starts from
    // the thread's text. ChatGPT when he sent it with a ChatGPT button (Florian's yes,
    // 01-12-2026), or when Auto picks a ChatGPT tier.
    const ask = filing ? `${filingPolicy?.followUpPrompt || FILING_PROMPT}\n\n${prompt}` : prompt;
    const sessionOf = (p) => ((thread.sessionProvider || 'claude') === p && (thread.sessionWithVault ?? true) === usingVault
      && (thread.sessionVault || '') === sessionVault ? thread.sessionId || undefined : undefined);
    const turnOn = async (p) => {
      turnProvider = p;
      base.effort = p === 'claude' && !['low', 'medium', 'high'].includes(tier.effort) ? 'high' : tier.effort;
      store.updateThread(threadId, { runningTier: { provider: p, label: tier.label, model: tier.model, effort: base.effort } });
      // Codex fixes the tool list at thread/start. Replay the transcript once when
      // upgrading an existing session that now has access to the workbench tool.
      const needsWorkbench = p === 'codex' && base.secretsKey && base.artifactsShell && !thread.codexWorkbenchTool;
      const resume = needsWorkbench ? undefined : sessionOf(p);
      const cold = !resume && store.readMessages(threadId).length > 1;
      let out = await runAgent({ ...base, provider: p, prompt: cold ? recap(threadId, ask) : ask, resume });
      if (resume && out.error && /no conversation found|session.*(not found|does not exist)/i.test(out.error)) {
        log(`session ${resume} is gone; continuing thread ${threadId} from its transcript`);
        run.parts.length = 0;
        run.text = '';
        store.updateThread(threadId, { sessionId: null });
        out = await runAgent({ ...base, provider: p, prompt: recap(threadId, ask), resume: undefined });
      }
      return out;
    };
    let result = await turnOn(threadProvider(tier));
    // ChatGPT cannot take it here (not signed in, unreachable, at its limit): the turn is
    // done on Claude rather than not at all, and the thread says so.
    if (turnProvider !== 'claude' && result.unavailable && !result.aborted) {
      log(`thread "${thread.title}": ChatGPT not available (${String(result.error).slice(0, 200)}); this turn runs on Claude`);
      store.appendMessage(threadId, { role: 'user', event: true, auto: true, text: `[ChatGPT could not take this turn (${String(result.error).replace(/\s+/g, ' ').slice(0, 160)}), so the app ran it on Claude, on ${dateTimeDMY(Date.now())}.]` });
      run.parts.length = 0;
      run.text = '';
      result = await turnOn('claude');
    }

    // How big the conversation is now and when it was last read: Claude keeps what it
    // has read ready for an hour, per model (stickyTier below).
    store.updateThread(threadId, { turnEndedAt: Date.now(), ...(result.context ? { contextTokens: result.context } : {}) }, { quiet: true });
    recordArtifacts();
    // The files the reply speaks of: one a script left in the artifacts folder is shown
    // after all, since the reply names it; one it claims to hand over that is nowhere gets
    // a note, so Florian is not left looking for it (served.js).
    let missingFiles = [];
    try {
      const { serve, missing } = checkReply(run.text, store.artifactNames(threadId));
      for (const name of serve) serveName(name);
      if (serve.length) recordArtifacts();
      missingFiles = missing;
    } catch { /* the turn ends without the check */ }
    // What was never shown leaves the artifacts folder for the workbench.
    try { store.tidyArtifacts(threadId); } catch { /* next turn */ }
    // Claude Code puts an error into the reply as text too; it is shown once, as the error.
    const repeatsError = (p) => result.error && p.type === 'text' && result.error.includes(p.text.trim());
    // "No response requested." is what Claude writes when a background job wakes it with
    // nothing to say: not a reply.
    const filler = (p) => p.type === 'text' && /^no response requested\.?$/i.test(p.text.trim());
    const parts = run.parts.filter((p) => (p.type !== 'text' || p.text.trim()) && !repeatsError(p) && !filler(p));
    const message = { role: 'assistant', parts, durationMs: result.durationMs, tier: tier.name };
    // Cut off by the usage limit (and not stopped by him): held, not failed.
    const limited = result.limit && !result.aborted ? result.limit : null;
    const again = heldPrompt.get(threadId);
    heldPrompt.delete(threadId);
    if (result.aborted) { message.stopped = true; store.updateThread(threadId, { stoppedAt: Date.now() }, { quiet: true }); }
    if (limited) message.limit = { type: limited.type || '' };
    else if (result.error) {
      message.error = result.error;
      // The app tries again by itself (retry.js): the page shows the error as a note, not as an alarm.
      if (!result.aborted && retry.turnPlan({ auto: store.getThread(threadId)?.auto, error: result.error, didWork: run.didWork, opts: config.autoRetry })?.kind === 'retry') message.retried = true;
    }
    if (parts.length || message.error || message.stopped) store.appendMessage(threadId, message);
    if (missingFiles.length && !result.error && !result.aborted) {
      const list = missingFiles.slice(0, 5).map((n) => `"${n}"`).join(', ');
      store.appendMessage(threadId, { role: 'user', event: true, auto: true, text: `[The reply speaks of ${list} as handed over, but the app has shown no such file in this thread. The assistant has to pass it to show_file for it to appear.]` });
    }

    // A brain update's thread: what the turn wrote into the vault is committed now, or
    // thrown away if the turn did not finish. Messages of his that came in after the turn
    // started (and that it did not read) stay unfiled for the next turn.
    if (filing) {
      const ok = !result.error && !result.aborted && !limited;
      const msgs = store.readMessages(threadId);
      const after = msgs.findIndex((m) => m.role === 'user' && !m.steered && (m.ts || 0) > turnStart);
      const out = await filing.end(ok, after < 0 ? msgs.length : after);
      filing = null;
      if (out?.error) store.appendMessage(threadId, { role: 'user', event: true, auto: true, text: `[The app could not commit what this turn filed (${out.error}). None of it is in the brain; the next brain update files this conversation.]` });
      else if (out && out.pushed === false) store.appendMessage(threadId, { role: 'user', event: true, auto: true, text: `[Filed and committed, but the push failed (${out.pushError}). The app pushes it the next time it reaches GitHub.]` });
    }

    // The repo is saved and given back before the thread shows as ready, so nothing
    // Florian does next (another repo, merging) meets a turn still holding it.
    // The branch goes to GitHub by itself, so the work is not on this computer only.
    await repos.saveWork(threadId).catch(() => {});
    // A subthread's changes outside the files its brief gave it, for its lead (stack.js).
    if (thread.kind === stack.TASK) await stack.checkScope(threadId).catch(() => {});
    await repos.autoPush(threadId).catch(() => {});
    repos.releaseAll(threadId, run.parkGranted ? run.park.repo : null);
    run.gaveBack = true;
    // Parked waiting for a repo: held until the repo is free for it, then started again by
    // itself (resumeParked). What he added meanwhile waits in `pending` as with any hold.
    // The slot stays taken until the cleanup below is done: a grant meanwhile only marks
    // `parkGranted`, so no second turn of this thread starts while this one still ends.
    if (run.park && !result.aborted && !limited && store.getThread(threadId) && (run.parkGranted || repos.queued(run.park.repo, threadId))) {
      run.parked = true;
      if ((store.getThread(threadId)?.queued || []).length) takeQueued(threadId, { into: 'pending' });
      holdAuto(threadId, { kind: 'repo', until: Date.now() + 7 * 24 * 60 * 60_000, reason: run.park.repo, prompt: again?.prompt || prompt, tier: tier.name, tries: 1, extra: { repo: run.park.repo, mode: run.park.mode, holder: run.park.holder } });
      return;
    }
    if (run.park) repos.unpark(threadId);
    // Ended on an error, or Claude asked to look again later: it carries on by itself
    // (retry.js), unless he added something meanwhile (that goes first) or a safety
    // handle is reached.
    const latest = store.getThread(threadId);
    const queued = latest?.queued || [];
    const didWork = run.didWork;
    const clean = latest && !limited && !result.aborted && !result.error && !run.carryOn;
    const autoGoAhead = config.autoRetry?.goAhead ?? brain.vaultWritable();
    let verdict = null;
    if (clean && (queued.length || (autoGoAhead && didWork && !latest.doneAfter && latest.kind !== 'card'))) {
      activity('The supervisor looks at the reply');
      verdict = await supervise({ reply: run.text, queued: queued.map((q) => q.text || '(only files)'), model: config.queue?.pickModel || 'haiku', fake: config.fake });
    }
    // Ended on an error, Claude asked to look again later, or the reply only waited for a
    // go-ahead: it carries on by itself (retry.js), unless he added something meanwhile
    // (that goes first) or a safety handle is reached.
    // A lead waiting for its stack is woken by its subthreads, not by the supervisor.
    const goahead = autoGoAhead && verdict?.verdict === 'goahead' && !queued.length && !run.stackWait ? (verdict.why || 'it only asked for a go-ahead') : '';
    const plan = !limited && !result.aborted && latest && !(latest.pending || []).length && !(clean && queued.length)
      ? retry.turnPlan({ auto: latest.auto, error: result.error, carryOn: run.carryOn, goahead, didWork, opts: config.autoRetry })
      : null;
    if (plan?.kind) {
      // Like a hold for the usage limit: half-done work is not merged into main meanwhile.
      // What he queued goes in with the turn that carries on.
      running.delete(threadId);
      store.updateThread(threadId, { auto: plan.auto }, { quiet: true });
      if (queued.length && plan.kind !== 'retry') takeQueued(threadId, { into: 'pending' });
      holdAuto(threadId, { kind: plan.kind, until: plan.until, reason: plan.reason, prompt: again?.prompt || prompt, tier: tier.name, tries: plan.tries });
      return;
    }
    if (plan?.stop) {
      store.updateThread(threadId, { auto: plan.auto }, { quiet: true });
      supervisorNote(threadId, `[The app stopped carrying on by itself: ${plan.stop}. Send a message to pick it up again.]`);
      log(`thread "${latest.title}": stopped carrying on by itself (${plan.stop})`);
    }
    if (limited) {
      // The work so far is on its branch on GitHub, but half-done work is not merged into
      // main. What he added meanwhile stays in `pending` and goes in with the next try.
      running.delete(threadId);
      if (queued.length) takeQueued(threadId, { into: 'pending' });
      hold(threadId, limited, { prompt: again?.prompt || prompt, tier: tier.name, tries: again?.tries || 0 });
      return;
    }
    // Tested and merged into main by itself, in the background (ship.js).
    ship.afterTurn(threadId).catch(() => {});
    const fresh = store.getThread(threadId);
    // Deleted while Claude was working: nothing is left to update.
    if (!fresh) return;
    // The queued "Next" runs now, unless the supervisor holds it for him. After an error
    // or a stop it waits for him too.
    let nextTier = '';
    if (fresh.queued?.length) {
      const why = result.aborted ? 'you stopped the assistant' : result.error ? 'the turn ended on an error' : verdict?.next === 'hold' ? (verdict.why || 'The assistant asked you something first') : '';
      if (why) {
        store.updateThread(threadId, { queuedHeld: why });
        if (!result.aborted) supervisorNote(threadId, `[The supervisor held what you queued as "Next": ${why}. Run it as it is, change it, or write something else.]`);
      } else {
        nextTier = fresh.queued.find((q) => q.tier)?.tier || '';
        takeQueued(threadId, { into: 'pending' });
      }
    }
    const pending = fresh.pending || [];
    // With a follow-up the slot stays taken until the cleanup hands it over, so a message
    // sent meanwhile is added to it rather than starting a second turn.
    const followsUp = pending.length && !result.aborted;
    // A lead that waits for its stack stays at work until a subthread finishes (stack.js).
    if (!followsUp && run.stackWait && !result.aborted && !result.error && stack.busy(threadId)) {
      running.delete(threadId);
      holdAuto(threadId, { kind: 'stack', until: Date.now() + 30 * 24 * 60 * 60_000, reason: stack.busyLine(threadId), prompt, tier: tier.name, tries: 0 });
      return;
    }
    if (!followsUp) running.delete(threadId);
    if (followsUp) {
      // What he added while Claude was working belongs to that work: it runs on the
      // same tier, without asking him or the picker again, unless he picked one for it.
      store.updateThread(threadId, { pending: [], nextTier: nextTier || fresh.nextTier || fresh.lastTier || '' });
      followUp = pending.join('\n\n');
    } else {
      const lastText = parts.filter((p) => p.type === 'text').at(-1)?.text || '';
      // "Send and done": the thread closes with Claude's answer in it. If the turn went
      // wrong or was stopped, it comes back to the inbox instead, so he sees it.
      const close = fresh.doneAfter && !result.error && !result.aborted && !fresh.queued?.length;
      // A pin of his own: the reply reaches Next up as one acknowledge-only line (pings.js).
      const ping = !close && !result.aborted && isOwnPin(fresh) ? { at: Date.now(), text: pingLine(lastText, { error: result.error }) } : null;
      store.updateThread(threadId, {
        ...(ping ? { ping } : {}),
        state: close ? 'done' : 'ready',
        ...(close ? { doneAt: Date.now() } : { queuedAt: Date.now() }),
        doneAfter: false,
        requeuedAt: 0,
        activity: '',
        background: [],
        pending: [],
        error: result.error || '',
        gist: lastText.replace(/[#*_`>|\[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(-220),
      });
      // Named and sorted after the first answer, and once more when it closes.
      if (!result.error && !result.aborted) sign(threadId, { again: close }).catch(() => {});
      // All of its stack is in: it goes into main by itself (stack.js).
      if (!result.error && !result.aborted) stack.leadEnded(threadId);
      if (close || stack.isPart(fresh)) return;
      const walking = Date.now() - voiceActivity.at < 2 * 60 * 60_000;
      if (config.voice.enabled || walking) spokenDigest(threadId, walking ? voiceActivity.lang : 'en').catch(() => {});
    }
  } finally {
    // A turn that broke off still gives the vault back, with nothing of it kept.
    if (filing) await filing.end(false).catch(() => {});
    // What a turn decrypted is gone once it ends.
    secrets.dropEnvFile(threadId);
    try { fs.rmSync(decryptedDir, { recursive: true, force: true }); } catch { /* next turn */ }
    // What Claude left uncommitted goes onto the thread's branch, and the repo is free again.
    // Only for a turn that broke off before it got that far: after a turn that ended in
    // order, the merge (ship.js) may hold the repo under this thread's name by now, and
    // giving back "everything the thread holds" would take the repo from under it.
    if (!run.gaveBack) {
      await repos.saveWork(threadId).catch(() => {});
      await repos.autoPush(threadId).catch(() => {});
      repos.releaseAll(threadId, run.parkGranted && run.parked ? run.park.repo : null);
    } else if (run.park && run.parkGranted && !run.parked) {
      // The repo it had waited for was given to it while it ended, and it is not carrying on: given back.
      repos.release(run.park.repo, threadId);
    }
    if (run.park && !run.parked) repos.unpark(threadId);
    running.delete(threadId);
    // Its background jobs ended with it.
    if (store.getThread(threadId)?.background?.length) store.updateThread(threadId, { background: [] }, { quiet: true });
    emitLive({ op: 'end' });
    // Claude asked for the brain update to run again in this thread (he said "retry").
    if (run.rerun && !followUp && rerunBrain && store.getThread(threadId)) {
      try { rerunBrain(threadId); } catch (err) { log(`brain update could not run again: ${err.stack || err.message}`); }
    }
    // The repo came free while this parked turn was still ending: it carries on at once.
    if (run.parked && run.parkGranted) setImmediate(() => { const t = store.getThread(threadId); if (t) resumeParked(run.park.repo, threadId); });
    // The follow-up takes the slot this turn had; the waiting line moves only if it is free.
    if (followUp && store.getThread(threadId)) { startTurn(threadId, followUp); if (!slotFree(false)) return; }
    // His own messages first; background work only into a slot it may have.
    let i = waiting.findIndex((w) => !w.background);
    if (i < 0 && waiting.length && slotFree(true)) i = 0;
    if (i >= 0) { const [next] = waiting.splice(i, 1); startTurn(next.threadId, next.prompt, next.background); }
  }
}

// ---------- a merge that failed: fixed by itself ----------
//
// ship.js calls this when the branch could not go into main. Returns what the app does
// about it, for the note in the thread: { fix: true } (a turn fixes it, then the merge
// runs again), { remerge: at } (only the merge runs again), { stop: why }, or null.
export function mergeFailed(threadId, { failure, detail = '', repo = '', branch = '', main = '' }) {
  const t = store.getThread(threadId);
  if (!t || !failure) return null;
  if (t.state === 'working' || isRunning(threadId)) return null; // he answered: that turn's end merges again
  const plan = retry.mergePlan({ auto: t.auto, failure, opts: config.autoRetry });
  if (!plan) return null;
  if (plan.stop) return { stop: plan.stop };
  if (plan.kind === 'remerge') {
    store.updateThread(threadId, { auto: plan.auto, remerge: { at: plan.at } });
    return { remerge: plan.at };
  }
  store.updateThread(threadId, { auto: plan.auto }, { quiet: true });
  // The repo whose merge failed, which need not be the one the thread ended in.
  const prompt = retry.mergeFixPrompt({ repo: repo || t.repo, branch: branch || t.repoBranch, main: main || t.repoMain || 'main', failure, detail });
  holdAuto(threadId, { kind: 'merge', until: plan.until, reason: failure === 'clash' ? 'main clashes with the branch' : 'the tests failed', prompt, tier: t.lastTier || '', tries: plan.tries });
  return { fix: true };
}

// ---------- for calls: a reply as something to listen to ----------

const digesting = new Map(); // threadId -> promise

function plainSpeech(text) {
  return String(text)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (m, a, b) => b || a)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#*_`>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// The spoken version of a thread's latest reply, in the language the listener speaks.
// Made once per reply and kept with the thread, so it can be read out without waiting
// for a model.
const LANGUAGES = { en: 'English', de: 'German' };

export function spokenDigest(threadId, lang = 'en') {
  const thread = store.getThread(threadId);
  if (!thread) return Promise.resolve('');
  if (thread.spoken && thread.spoken.at === thread.messageCount && (thread.spoken.lang || 'en') === lang) return Promise.resolve(thread.spoken.text);
  const key = `${threadId}:${lang}`;
  if (digesting.has(key)) return digesting.get(key);
  const job = (async () => {
    const at = thread.messageCount;
    const last = store.readMessages(threadId).filter((m) => m.role === 'assistant').at(-1);
    if (!last) return '';
    let text;
    if (last.error && !(last.parts || []).length) {
      text = lang === 'de'
        ? 'Der Assistent hat in diesem Thread mit einem Fehler aufgehört. Schau ihn dir am Bildschirm an.'
        : 'The assistant stopped with an error in this thread. Have a look at it on a screen.';
    } else {
      const reply = messageText(last);
      const result = await runAgent({
        prompt: `The reply to turn into speech:\n\n---\n\n${reply.slice(0, 30_000)}`,
        cwd: DATA_DIR,
        systemAppend: readPrompt('digest.md', { language: LANGUAGES[lang] || 'English' }),
        model: config.voice.digestModel,
        mode: 'plain',
        fake: config.fake,
      });
      // If the model is unavailable, the start of the reply itself is better than silence.
      text = plainSpeech(result.finalText || result.text) || `${plainSpeech(reply).slice(0, 500)}`;
    }
    store.updateThread(threadId, { spoken: { at, text, lang } });
    return text;
  })().finally(() => digesting.delete(key));
  digesting.set(key, job);
  return job;
}

// ---------- a thread's signature: its name, its project, its type ----------
//
// After its first answer, and once more when Florian closes or defers it, a small model
// reads the conversation and says what the thread is about: a name by its topic, the
// project or area it belongs to, and what kind of work it is. What Florian set himself
// always stands: a name he typed, a project he filed it under.
//
//   titleAuto    the name is still the app's (the first line, or one it gave)
//   projectSet   he chose the project himself
//   projectAuto  the app chose the project, so it may choose again
//   type         thinking | mail | build | document | question (threads he started)
//   signedAt     how many messages the thread had when it was last signed

export const THREAD_TYPES = ['thinking', 'mail', 'build', 'document', 'question'];
const signing = new Set();
const NO_GUESS = new Set(['card', 'brain-update', stack.TASK, stack.MERGE]);

const speaker = (m) => (m.role === 'user' ? (m.auto ? 'The app' : 'Florian') : 'The assistant');
const firstOwnLine = (messages) => messages.find((m) => m.role === 'user' && !m.auto);

// Whether the app may rename it. Threads from before `titleAuto` existed count as the
// app's when the name is still the first line of his first message.
function mayRename(thread, messages) {
  if (thread.kind !== 'chat') return false;
  if (typeof thread.titleAuto === 'boolean') return thread.titleAuto;
  const first = firstOwnLine(messages);
  return Boolean(first) && thread.title === titleFrom(messageText(first) || 'Attached files');
}

// Whether the app may choose the project: never over his own choice. A thread from
// before `projectSet` existed keeps a project it has, unless he started it himself, in
// which case the model is told what it is filed under and to change it only if wrong.
function mayFile(thread) {
  if (NO_GUESS.has(thread.kind) || thread.projectSet) return false;
  return !thread.project || thread.projectAuto === true || (thread.projectAuto === undefined && thread.kind === 'chat');
}

export async function sign(threadId, { again = false } = {}) {
  const thread = store.getThread(threadId);
  if (!thread || NO_GUESS.has(thread.kind) || signing.has(threadId)) return null;
  const count = thread.messageCount || 0;
  if (thread.signedAt && (!again || thread.signedAt >= count)) return null;
  const messages = store.readMessages(threadId);
  const picked = messages.length > 7 ? [...messages.slice(0, 2), ...messages.slice(-5)] : messages;
  const said = picked.map((m) => `${speaker(m)}: ${messageText(m).slice(0, 1200)}`).join('\n\n');
  if (!said.trim()) return null;
  const rename = mayRename(thread, messages);
  const file = mayFile(thread);
  const typed = thread.kind === 'chat';
  const choices = file ? projectChoices() : [];
  if (!rename && !typed && !choices.length) {
    // Nothing to ask. If only the vault's list was missing, it is tried again later.
    if (!file) store.updateThread(threadId, { signedAt: count, projectGuessed: true });
    return null;
  }
  // The stored thread is one object that changes in place: what it says now is kept, to
  // see afterwards whether he renamed or filed it while the model was reading.
  const before = { title: thread.title, project: thread.project || '' };
  signing.add(threadId);
  try {
    let answer = {};
    if (config.fake) {
      // The stand-in: a project whose name Florian's side mentions; the name stays.
      const text = `${thread.title}\n${messages.filter((m) => m.role === 'user').map((m) => messageText(m)).join('\n')}`.toLowerCase();
      answer = {
        project: choices.map((c) => c.name).sort((a, b) => b.length - a.length).find((n) => text.includes(n.toLowerCase())) || 'none',
        type: /\bmail\b|draft a note/.test(text) ? 'mail' : /strategy|think|decide/.test(text) ? 'thinking' : /\bcode\b|repo|build|tracker/.test(text) ? 'build' : 'question',
      };
    } else {
      const result = await runAgent({
        prompt: readPrompt('sign.md', {
          title: thread.title,
          project: thread.project || 'none',
          projects: choices.length ? choices.map((c) => `- ${c.line}`).join('\n') : '(not asked: answer "keep")',
          conversation: said,
        }),
        cwd: DATA_DIR,
        systemAppend: 'You label threads of a personal work app. Answer with one JSON object and nothing else.',
        model: config.queue?.pickModel || 'haiku',
        mode: 'plain',
        usageKind: 'plain',
        fake: false,
      });
      const json = /\{[\s\S]*\}/.exec(result.finalText || result.text || '');
      try { answer = json ? JSON.parse(json[0]) : {}; } catch { answer = {}; }
    }
    const fresh = store.getThread(threadId);
    if (!fresh) return null;
    const patch = { signedAt: count, projectGuessed: true };
    const title = String(answer.title || '').replace(/[#*_`\[\]"\n]/g, '').trim().slice(0, 80);
    if (rename && title && fresh.titleAuto !== false && fresh.title === before.title) { patch.title = title; patch.titleAuto = true; }
    if (typed && THREAD_TYPES.includes(String(answer.type || '').toLowerCase())) patch.type = String(answer.type).toLowerCase();
    const named = String(answer.project || '').trim().replace(/^["'`*]+|["'`*.]+$/g, '');
    const match = choices.find((c) => c.name.toLowerCase() === named.toLowerCase());
    if (file && !fresh.projectSet && (fresh.project || '') === before.project) {
      if (match && match.name !== fresh.project) {
        patch.project = match.name;
        patch.projectAuto = true;
        if (!fresh.repo) { const repo = repoOf(match.name); if (repo) patch.repo = repo; }
        log(`thread "${patch.title || fresh.title}" is about ${match.name}`);
      } else if (/^none$/i.test(named) && fresh.project && fresh.projectAuto) {
        patch.project = '';
      }
    }
    return store.updateThread(threadId, patch);
  } finally {
    signing.delete(threadId);
  }
}

// The threads that were there before this, and any that missed it: one at a time, in
// the background. Archived threads are left as they are.
export async function backfillSignatures() {
  const todo = store.listThreads().filter((t) => !t.signedAt && !t.hidden && !NO_GUESS.has(t.kind) && !t.archived && (t.messageCount || 0) >= 2 && t.state !== 'working');
  for (const t of todo) await sign(t.id).catch(() => {});
  return todo.length;
}

// ---------- how much a message is worth ----------
//
// Florian's five tiers, from cheap to extra. He either picks one when sending (quick
// select) or a cheap model reads the message and picks, so he never has to choose. What
// was used is shown in the thread's header, and "Again, higher" runs the same message
// one tier up and keeps that tier for the thread (`keepTier`). Until 13-11-2026 a tier
// could also be fixed per thread (`tier`) or for everything; neither is read any more,
// so threads from then behave like all others.

// A tier by its name: one of the five, or one of his own quick select buttons.
function tierOf(name) { return { name, ...allTiers()[name] }; }

// Auto picks a tier per message, but changing the model in the middle of a conversation
// has a price of its own. Claude keeps what it has read ready for an hour, per model, and
// reading it from there costs a twentieth (Opus) or a fortieth (Fable) of reading it fresh. A turn on the other model
// finds nothing ready and reads the whole conversation again, at full price, and writes it
// down once more. Measured over 13 to 18-11-2026: 18 of 21 such turns did, about an eighth
// of everything threads used; stepping down from Fable to Opus for an easy message cost
// more than the easy message saved. The effort can change freely (3 of 36 did).
// So while a conversation of some size is still ready, Auto does not step down to the
// cheaper model: it takes the current model's lowest tier instead (Fable stays on Extra, Opus
// on Default, Sonnet on Low). Stepping up stays, since
// that is asked for by what the message needs. His own choice (quick select, "Again,
// higher") is never touched.
const READY_MS = 55 * 60_000;
const WORTH_KEEPING = 30_000; // tokens
export function stickyTier(pick, thread, now = Date.now()) {
  const last = thread?.lastTier;
  const tiers = allTiers();
  if (!TIER_NAMES.includes(pick) || !Object.hasOwn(tiers, last) || !thread.sessionId) return pick;
  const lastModel = tiers[last].model;
  if (TIERS[pick].model === lastModel) return pick;
  // Up: a later tier of the five, or (after one of his own buttons) a bigger model.
  const up = TIER_NAMES.includes(last) ? TIER_NAMES.indexOf(pick) > TIER_NAMES.indexOf(last) : MODELS.indexOf(TIERS[pick].model) > MODELS.indexOf(lastModel);
  if (up) return pick;
  if (now - (thread.turnEndedAt || 0) > READY_MS || (thread.contextTokens || 0) < WORTH_KEEPING) return pick;
  return TIER_NAMES.find((n) => TIERS[n].model === lastModel) || pick;
}

// Fable, Florian's rule of 30-11-2026: "if i have a lot of tokens left, or for overnight
// tasks where the usage limit is not used anyway". Overnight is his sleep time (Settings,
// 00:00 to 08:00 by default). A lot left: the week used at most 60 % of what its elapsed
// share would allow (counted from at least one day in), and the five-hour window under
// half. Without a reading of the plan, Fable stays shut.
const WEEK_MS = 7 * 24 * 3600_000;
const minutesOf = (hhmm) => { const m = /^(\d\d):(\d\d)$/.exec(hhmm || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
export function inSleep(sleep, now = Date.now()) {
  if (!sleep?.on) return false;
  const from = minutesOf(sleep.from); const to = minutesOf(sleep.to);
  if (from === null || to === null || from === to) return false;
  const d = new Date(now); const at = d.getHours() * 60 + d.getMinutes();
  return from < to ? at >= from && at < to : at >= from || at < to;
}
export function fableOpen({ plan, sleep, now = Date.now() } = {}) {
  if (inSleep(sleep, now)) return true;
  const wk = plan?.week;
  if (!wk || !Number.isFinite(wk.pct) || !wk.resetsAt) return false;
  const elapsed = Math.min(1, Math.max(1 / 7, 1 - Math.max(0, wk.resetsAt - now) / WEEK_MS));
  return wk.pct <= elapsed * 100 * 0.6 && (plan.fiveHour?.pct ?? 0) < 50;
}
// The router never needs to name Fable: the hardest work ("high") goes onto it while it is
// open, and nothing does while it is shut.
export function withFable(pick, open) {
  if (open && pick === 'high') return 'extra';
  if (!open && pick === 'extra') return 'high';
  return pick;
}

export async function tierFor(threadId, prompt) {
  const thread = store.getThread(threadId);
  // Chosen for this one message when sending (quick select), then forgotten.
  // Read it before clearing it: the stored thread is the same object.
  const once = thread?.nextTier || '';
  if (isTier(once)) {
    store.updateThread(threadId, { nextTier: '' }, { quiet: true });
    return tierOf(once);
  }
  if (isTier(thread?.keepTier)) return tierOf(thread.keepTier);
  const settings = getState();
  const provider = (settings.quickByProvider && thread?.preferredProvider) || thread?.sessionProvider || (thread?.sessionId && 'claude') || thread?.brainProvider || (thread?.stackOf && store.getThread(thread.stackOf)?.sessionProvider) || settings.automaticProvider;
  const messages = store.readMessages(threadId);
  const earlier = messages.slice(-5, -1).map((m) => `${m.role === 'user' ? 'Florian' : 'The assistant'}: ${messageText(m).slice(0, 400)}`).join('\n');
  let answer = '';
  try {
    if (config.fake) {
      const text = String(prompt).toLowerCase();
      answer = /strategy|negotiat|concept|paper/.test(text) ? 'high' : /quick|short|typo|look up/.test(text) ? 'cheap' : 'default';
    } else {
      const result = await runAgent({
        prompt: readPrompt('route.md', {
          tiers: TIER_NAMES.filter((n) => n !== 'extra').map((n) => `- ${n}: ${TIERS[n].about}`).join('\n'),
          title: thread?.title || 'new',
          project: thread?.project || 'none',
          repo: thread?.repo || 'none',
          history: earlier ? `What was said before:\n\n${earlier}` : 'Nothing was said before; this starts the thread.',
          message: String(prompt).slice(0, 4000),
        }),
        cwd: DATA_DIR,
        systemAppend: 'You answer with one word from the list and nothing else.',
        model: config.routeModel || 'haiku',
        mode: 'plain',
        usageKind: 'plain',
        fake: false,
      });
      answer = String(result.finalText || result.text || '').trim().toLowerCase().replace(/[^a-z]/g, '');
    }
  } catch { /* the default carries the turn */ }
  let pick = TIER_NAMES.includes(answer) ? answer : 'default';
  if (!config.fake) {
    let open = false;
    // A first reading takes about 3 s; a turn never waits longer than 5 s for it.
    try { open = fableOpen({ plan: await Promise.race([planNow({ provider }), new Promise((r) => setTimeout(r, 5000, null).unref?.())]), sleep: getState().sleep }); } catch { /* shut */ }
    const moved = withFable(pick, open);
    if (moved !== pick) log(`thread "${thread?.title}": ${moved === 'extra' ? 'onto Fable, the plan has room' : 'Fable is shut, Opus high instead'} (Auto had picked ${pick})`);
    pick = moved;
  }
  const kept = stickyTier(pick, thread);
  if (kept !== pick) log(`thread "${thread?.title}": stays on ${TIERS[kept].model} (${Math.round((thread.contextTokens || 0) / 1000)}k tokens still ready); Auto had picked ${pick}`);
  return tierOf(provider === 'codex' ? `codex-${kept}` : kept);
}

// The same message again, one tier higher, pinned on the thread from now on.
// "Try again", his click on a thread that stopped with an error: the same work once more,
// from where it stopped. Until 25-11-2026 the only way was to type a message for it.
export function tryAgain(threadId) {
  const thread = store.getThread(threadId);
  if (!thread) throw new Error('No such thread');
  if (thread.state === 'working') throw new Error('The assistant is already working on this thread.');
  if (!thread.error) throw new Error('This thread did not stop with an error.');
  const last = [...store.readMessages(threadId)].reverse().find((m) => m.role === 'user' && !m.event && !m.auto);
  const about = thread.turnPrompt || (last ? promptFor(threadId, messageText(last), last.files || []) : '');
  if (!about) throw new Error('There is nothing to try again here.');
  const prompt = `[The app: the last turn ended on an error ("${String(thread.error).split('\n')[0].slice(0, 300)}"). Florian pressed "Try again" at ${dateTimeDMY(Date.now())}; he has not written anything new. Carry on where you stopped and finish the work. Do not start over: look first at what is already there (what you wrote above, the files in the artifacts folder, commits on the thread's branch), and open the repo again if you were working in one. The message the turn was about:]\n\n${about}`;
  store.appendMessage(threadId, { role: 'user', event: true, text: `[Florian pressed "Try again" after the error, ${dateTimeDMY(Date.now())}.]` });
  // His click counts like a message of his: the app's own tries start from nothing again.
  store.updateThread(threadId, { auto: null, state: thread.state === 'done' ? 'ready' : thread.state }, { quiet: true });
  startTurn(threadId, prompt);
  return { thread: store.getThread(threadId) };
}

export function againHigher(threadId) {
  const thread = store.getThread(threadId);
  if (!thread) throw new Error('No such thread');
  if (thread.state === 'working') throw new Error('The assistant is still working on this thread.');
  const messages = store.readMessages(threadId);
  const last = [...messages].reverse().find((m) => m.role === 'user');
  if (!last) throw new Error('There is nothing to run again here.');
  // After one of his own buttons, one higher is the next button in his row.
  const settings = getState();
  const provider = settings.tiers[thread.lastTier]?.provider || 'claude';
  const names = settings.quickByProvider || /^(codex|claude)-/.test(thread.lastTier) ? settings.providerQuickNames[provider] : quickNames();
  const builtins = provider === 'codex' ? TIER_NAMES.map(n => `codex-${n}`) : TIER_NAMES;
  const ladder = names.includes(thread.lastTier) ? names : builtins;
  const at = ladder.indexOf(thread.lastTier);
  const next = ladder[Math.min(ladder.length - 1, (at < 0 ? 2 : at) + 1)];
  store.updateThread(threadId, { keepTier: next, nextTier: '' });
  startTurn(threadId, promptFor(threadId, messageText(last), last.files || []));
  return { thread: store.getThread(threadId), tier: next };
}
