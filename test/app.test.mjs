// The second iteration, end to end against the stand-in Claude: the water level, notes
// for Claude, mail buttons, cards, the queue with mood line and requeue, pads, projects,
// walk mode, and the app's state saved to its own repo.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { filingPluginEnv, cleanup, freePort, until } from './helpers.mjs';
import WebSocket from 'ws';
import { parseMail, serializeMail } from '../server/mail.js';
import { parseIndex } from '../server/projects.js';
import { notesSection, parseReport } from '../server/extract.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('a mail file round-trips through its header', () => {
  const mail = parseMail('---\ntype: mail\nto: Jörg <j@example.org>\nsubject: Nächste Schritte\nreply-to-thread: T1\n---\n\nHallo,\n\nviele Grüße\n');
  assert.deepEqual(mail, { to: 'Jörg <j@example.org>', cc: '', bcc: '', subject: 'Nächste Schritte', from: '', replyToThreadId: 'T1', attach: [], body: 'Hallo,\n\nviele Grüße' });
  assert.deepEqual(parseMail(serializeMail(mail)), mail);
  // Files that go along: one line each, so a name may hold a comma.
  const withFiles = parseMail('---\ntype: mail\nto: j@example.org\nsubject: Konzept\nattach: Konzept, Stand November.pdf\nattach: Files/2026-11-17 Skizze.pdf\nattach: Konzept, Stand November.pdf\n---\nAnbei.\n');
  assert.deepEqual(withFiles.attach, ['Konzept, Stand November.pdf', 'Files/2026-11-17 Skizze.pdf']);
  assert.deepEqual(parseMail(serializeMail(withFiles)), withFiles);
  assert.equal(parseMail('# Just a note\n'), null);
  assert.equal(parseMail('---\ntitle: something else\n---\nbody'), null);
});

test('the project index is read the way the vault writes it', () => {
  const groups = parseIndex('# Projects Index\n\nIntro with [[Next Actions]].\n\n## [[Big Area]]\n\n- [[Motion One]] — motions in three parliaments\n- [[Owned Elsewhere]] **[delegated]** — someone else runs it\n\n## [[Empty Area]]\n\n—\n\n## No area\n\n- [[Loose Project]] — on its own\n');
  assert.deepEqual(groups.map((g) => [g.name, g.isArea, g.projects.map((p) => p.name)]), [
    ['Big Area', true, ['Motion One', 'Owned Elsewhere']],
    ['Empty Area', true, []],
    ['No area', false, ['Loose Project']],
  ]);
  assert.equal(groups[0].projects[0].about, 'motions in three parliaments');
  assert.equal(groups[0].projects[1].delegated, true);
});

test('the brain update report yields questions and mail to answer', () => {
  const r = parseReport('STATUS: questions\nCOMMIT: thinking: board date, room\n\n## Written\n- Core/Projects/X.md — the date\n\n## Questions\n**X**\n1. Add the call?\n\n## Mail to answer\n- 18c2f | Terminvorschlag | wants a date\n- 99aa | Re: Angebot\n');
  assert.equal(r.subject, 'thinking: board date, room');
  assert.match(r.questions, /Add the call/);
  assert.deepEqual(r.mail, [{ threadId: '18c2f', subject: 'Terminvorschlag', why: 'wants a date' }, { threadId: '99aa', subject: 'Re: Angebot', why: '' }]);
});

// ---------- against the running app ----------

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-two-'));
const remote = path.join(dir, 'vault.git');
const dataRemote = path.join(dir, 'app-data.git');
const seed = path.join(dir, 'seed');
const data = path.join(dir, 'data');
const port = await freePort();
const base = `http://localhost:${port}`;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
git(dir, 'init', '--bare', '-b', 'main', remote);
git(dir, 'init', '--bare', '-b', 'main', dataRemote);
git(dir, 'clone', remote, seed);
for (const d of ['Core/Projects', 'Core/Areas', 'Claude']) fs.mkdirSync(path.join(seed, d), { recursive: true });
fs.writeFileSync(path.join(seed, 'CLAUDE.md'), '# vault\n');
fs.writeFileSync(path.join(seed, 'Scratchpad.md'), 'the old scratchpad\n');
fs.writeFileSync(path.join(seed, 'Claude', 'Instructions.md'), '# Instructions\n');
fs.writeFileSync(path.join(seed, 'Core', 'Areas', 'Campaign.md'), '# Campaign\n\nThe area note.\n');
fs.writeFileSync(path.join(seed, 'Core', 'Projects', 'Motion.md'), '# Motion\n\nThe project note.\n');
fs.writeFileSync(path.join(seed, 'Core', 'Projects', 'Grant.md'), '# Grant\n\nStatus: paused\nDeadline: —\n\nWaiting for the office.\n');
fs.writeFileSync(path.join(seed, 'Core', 'Projects', 'Projects Index.md'), '# Projects Index\n\n## [[Campaign]]\n\n- [[Motion]] — a motion\n\n## No area\n\n- [[Grant]] — a grant\n');
git(seed, 'checkout', '-B', 'main');
git(seed, 'add', '-A');
git(seed, 'commit', '-m', 'seed');
git(seed, 'push', 'origin', 'main');
fs.mkdirSync(data, { recursive: true });
fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ port, brainRepo: remote, dataRepo: dataRemote, cards: { auto: false }, settleMs: 40, queue: { learnEvery: 4 }, google: { clientSecret: 'never-commit-me' } }));
const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
  env: { ...process.env, ...filingPluginEnv(data), APP_AI_FAKE: '1', APP_AI_FAKE_SPEED: '0.05', APP_AI_DATA: data },
  stdio: 'ignore',
});
test.after(() => cleanup(dir, [server]));

