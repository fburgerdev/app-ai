// Runs one turn on an AI provider (providers/, today Claude) and reports what happens as
// simple events (docs/providers.md). The rest of the app calls runAgent and never touches
// a provider's SDK. What a turn may do is decided in policy.js; the app's own tools are in
// apptools.js and google.js, free of any SDK (mcptools.js).

import { record as recordUsage } from './usage.js';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, log } from './config.js';
import { limitedUntil, noteLimit } from './limits.js';
import { getProvider, chooseProvider, DEFAULT_PROVIDER } from './providers/index.js';
import { getState as loadState } from './state.js';

// The provider selected for automatic jobs in Settings → General.
function backgroundSetting() {
  try { return loadState().automaticProvider || DEFAULT_PROVIDER; } catch { return DEFAULT_PROVIDER; }
}
import { friendlyError } from './providers/claude.js';

export function automaticJobLimited(mode) {
  return chooseProvider({ mode, background: backgroundSetting() }).name === DEFAULT_PROVIDER && Boolean(limitedUntil());
}

// Kept here so the app and its tests find them where they always were.
export { buildPolicy, killRefusal, startsIn, sharedRefusal } from './policy.js';
export { describeTool, shortCommand } from './activity.js';
export { buildAppServer } from './apptools.js';
export { turnOver, backgroundOutput } from './providers/claude.js';

/**
 * Runs one turn.
 * `limit` is set when the run was cut off by Claude's usage limit: { until, type }, with
 * `until` 0 when Claude did not say when it lifts (limits.js).
 * @returns {Promise<{sessionId: string|null, text: string, error: string, durationMs: number, aborted: boolean, limit?: {until: number, type: string}|null}>}
 */
export async function runAgent(params) {
  const started = Date.now();
  // Interactive callers supply a provider. Automatic callers inherit the setting.
  let provider = params.fake ? null : getProvider(chooseProvider({ provider: params.provider, mode: params.mode, background: params.background || backgroundSetting() }).name);
  try {
    let out = await (provider ? provider.run(params) : runFake(params));
    // Chosen by the setting, but ChatGPT cannot run on this computer (not signed in, not
    // installed) or is at its limit: the job is done on Claude rather than not at all.
    if (out.unavailable && provider.name !== DEFAULT_PROVIDER && !params.provider && !(['extract', 'thread'].includes(params.mode) && out.sessionId)) {
      log(`${provider.label} is not available here (${out.error}); this ${params.mode} job runs on Claude`);
      provider = getProvider(DEFAULT_PROVIDER);
      out = await provider.run(params);
    }
    const durationMs = Date.now() - started;
    // The stand-in reports a made-up amount, so the usage view has something to show.
    const usage = out.usage || (params.fake ? { input_tokens: 1200, output_tokens: Math.ceil((out.text || '').length / 4) } : null);
    // The SDK's price is the session's total so far; usage.js takes the earlier runs off.
    // Only a real run that keeps its session can be carried on, so only those are tracked.
    const kept = !params.fake && params.mode !== 'plain' && params.mode !== 'lookup';
    recordUsage({ kind: params.usageKind || params.mode, model: out.model || params.model, provider: provider?.name, usage, cost: out.cost || (params.fake ? 0.01 : 0), durationMs, sessionId: kept ? out.sessionId || '' : '', resumed: Boolean(params.resume) });
    provider?.afterRun?.();
    // The limits the app holds work for (limits.js) are Claude's; another provider's run
    // neither sets nor lifts them.
    const claudes = !provider || provider.name === DEFAULT_PROVIDER;
    if (claudes && out.limit && !out.aborted) noteLimit(out.limit);
    else if (claudes && !out.error && !out.aborted) noteLimit(null);
    return { ...out, provider: provider?.name || DEFAULT_PROVIDER, durationMs };
  } catch (err) {
    if (params.signal?.aborted) {
      return { sessionId: params.resume || null, text: '', error: '', aborted: true, durationMs: Date.now() - started };
    }
    log(`agent error: ${err.stack || err.message}`);
    const limit = provider?.limitFromError?.(err.message) || null;
    if (limit && (!provider || provider.name === DEFAULT_PROVIDER)) noteLimit(limit);
    return { sessionId: params.resume || null, text: '', error: provider ? provider.friendlyError(err.message) : err.message, aborted: false, limit, durationMs: Date.now() - started };
  }
}

