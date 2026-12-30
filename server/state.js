// The app's small pieces of state that are not threads: the mood line, the chosen model
// and effort, the water level of the mailbox. One file, state.json, saved with the rest
// of the app's data.

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { events } from './store.js';
import { replaceFile } from './util.js';
import { librarySettings } from './plugin-libraries.js';
import { funFocusMembers } from './projects.js';

const FILE = path.join(DATA_DIR, 'state.json');

export const MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
export const EFFORTS = ['low', 'medium', 'high'];
const CODEX_EFFORTS = [...EFFORTS, 'xhigh', 'max', 'ultra'];

// What Claude costs for one turn, as five steps. Florian's names, 13-11-2026. The models
// behind them are his split of 30-11-2026: Haiku for brainless tasks (a search that can
// also do things), Sonnet for thinking things through without doing anything, Opus at
// medium or high for complex considerations and for coding, Fable only when much of the
// plan is left or overnight (Auto opens it by itself then: fableOpen in runner.js).
export const TIERS = {
  cheap: { label: 'Cheap', model: 'haiku', effort: 'medium', about: 'brainless: a search or lookup, a short factual answer, a small mechanical job (copy, rename, fill in, move, add an entry)' },
  low: { label: 'Low', model: 'sonnet', effort: 'medium', about: 'thinking something through without doing anything: talking an idea over, weighing options, a question that needs judgement, reflecting back what he said' },
  default: { label: 'Default', model: 'opus', effort: 'medium', about: 'doing real work: a mail or document that matters, a plan, a briefing from several sources, an ordinary change to code' },
  high: { label: 'High', model: 'opus', effort: 'high', about: 'complex: a consideration with many parts, code that has to be right, a tricky negotiation, a long document' },
  extra: { label: 'Extra', model: 'fable', effort: 'high', about: 'the hardest, on Fable: only when much of the plan is left, or overnight' },
};
export const TIER_NAMES = ['cheap', 'low', 'default', 'high', 'extra'];

// His own quick select buttons (Settings → General, Florian 27-11-2026): each a label and
// the model and effort it runs on. While he has none, quick select shows the five tiers.
// Auto keeps choosing from the five, since it needs their descriptions to pick.
const QUICK_ID = /^my-[a-z0-9]{1,10}$/;
const MODEL_NAMES = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus', fable: 'Fable' };
// The same four steps on ChatGPT (providers/codex.js): a button can run on either.
const CHATGPT_NAMES = { haiku: 'ChatGPT Luna', sonnet: 'ChatGPT Terra', opus: 'ChatGPT Sol', fable: 'ChatGPT Astra' };
export const THREAD_PROVIDERS = ['claude', 'codex'];
const modelName = (model, provider) => (provider === 'codex' ? CHATGPT_NAMES : MODEL_NAMES)[model];
let quickSeq = 0;
const newQuickId = () => `my-${(Date.now() + quickSeq++).toString(36).slice(-7)}`;
export function cleanQuick(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const q of list.slice(0, 9)) {
    if (!q || typeof q !== 'object') continue;
    const model = MODELS.includes(q.model) ? q.model : 'opus';
    // Which AI the button runs on (Florian's yes, 01-12-2026: ChatGPT as an option per thread).
    const provider = THREAD_PROVIDERS.includes(q.provider) ? q.provider : 'claude';
    const efforts = provider === 'codex' ? CODEX_EFFORTS : EFFORTS;
    const effort = efforts.includes(q.effort) ? q.effort : 'high';
    const label = String(q.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 24) || `${modelName(model, provider)} ${effort}`;
    let id = typeof q.id === 'string' && QUICK_ID.test(q.id) && !seen.has(q.id) ? q.id : newQuickId();
    while (seen.has(id)) id = newQuickId();
    seen.add(id);
    const codexEffort = provider === 'claude' && CODEX_EFFORTS.includes(q.codexEffort) && !EFFORTS.includes(q.codexEffort) ? q.codexEffort : '';
    out.push({ id, label, model, effort, ...(provider === 'claude' ? {} : { provider }), ...(codexEffort ? { codexEffort } : {}) });
  }
  return out;
}
// Every tier a turn can run on: the five, and his own buttons by their ids.
const quickIdFor = (q, provider) => (q.provider || 'claude') === provider ? q.id : `${provider}-${q.id}`;
export function allTiers(quick = load().quick) {
  const own = Object.fromEntries(quick.map((q) => [q.id, { label: q.label, model: q.model, effort: q.effort, ...(q.provider ? { provider: q.provider } : {}), about: `${modelName(q.model, q.provider)}, ${q.effort} effort`, own: true }]));
  const codex = Object.fromEntries(TIER_NAMES.map(n => {
    const t = TIERS[n];
    const effort = n === 'extra' ? 'xhigh' : t.effort;
    return [`codex-${n}`, { ...t, effort, provider: 'codex', about: `${CHATGPT_NAMES[t.model]}, ${effort} effort` }];
  }));
  for (const q of quick) {
    const provider = q.provider === 'codex' ? 'claude' : 'codex';
    const effort = provider === 'codex' ? q.codexEffort || q.effort : EFFORTS.includes(q.effort) ? q.effort : 'high';
    own[quickIdFor(q, provider)] = { ...own[q.id], provider, effort, about: `${modelName(q.model, provider)}, ${effort} effort` };
  }
  return { ...TIERS, ...codex, ...own };
}
export const isTier = (name) => typeof name === 'string' && Object.hasOwn(allTiers(), name);
// What quick select shows, in his order.
export function quickNames(quick = load().quick) {
  return quick.length ? quick.map((q) => q.id) : [...TIER_NAMES];
}