const call = async (method, url, body) => {
  const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const state = async () => (await call('GET', '/api/state')).data;
const thread = async (id) => (await call('GET', `/api/threads/${id}`)).data;
const ready = (id) => until(async () => { const t = await thread(id); return t.thread.state === 'ready' ? t : null; }, `thread ${id} ready`);
const lastRun = (n) => until(async () => { const r = (await call('GET', '/api/brain/runs')).data.runs; return r.length === n && r[0].finishedAt ? r[0] : null; }, `brain update ${n}`);
const artifactText = async (id, name, v) => (await fetch(`${base}/api/threads/${id}/artifact?name=${encodeURIComponent(name)}${v ? `&v=${v}` : ''}`)).text();

let mailThread;
let planThread;

test('the app starts on Auto, with the five tiers', async () => {
  const s = await until(async () => { const x = await state(); return x?.brain.brain.ready ? x : null; }, 'brain ready');
  assert.equal(s.settings.tier, 'auto');
  assert.deepEqual(s.settings.tierNames, ['cheap', 'low', 'default', 'high', 'extra']);
  assert.deepEqual(s.settings.tiers.cheap, { label: 'Cheap', model: 'haiku', effort: 'medium', about: s.settings.tiers.cheap.about });
  assert.deepEqual(s.settings.tiers.extra, { label: 'Extra', model: 'fable', effort: 'high', about: s.settings.tiers.extra.about });
  // One switch: Auto or quick select. A single tier is not a setting any more.
  assert.equal((await call('PUT', '/api/settings', { tier: 'ask' })).data.tier, 'ask');
  assert.equal((await call('PUT', '/api/settings', { tier: 'high' })).data.tier, 'ask', 'a tier is ignored');
  assert.equal((await call('PUT', '/api/settings', { tier: 'enormous' })).data.tier, 'ask', 'unknown values are ignored');
  // What quick select starts on.
  assert.equal(s.settings.askDefault, 'default');
  assert.equal((await call('PUT', '/api/settings', { askDefault: 'low' })).data.askDefault, 'low');
  assert.equal((await call('PUT', '/api/settings', { askDefault: 'enormous' })).data.askDefault, 'low', 'unknown values are ignored');
  assert.equal((await state()).settings.askDefault, 'low', 'saved');
  await call('PUT', '/api/settings', { tier: 'auto', askDefault: 'default' });
});

test('his own quick select buttons: each on its model and effort, the five back when he removes them', async () => {
  assert.deepEqual((await state()).settings.quickNames, ['cheap', 'low', 'default', 'high', 'extra'], 'the five while he has none');
  const out = (await call('PUT', '/api/settings', { quick: [
    { id: 'my-sonnet', label: '  Quick  Sonnet ', model: 'sonnet', effort: 'low' },
    { id: 'my-deep', label: 'Deep', model: 'fable', effort: 'high' },
    { id: 'my-deep', label: 'Twice', model: 'opus', effort: 'medium' },
    { label: '', model: 'gpt', effort: 'enormous' },
  ] })).data;
  assert.deepEqual(out.quick.slice(0, 2), [
    { id: 'my-sonnet', label: 'Quick Sonnet', model: 'sonnet', effort: 'low' },
    { id: 'my-deep', label: 'Deep', model: 'fable', effort: 'high' },
  ]);
  assert.notEqual(out.quick[2].id, 'my-deep', 'an id given twice gets a new one');
  assert.deepEqual([out.quick[3].model, out.quick[3].effort, out.quick[3].label], ['opus', 'high', 'Opus high'], 'odd values fall back');
  assert.deepEqual(out.quickNames.slice(0, 2), ['my-sonnet', 'my-deep']);
  assert.equal(out.tiers['my-sonnet'].model, 'sonnet');
  assert.equal(out.tiers.cheap.label, 'Cheap', 'the five stay for Auto');
  assert.equal((await call('PUT', '/api/settings', { askDefault: 'my-deep' })).data.askDefault, 'my-deep', 'one of his can be the default');
  const back = (await call('PUT', '/api/settings', { quick: [], askDefault: 'default' })).data;
  assert.deepEqual(back.quickNames, ['cheap', 'low', 'default', 'high', 'extra'], 'the five again');
  assert.equal(back.tiers['my-sonnet'], undefined);
});

test('quick select follows the chat AI and validates its effort', async () => {
  const { data: s } = await call('PUT', '/api/settings', { quickByProvider: true, quick: [
    { id: 'my-chat', provider: 'codex', effort: 'max' },
    { id: 'my-claude', effort: 'max', codexEffort: 'ultra' },
  ] });
  assert.equal((await state()).settings.quickByProvider, true);
  assert.deepEqual(s.providerQuickNames, { claude: ['claude-my-chat', 'my-claude'], codex: ['my-chat', 'codex-my-claude'] });
  assert.equal(s.tiers['claude-my-chat'].effort, 'high');
  assert.equal(s.tiers['codex-my-claude'].provider, 'codex');
  assert.equal(s.tiers['codex-my-claude'].effort, 'ultra');
  assert.equal(s.tiers['codex-my-claude'].model, s.tiers['my-claude'].model);
  assert.equal(s.tiers['my-chat'].effort, 'max');
  assert.equal(s.tiers['my-claude'].effort, 'high');
  await call('PUT', '/api/settings', { askDefault: 'my-chat' });
  const { data: saved } = await call('PUT', '/api/settings', { askDefault: 'my-claude' });
  assert.deepEqual(saved.providerDefaults, { codex: 'my-chat', claude: 'my-claude' });
  assert.equal(saved.askDefault, 'default');
  const { thread: created } = (await call('POST', '/api/threads', { text: 'Provider switch', done: true, provider: 'claude' })).data;
  assert.equal(created.preferredProvider, 'claude');
  await call('POST', `/api/threads/${created.id}/tier`, { tier: 'my-claude' });
  const switchUrl = `/api/threads/${created.id}/provider`;
  assert.equal((await call('POST', switchUrl, { provider: 'unknown' })).status, 400);
  const switched = (await call('POST', switchUrl, { provider: 'codex' })).data.thread;
  assert.equal(switched.keepTier, 'codex-my-claude');
  assert.equal((await thread(created.id)).thread.preferredProvider, 'codex');
  await call('DELETE', `/api/threads/${created.id}`);
  const { data: defaults } = await call('PUT', '/api/settings', { quick: [], quickByProvider: false });
  assert.equal(defaults.providerQuickNames.codex.length, 5);
  for (const n of defaults.providerQuickNames.codex) assert.equal(defaults.tiers[n].provider, 'codex');
  assert.deepEqual(defaults.quickNames, defaults.providerQuickNames.claude);
});

test('parts of the page switched off in Layout are kept, cleaned of anything odd', async () => {
  assert.deepEqual((await state()).settings.hidden, [], 'nothing hidden at first');
  const out = (await call('PUT', '/api/settings', { hidden: ['talk', 'tree-people', 'talk', 'Not A Key', 7, 'x'.repeat(60)] })).data;
  assert.deepEqual(out.hidden, ['talk', 'tree-people'], 'duplicates, odd strings and non-strings dropped');
  assert.deepEqual((await state()).settings.hidden, ['talk', 'tree-people'], 'saved');
  assert.deepEqual((await call('PUT', '/api/settings', { mood: '' })).data.hidden, ['talk', 'tree-people'], 'another setting leaves it alone');
  assert.deepEqual((await call('PUT', '/api/settings', { hidden: [] })).data.hidden, [], 'everything shown again');
});

test('how he arranged the page is kept: button order, keys, his own reply buttons, the look', async () => {
  const s = (await state()).settings;
  assert.deepEqual([s.order, s.keys, s.replies, s.look], [{}, {}, [], { accent: '', size: '' }], 'nothing arranged at first');
  const out = (await call('PUT', '/api/settings', {
    order: { composer: ['send', 'done-btn', 'send', 'Not A Key'], 'Bad Group': ['x'], head: [] },
    keys: { requeue: 'KeyR', done: 'KeyR', inbox: 'F5', 'Bad Action': 'KeyQ' },
    replies: [{ label: 'Build', text: 'Build it.' }, { text: 'Shorter, please.' }, { label: 'empty' , text: '' }, { label: '', text: '' }, 7],
    look: { accent: 'rose', size: 'huge' },
  })).data;
  assert.deepEqual(out.order, { composer: ['send', 'done-btn'] }, 'duplicates, odd keys, odd and empty groups dropped');
  assert.deepEqual(out.keys, { requeue: 'KeyR' }, 'one action per key, real keys only');
  assert.deepEqual(out.replies, [{ label: 'Build', text: 'Build it.' }, { label: 'Shorter, please.', text: 'Shorter, please.' }, { label: 'empty', text: 'empty' }]);
  assert.deepEqual(out.look, { accent: 'rose', size: '' }, 'an unknown size is ignored');
  assert.deepEqual((await call('PUT', '/api/settings', { look: { size: 'large' } })).data.look, { accent: 'rose', size: 'large' }, 'one part of the look leaves the other');
  const kept = (await call('PUT', '/api/settings', { mood: '' })).data;
  assert.deepEqual([kept.order, kept.keys, kept.replies.length], [{ composer: ['send', 'done-btn'] }, { requeue: 'KeyR' }, 3], 'another setting leaves them alone');
  const back = (await call('PUT', '/api/settings', { order: {}, keys: {}, replies: [], look: { accent: '', size: '' } })).data;
  assert.deepEqual([back.order, back.keys, back.replies, back.look], [{}, {}, [], { accent: '', size: '' }], 'all back to the app\'s own');
});

test('holding Alt: how soon the inbox shows, Alt alone and Alt with a digit are kept', async () => {
  assert.deepEqual((await state()).settings.alt, { hold: 250, alone: true, numbers: true }, 'the app\'s own at first');
  const out = (await call('PUT', '/api/settings', { alt: { hold: 400, alone: false, numbers: 'no' } })).data;
  assert.deepEqual(out.alt, { hold: 400, alone: false, numbers: true }, 'a switch that is not one is ignored');
  assert.deepEqual((await call('PUT', '/api/settings', { alt: { hold: 333 } })).data.alt, { hold: 400, alone: false, numbers: true }, 'an odd delay is ignored, the rest stays');
  assert.deepEqual((await call('PUT', '/api/settings', { alt: { hold: 250, alone: true } })).data.alt, { hold: 250, alone: true, numbers: true });
});

test('search finds a thread by what was said in it, with the place', async () => {
  const id = (await call('POST', '/api/threads', { text: 'Where is the zebrafinch protocol from the spring meeting?' })).data.thread.id;
  await until(async () => (await call('GET', `/api/threads/${id}`)).data.thread.state === 'ready', 'answered');
  const { hits } = (await call('GET', '/api/search?q=ZEBRAFINCH%20protocol')).data;
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, id);
  assert.match(hits[0].snippet, /zebrafinch protocol/);
  assert.equal(hits[0].who, 'you');
  assert.deepEqual((await call('GET', '/api/search?q=zebrafinch%20nowhere-said')).data.hits, [], 'every word has to be there');
  assert.deepEqual((await call('GET', '/api/search?q=')).data.hits, []);
  await call('POST', `/api/threads/${id}/state`, { state: 'done' });
});