// ---------- a stand-in for Claude, for trying the app without an account ----------
//
// Started with APP_AI_FAKE=1. It streams canned text, pretends to use tools, writes an
// artifact when the message mentions a draft, and in a brain update edits one file.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fakeBrainLimited = false;

async function runFake({ prompt: userPrompt, systemAppend, cwd, resume, mode: givenMode, artifactsDir, workDir, readDirs, signal, onEvent, spinOff, stackTools, repoTools, showFile, moveEvent, continueLater, steer, title, markPressing, vaultWrite, rerunBrain }) {
  // In the no-tools modes the instructions are the system prompt; the stand-in reads both.
  const mode = givenMode === 'lookup' ? 'plain' : givenMode;
  const prompt = mode === 'plain' ? `${systemAppend || ''}\n${userPrompt}` : userPrompt;
  const sessionId = resume || `fake-${Date.now().toString(36)}`;
  onEvent?.({ type: 'session', sessionId });
  const speed = Number(process.env.APP_AI_FAKE_SPEED || 1);
  const say = async (full) => {
    onEvent?.({ type: 'text-start' });
    for (const piece of full.match(/[\s\S]{1,14}/g) || []) {
      if (signal?.aborted) throw new Error('aborted');
      onEvent?.({ type: 'text', delta: piece });
      await sleep(12 * speed);
    }
    return full;
  };

  if (mode === 'plain' && /PICK-NEXT/.test(prompt)) {
    // A stand-in picker: whatever matches a word of the mood line comes first.
    const mood = (/^Mood line: (.*)$/m.exec(prompt)?.[1] || '').toLowerCase().split(/\W+/).filter((w) => w.length > 2);
    const items = [...(prompt.split('\nWaiting:\n')[1] || '').matchAll(/^(\d+)\. (.*)$/gm)].map((m) => ({ n: Number(m[1]), line: m[2].toLowerCase() }));
    const hits = items.filter((i) => mood.some((w) => i.line.includes(w)));
    const order = [...hits, ...items.filter((i) => !hits.includes(i))].map((i) => i.n);
    const out = JSON.stringify({ order, why: hits.length ? 'matches your mood line' : 'oldest first' });
    return { sessionId: null, text: out, finalText: out, error: '', aborted: false };
  }
  if (mode === 'plain' && /DAY-REPORT/.test(prompt)) {
    // A stand-in report: the first two things of his, a merge called a result, and a line
    // that rests on nothing (the app throws it away).
    const ids = [...userPrompt.matchAll(/^\[([A-Z]\d+)\]/gm)].map((m) => m[1]);
    const own = ids.filter((i) => /^[MA]/.test(i));
    const merge = ids.find((i) => i.startsWith('G'));
    const out = JSON.stringify({ headline: 'Stand-in headline of the day.', items: [
      ...own.slice(0, 2).map((i, n) => ({ level: n ? 'thought' : 'result', area: 'Campaign', text: `Stand-in line for ${i}`, refs: [i] })),
      ...(merge ? [{ level: 'result', area: '', text: 'A merge', refs: [merge] }] : []),
      { level: 'result', area: '', text: 'Made up', refs: ['Z99'] },
    ] });
    return { sessionId: null, text: out, finalText: out, error: '', aborted: false };
  }
  if (mode === 'plain' && /LEARN-PROFILE/.test(prompt)) {
    const out = '- Stand-in profile: accepts short messages, requeues long reads.';
    return { sessionId: null, text: out, finalText: out, error: '', aborted: false };
  }
  if (mode === 'plain' && /HOST-ROUTE/.test(prompt)) {
    // A stand-in host: a few plain rules instead of judgement.
    const said = /^Florian said: (.*)$/m.exec(userPrompt)?.[1] || '';
    const low = said.toLowerCase();
    const open = !/^Open thread: none$/m.test(userPrompt);
    const waiting = [...userPrompt.matchAll(/^(\d+)\. (.*)$/gm)].map((m) => ({ n: Number(m[1]), line: m[2].toLowerCase() }));
    let decision;
    if (/HOST-FAIL/.test(said)) decision = 'not json at all';
    else if (/\b(um|and then)$/.test(low)) decision = { do: 'wait' };
    else if (/^look up\b/.test(low)) decision = { do: 'think', question: said };
    else if (/^(what|how many|who|why|when|is|are|do)\b.*\?$/.test(low)) decision = { do: 'answer', say: `Stand-in answer. ${waiting.length} waiting.` };
    else if (/^open the (\w+)/.test(low)) {
      const word = /^open the (\w+)/.exec(low)[1];
      decision = { do: 'open', thread: waiting.find((w) => w.line.includes(word))?.n || 99 };
    } else if (/^my mood is (.*)$/.test(low)) decision = { do: 'mood', text: /^my mood is (.*)$/i.exec(said)[1] };
    else if (/^(ask claude to|start a thread)\b/.test(low)) decision = { do: 'new', text: said };
    else if (/^close this one$/.test(low)) decision = { do: 'command', name: 'done' };
    else decision = open ? { do: 'reply', fix: { 'case TW': 'KStW' } } : { do: 'new', text: said };
    const out = typeof decision === 'string' ? decision : JSON.stringify(decision);
    return { sessionId: null, text: out, finalText: out, error: '', aborted: false };
  }
  if (mode === 'plain' && /asked out loud/.test(prompt)) {
    const out = `Stand-in careful answer to: ${/^The question to answer: (.*)$/m.exec(userPrompt)?.[1] || ''}`;
    return { sessionId: null, text: out, finalText: out, error: '', aborted: false };
  }
  if (mode === 'plain') {
    const source = userPrompt.split('---').pop().replace(/[#*_`>|\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    const digest = source.length > 260 ? `${source.slice(0, 260)}…` : source;
    return { sessionId: null, text: digest, finalText: digest, error: '', aborted: false };
  }

  if (mode === 'extract') {
    onEvent?.({ type: 'tool', name: 'Read', summary: 'Read AGENTS.md' });
    await sleep(150 * speed);
    const dir = path.join(cwd, fs.existsSync(path.join(cwd, 'Brain')) && !fs.existsSync(path.join(cwd, 'Core')) ? 'Brain' : 'Core');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'App Test.md');
    const stamp = new Date().toISOString();
    fs.appendFileSync(file, `- stand-in brain update at ${stamp}\n`);
    onEvent?.({ type: 'tool', name: 'Edit', summary: 'Edited Core/App Test.md' });
    const transcripts = (readDirs || []).flatMap((dir) => fs.readdirSync(dir)
      .filter((name) => name.endsWith('.md'))
      .map((name) => fs.readFileSync(path.join(dir, name), 'utf8')));
    // "BRAIN-LIMIT-TEST" in what is filed: the first run meets the usage limit, once.
    if (!fakeBrainLimited && transcripts.some((t) => /BRAIN-LIMIT-TEST/.test(t))) {
      fakeBrainLimited = true;
      return { sessionId, text: '', finalText: '', error: friendlyError('You\'ve hit your weekly limit · resets Fri 9am'), aborted: false, limit: { until: Date.now() + 400, type: 'seven_day' } };
    }
    const wantsQuestions = transcripts.some((t) => /QUESTION-TEST/.test(t.split('## New')[1] || ''));
    const wantsReply = transcripts.some((t) => /MAIL-TEST/.test(t));
    const report = [
      wantsQuestions ? 'STATUS: questions' : 'STATUS: updated',
      'COMMIT: thinking: stand-in brain update from the app',
      '',
      '## Written',
      '- Core/App Test.md — one test line',
      ...(wantsQuestions ? ['', '## Questions', '**App test**', '1. Add "Call the office" to Next Actions? [Yes] [No]'] : []),
      ...(wantsReply ? ['', '## Mail to answer', '- T-EXAMPLE | Terminvorschlag | asks for a date'] : []),
    ].join('\n');
    await say(report);
    return { sessionId, text: report, finalText: report, error: '', aborted: false };
  }

  if (/CARDS-RUN/.test(prompt)) {
    // A stand-in card run: an opportunity, a chase, a proposal, and something from the calendar.
    fs.mkdirSync(artifactsDir, { recursive: true });
    const stamp = Date.now().toString(36);
    // Names from the vault's own index, so the stand-in's cards land in real folders.
    let index = '';
    try { index = fs.readFileSync(path.join(cwd, fs.existsSync(path.join(cwd, 'Core')) ? 'Core' : 'Brain', 'Projects', 'Projects Index.md'), 'utf8'); } catch { /* no index */ }
    const someProject = /^- \[\[([^\]]+)\]\]/m.exec(index)?.[1] || '';
    const someArea = /^## \[\[([^\]]+)\]\]/m.exec(index)?.[1] || '';
    fs.writeFileSync(path.join(artifactsDir, 'one.json'), JSON.stringify({
      type: 'opportunity', channel: 'linkedin', key: `opp:example-person:${stamp}`,
      title: 'Connect with an example person', why: 'Runs catering at an example Studierendenwerk; no contact yet.',
      project: '', to: 'Example Person', link: 'https://www.linkedin.com/in/example',
      text: 'Hallo Frau Beispiel,\n\nich arbeite mit einem Studierendenwerk an pflanzlicher Hochschulgastronomie und würde mich gern mit Ihnen vernetzen.\n\nDieser zweite Absatz ist vielleicht zu viel.\n\nViele Grüße\nFlorian',
    }));
    fs.writeFileSync(path.join(artifactsDir, 'two.json'), JSON.stringify({
      type: 'chase', channel: 'mail', key: `chase:example-office:${stamp}`,
      title: 'Chase the example office', why: 'Waiting since 02-11 for their answer; chase date reached.',
      project: '', to: 'office@example.org', subject: 'Re: Kurze Nachfrage', replyTo: '18c2f0a1b2c3d4e5',
      text: 'Hallo Frau Beispiel,\n\nich wollte kurz nachfragen, ob es schon Neuigkeiten gibt.\n\nViele Grüße\nFlorian',
    }));
    fs.writeFileSync(path.join(artifactsDir, 'three.json'), JSON.stringify({
      type: 'proposal', channel: 'thread', key: 'proposal:example-motion:timeline',
      title: 'Work out the motion\'s timeline', why: 'The motion has had no activity for two weeks and the session date is close.',
      project: someProject,
      text: '**Work out a timeline for the motion, counted back from the session date.**\n\n- You get: a one-page plan and the first two mails as drafts\n- From: the project note and Waiting For',
    }));
    if (/The calendar is connected/.test(userPrompt)) {
      // EVENT-SOON in the prompt (tests): the fair starts in two hours instead of tomorrow.
      const soon = /EVENT-SOON/.test(userPrompt);
      const at = new Date(Date.now() + (soon ? 2 : 26) * 3600_000);
      fs.writeFileSync(path.join(artifactsDir, 'four.json'), JSON.stringify({
        type: 'prep', channel: 'thread', key: `prep:${at.toISOString().slice(0, 10)}:example-fair`,
        title: 'Example fair', why: 'In the calendar, and nothing in the Brain prepares it.',
        project: someArea, important: true, start: at.toISOString(), end: new Date(at.getTime() + 3 * 3600_000).toISOString(), where: 'Messe Köln',
        text: 'The calendar has "Example fair". Brief Florian on what he wants out of it, from the project notes, then start a preparation session with him.',
      }));
      fs.writeFileSync(path.join(artifactsDir, 'five.json'), JSON.stringify({
        type: 'prep', channel: 'thread', key: `prep:${at.toISOString().slice(0, 10)}:example-call`,
        title: 'Call with the example office', why: 'A call about one of his projects.',
        project: '', important: false, start: at.toISOString(), end: new Date(at.getTime() + 1800_000).toISOString(),
        text: 'A short call. Brief Florian in a few lines.',
      }));
    }
    return { sessionId, text: 'Made the cards.', finalText: 'Made the cards.', error: '', aborted: false };
  }

  // "LIMIT-TEST" or "LIMIT-TEST=<ms>": the usage limit cuts the turn off after a first
  // sentence; it lifts <ms> later. The run the app starts again by itself goes through.
  const limitAsk = /LIMIT-TEST(?:=(\d+))?/.exec(userPrompt);
  if (limitAsk && !/cut off by Claude's usage limit/.test(userPrompt)) {
    const said = await say('Started on it.');
    return { sessionId, text: said, finalText: said, error: friendlyError('You\'ve hit your 5-hour limit · resets 8:50pm'), aborted: false, limit: { until: Date.now() + Number(limitAsk[1] || 400), type: 'five_hour' } };
  }

  if (/FAIL-TEST/.test(prompt)) {
    return { sessionId, text: '', finalText: '', error: friendlyError('Invalid API key · Please run /login'), aborted: false };
  }
  // "RETRY-TEST": the turn ends on a timeout; the try the app starts by itself goes through.
  // "RETRY-ALWAYS": every try ends on it, so the app has to stop by itself.
  if (/RETRY-ALWAYS/.test(userPrompt) || (/RETRY-TEST/.test(userPrompt) && !/ended on an error/.test(userPrompt))) {
    return { sessionId, text: '', finalText: '', error: friendlyError('API Error: Request timed out.'), aborted: false };
  }
  // "CONTINUE-TEST" or "CONTINUE-TEST=<minutes>": a render still runs, so Claude asks the
  // app to look again; the turn the app starts by itself (or his message) finishes.
  const continueAsk = continueLater && /CONTINUE-TEST(?:=([\d.]+))?/.exec(userPrompt);
  if (continueAsk && !/called continue_later/.test(userPrompt)) {
    onEvent?.({ type: 'tool', name: 'mcp__app__continue_later', summary: 'Carries on by itself in 1 min: the test render' });
    await continueLater({ minutes: Number(continueAsk[1] || 0.002), why: 'the test render' });
    const said = await say('The render is running; I look again shortly.');
    return { sessionId, text: said, finalText: said, error: '', aborted: false };
  }

  let text = '';
  // What he adds mid-turn ("Add") is read at the next step, as the real Claude would.
  const added = [];
  if (steer) steer.push = (t) => { added.push(String(t)); return true; };
  const readAdded = async () => (added.length ? say(`Read what you added: ${added.splice(0).join(' / ')}\n\n`) : '');
  // "…spin off a new task about X": the stand-in does it, as the real Claude would with its tool.
  const newest = userPrompt.split('The new message:').pop();
  if (/SLOW-TEST/.test(newest)) {
    onEvent?.({ type: 'background', tasks: [{ id: 'fake-task', description: 'the slow test job', type: 'local_bash', outputFile: '' }] });
    await new Promise((res) => setTimeout(res, 2500));
    onEvent?.({ type: 'background', tasks: [] });
  }
  // "GOAHEAD-TEST": the reply only asks for a go-ahead; the turn the supervisor starts finishes.
  if (/GOAHEAD-TEST/.test(userPrompt) && !/only waited for a go-ahead/.test(userPrompt)) {
    onEvent?.({ type: 'tool', name: 'Bash', summary: 'Ran the first half' });
    const said = await say('The first half is rendered. When you\'re back, say go on and I\'ll do the second half.');
    return { sessionId, text: said, finalText: said, error: '', aborted: false };
  }
  // "STREAM-TEST": the line to Claude Code breaks mid-turn; the try the app starts by itself goes through.
  if (/STREAM-TEST/.test(userPrompt) && !/ended on an error/.test(userPrompt)) {
    onEvent?.({ type: 'tool', name: 'Bash', summary: 'Ran the render' });
    return { sessionId, text: '', finalText: '', error: 'Stream closed: the line between the app and Claude Code broke mid-turn.', aborted: false };
  }
  // "REPO-TEST" or "REPO-TEST=name": open the repo and change a file in it, as the real Claude would.
  // Several ("REPO-TEST=a REPO-TEST=b"): one after the other in the same turn.
  for (const repoAsk of repoTools ? newest.matchAll(/REPO-TEST(?:=([\w./-]+))?/g) : []) {
    onEvent?.({ type: 'tool', name: 'mcp__app__open_repo', summary: `Opened the repo ${repoAsk[1] || ''}`.trim() });
    try {
      // "REPO-EXCL": the repo alone, as the real Claude asks for it with exclusive: true.
      const r = await repoTools.open(repoAsk[1], { exclusive: /REPO-EXCL/.test(newest) });
      // "REPO-OWN": each thread writes a file of its own, so two branches in one repo do not clash.
      fs.writeFileSync(path.join(r.dir, /REPO-OWN/.test(newest) ? `CHANGED-BY-${(title || 'thread').replace(/[^\w]+/g, '-')}.md` : /STACK-SAME/.test(newest) ? 'CHANGED-BY-STACK.md' : 'CHANGED-BY-CLAUDE.md'), /STACK-SAME/.test(newest) ? `Changed by ${title}\n` : `Changed in a turn at ${new Date().toISOString()}\n`);
      // "REPO-HOLD=name": stay in the repo for as long as the file hold-<name> is in the data
      // folder, so a test decides when the turn ends instead of racing a clock.
      const hold = /REPO-HOLD=([\w-]+)/.exec(newest);
      for (let i = 0; hold && i < 3000 && fs.existsSync(path.join(DATA_DIR, `hold-${hold[1]}`)); i += 1) await new Promise((res) => setTimeout(res, 100));
    } catch (err) { onEvent?.({ type: 'activity', text: err.message }); }
  }
  // The app's turn to fix a clash: the stand-in brings the branch it goes into in, its own side winning.
  const fixAsk = repoTools && /could not merge this thread's branch `[^`]+` into (\S+) of [\w./-]+: \S+ has changed in a way that clashes/.exec(newest);
  if (fixAsk) {
    try {
      const r = await repoTools.open();
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['-c', 'user.name=Claude', '-c', 'user.email=claude@localhost', 'merge', '-X', 'ours', '--no-edit', `origin/${fixAsk[1]}`], { cwd: r.dir, stdio: 'ignore' });
      onEvent?.({ type: 'tool', name: 'Bash', summary: `Ran git merge origin/${fixAsk[1]}` });
    } catch (err) { onEvent?.({ type: 'activity', text: err.message }); }
  }
  const renameAsk = repoTools && /RENAME-TEST ([\w./-]+) ([\w.-]+)/.exec(newest);
  if (renameAsk) await repoTools.rename({ repo: renameAsk[1], new_name: renameAsk[2] }).catch((err) => onEvent?.({ type: 'activity', text: err.message }));
  // "CREATE-TEST name": he agreed to a new repo; it is made, opened and worked in.
  const createAsk = repoTools && /CREATE-TEST ([\w.-]+)/.exec(newest);
  if (createAsk) {
    try {
      const full = await repoTools.create({ name: createAsk[1] });
      const r = await repoTools.open(full);
      fs.writeFileSync(path.join(r.dir, 'README.md'), `# ${createAsk[1]}\n`);
    } catch (err) { onEvent?.({ type: 'activity', text: err.message }); }
  }
  // "MOVE-TEST <title words> TO <iso>": he said an entry moved; the stand-in moves it, as the real Claude would.
  const moveAsk = moveEvent && /MOVE-TEST (.*?) TO (\S+)/.exec(newest);
  if (moveAsk) {
    onEvent?.({ type: 'tool', name: 'mcp__app__move_event', summary: `Moved the event "${moveAsk[1]}" in Events` });
    try { moveEvent({ event: moveAsk[1], start: moveAsk[2] }); } catch (err) { onEvent?.({ type: 'activity', text: err.message }); }
  }
  // A brain update's thread: "RETRY-BRAIN" runs the update again; anything else is filed.
  if (rerunBrain && /RETRY-BRAIN/.test(newest)) {
    onEvent?.({ type: 'tool', name: 'mcp__app__run_brain_update_again', summary: 'Runs the brain update again' });
    await rerunBrain();
    const said = await say('Running it again.');
    return { sessionId, text: said, finalText: said, error: '', aborted: false };
  }
  if (vaultWrite) {
    const dir = path.join(cwd, fs.existsSync(path.join(cwd, 'Brain')) && !fs.existsSync(path.join(cwd, 'Core')) ? 'Brain' : 'Core');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'App Test.md'), `- stand-in answer filed: ${newest.split('\n').filter((l) => l.trim() && !l.startsWith('[The app')).pop() || ''}\n`);
    onEvent?.({ type: 'tool', name: 'Edit', summary: 'Edited Core/App Test.md' });
    const said = await say('Filed.');
    return { sessionId, text: said, finalText: said, error: '', aborted: false };
  }
  // "PRESSING-TEST": a mail to answer today; the stand-in marks it, as the real Claude would.
  if (markPressing && /PRESSING-TEST/.test(newest)) {
    onEvent?.({ type: 'tool', name: 'mcp__app__mark_pressing', summary: 'Marked the reply as pressing: call today' });
    markPressing({ pressing: true, why: 'call with them today' });
  }
  // "STACK-TASKS=a,b": the lead starts a subthread per name, each changing a file of its own
  // ("STACK-CLASH": all the same file, so the second clashes); "STACK-WAIT": it waits for them.
  const stackAsk = stackTools && /STACK-TASKS=([\w,-]+)/.exec(newest);
  if (stackAsk) {
    for (const name of stackAsk[1].split(',').filter(Boolean)) {
      onEvent?.({ type: 'tool', name: 'mcp__app__stack_task', summary: `Started the subthread "${name}"` });
      await stackTools.task({ title: name, goal: `Build ${name}. REPO-TEST ${/STACK-CLASH/.test(newest) ? 'STACK-SAME' : 'REPO-OWN'}${/STACK-SLOW/.test(newest) ? ' REPO-HOLD=stack' : ''}`, files: [`CHANGED-BY-${name}.md`], repo: /STACK-REPO=([\w./-]+)/.exec(newest)?.[1] || '' }).catch((err) => onEvent?.({ type: 'activity', text: err.message }));
    }
  }
  if (stackTools && /STACK-WAIT/.test(newest)) {
    onEvent?.({ type: 'tool', name: 'mcp__app__stack_wait', summary: 'Waits for the stack' });
    const said = await say(await stackTools.wait());
    return { sessionId, text: said, finalText: said, error: '', aborted: false };
  }
  const wanted = spinOff && /spin off (?:a |another )?(?:new )?(?:task|thread)s? (?:only )?(?:about|for|on) ([^.\n]+)/i.exec(newest);
  if (wanted) {
    onEvent?.({ type: 'tool', name: 'mcp__app__spin_off', summary: `Spun off a thread: ${wanted[1].trim()}` });
    await spinOff({ title: `Only ${wanted[1].trim()}`, task: `Work only on ${wanted[1].trim()}.` });
  }
  text += await readAdded();
  text += await say('Let me look at what the vault has on this.\n\n');
  onEvent?.({ type: 'tool-input', name: 'Read', input: { file_path: path.join(cwd, 'Core', 'Next Actions.md'), offset: 1, limit: 40 } });
  onEvent?.({ type: 'tool', name: 'Read', summary: 'Read Core/Next Actions.md' });
  await sleep(400 * speed);
  onEvent?.({ type: 'tool-input', name: 'Grep', input: { pattern: 'deadline', path: path.join(cwd, 'Core') } });
  onEvent?.({ type: 'tool', name: 'Grep', summary: 'Searched the vault for "deadline"' });
  await sleep(400 * speed);
  onEvent?.({ type: 'tool', name: 'WebSearch', summary: 'Searched the web for "example query"' });
  await sleep(400 * speed);
  text += await readAdded();

  if (/SCRIPT-TEST/.test(prompt) && workDir && showFile) {
    // A careless install into the artifacts folder, a script on the workbench, its result.
    for (let i = 0; i < 40; i += 1) {
      const f = path.join(artifactsDir, 'pylib', 'yaml', '__pycache__', `m${i}.cpython-312.pyc`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, `compiled ${i}`);
    }
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'fill.py'), 'print("filled")\n');
    fs.writeFileSync(path.join(workDir, 'Formular ausgefüllt.pdf'), '%PDF-1.4 stand-in\n');
    onEvent?.({ type: 'tool-result' });
    await showFile({ path: 'Formular ausgefüllt.pdf' });
    text += await say('The filled form is in **Formular ausgefüllt.pdf**.');
  }

  if (/COPY-TEST/.test(prompt) && artifactsDir) {
    // A file a command copied into the artifacts folder, and one only claimed (served.js).
    fs.mkdirSync(artifactsDir, { recursive: true });
    fs.writeFileSync(path.join(artifactsDir, 'Liste 04.12.2026.pdf'), '%PDF-1.4 stand-in\n');
    onEvent?.({ type: 'tool-result' });
    text += await say('The sheet `Liste 04.12.2026.pdf` is attached here, and so is `Ablauf.pdf`.');
  }

  if (/draft|entwurf|mail/i.test(prompt)) {
    fs.mkdirSync(artifactsDir, { recursive: true });
    const file = path.join(artifactsDir, 'Mail an das Büro.md');
    const round = fs.existsSync(file) ? 2 : 1;
    const body = round === 1
      ? '---\ntype: mail\nto: office@example.org\nsubject: Konzept, nächste Schritte\n---\nHallo Frau Beispiel,\n\nvielen Dank für das Gespräch am Montag. Anbei der überarbeitete Entwurf des Konzepts.\n\nIch schlage vor, dass wir die offenen Punkte in der kommenden Woche besprechen.\n\nViele Grüße\nFlorian\n'
      : '---\ntype: mail\nto: office@example.org\nsubject: Konzept, nächste Schritte\n---\nHallo Frau Beispiel,\n\ndanke für das Gespräch am Montag. Anbei der überarbeitete Entwurf des Konzepts.\n\nPasst Ihnen Donnerstag, 14 Uhr, um die offenen Punkte durchzugehen?\n\nViele Grüße\nFlorian\n';
    onEvent?.({ type: 'tool-input', name: 'Write', input: { file_path: file, content: body } });
    fs.writeFileSync(file, body);
    onEvent?.({ type: 'tool', name: 'Write', summary: 'Wrote Mail an das Büro.md' });
    onEvent?.({ type: 'tool-result' });
    await sleep(200 * speed);
    text += await say(round === 1
      ? 'The draft is in **Mail an das Büro.md**. One thing to decide: do you want to propose a date yourself, or leave it open?'
      : 'Updated the draft: shorter opening, and it now proposes Thursday 14:00.');
  } else {
    text += await say([
      '## Where this stands',
      '',
      'The decision noted in [[Next Actions]] is the gate for everything else. Two things follow from the notes:',
      '',
      '1. **Announcement timing** depends on the board date.',
      '2. *Partners* should be on board before the press line goes out.',
      '',
      '> Your earlier position: lead with taste, not ethics.',
      '',
      '| Option | Effort | Risk |',
      '|---|---|---|',
      '| Quiet rollout | low | backlash arrives unprepared |',
      '| Announced with partners | medium | needs one more sign-off |',
      '',
      'If each site converts with probability $p$, the expected number converted is $n \\cdot p$:',
      '',
      '$$\\mathbb{E}[X] = \\sum_{k=0}^{n} k \\binom{n}{k} p^k (1-p)^{n-k} = np$$',
      '',
      '```js',
      'const ready = threads.filter((t) => t.state === "ready");',
      '```',
      '',
      /DECIDE-TEST/.test(newest) ? 'Which of the two options do you want me to work out? DECIDE-TEST' : 'Which of the two options do you want me to work out?',
    ].join('\n'));
  }
  return { sessionId, text, finalText: text, error: '', aborted: false };
}
