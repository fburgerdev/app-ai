// Opportunity and chase cards.
//
// A card is one finished message in the queue: a LinkedIn note, a first mail, a
// follow-up on something Florian is waiting for. He can edit the text right in the
// card, then accepts or declines; the card is done either way.
//
// Cards are made by a background run using the configured policy and available context.
// It starts by itself when few unseen cards are left while Florian is
// working the queue, or when he asks for it. What he does with each card is kept in
// cards/log.jsonl: nothing is ever proposed twice, the queue learns from it, and the
// next brain update files it.

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, log } from './config.js';
import { automaticJobLimited, runAgent } from './agent.js';
import * as brain from './brain.js';
import * as google from './google.js';
import * as store from './store.js';
import * as runner from './runner.js';
import { createEvent } from './events.js';
import { isNetworkError, isNotCode, report } from './repair.js';
import { isKnownProject } from './projects.js';
import { getState, inFocus, readPad } from './state.js';
import { parseMail, serializeMail } from './mail.js';
import { opportunityProfile } from './opportunity-policy.js';
import { calendarPreparation, calendarProfile, legacyCalendar } from './calendar-policy.js';
import { recordDecision } from './queue.js';
import { readPrompt, renderPrompt, todayLine } from './util.js';

const DIR = path.join(DATA_DIR, 'cards');
const LOG = path.join(DIR, 'log.jsonl');
const RUNS = path.join(DIR, 'runs');
export const CARD_FILE = 'Message.md';

let config;
let running = false;
let calendarOnly = false;
let checkingCalendar = false;
let lastRun = 0;
let lastLook = 0; // when the calendar was last looked at
let lastMade = -1;
let lastOpp = -1; // opportunity cards the last run made; none means the long pause
let lastError = '';

// When the last run and the last look at the calendar were, and which calendar entries
// a run has already looked at. Kept across restarts (this computer's only): the app
// starts again after every update of itself, and each start used to bring a run with it.
const STATE = path.join(DIR, 'state.json');
let seenEntries = []; // `id start` of the calendar entries a run has looked at
function saveRunState() {
  try { fs.writeFileSync(STATE, JSON.stringify({ lastRun, lastLook, lastMade, lastOpp, seenEntries })); } catch { /* never in the way */ }
}

export function initCards(cfg) {
  config = cfg;
  fs.mkdirSync(RUNS, { recursive: true });
  try {
    const s = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    lastRun = Number(s.lastRun) || 0;
    lastLook = Number(s.lastLook) || 0;
    if (Number.isInteger(s.lastMade)) lastMade = s.lastMade;
    if (Number.isInteger(s.lastOpp)) lastOpp = s.lastOpp;
    if (Array.isArray(s.seenEntries)) seenEntries = s.seenEntries.map(String);
  } catch { /* the first start */ }
}

// The calendar, read by the app itself before it spends a run on it: from now until the
// end of the day after tomorrow, as the run would. Half of all runs were only for the
// calendar (every three hours), and most of those found the same entries as the time
// before (measured 13 to 18-11-2026: 21 of 43 runs made nothing, at a full run's price).
const entryKey = (e) => `${e.id} ${e.start}`;
async function upcomingEntries() {
  const to = new Date();
  to.setDate(to.getDate() + 2);
  to.setHours(23, 59, 59, 0);
  return (await google.calendarList({ from: new Date().toISOString(), to: to.toISOString(), max: 100 })).map(entryKey);
}
// The entries no run has looked at yet (new ones, and ones that moved).
export const unseenEntries = (now, seen) => now.filter((k) => !seen.includes(k));

// A preparation made before 12-11-2026 was a plain thread in the inbox, not an event.
// Those do not count as made: the entry gets its event thread like any other.
const oldPrep = (e) => e.type === 'prep' && !/as an event/.test(e.how || '');