test('a thread started from a project carries it; the tree shows it', async () => {
  planThread = (await call('POST', '/api/threads', { text: 'Where does the motion stand?', project: 'Motion' })).data.thread.id;
  mailThread = (await call('POST', '/api/threads', { text: 'Please draft a mail to the office' })).data.thread.id;
  assert.equal((await ready(planThread)).thread.project, 'Motion');
  await ready(mailThread);
  const tree = (await call('GET', '/api/projects')).data;
  const area = tree.groups.find((g) => g.name === 'Campaign');
  assert.equal(area.projects[0].name, 'Motion');
  assert.equal(area.projects[0].open, 1);
  assert.ok(area.projects[0].touched > 0);
  assert.equal(tree.groups.find((g) => g.name === 'No area').projects[0].open, 0);
  assert.equal((await call('POST', `/api/threads/${mailThread}/project`, { project: 'Not In The Vault' })).status, 400);
  assert.equal((await call('POST', `/api/threads/${mailThread}/project`, { project: 'Campaign' })).data.thread.project, 'Campaign');
});

test('the mood line reorders the queue; requeue puts a thread behind the others', async () => {
  const first = await until(async () => { const s = await state(); return s.queue.order.length === 2 && !s.queue.ranking ? s : null; }, 'queue ordered');
  const [top, second] = first.queue.order;
  const byWait = first.threads.filter((t) => t.state === 'ready').sort((a, b) => a.queuedAt - b.queuedAt).map((t) => t.id);
  assert.deepEqual(first.queue.order, byWait, 'without a mood line: longest waiting first');
  // A mood line that names the second one brings it to the front.
  const word = second === mailThread ? 'mail' : 'motion';
  await call('PUT', '/api/settings', { mood: `feeling like ${word} today` });
  const moody = await until(async () => { const s = await state(); return s.queue.order[0] === second && !s.queue.ranking ? s : null; }, 'mood applied');
  assert.match(moody.queue.why, /mood/);
  await call('POST', `/api/threads/${second}/skip`, {});
  assert.deepEqual((await state()).queue.order, [top, second], 'requeued: behind the other, whatever the mood says');

  // Dragged by hand: it stays where it was put, whatever the mood line or the model says.
  const moved = await call('POST', '/api/queue/move', { id: second, index: 0 });
  assert.deepEqual(moved.data.order, [second, top]);
  await call('PUT', '/api/settings', { mood: `feeling like ${word === 'mail' ? 'motion' : 'mail'} today` });
  await sleep(1800);
  const held = await until(async () => { const s = await state(); return !s.queue.ranking ? s : null; }, 'ranked again');
  assert.deepEqual(held.queue.order, [second, top], 'the model orders around what was dragged');
  const lines = fs.readFileSync(path.join(data, 'queue', 'decisions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.find((l) => l.action === 'moved').to, 1, 'the drag is a choice the queue learns from');
  assert.equal((await call('POST', '/api/queue/move', { id: 'nope', index: 0 })).status, 409);
  // Putting it off lets go of the place.
  await call('POST', `/api/threads/${second}/skip`, {});
  assert.deepEqual((await state()).queue.order, [top, second]);
  await call('PUT', '/api/settings', { mood: '' });
});

test('editing a mail makes a version of yours; the buttons put it in Gmail and send it once', async () => {
  const t = await thread(mailThread);
  const name = t.artifacts[0].name;
  const mail = parseMail(await artifactText(mailThread, name));
  assert.equal(mail.to, 'office@example.org');
  mail.body = mail.body.replace('vielen Dank', 'danke');
  const saved = (await call('POST', `/api/threads/${mailThread}/artifact/save`, { name, content: serializeMail(mail) })).data.artifact;
  assert.equal(saved.versions.length, 2);
  assert.equal(saved.versions[1].by, 'you');
  assert.equal(saved.versions[0].by, 'claude');

  assert.equal((await call('POST', `/api/threads/${mailThread}/mail/draft`, { name })).status, 200);
  let info = (await thread(mailThread)).artifacts[0].mail;
  assert.equal(info.draftVersion, 2);
  assert.ok(info.draftId);

  assert.equal((await call('POST', `/api/threads/${mailThread}/mail/send`, { name })).status, 200);
  const after = await thread(mailThread);
  info = after.artifacts[0].mail;
  assert.equal(info.sentVersion, 2);
  const note = after.messages.at(-1);
  assert.equal(note.event, true);
  assert.match(note.text, /^\[Florian sent the mail ".*" \(version 2\) from the app on .*To: office@example\.org\. Subject: /);
  assert.equal((await call('POST', `/api/threads/${mailThread}/mail/send`, { name })).status, 409, 'a mail is sent once');
  assert.equal((await call('POST', `/api/threads/${mailThread}/artifact/save`, { name, content: 'x' })).status, 409, 'a sent mail cannot be changed');
  assert.equal((await call('POST', `/api/threads/${planThread}/mail/send`, { name: 'nothing.md' })).status, 404);
});

test('a mail takes files along: only ones that are there, and the thread notes them', async () => {
  const id = (await call('POST', '/api/threads', { text: 'Please draft a mail to the office with the plan attached' })).data.thread.id;
  const t = await ready(id);
  const name = t.artifacts[0].name;
  const mail = parseMail(await artifactText(id, name));
  // A file that is not in the thread stops the mail before anything goes out.
  mail.attach = ['Not there.pdf'];
  await call('POST', `/api/threads/${id}/artifact/save`, { name, content: serializeMail(mail) });
  const refused = await call('POST', `/api/threads/${id}/mail/send`, { name });
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /"Not there\.pdf" is not among this thread's files/);
  assert.equal((await thread(id)).artifacts[0].mail?.sentAt, undefined);
  // A file of the thread and a document from the vault's Files folder go along.
  fs.mkdirSync(path.join(data, 'brain', 'Files'), { recursive: true });
  fs.writeFileSync(path.join(data, 'brain', 'Files', '2026-11-17 Plan.pdf'), '%PDF-1.4 stand-in\n');
  mail.attach = [name, 'Files/2026-11-17 Plan.pdf'];
  await call('POST', `/api/threads/${id}/artifact/save`, { name, content: serializeMail(mail) });
  assert.equal((await call('POST', `/api/threads/${id}/mail/send`, { name })).status, 200);
  const note = (await thread(id)).messages.find((m) => m.event && /Florian sent the mail/.test(m.text));
  assert.ok(note.text.endsWith(`Attached: ${name}, 2026-11-17 Plan.pdf.]`), note.text);
  // Nothing outside the Files folder can be reached through such a line.
  const other = (await call('POST', '/api/threads', { text: 'Please draft a mail to the office once more' })).data.thread.id;
  const o = await ready(other);
  const sneaky = parseMail(await artifactText(other, o.artifacts[0].name));
  sneaky.attach = ['Files/../CLAUDE.md'];
  await call('POST', `/api/threads/${other}/artifact/save`, { name: o.artifacts[0].name, content: serializeMail(sneaky) });
  assert.equal((await call('POST', `/api/threads/${other}/mail/draft`, { name: o.artifacts[0].name })).status, 400);
});

test('pads save; the scratchpad never reaches a run', async () => {
  await call('PUT', '/api/pads/scratchpad', { text: 'private thoughts' });
  await call('PUT', '/api/pads/notes', { text: 'the room for the meetup is booked\nMAIL-TEST please\n' });
  assert.equal((await call('GET', '/api/pads/scratchpad')).data.text, 'private thoughts');
  assert.equal((await call('GET', '/api/pads/nonsense')).status, 404);
  assert.equal((await state()).brain.notes, true);
});

test('update brain raises the water level to the press, files the notes and empties them', async () => {
  const before = await thread(mailThread);
  assert.equal(before.thread.extractedCount, 0);
  const started = (await call('POST', '/api/brain/extract', {})).data;
  assert.equal(started.started, true);
  // While it runs, its thread is working: the check for turns that are gone (every 40 ms
  // here) must not call it "closed while Claude was working on this".
  const seen = [];
  const watch = setInterval(async () => { const th = (await thread(started.threadId).catch(() => null))?.thread; if (th) seen.push(`${th.state}|${th.error}`); }, 25);
  // A message sent during the update stays below the line.
  await call('POST', `/api/threads/${planThread}/messages`, { text: 'one more thing, after the press' });
  const run = await lastRun(1);
  clearInterval(watch);
  assert.equal(run.status, 'updated');
  assert.equal(run.notes, true);
  assert.ok(seen.length > 0, 'the update\'s thread was looked at while it ran');
  assert.deepEqual(seen.filter((s) => /closed while the assistant was working/.test(s)), [], 'a running brain update is not a turn that is gone');

  const mailNow = await thread(mailThread);
  assert.equal(mailNow.thread.extractedCount, before.messages.length, 'the level is where the thread stood at the press');
  assert.ok(mailNow.thread.extractedAt > 0);
  await until(async () => ((await thread(planThread)).messages.length >= 4 ? true : null), 'reply to the later message');
  const planNow = await ready(planThread);
  assert.equal(planNow.thread.extractedCount, 2, 'what came after the press waits for the next update');
  assert.equal((await state()).brain.waiting, 1);

  assert.equal((await call('GET', '/api/pads/notes')).data.text, '', 'filed notes are gone from the pad');
  const dirT = path.join(data, 'extractions', run.id, 'transcripts');
  const files = fs.readdirSync(dirT);
  assert.ok(files.includes('Notes for Claude.md'));
  const everything = files.filter((f) => f.endsWith('.md')).map((f) => fs.readFileSync(path.join(dirT, f), 'utf8')).join('\n');
  assert.doesNotMatch(everything, /private thoughts/, 'the scratchpad is never handed to Claude');
  assert.match(everything, /edited by Florian/);
  assert.match(everything, /SENT by Florian/);
  assert.match(everything, /Project or area: Motion/);
  assert.doesNotMatch(everything, /after the press/);

  // The stand-in reported one mail to answer: it becomes a thread with a draft in it.
  assert.equal(run.replyThreads.length, 1);
  const reply = await ready(run.replyThreads[0]);
  assert.equal(reply.thread.kind, 'mail-reply');
  assert.equal(reply.messages[0].auto, true);
  assert.equal(reply.thread.lastUserAt, 0, 'the app\'s own opening message is not something Florian said');
  assert.equal(reply.artifacts.length, 1);
  // Sending the reply finishes the thread: it leaves the inbox.
  const sent = await call('POST', `/api/threads/${reply.thread.id}/mail/send`, { name: reply.artifacts[0].name });
  assert.equal(sent.status, 200);
  assert.equal(sent.data.closed, true);
  assert.equal((await thread(reply.thread.id)).thread.state, 'done', 'a sent reply closes its thread');
});

test('a sent reply closes the thread it was written in; other mails leave it open', async () => {
  const { closesOnSend } = await import('../server/mail.js');
  const open = (kind) => ({ id: 'x', kind, state: 'ready' });
  assert.ok(closesOnSend(open('mail-reply'), { replyToThreadId: '' }));
  assert.ok(closesOnSend(open(undefined), { replyToThreadId: 'T1' }), 'a reply from any thread');
  assert.equal(closesOnSend(open(undefined), { replyToThreadId: '' }), null, 'a new mail leaves the thread open');
  assert.equal(closesOnSend(open('card'), { replyToThreadId: 'T1' }), null, 'cards close themselves');
  assert.equal(closesOnSend({ id: 'x', kind: 'mail-reply', state: 'working' }, {}), null, 'not while Claude works in it');
});

test('cards: made in the background, edited in place, accepted or declined, never made twice', async () => {
  await call('POST', '/api/cards/make', {});
  const s = await until(async () => { const x = await state(); return x.threads.filter((t) => t.kind === 'card' && t.state === 'ready').length === 3 ? x : null; }, 'three cards');
  const opp = s.threads.find((t) => t.card?.type === 'opportunity');
  const chase = s.threads.find((t) => t.card?.type === 'chase');
  assert.equal(opp.card.channel, 'linkedin');
  // The plan thread, and the reply thread with its note that the mail went out.
  assert.equal(s.brain.waiting, 2, 'cards do not count as threads to file');

  assert.equal((await call('POST', `/api/threads/${opp.id}/messages`, { text: 'hi' })).status, 409, 'a card takes no reply');
  const text = await artifactText(opp.id, 'Message.md');
  const cut = text.replace('Dieser zweite Absatz ist vielleicht zu viel.\n\n', '');
  await call('POST', `/api/threads/${opp.id}/artifact/save`, { name: 'Message.md', content: cut });
  const accepted = (await call('POST', `/api/threads/${opp.id}/card`, { outcome: 'accepted', reason: '  we already met at the summit,\n so I shortened it ' })).data.thread;
  assert.equal(accepted.card.reason, 'we already met at the summit, so I shortened it');
  assert.equal(accepted.state, 'done');
  assert.equal(accepted.card.outcome, 'accepted');
  assert.equal((await call('POST', `/api/threads/${opp.id}/card`, { outcome: 'declined' })).status, 409);

  // The chase card is a mail: sending it accepts it.
  const chaseMail = parseMail(await artifactText(chase.id, 'Message.md'));
  assert.equal(chaseMail.to, 'office@example.org');
  assert.equal(chaseMail.replyToThreadId, '18c2f0a1b2c3d4e5', 'a chase goes into the conversation it follows up on');
  // Two requests at once (a double click): only one gets through to Gmail.
  const both = await Promise.all([1, 2].map(() => call('POST', `/api/threads/${chase.id}/mail/send`, { name: 'Message.md' })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], 'a mail goes out once, however often it is asked for');
  assert.equal((await thread(chase.id)).thread.card.how, 'sent');
  assert.equal((await call('POST', `/api/threads/${chase.id}/mail/send`, { name: 'Message.md' })).status, 409);

  // A proposal is work Claude offers to do: accepting it starts the thread, with his edits.
  const proposal = s.threads.find((t) => t.card?.type === 'proposal');
  assert.equal(proposal.card.channel, 'thread');
  assert.equal(proposal.project, 'Motion');
  const brief = await artifactText(proposal.id, 'Message.md');
  await call('POST', `/api/threads/${proposal.id}/artifact/save`, { name: 'Message.md', content: `${brief.trim()} Keep it to one page.\n` });
  const took = (await call('POST', `/api/threads/${proposal.id}/card`, { outcome: 'accepted' })).data;
  assert.equal(took.thread.card.how, 'started as a thread');
  assert.equal(took.started.project, 'Motion');
  assert.equal(took.started.title, proposal.title);
  const work = await ready(took.started.id);
  assert.equal(work.messages[0].auto, true, 'the brief is the app\'s message, not something Florian said');
  assert.match(work.messages[0].text, /^Florian accepted this proposal of yours, after editing it\. Do the work:\n\n\*\*Work out a timeline.*Keep it to one page\.$/s);

  // Something in the calendar: no card to decide and nothing in the inbox, but a thread
  // in Events that waits, unseen, until it is time to prepare.
  const events = (await state()).threads.filter((t) => t.kind === 'event');
  assert.equal(events.length, 2);
  const fair = events.find((t) => t.title === 'Example fair');
  assert.equal(fair.project, 'Campaign');
  assert.equal(fair.event.important, true);
  assert.equal(fair.event.where, 'Messe Köln');
  assert.equal(fair.event.showAt, fair.event.start - 24 * 3600_000, 'important: a day before');
  assert.ok(fair.hidden && !fair.event.started, 'not open yet');
  assert.equal(fair.messageCount, 0);
  const small = events.find((t) => t.title === 'Call with the example office');
  assert.equal(small.event.important, false);
  assert.ok(small.event.showAt > fair.event.showAt, 'smaller: on the day');
  assert.ok(!(await state()).queue.order.some((id) => events.some((e) => e.id === id)), 'never in the inbox');

  const log = fs.readFileSync(path.join(data, 'cards', 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type !== 'prep' && l.type !== 'proposal');
  assert.equal(log.length, 2);
  assert.equal(log[0].edited, true);
  assert.match(log[0].proposed, /zweite Absatz/);
  assert.doesNotMatch(log[0].final, /zweite Absatz/);
  assert.equal(log[0].reason, 'we already met at the summit, so I shortened it', 'what he wrote about a card is kept with its outcome');
  assert.equal((await state()).brain.cards, 3, 'the outcomes wait for the next brain update; the preparation is a thread, not a card');
  // A second run makes none of them again: the calendar entry is not prepared twice.
  const threadsBefore = (await state()).threads.length;
  await call('POST', '/api/cards/make', {});
  await until(async () => ((await state()).cards.running ? null : true), 'second run done');
  assert.equal((await state()).threads.filter((t) => t.kind === 'event').length, 2);
  assert.ok((await state()).threads.length >= threadsBefore);
});

test('opening a card as chat keeps the edited reply and records the handoff', async () => {
  const { threads } = await state();
  const card = threads.find((t) => t.kind === 'card' && t.state === 'ready' && t.card.type === 'chase');
  assert.ok(card);
  const draft = parseMail(await artifactText(card.id, 'Message.md'));
  draft.body = 'This is my edit to the draft.';
  await call('POST', `/api/threads/${card.id}/artifact/save`, { name: 'Message.md', content: serializeMail(draft) });
  const url = `/api/threads/${card.id}/card`;
  const opened = await call('POST', url, { outcome: 'opened-chat' });
  assert.equal(opened.status, 200);
  const { thread: old, started } = opened.data;
  assert.equal(old.card.outcome, 'opened-chat');
  assert.equal(old.state, 'done');
  assert.equal(old.archived, true);
  assert.equal(started.state, 'ready');
  const chat = await thread(started.id);
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].role, 'assistant');
  assert.ok(chat.messages[0].parts.some((part) => part.type === 'artifact' && part.name === 'Message.md'));
  assert.deepEqual(parseMail(await artifactText(started.id, 'Message.md')), draft);
  assert.equal(chat.artifacts[0].mail?.sentAt, undefined);
  assert.equal((await call('POST', url, { outcome: 'opened-chat' })).data.started.id, started.id);
  assert.equal((await call('POST', `/api/threads/${card.id}/mail/send`, { name: 'Message.md' })).status, 409);
  const entries = fs.readFileSync(path.join(data, 'cards', 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const [entry] = entries.filter((l) => l.thread === card.id);
  assert.equal(entry.outcome, 'opened-chat');
  assert.equal(entry.chatThreadId, started.id);
  assert.equal(entry.final, draft.body);
  const sent = await call('POST', `/api/threads/${started.id}/mail/send`, { name: 'Message.md' });
  assert.equal(sent.status, 200);
  assert.equal(sent.data.closed, true);
  assert.match((await thread(started.id)).messages.at(-1).text, /Florian sent the mail/);
});

test('the opportunity switch also applies to manual runs and leaves due chases available', async () => {
  const { settings, threads } = await state();
  assert.equal(settings.seekOpportunities, true);
  const old = new Set(threads.map((t) => t.id));
  assert.equal((await call('PUT', '/api/settings', { seekOpportunities: false })).data.seekOpportunities, false);
  await call('POST', '/api/cards/make', {});
  const after = await until(async () => { const s = await state(); return s.cards.running ? null : s; }, 'run with opportunities off');
  assert.equal(after.settings.seekOpportunities, false);
  assert.deepEqual(after.threads.filter((t) => t.kind === 'card' && !old.has(t.id)).map((t) => t.card.type), ['chase']);
  await call('PUT', '/api/settings', { seekOpportunities: true });
});

test('the outline knows paused projects and when each was dealt with; threads start on all of a kind at once', async () => {
  const tree = (await call('GET', '/api/projects')).data;
  const all = tree.groups.flatMap((g) => g.projects);
  assert.equal(all.find((p) => p.name === 'Motion').paused, false);
  assert.equal(all.find((p) => p.name === 'Grant').status, 'paused');
  assert.equal(all.find((p) => p.name === 'Grant').paused, true);
  assert.ok(all.find((p) => p.name === 'Motion').touched > 0, 'from his latest message in its threads, or the note in the vault');
  assert.ok(all.find((p) => p.name === 'Grant').touched > 0);

  const paused = (await call('POST', '/api/projects/start', { which: 'paused' })).data;
  assert.deepEqual(paused, { started: 1, skipped: 0 });
  const t = (await state()).threads.find((x) => x.kind === 'checkin-paused');
  assert.equal(t.project, 'Grant');
  assert.equal(t.title, 'Still waiting? Grant');
  assert.match((await ready(t.id)).messages[0].text, /every paused project\. This one is for "Grant"/);
  assert.deepEqual((await call('POST', '/api/projects/start', { which: 'paused' })).data, { started: 0, skipped: 1 }, 'not twice while one is open');
  const active = (await call('POST', '/api/projects/start', { which: 'active' })).data;
  assert.equal(active.started + active.skipped, 1, 'Motion, unless it already has an open thread');
  const area = (await call('POST', '/api/projects/start', { which: 'areas', name: 'Campaign' })).data;
  assert.equal(area.started, 1);
  assert.equal((await state()).threads.find((x) => x.kind === 'checkin-areas').title, 'New project in Campaign?');
  assert.equal((await call('POST', '/api/projects/start', { which: 'nonsense' })).status, 400);
});

test('update brain archives closed threads that are entirely in the brain, with or without a run', async () => {
  // A thread closed with nothing of Florian's to file: archived by the press, no run needed.
  const quiet = (await call('POST', '/api/threads', { text: 'A quick question' })).data.thread;
  await ready(quiet.id);
  await until(async () => ((await state()).brain.running ? null : true), 'no update running');
  await call('POST', '/api/brain/extract', {});
  await until(async () => ((await state()).brain.running ? null : true), 'update done');
  await call('POST', `/api/threads/${quiet.id}/state`, { state: 'done' });
  assert.equal((await thread(quiet.id)).thread.archived, false, 'closing alone does not archive');
  const out = (await call('POST', '/api/brain/extract', {})).data;
  assert.equal(out.started, false);
  assert.equal(out.cleared, 1);
  assert.match(out.reason, /Archived 1 closed thread/);
  assert.equal((await thread(quiet.id)).thread.archived, true);
  // Reopening brings it back.
  await call('POST', `/api/threads/${quiet.id}/state`, { state: 'ready' });
  assert.equal((await thread(quiet.id)).thread.archived, false);
});

test('send and done keeps the message and closes the thread without an answer; files can be attached; Claude spins off on request', async () => {
  // Attach a file to a new thread.
  const up = await call('POST', '/api/uploads', { name: '../../notes on the meeting.txt', data: Buffer.from('The board meets on the 14th.').toString('base64') });
  assert.equal(up.status, 200);
  assert.equal(up.data.name, 'notes on the meeting.txt', 'a path in the name is dropped');
  assert.equal((await call('POST', '/api/uploads', { name: 'empty.txt', data: '' })).status, 400);
  const made = (await call('POST', '/api/threads', { text: 'Summarise the attached notes', files: [up.data.id, 'no-such-upload'] })).data.thread;
  const first = await ready(made.id);
  assert.deepEqual(first.messages[0].files, [{ name: 'notes on the meeting.txt', size: 28 }]);
  assert.ok(fs.existsSync(path.join(data, 'threads', made.id, 'uploads', 'notes on the meeting.txt')));
  assert.ok(!fs.existsSync(path.join(data, 'uploads-pending', up.data.id)), 'the upload moved into the thread');
  const got = await fetch(`${base}/api/threads/${made.id}/upload?name=${encodeURIComponent('notes on the meeting.txt')}`);
  assert.equal(await got.text(), 'The board meets on the 14th.');
  assert.equal((await fetch(`${base}/api/threads/${made.id}/upload?name=..%2Fthread.json`)).status, 404);

  // A message with only a file, and a second file of the same name.
  const again = await call('POST', '/api/uploads', { name: 'notes on the meeting.txt', data: Buffer.from('v2').toString('base64') });
  await call('POST', `/api/threads/${made.id}/messages`, { text: '', files: [again.data.id] });
  const second = await ready(made.id);
  assert.equal(second.messages.at(-2).files[0].name, 'notes on the meeting (2).txt');

  // Send and done: kept for the record and closed, with no turn and so no usage.
  const sent = await call('POST', `/api/threads/${made.id}/messages`, { text: 'Thanks, file that and we are finished here', done: true });
  assert.equal(sent.data.thread.state, 'done');
  await sleep(300);
  const closed = await thread(made.id);
  assert.equal(closed.thread.state, 'done');
  assert.equal(closed.messages.at(-1).role, 'user', 'Claude did not answer');
  assert.equal(closed.messages.at(-1).unanswered, true);
  assert.equal(closed.thread.unsent.length, 1);
  // Reopened with a reply, Claude gets both.
  const answers = closed.messages.filter((m) => m.role === 'assistant').length;
  await call('POST', `/api/threads/${made.id}/messages`, { text: 'One more thing after all' });
  const reopened = await until(async () => { const t = await thread(made.id); return t.thread.state === 'ready' && t.messages.at(-1).role === 'assistant' ? t : null; }, 'answered');
  assert.equal(reopened.messages.filter((m) => m.role === 'assistant').length, answers + 1, 'one answer, for both messages');
  assert.deepEqual(reopened.thread.unsent, []);
  // A new thread with send and done: no turn either.
  const noted = (await call('POST', '/api/threads', { text: 'Just for the record: the Mensa board meets on Thursday', done: true })).data.thread;
  assert.equal(noted.state, 'done');

  // Asked in the message, Claude spins off a thread of its own and carries on here.
  const before = (await state()).threads.length;
  await call('POST', `/api/threads/${planThread}/messages`, { text: 'Go with option two. Also spin off a new task only about the mail draft.' });
  const spun = await until(async () => (await state()).threads.find((t) => t.spunFrom === planThread && /mail draft/.test(t.title)) || null, 'spun off');
  assert.equal((await state()).threads.length, before + 1);
  const spunDone = await ready(spun.id);
  assert.equal(spunDone.messages.at(-2).auto, true);
  assert.match(spunDone.messages.at(-2).text, /^Florian asked in the thread ".*" for this to be spun off.*\n\nWork only on the mail draft\.$/s);
  assert.equal(spunDone.messages.at(-3).text, 'Go with option two. Also spin off a new task only about the mail draft.', 'it starts from the conversation as it stood');
  assert.equal(spunDone.thread.lastUserAt, 0, 'nothing in the spin-off is Florian\'s own yet');
  const original = await ready(planThread);
  assert.equal(original.messages.at(-1).role, 'assistant', 'the original thread got its answer too');
  assert.ok(!(await state()).threads.some((t) => t.spunFrom === spun.id), 'and the spin-off does not spin off again');
});

test('answers picked with buttons are a message of his, with or without text', async () => {
  const id = (await call('POST', '/api/threads', { text: 'Ask me about the fix' })).data.thread.id;
  await ready(id);
  assert.equal((await call('POST', `/api/threads/${id}/messages`, { text: '', answers: [{ line: '', answer: 'Yes' }] })).status, 400);
  const answers = [{ line: 'Should I build the fix now?', short: 'build the fix', answer: 'Yes, build', mid: 'm1' }, { line: 'Where does YouTube go?', answer: '3', group: 'Goals' }];
  const sent = await call('POST', `/api/threads/${id}/messages`, { text: '', answers });
  assert.equal(sent.status, 200);
  assert.equal(sent.data.message.text, '[Florian answered with the buttons:\n- Should I build the fix now? → Yes, build\n- Goals: Where does YouTube go? → 3\n]');
  assert.equal(sent.data.message.answers.length, 2);
  let t = await ready(id);
  assert.match(t.thread.turnPrompt, /build the fix now\? → Yes, build/);
  await call('POST', `/api/threads/${id}/messages`, { text: 'and tell me when', answers: answers.slice(0, 1) });
  t = await ready(id);
  assert.match(t.thread.turnPrompt, /→ Yes, build\n\]\n\nand tell me when$/);
  const mine = t.messages.filter((m) => m.answers).at(-1);
  assert.equal(mine.typed, 'and tell me when');
  // With Done: kept, no answer from Claude.
  const before = (await thread(id)).messages.length;
  await call('POST', `/api/threads/${id}/messages`, { text: '', answers: answers.slice(0, 1), done: true });
  t = await thread(id);
  assert.equal(t.thread.state, 'done');
  assert.equal(t.messages.length, before + 1);
});

test('Yes and No on a proposed line go into the thread and with the next message; notes are kept with the thread', async () => {
  const id = (await call('POST', '/api/threads', { text: 'Propose the lines for the motion' })).data.thread.id;
  await ready(id);
  const before = (await thread(id)).messages.length;
  assert.equal((await call('POST', `/api/threads/${id}/confirm`, { line: 'Waiting For: the office, chase 03-12', answer: 'maybe' })).status, 400);
  const yes = await call('POST', `/api/threads/${id}/confirm`, { line: 'Waiting For: the office, chase 03-12', group: 'Motion', answer: 'yes' });
  assert.equal(yes.status, 200);
  assert.deepEqual(yes.data.message.confirm, { line: 'Waiting For: the office, chase 03-12', group: 'Motion', answer: 'yes' });
  assert.match(yes.data.message.text, /^\[Florian confirmed with the Yes button, .*under "Motion": Waiting For: the office, chase 03-12\]$/);
  // He changes his mind: the newer answer replaces the older one for the next turn.
  await call('POST', `/api/threads/${id}/confirm`, { line: 'Waiting For: the office, chase 03-12', group: 'Motion', answer: 'no' });
  let t = await thread(id);
  assert.equal(t.thread.state, 'ready', 'a click starts no turn');
  assert.equal(t.messages.length, before + 2);
  assert.equal(t.thread.unsent.length, 1);
  assert.match(t.thread.unsent[0], /declined with the No button/);
  await call('POST', `/api/threads/${id}/messages`, { text: 'Go on' });
  t = await ready(id);
  assert.match(t.thread.turnPrompt, /declined with the No button[\s\S]*Go on$/);
  assert.deepEqual(t.thread.unsent, []);
  // Taken back before it was sent: nothing is left to tell Claude, and the record says so.
  await call('POST', `/api/threads/${id}/confirm`, { line: 'Call the office', mid: 'reply1', answer: 'yes' });
  const back = await call('POST', `/api/threads/${id}/confirm`, { line: 'Call the office', mid: 'reply1', answer: '' });
  assert.deepEqual(back.data.message.confirm, { line: 'Call the office', group: '', answer: '', mid: 'reply1' });
  assert.deepEqual((await thread(id)).thread.unsent, []);
  // Yes and No alone can be sent, without a word.
  const alone = [{ line: 'Call the office', answer: 'yes', short: 'Call', confirm: true }];
  assert.equal((await call('POST', `/api/threads/${id}/messages`, { text: '', answers: alone })).status, 400, 'nothing waits');
  await call('POST', `/api/threads/${id}/confirm`, { line: 'Call the office', answer: 'yes' });
  await call('POST', `/api/threads/${id}/messages`, { text: '', answers: alone });
  t = await ready(id);
  assert.match(t.thread.turnPrompt, /confirmed with the Yes button[\s\S]*Call the office\][\s\S]*sent the Yes and No answers/);
  // Notes: saved with the thread, unchanged text is no new save.
  const n1 = (await call('PUT', `/api/threads/${id}/notes`, { text: 'holiday from 07-12\nscope: Uni first' })).data.notes;
  assert.equal(n1.text, 'holiday from 07-12\nscope: Uni first');
  const n2 = (await call('PUT', `/api/threads/${id}/notes`, { text: 'holiday from 07-12\nscope: Uni first' })).data.notes;
  assert.equal(n2.ts, n1.ts);
  assert.equal((await thread(id)).thread.notes.text, n1.text);
  assert.deepEqual(notesSection({ notes: n1, extractedAt: 0 }).slice(0, 1).map((l) => /new since the last brain update/.test(l)), [true]);
  assert.match(notesSection({ notes: n1, extractedAt: n1.ts + 1 })[0], /context only/);
  assert.deepEqual(notesSection({ notes: { text: '  ', ts: 1 } }), []);
});

test('a spin-off starts as a copy; the original goes to the back untouched; a thread can be deleted', async () => {
  const source = await thread(planThread);
  const out = await call('POST', `/api/threads/${planThread}/spinoff`, { text: 'Separately: draft the invitation for the kick-off' });
  assert.equal(out.status, 200);
  const spin = out.data.thread;
  assert.notEqual(spin.id, planThread);
  assert.equal(spin.spunFrom, planThread);
  assert.equal(spin.project, source.thread.project);
  assert.equal(spin.title, 'Separately: draft the invitation for the kick-off');
  const after = await thread(planThread);
  assert.equal(after.messages.length, source.messages.length, 'nothing was sent to the original');
  assert.ok(after.thread.requeuedAt > 0, 'the original goes to the back of the queue');
  const done = await ready(spin.id);
  assert.equal(done.messages.length, source.messages.length + 2, 'the copy, his message, and Claude\'s reply');
  assert.equal(done.messages[0].text, source.messages[0].text);
  assert.equal(done.thread.extractedCount, source.messages.length, 'the copied part is not filed a second time');
  assert.ok(done.thread.lastUserAt > done.thread.extractedCount, 'what he said in the spin-off is');
  assert.ok(done.artifacts.length >= source.artifacts.length, 'the files come along');
  assert.equal((await call('POST', '/api/brain/extract', { only: 'mail' })).data.reason, 'Gmail is not connected. Connect it in the settings.');

  assert.equal((await call('DELETE', `/api/threads/${spin.id}`, {})).data.deleted, true);
  assert.equal((await call('GET', `/api/threads/${spin.id}`)).status, 404);
  assert.ok(!(await state()).threads.some((t) => t.id === spin.id));
  assert.ok(!fs.existsSync(path.join(data, 'threads', spin.id)), 'its conversation and files are gone from disk');
});

test('the queue records choices and rewrites its profile from them', async () => {
  const lines = fs.readFileSync(path.join(data, 'queue', 'decisions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const actions = lines.map((l) => l.action);
  for (const a of ['requeued', 'replied', 'accepted']) assert.ok(actions.includes(a), `${a} is recorded`);
  const requeued = lines.find((l) => l.action === 'requeued');
  assert.match(requeued.mood, /^feeling like (mail|motion) today$/);
  assert.equal(lines.find((l) => l.kind === 'opportunity:linkedin').edited, 'shortened it');
  const profile = await until(async () => (await call('GET', '/api/pads/profile')).data.text || null, 'profile written');
  assert.match(profile, /Stand-in profile/);
});

test('walk mode: the host on the page, with a screen to tell and a connection that may drop', async () => {
  const refused = new WebSocket(`ws://localhost:${port}/walk/ws`, { headers: { Origin: 'https://evil.example' } });
  await new Promise((resolve) => refused.on('error', resolve));

  const connect = async (setup) => {
    const ws = new WebSocket(`ws://localhost:${port}/walk/ws`, { headers: { Origin: base } });
    const heard = [];
    ws.on('message', (raw) => heard.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => ws.on('open', resolve));
    ws.send(JSON.stringify({ type: 'setup', from: 'walk mode', lang: 'en-US', ...setup }));
    return { ws, heard };
  };
  const one = await connect({});
  const first = await until(async () => one.heard.find((m) => m.type === 'text'), 'first thing read out');
  assert.match(first.token, /waiting/);
  assert.equal(first.seq, 1);
  assert.doesNotMatch(first.token, /Connect with an example person/, 'cards are left to the screen');
  const status = await until(async () => one.heard.findLast((m) => m.type === 'status' && m.thread), 'the screen knows which thread is open');
  assert.ok(status.waiting >= 1);

  one.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'my mood is short things on the walk', alternatives: ['my mood is short thinks'], lang: 'en-US', last: true }));
  await until(async () => one.heard.find((m) => m.type === 'text' && /Mood line set/.test(m.token)), 'mood confirmed');
  assert.equal((await call('GET', '/api/state')).data.settings.mood, 'short things on the walk');
  one.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'what is waiting?', typed: true, last: true }));
  await until(async () => one.heard.find((m) => m.type === 'text' && /Stand-in answer/.test(m.token)), 'the host answers itself');

  // The connection drops; the host answers into the gap; the page comes back and hears it.
  const seen = one.heard.findLast((m) => m.type === 'text').seq;
  one.ws.close();
  await sleep(100);
  const two = await connect({ resume: true, sid: first.sid, seen: seen - 1 });
  const again = await until(async () => two.heard.find((m) => m.type === 'text'), 'what was missed is said again');
  assert.equal(again.seq, seen);
  assert.match(again.token, /Stand-in answer/);
  assert.ok(!two.heard.some((m) => m.type === 'text' && /threads? (is|are) waiting\./.test(m.token)), 'no second greeting');

  // A page opened anew is shown the last thing said, marked as not to be read out.
  const three = await connect({ resume: true });
  const shown = await until(async () => three.heard.find((m) => m.type === 'text'), 'last line shown');
  assert.equal(shown.replay, true);
  assert.equal(shown.seq, seen);
  three.ws.close();
  await sleep(100);
  const four = await connect({ resume: true, sid: first.sid, seen });
  two.ws.close();
  two.ws = four.ws;
  two.heard = four.heard;

  two.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'goodbye', last: true }));
  await until(async () => two.heard.find((m) => m.type === 'end'), 'conversation ended');
  two.ws.close();
  const words = await call('PUT', '/api/pads/words', { text: 'KStW\nLutz' });
  assert.equal(words.status, 200);
});