// Which AI runs the small jobs without tools (the queue, the router, labels, the
// daily report): Claude, or ChatGPT through Codex (providers/). Florian, 30-11-2026.
export const BACKGROUND_PROVIDERS = ['claude', 'codex'];

const DEFAULTS = {
  allowedHosts: [],
  quickByProvider: false,
  providerDefaults: {},
  background: 'claude',
  followChat: true,
  seekOpportunities: true,
  includeGmail: true,
  lastChatProvider: '',
  mood: '',
  model: 'opus',
  effort: 'high',
  tier: 'auto', // auto: a cheap model picks per message | ask: choose on sending (quick select)
  askDefault: 'default', // the tier quick select starts on
  quick: [], // his own quick select buttons: [{ id, label, model, effort }]; none = the five tiers
  mailLevel: 0, // mail up to this moment has been through a brain update
  cardsLevel: 0, // card outcomes up to this moment have been through a brain update
  sleep: { on: true, from: '00:00', to: '08:00' }, // the app shows a go-to-sleep screen in between
  // Off is Catch-up: everything. On, either `deep` (his own threads, until his sleep time)
  // or `project` (one project or area, `members` its names, until he ends it or `until`).
  focus: { on: false, until: 0, scope: 'deep', project: '', members: [] },
  workingHours: { on: false, from: '09:00', to: '17:00', timeZone: '' },
  plugins: {},
  pluginLibraries: [],
  hidden: [], // parts of the page he switched off in Settings → Layout (keys the page defines)
  // How he arranged the page (Settings → Layout and Shortcuts). The page defines the keys;
  // here they are only kept and cleaned.
  order: {}, // a row of buttons -> its buttons' keys in his order ({ topbar: [...], composer: [...], head: [...] })
  keys: {}, // an action -> the key it is on with Alt ({ requeue: 'KeyS' }); only what he changed
  replies: [], // his own reply buttons: [{ label, text }], sent with one click
  look: { accent: '', size: '' }, // the colour of "yours", and the size of the text in a thread
  // Alt held (Florian, 02-12-2026): after `hold` ms the inbox slides in, and stays while Alt
  // is down; Alt let go with no key between opens the front of the queue (`alone`); Alt with
  // a digit opens that place in the queue (`numbers`).
  alt: { hold: 250, alone: true, numbers: true },
};
const PART = /^[a-z][a-z0-9-]{0,39}$/;
const CODE = /^(Key[A-Z]|Digit[0-9]|Comma|Period|Slash|Semicolon|Quote|Minus|Equal|Backquote|BracketLeft|BracketRight|Backslash)$/;
const ACCENTS = ['', 'orange', 'rose', 'lime'];
const SIZES = ['', 'small', 'large', 'larger'];