export function readCardLog() {
  try {
    return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

const openCards = () => store.listThreads().filter((t) => t.kind === 'card' && t.state === 'ready');
const gmailId = (id) => typeof id === 'string' && /^[0-9a-f]{6,32}$/i.test(id);

export function openMailConversations() {
  const conversations = new Set();
  for (const thread of store.listThreads()) {
    if (thread.state === 'done') continue;
    const gmailThreadId = thread.gmailThreadId || (thread.kind === 'mail-reply'
      ? /^Gmail thread id: ([0-9a-f]+)$/im.exec(store.readMessages(thread.id)[0]?.text || '')?.[1]
      : '');
    if (gmailThreadId) conversations.add(gmailThreadId);
    for (const { name, mail } of store.listArtifacts(thread.id)) {
      if (!name.endsWith('.md') || mail?.sentAt) continue;
      const replyTo = parseMail(store.readArtifactText(thread.id, name) || '')?.replyToThreadId;
      if (replyTo) conversations.add(replyTo);
    }
  }
  return conversations;
}

export function inboxMessageToAnswer(messages) {
  if (messages.some((message) => message.labels.includes('DRAFT'))) return null;
  const latest = messages.at(-1);
  return latest?.labels.includes('INBOX') && !latest.labels.includes('SENT') ? latest : null;
}

export function cardsStatus() {
  const policy = opportunityProfile();
  return {
    running, calendarOnly, lastRun, lastMade, lastError, ready: openCards().length,
    opportunities: Boolean(policy?.opportunities),
    chases: Boolean(policy?.opportunityRules?.chases && readyVault() && brain.vaultWritable()),
  };
}

// The text of a card as it stands, and as Claude first wrote it.
export function cardText(thread, v) {
  const raw = store.readArtifactText(thread.id, CARD_FILE, v) || '';
  const mail = parseMail(raw);
  return mail ? { mail, text: mail.body } : { mail: null, text: raw.trim() };
}

function createCard(card) {
  const thread = store.createThread({
    title: card.title,
    kind: 'card',
    project: isKnownProject(card.project) ? card.project : '',
    card: { type: card.type, channel: card.channel, key: card.key, why: card.why, to: card.to, link: card.link || '' },
  });
  // A follow-up goes into the Gmail conversation it follows up on, not into a new one.
  const candidate = typeof card.replyTo === 'string' ? card.replyTo.trim() : '';
  const replyTo = gmailId(candidate) ? candidate : '';
  const body = card.channel === 'mail'
    ? serializeMail({ to: card.to, from: card.from, subject: card.subject || '', replyToThreadId: replyTo, body: card.text })
    : `${card.text.trim()}\n`;
  fs.writeFileSync(path.join(store.artifactsDir(thread.id), CARD_FILE), body);
  store.scanArtifacts(thread.id, 'claude', { serve: [CARD_FILE] });
  store.updateThread(thread.id, { gist: card.why, queuedAt: Date.now() });
  return thread;
}

// A proposal or a prep is work in a thread, not a message to someone.
const WORK = ['proposal', 'prep'];

function valid(card) {
  if (!card || !['reply', 'opportunity', 'chase', ...WORK].includes(card.type)) return false;
  if (card.type === 'reply') {
    if (card.channel !== 'mail' || !gmailId(card.replyTo) || !gmailId(card.replyMessageId) || !card.to?.trim?.() || !card.subject?.trim?.()) return false;
    card.key = `reply:${card.replyTo}:${card.replyMessageId}`;
  }
  if (WORK.includes(card.type)) card.channel = 'thread';
  return ['mail', 'linkedin', 'message', 'thread'].includes(card.channel) && (card.channel === 'thread') === WORK.includes(card.type)
    && typeof card.title === 'string' && card.title.trim() && typeof card.text === 'string' && card.text.trim()
    && typeof card.key === 'string' && card.key.trim();
}

const readyVault = () => brain.brainStatus().ready ? brain.brainDir() || '' : '';
function availableCalendar() {
  const profile = calendarProfile();
  if (!profile || !(config.fake || google.calendarConnected())) return null;
  if (profile === legacyCalendar && !(brain.vaultWritable() && readyVault())) return null;
  return profile;
}
// Chases do not fill the stock: a few unanswered chases used to stop every run, and with
// them the opportunities (seen 20-11 to 03-12-2026: 26 chases, 10 opportunities).
export const stockCount = (threads) => threads.filter((t) => t.card?.type !== 'chase').length;
const enoughCards = () => stockCount(openCards()) >= (Number(config.cards.keepReady) || 3);

// Chase slots are independent; replies have first claim on the remaining slots.
export function pickCards(cards, count, { maxChases = 5, maxProposals = 2 } = {}) {
  const chases = cards.filter((c) => c.type === 'chase').slice(0, maxChases);
  const repliesAndOutreach = cards.filter((c) => c.type === 'reply').concat(cards.filter((c) => c.type === 'opportunity'));
  const proposals = cards.filter((c) => c.type === 'proposal').slice(0, maxProposals);
  return [...chases, ...repliesAndOutreach.concat(proposals).slice(0, count)];
}

// Starts a run if it is time for one. Called whenever Florian moves through the queue.
// Two things can make it time: fewer cards waiting than there should be, or the calendar
// not having been looked at for a while.
let mayRun = () => true; // false on the computer that is not doing the work right now
export const setMayRun = (fn) => { mayRun = fn; };

export function maybeMakeCards() {
  if (!config.cards.auto || running || checkingCalendar || !mayRun() || automaticJobLimited('thread')) return false;
  const { opportunities, chases } = cardsStatus();
  // After a run that found no opportunity, wait much longer before looking again.
  const seeking = getState().seekOpportunities;
  const pause = (!seeking || lastOpp === 0 ? 6 * 60 : Number(config.cards.pauseMinutes) || 45) * 60_000;
  // While he focuses no new cards are made; the calendar is still looked at (events).
  const wantCards = !inFocus() && (seeking ? opportunities && !enoughCards() : chases) && Date.now() - lastRun >= pause;
  const wantCalendar = availableCalendar() && Date.now() - lastLook >= (Number(config.cards.calendarHours) || 3) * 3600_000;
  if (!wantCards && !wantCalendar) return false;
  if (wantCards || config.fake) { makeCards({ cards: wantCards }).catch(() => {}); return true; }
  // Only the calendar is due: a run is started only when it holds an entry no run has seen.
  checkingCalendar = true;
  upcomingEntries().then((now) => {
    if (unseenEntries(now, seenEntries).length) return makeCards({ cards: false, calendarEntries: now });
    lastLook = Date.now();
    saveRunState();
    return null;
  }, () => makeCards({ cards: false, calendarEntries: null })).catch(() => {}).finally(() => { checkingCalendar = false; });
  return true;
}

// A thread the app starts by itself: the brief becomes the first message, marked as the
// app's, and the Claude in the thread takes it from there.
function startWork(card, text, lead) {
  const thread = store.createThread({ title: card.title, kind: card.type === 'prep' ? 'prep' : 'chat', project: isKnownProject(card.project) ? card.project : '' });
  runner.sendMessage(thread.id, `${lead}\n\n${text.trim()}`, { auto: true });
  return thread;
}

function cardThreadContext(includeRecentMessages) {
  const threads = store.listThreads().filter((t) => t.kind !== 'card' && (t.state !== 'done' || t.kind === 'event'));
  if (includeRecentMessages) threads.sort((a, b) => b.updatedAt - a.updatedAt);
  return threads.slice(0, 60).map((t, i) => {
    const project = t.project ? ` (${t.project})` : '';
    const event = t.event ? `, an event on ${new Date(t.event.start).toString().slice(0, 21)}` : '';
    const user = includeRecentMessages && i < 12 && t.lastUserAt
      ? store.readMessages(t.id).findLast((m) => m.role === 'user' && !m.auto)?.text
      : '';
    const excerpt = user?.replace(/\s+/g, ' ').trim().slice(0, 240);
    return `- ${t.title}${project}${event}${excerpt ? ` — recent user message: ${JSON.stringify(excerpt)}` : ''}`;
  }).join('\n') || '(none)';
}

export async function makeCards({ cards: wantCards = true, calendarEntries } = {}) {
  if (running) return cardsStatus();
  if (automaticJobLimited('thread')) return cardsStatus();
  const policy = wantCards ? opportunityProfile() : null;
  const shared = policy?.opportunities;
  const vaultDir = readyVault();
  const personal = vaultDir && brain.vaultWritable() ? policy?.opportunityRules : null;
  const state = getState();
  const count = shared && state.seekOpportunities ? Math.max(1, Number(config.cards.perRun) || shared.perRun || 3) : 0;
  const maxChases = personal?.chases ? (personal.maxChases ?? 5) : 0;
  const maxProposals = shared?.proposals ? (shared.maxProposals ?? 2) : 0;
  const prepare = availableCalendar();
  const makingCards = Boolean(count || maxChases);
  if (!makingCards && !prepare) return cardsStatus();
  running = true;
  calendarOnly = !makingCards;
  if (makingCards) lastRun = Date.now();
  if (prepare) lastLook = Date.now();
  lastError = '';
  store.events.emit('cards', cardsStatus());
  const id = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.join(RUNS, id);
  fs.mkdirSync(outDir, { recursive: true });
  try {
    const cwd = vaultDir && (personal || !makingCards) ? vaultDir : outDir;
    if (cwd === vaultDir) await brain.refresh();
    if (prepare && !config.fake && calendarEntries === undefined) calendarEntries = await upcomingEntries().catch(() => null);
    const made = [...readCardLog().filter((e) => !oldPrep(e)).map((e) => `- ${e.key} (${e.outcome}${e.reason ? `; he wrote: ${e.reason}` : ''}): ${e.title}`), ...openCards().map((t) => `- ${t.card.key} (waiting for him now): ${t.title}`)];
    const gmail = !config.fake && google.gmailConnected();
    const draftingReplies = Boolean(count && gmail && shared.reply);
    const learned = personal ? (readPad('profile') || '').trim() : '';
    const mailTools = gmail && (draftingReplies || maxChases || (count && personal?.outreach) || prepare);
    let mcpServers;
    if (!config.fake && (mailTools || prepare)) {
      const server = await google.buildGoogleServer();
      const allowed = [...(mailTools ? ['gmail_search', 'gmail_read_thread'] : []), ...(prepare ? ['calendar_list'] : [])];
      mcpServers = { google: { ...server, tools: server.tools.filter((tool) => allowed.includes(tool.name)) } };
    }
    const result = await runAgent({
      prompt: readPrompt('cards.md', {
        today: todayLine(),
        count: String(count),
        context: [
          cwd === vaultDir ? 'The connected vault is read-only for this run.' : 'Use the available thread context and connected read tools.',
          personal?.context && renderPrompt(personal.context, {}),
        ].filter(Boolean).join('\n\n'),
        chases: maxChases ? `Make up to ${maxChases} due chases.\n\n${personal.chases}` : 'Skip chases this run.',
        inbox: draftingReplies
          ? [`Gmail is connected. Conversations already handled in the app: ${[...openMailConversations()].join(', ') || '(none)'}.`, shared.reply, personal?.reply].filter(Boolean).join('\n\n')
          : 'Skip inbox replies this run.',
        outreach: count && personal?.outreach ? personal.outreach : 'Skip outreach this run.',
        proposals: count && maxProposals
          ? [`Make at most ${maxProposals} proposals within the shared limit.`, shared.proposals, personal?.proposals].filter(Boolean).join('\n\n')
          : 'Skip proposals this run.',
        calendar: prepare ? calendarPreparation({ gmailConnected: gmail, vaultConnected: cwd === vaultDir }) : 'The calendar is not available for preparation this run.',
        threads: cardThreadContext(Boolean(count && maxProposals && !personal)),
        outDir,
        made: made.length ? made.slice(-300).join('\n') : '(none yet)',
        profile: learned ? `What the user's earlier choices have shown:\n\n${learned}` : '',
      }),
      cwd,
      systemAppend: 'You are running a background card job in the inbox app. The run instructions are in the user message.',
      model: state.model,
      effort: state.effort,
      mode: 'thread',
      usageKind: 'cards',
      artifactsDir: outDir,
      protectedPaths: config.protectedPaths,
      shell: false,
      title: `Cards ${id}`,
      fake: config.fake,
      mcpServers,
    });
    if (result.error) throw new Error(result.error);
    const known = new Set([...readCardLog().filter((e) => !oldPrep(e)).map((e) => e.key), ...openCards().map((t) => t.card.key), ...store.listThreads().filter((t) => t.event?.key).map((t) => t.event.key)]);
    let preps = 0;
    const messages = [];
    for (const name of fs.readdirSync(outDir).filter((n) => n.endsWith('.json'))) {
      let card;
      try { card = JSON.parse(fs.readFileSync(path.join(outDir, name), 'utf8')); } catch { continue; }
      if (!valid(card) || known.has(card.key)) continue;
      known.add(card.key);
      if (card.type === 'prep') {
        // Something coming up in the calendar: an event thread, outside the inbox, that
        // opens when it is time.
        if (!prepare || availableCalendar() !== prepare || preps >= 4) continue;
        const thread = createEvent(card);
        if (!thread) { log(`cards: an event without a usable start time was left out: ${card.title} (${card.start})`); continue; }
        preps += 1;
        fs.appendFileSync(LOG, JSON.stringify({ ts: Date.now(), key: card.key, type: 'prep', channel: 'thread', title: thread.title, project: thread.project, to: '', outcome: 'started', how: 'by itself, from the calendar, as an event', edited: false, mood: getState().mood.trim(), proposed: card.text }) + '\n');
        continue;
      }
      if (card.type === 'reply' && draftingReplies
        || card.type === 'chase' && maxChases
        || card.type === 'opportunity' && count && personal?.outreach
        || card.type === 'proposal' && count && maxProposals) messages.push(card);
    }
    const replies = new Map();
    let openMail = count && gmail ? openMailConversations() : new Set();
    for (const card of messages.filter((c) => c.type === 'reply')) {
      if (!opportunityProfile()?.opportunities.reply || !google.gmailConnected() || !getState().seekOpportunities || replies.size >= count) break;
      if (replies.has(card.replyTo) || openMail.has(card.replyTo)) continue;
      const latest = await google.gmailReadThread({ threadId: card.replyTo }).then(inboxMessageToAnswer).catch((err) => {
        log(`cards: could not check an inbox reply: ${err.message}`);
        return null;
      });
      openMail = openMailConversations();
      if (latest?.messageId === card.replyMessageId && !openMail.has(card.replyTo)) replies.set(card.replyTo, card);
    }
    const current = makingCards ? opportunityProfile() : null;
    const currentPersonal = readyVault() && brain.vaultWritable() ? current?.opportunityRules : null;
    const limit = current && getState().seekOpportunities ? count : 0;
    for (const id of replies.keys()) if (openMail.has(id) || !limit || !current?.opportunities.reply || !google.gmailConnected()) replies.delete(id);
    const picked = pickCards(messages.filter((c) => {
      if (c.type === 'reply') return replies.get(c.replyTo) === c;
      if (c.type === 'chase') return currentPersonal?.chases && !replies.has(c.replyTo);
      if (c.type === 'opportunity') return currentPersonal?.outreach;
      return current?.opportunities.proposals;
    }), limit, { maxChases, maxProposals });
    for (const card of picked) createCard(card);
    if (makingCards) {
      lastMade = picked.length;
      if (limit) lastOpp = picked.filter((c) => c.type === 'opportunity' || c.type === 'reply').length;
    }
    // What the run has looked at in the calendar is not looked at again.
    if (calendarEntries && prepare && availableCalendar() === prepare) seenEntries = calendarEntries;
    log(`cards: made ${picked.length}${preps ? `, ${preps} event${preps === 1 ? '' : 's'} to prepare` : ''}`);
  } catch (err) {
    // The network being away or the usage limit is nothing to tell him about: the next round runs.
    lastError = isNetworkError(err.message) || isNotCode(err.message) ? '' : err.message;
    report(calendarOnly ? 'checking the calendar' : 'looking for opportunities', err.message);
    if (makingCards) {
      lastMade = -1;
      lastOpp = -1;
    }
    log(`cards: run failed: ${err.message}`);
  } finally {
    running = false;
    calendarOnly = false;
    saveRunState();
    fs.rmSync(outDir, { recursive: true, force: true });
    store.events.emit('cards', cardsStatus());
  }
  return cardsStatus();
}

function openCardChat(thread, mail, text) {
  const chat = store.createThread({ title: thread.title, project: thread.project });
  try {
    const parts = [{ type: 'text', text: thread.card.why || thread.title }];
    if (mail) {
      fs.writeFileSync(path.join(store.artifactsDir(chat.id), CARD_FILE), store.readArtifactText(thread.id, CARD_FILE));
      store.scanArtifacts(chat.id, 'claude', { serve: [CARD_FILE] });
      parts.push({ type: 'artifact', name: CARD_FILE, v: 1 });
    } else {
      parts.push({ type: 'text', text: [thread.card.to ? `To ${thread.card.to}` : '', text, thread.card.link].filter(Boolean).join('\n\n') });
    }
    store.appendMessage(chat.id, { role: 'assistant', parts });
    return store.updateThread(chat.id, { gist: thread.gist, gmailThreadId: mail?.replyToThreadId || '' });
  } catch (err) {
    store.deleteThread(chat.id);
    throw err;
  }
}

// Florian's verdict on a card. `how` says what accepting meant: copied, drafted, sent.
// `reason` is what he wrote about it, if anything: why not, or what the card got wrong.
export function decideCard(thread, outcome, how = '', reason = '') {
  reason = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  const first = cardText(thread, 1).text;
  const { text: final, mail } = cardText(thread);
  const edited = first !== final;
  const entry = {
    ts: Date.now(),
    key: thread.card.key,
    type: thread.card.type,
    channel: thread.card.channel,
    title: thread.title,
    project: thread.project || '',
    to: thread.card.to || '',
    // For looking at the cards later: why it was proposed, the link it came with, when
    // it was made and how long it waited for him.
    why: thread.card.why || '',
    link: thread.card.link || '',
    subject: mail?.subject || '',
    madeAt: thread.createdAt || 0,
    waitedMs: thread.createdAt ? Date.now() - thread.createdAt : 0,
    thread: thread.id,
    outcome,
    how,
    reason,
    edited,
    mood: getState().mood.trim(),
    proposed: first,
    final: outcome !== 'declined' ? final : undefined,
  };
  // For the queue's learning: what kind of change he made, in a few words.
  let change = '';
  if (edited) change = final.length < first.length * 0.85 ? 'shortened it' : final.length > first.length * 1.15 ? 'added to it' : 'reworded it';
  let started = null;
  if (outcome === 'opened-chat') {
    started = openCardChat(thread, mail, final);
    entry.chatThreadId = started.id;
  } else if (outcome === 'accepted' && thread.card.type === 'proposal') {
    started = startWork({ ...thread.card, title: thread.title, project: thread.project }, final,
      `Florian accepted this proposal of yours${edited ? ', after editing it' : ''}${reason ? ` (he added: ${reason})` : ''}. Do the work:`);
    how = 'started as a thread';
    entry.how = how;
  }
  recordDecision(outcome, thread, { ...(change ? { edited: change } : {}), ...(reason ? { reason } : {}) });
  store.updateThread(thread.id, { state: 'done', doneAt: Date.now(), archived: true, card: { ...thread.card, outcome, how, reason, started: started?.id || '' } });
  fs.appendFileSync(LOG, JSON.stringify(entry) + '\n');
  maybeMakeCards();
  return { ...entry, started };
}