test('the Talk page can listen and speak through the server', async () => {
  const status = (await call('GET', '/api/speech')).data;
  assert.equal(status.hear, 'groq');
  assert.deepEqual(status.voices, ['piper']);
  assert.equal((await call('POST', '/api/speech/hear', { audio: 'AAAA', mime: 'audio/webm', lang: 'de-DE' })).data.text, '', 'too short to be speech');
  const heard = await call('POST', '/api/speech/hear', { audio: Buffer.alloc(4000, 1).toString('base64'), mime: 'audio/webm', lang: 'en-US' });
  assert.equal(heard.data.text, 'what is waiting?');
  const said = await fetch(`${base}/api/speech/say`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Hello.', lang: 'en-US' }) });
  assert.equal(said.headers.get('content-type'), 'audio/wav');
  assert.equal(Buffer.from(await said.arrayBuffer()).subarray(0, 4).toString(), 'RIFF');
  assert.equal((await call('POST', '/api/speech/say', { text: '' })).status, 502);
});

test('the app\'s state is pushed to its own repo, without secrets', async () => {
  await call('POST', '/api/brain/extract', {});
  await lastRun(2);
  const files = await until(async () => {
    const list = git(dataRemote, 'ls-tree', '-r', '--name-only', 'main').split('\n');
    return list.includes('cards/log.jsonl') && list.some((f) => f.startsWith('extractions/')) ? list : null;
  }, 'data pushed');
  assert.ok(files.includes('state.json'));
  assert.ok(files.includes('scratchpad.md'));
  assert.ok(files.includes('queue/decisions.jsonl'));
  assert.ok(files.includes('cards/log.jsonl'));
  assert.ok(files.some((f) => /^threads\/[^/]+\/messages\.jsonl$/.test(f)));
  assert.ok(!files.includes('config.json'), 'config.json holds secrets and stays local');
  assert.ok(!files.some((f) => f.startsWith('brain/')), 'the brain clone has its own repo');
  assert.ok(!files.some((f) => f.includes('transcripts/')));
  let leaked = '';
  try { leaked = git(dataRemote, 'grep', '-l', 'never-commit-me', 'main'); } catch { /* git grep exits with 1 when nothing matches */ }
  assert.equal(leaked, '', 'no secret in the pushed state');
});