const keyList = (list) => (Array.isArray(list) ? [...new Set(list.filter((k) => typeof k === 'string' && PART.test(k)))].slice(0, 40) : []);
function cleanOrder(order) {
  const out = {};
  if (!order || typeof order !== 'object' || Array.isArray(order)) return out;
  for (const [group, list] of Object.entries(order).slice(0, 12)) {
    const keys = keyList(list);
    if (PART.test(group) && keys.length) out[group] = keys;
  }
  return out;
}
function cleanKeys(keys) {
  const out = {};
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) return out;
  // One action per key: a key given twice stays with the first action that has it.
  const taken = new Set();
  for (const [action, code] of Object.entries(keys).slice(0, 40)) {
    if (!PART.test(action) || typeof code !== 'string' || !CODE.test(code) || taken.has(code)) continue;
    taken.add(code);
    out[action] = code;
  }
  return out;
}
function cleanReplies(list) {
  if (!Array.isArray(list)) return [];
  return list.map((r) => ({ label: String(r?.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 24), text: String(r?.text ?? '').trim().slice(0, 600) }))
    .map((r) => ({ label: r.label || r.text.slice(0, 24), text: r.text || r.label }))
    .filter((r) => r.text)
    .slice(0, 8);
}
const cleanLook = (look, base = DEFAULTS.look) => ({
  accent: ACCENTS.includes(look?.accent) ? look.accent : base.accent,
  size: SIZES.includes(look?.size) ? look.size : base.size,
});
const ALT_HOLDS = [0, 150, 250, 400, 600];
const cleanAlt = (alt, base = DEFAULTS.alt) => ({
  hold: ALT_HOLDS.includes(alt?.hold) ? alt.hold : base.hold,
  alone: typeof alt?.alone === 'boolean' ? alt.alone : base.alone,
  numbers: typeof alt?.numbers === 'boolean' ? alt.numbers : base.numbers,
});
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const workClocks = new Map();
function workClock(timeZone) {
  if (!workClocks.has(timeZone)) {
    const clock = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || undefined, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    if (workClocks.size >= 8) workClocks.clear();
    workClocks.set(timeZone, clock);
  }
  return workClocks.get(timeZone);
}

function cleanWorkingHours(patch, base = DEFAULTS.workingHours) {
  const from = typeof patch?.from === 'string' && HHMM.test(patch.from) ? patch.from : base.from;
  const to = typeof patch?.to === 'string' && HHMM.test(patch.to) ? patch.to : base.to;
  let timeZone = base.timeZone;
  if (typeof patch?.timeZone === 'string' && patch.timeZone.length <= 100) {
    try { timeZone = workClock(patch.timeZone).resolvedOptions().timeZone; } catch { /* use the saved zone */ }
  }
  if (from === to) return { ...base };
  return { on: typeof patch?.on === 'boolean' ? patch.on : base.on, from, to, timeZone };
}

export function scheduledFocus(hours, members, now) {
  if (!hours.on || !members) return null;
  const time = workClock(hours.timeZone).format(now);
  const working = hours.from < hours.to
    ? hours.from <= time && time < hours.to
    : hours.from <= time || time < hours.to;
  return { on: true, scope: 'working-hours', period: working ? 'work' : 'fun', members };
}

export function cleanAllowedHost(value) {
  if (typeof value !== 'string') return '';
  const input = value.trim();
  const match = /^(https?:\/\/)?(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::(\d{1,5}))?\/?$/i.exec(input);
  if (!match) return '';
  try {
    const url = new URL(match[1] ? input : 'https://' + input);
    if (!url.hostname.startsWith('[') && (url.hostname.length > 253 ||
      !url.hostname.replace(/\.$/, '').split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))) return '';
    return !match[1] && match[2] ? url.hostname + ':' + Number(match[2]) : url.host;
  } catch { return ''; }
}

const cleanAllowedHosts = (values) => [...new Set(values.map(cleanAllowedHost).filter(Boolean))];

export function savedAllowedHosts() { return load().allowedHosts; }
export function savedPlugins() { return load().plugins; }

let state = null;

function load() {
  if (state) return state;
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    // first start
  }
  state = { ...DEFAULTS, ...stored };
  state.allowedHosts = Array.isArray(state.allowedHosts) ? cleanAllowedHosts(state.allowedHosts) : [];
  if (!MODELS.includes(state.model)) state.model = DEFAULTS.model;
  if (!EFFORTS.includes(state.effort)) state.effort = DEFAULTS.effort;
  // Until 13-11-2026 a fixed tier could be set here too. Such a state reads as Auto now.
  if (state.tier !== 'ask') state.tier = 'auto';
  state.quick = cleanQuick(state.quick);
  // Older ChatGPT Astra+ buttons applied this adjustment at run time.
  if (!Object.hasOwn(stored, 'quickByProvider')) {
    for (const q of state.quick) {
      if (q.provider === 'codex' && q.model === 'fable') q.effort = q.effort === 'low' ? 'medium' : 'xhigh';
    }
  }
  if (!Object.hasOwn(allTiers(state.quick), state.askDefault)) state.askDefault = DEFAULTS.askDefault;
  state.sleep = { ...DEFAULTS.sleep, ...(state.sleep || {}) };
  state.focus = { ...DEFAULTS.focus, ...(state.focus || {}) };
  state.workingHours = cleanWorkingHours(state.workingHours);
  if (!state.plugins || typeof state.plugins !== 'object' || Array.isArray(state.plugins)) state.plugins = {};
  state.pluginLibraries = librarySettings(state.pluginLibraries);
  if (state.pomodoro && !Object.hasOwn(state.plugins, 'wellbeing')) {
    state.plugins = { ...state.plugins, wellbeing: { data: state.pomodoro } };
  }
  delete state.pomodoro;
  state.hidden = Array.isArray(state.hidden) ? state.hidden.filter((k) => PART.test(k)) : [];
  state.order = cleanOrder(state.order);
  state.keys = cleanKeys(state.keys);
  state.replies = cleanReplies(state.replies);
  state.look = cleanLook(state.look);
  state.alt = cleanAlt(state.alt);
  return state;
}

// When focus ends by itself: his next sleep time, or the next midnight when the sleep
// screen is off. So a day never starts in focus because it was forgotten the day before.
export function focusEnd(now = Date.now(), sleep = load().sleep) {
  const [h, m] = (sleep?.on && /^\d\d:\d\d$/.test(sleep.from || '') ? sleep.from : '00:00').split(':').map(Number);
  const at = new Date(now);
  at.setHours(h, m, 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

// Keep the underlying focus intact while the installed timer owns focus.
let pomodoroAvailable = false;
export function setPomodoroAvailable(available) {
  if (pomodoroAvailable === available) return;
  pomodoroAvailable = available;
  events.emit('state', getState());
}

function focusWithoutPomodoro(now) {
  const { focus, workingHours } = load();
  if (workingHours.on) {
    const scheduled = scheduledFocus(workingHours, funFocusMembers(), now);
    if (scheduled) return scheduled;
  }
  return focus.on && focus.until && focus.until <= now ? { ...DEFAULTS.focus } : focus;
}

function effectiveFocus(now) {
  const wellbeing = load().plugins.wellbeing;
  const timer = wellbeing?.data;
  const underlying = focusWithoutPomodoro(now);
  if (pomodoroAvailable && wellbeing?.enabled &&
      timer?.phase === 'work' && timer.until > now && timer.cause?.name &&
      (underlying.scope === 'working-hours' || timer.focusMode === 'pomodoro')) {
    return { controlledBy: 'pomodoro', on: true, until: timer.until, scope: 'project',
      project: timer.cause.name, members: timer.cause.members };
  }
  return underlying;
}

export function inFocus(now = Date.now()) {
  return Boolean(effectiveFocus(now).on);
}

// The file changed on disk (the other computer's state came in).
export function reloadState() { state = null; }

export function getState() {
  const s = { ...load() };
  s.automaticProvider = (s.followChat && s.lastChatProvider) || s.background;
  const now = Date.now();
  s.focus = effectiveFocus(now);
  if (s.focus.controlledBy === 'pomodoro') s.focus.fallback = focusWithoutPomodoro(s.focus.until);
  // Derived, never saved: every tier with his own buttons, and what quick select shows.
  s.tiers = allTiers(s.quick);
  s.quickNames = quickNames(s.quick);
  s.providerEfforts = { claude: EFFORTS, codex: CODEX_EFFORTS };
  s.providerQuickNames = Object.fromEntries(THREAD_PROVIDERS.map(provider => {
    const defaults = TIER_NAMES.map(n => provider === 'codex' ? `codex-${n}` : n);
    return [provider, s.quick.length ? s.quick.map(q => quickIdFor(q, provider)) : defaults];
  }));
  return s;
}

// The focus in force right now, or null in Catch-up.
export function focusNow(now = Date.now()) {
  const focus = effectiveFocus(now);
  return focus.on ? focus : null;
}

// Refresh connected inboxes and the queue when the schedule changes or a Pomodoro expires.
export function watchTimedFocus() {
  const keyOf = (focus) => focus?.scope === 'working-hours' || focus?.controlledBy === 'pomodoro' ? JSON.stringify(focus) : '';
  let sent = keyOf(focusNow());
  events.on('state', ({ focus }) => { sent = keyOf(focus); });
  setInterval(() => {
    if (sent !== keyOf(focusNow())) events.emit('state', getState());
  }, 5_000).unref();
}

// What he chose in the switch: true (deep work, as before), false (Catch-up), or
// { scope: 'project', project, members, until } with `until` 0 for "until I end it".
export function focusFrom(patch, sleep, now = Date.now()) {
  if (patch === false || patch?.on === false) return { ...DEFAULTS.focus };
  if (patch === true || patch?.scope === 'deep') return { ...DEFAULTS.focus, on: true, until: focusEnd(now, sleep) };
  if (patch?.scope === 'project' && typeof patch.project === 'string' && patch.project.trim()) {
    const project = patch.project.trim().slice(0, 120);
    const others = Array.isArray(patch.members) ? patch.members.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim().slice(0, 120)) : [];
    const members = [...new Set([project, ...others])].slice(0, 60);
    const until = Number.isFinite(patch.until) && patch.until > now ? patch.until : 0;
    return { on: true, until, scope: 'project', project, members };
  }
  return null;
}

export function setState(patch) {
  const next = { ...load() };
  if (Array.isArray(patch.allowedHosts)) next.allowedHosts = cleanAllowedHosts(patch.allowedHosts);
  if (typeof patch.mood === 'string') next.mood = patch.mood.slice(0, 300);
  if (MODELS.includes(patch.model)) next.model = patch.model;
  if (EFFORTS.includes(patch.effort)) next.effort = patch.effort;
  if (patch.tier === 'auto' || patch.tier === 'ask') next.tier = patch.tier;
  if (BACKGROUND_PROVIDERS.includes(patch.background)) next.background = patch.background;
  if (typeof patch.followChat === 'boolean') next.followChat = patch.followChat;
  if (typeof patch.seekOpportunities === 'boolean') next.seekOpportunities = patch.seekOpportunities;
  if (typeof patch.includeGmail === 'boolean') next.includeGmail = patch.includeGmail;
  if (THREAD_PROVIDERS.includes(patch.lastChatProvider)) next.lastChatProvider = patch.lastChatProvider;
  if (Array.isArray(patch.quick)) next.quick = cleanQuick(patch.quick);
  if (typeof patch.quickByProvider === 'boolean') next.quickByProvider = patch.quickByProvider;
  if (typeof patch.askDefault === 'string' && Object.hasOwn(allTiers(next.quick), patch.askDefault)) {
    if (next.quickByProvider) {
      const provider = allTiers(next.quick)[patch.askDefault].provider || 'claude';
      next.providerDefaults = { ...next.providerDefaults, [provider]: patch.askDefault };
    } else next.askDefault = patch.askDefault;
  }
  if (Number.isFinite(patch.mailLevel)) next.mailLevel = patch.mailLevel;
  if (Number.isFinite(patch.cardsLevel)) next.cardsLevel = patch.cardsLevel;
  // A brain update held by the usage limit: { until, type, only } (extract.js), or null.
  // `gate` when it waits for the lock instead (gate.js): 'update' or 'handover'.
  if ('brainHeld' in patch) next.brainHeld = Number.isFinite(patch.brainHeld?.until) ? { until: patch.brainHeld.until, type: String(patch.brainHeld.type || ''), only: patch.brainHeld.only === 'mail' ? 'mail' : '', ...(['update', 'handover'].includes(patch.brainHeld.gate) ? { gate: patch.brainHeld.gate } : {}) } : null;
  if (next.brainHeld && patch.brainHeld?.threadId) next.brainHeld.threadId = patch.brainHeld.threadId;
  if (next.brainHeld && THREAD_PROVIDERS.includes(patch.brainHeld?.provider)) next.brainHeld.provider = patch.brainHeld.provider;
  if (next.brainHeld && typeof patch.brainHeld?.includeGmail === 'boolean') next.brainHeld.includeGmail = patch.brainHeld.includeGmail;
  if (Array.isArray(patch.hidden)) next.hidden = [...new Set(patch.hidden.filter((k) => typeof k === 'string' && PART.test(k)))].slice(0, 100);
  if (patch.order && typeof patch.order === 'object') next.order = cleanOrder(patch.order);
  if (patch.keys && typeof patch.keys === 'object') next.keys = cleanKeys(patch.keys);
  if (Array.isArray(patch.replies)) next.replies = cleanReplies(patch.replies);
  if (patch.look && typeof patch.look === 'object') next.look = cleanLook(patch.look, next.look);
  if (patch.alt && typeof patch.alt === 'object') next.alt = cleanAlt(patch.alt, next.alt);
  if (patch.plugins) next.plugins = patch.plugins;
  if (patch.supervisorLegacy === false) next.supervisorLegacy = false;
  if (patch.pluginLibraries) next.pluginLibraries = librarySettings(patch.pluginLibraries);
  if (patch.focus != null) { const f = focusFrom(patch.focus, next.sleep); if (f) next.focus = f; }
  if (patch.workingHours && typeof patch.workingHours === 'object') {
    next.workingHours = cleanWorkingHours(patch.workingHours, next.workingHours);
  }
  if (patch.sleep && typeof patch.sleep === 'object') {
    const sl = { ...DEFAULTS.sleep, ...next.sleep };
    if (typeof patch.sleep.on === 'boolean') sl.on = patch.sleep.on;
    if (HHMM.test(patch.sleep.from || '')) sl.from = patch.sleep.from;
    if (HHMM.test(patch.sleep.to || '')) sl.to = patch.sleep.to;
    next.sleep = sl;
  }
  state = next;
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  replaceFile(tmp, FILE);
  events.emit('state', getState());
  return getState();
}

// ---------- pads: plain text files you write in ----------
//
//   scratchpad   yours alone. Claude never reads it, in any run.
//   notes        notes for Claude. The next brain update files them and empties the pad.
//   profile      what the queue has learned about your choices. You can correct it.

const PADS = { scratchpad: 'scratchpad.md', notes: 'notes-for-claude.md', profile: path.join('queue', 'profile.md') };

export function padFile(name) {
  return PADS[name] ? path.join(DATA_DIR, PADS[name]) : null;
}

export function readPad(name) {
  const file = padFile(name);
  if (!file) return null;
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export function writePad(name, text) {
  const file = padFile(name);
  if (!file) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, String(text));
  replaceFile(tmp, file);
  return true;
}
