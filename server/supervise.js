// The policy classifies a finished reply. The runner decides which checks are
// eligible and retains control of the queue, retries and continuations.

import { runAgent } from './agent.js';
import { DATA_DIR } from './config.js';
import { supervisorProfile } from './supervisor-policy.js';

const VERDICTS = ['goahead', 'needs', 'done'];
const noAction = () => ({ verdict: 'done', next: 'run', why: '' });

// The stand-in, for tests: plain words in the reply decide.
export function fakeVerdict({ reply = '', queued = [] }) {
  const r = String(reply);
  const verdict = /say go on|when you're back/i.test(r) ? 'goahead' : /DECIDE-TEST/.test(r) ? 'needs' : 'done';
  return { verdict, next: queued.length && verdict === 'needs' ? 'hold' : 'run', why: verdict === 'needs' ? 'The assistant asked you something first' : verdict === 'goahead' ? 'it only asked for a go-ahead' : '' };
}

export function parseVerdict(text) {
  const json = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!json) return noAction();
  let a;
  try { a = JSON.parse(json[0]); } catch { return noAction(); }
  const classification = typeof a.verdict === 'string' ? a.verdict.toLowerCase() : '';
  const verdict = VERDICTS.includes(classification) ? classification : 'done';
  const next = typeof a.next === 'string' && a.next.toLowerCase() === 'hold' ? 'hold' : 'run';
  const why = typeof a.why === 'string' ? a.why.replace(/[\r\n"]/g, ' ').trim().slice(0, 160) : '';
  return { verdict, next, why };
}

// The caller can pass a selected profile and narrow its checks for a particular turn.
export async function supervise({
  reply = '', queued = [], trouble = '', model = 'haiku', fake = false,
  profile = supervisorProfile(), continueWhenNoDecision = true, reviewQueuedNext = true,
} = {}) {
  try {
    const continuation = profile?.continueWhenNoDecision === true && continueWhenNoDecision;
    const review = profile?.reviewQueuedNext === true && reviewQueuedNext && queued.length > 0;
    if (!continuation && !review) return noAction();
    const messages = review ? queued : [];
    if (fake) return enabledVerdict(fakeVerdict({ reply, queued: messages }), continuation, review);

    const template = profile.prompt;
    if (typeof template !== 'string' || !template.trim()) return noAction();
    const checks = [];
    if (continuation) checks.push('continuation');
    if (review) checks.push('queued messages');
    const values = {
      checks: checks.join(' and '),
      reply: JSON.stringify(String(reply).slice(-4000)),
      trouble: JSON.stringify(String(trouble)),
      queued: JSON.stringify(messages.map(message => String(message).slice(0, 1500))),
    };
    const result = await runAgent({
      prompt: template.replace(/\{\{(checks|reply|trouble|queued)\}\}/g, (_, key) => values[key]),
      cwd: DATA_DIR,
      systemAppend: 'Classify the conversation excerpts. Return only the requested JSON object.',
      model,
      mode: 'plain',
      usageKind: 'plain',
      fake: false,
    });
    if (result.error || result.aborted || result.limit || result.unavailable) return noAction();
    return enabledVerdict(parseVerdict(result.finalText || result.text), continuation, review);
  } catch {
    return noAction();
  }
}

function enabledVerdict(result, continuation, review) {
  const verdict = continuation ? result.verdict : 'done';
  const next = review ? result.next : 'run';
  const why = verdict === 'done' && next === 'run' ? '' : result.why;
  return { verdict, next, why };
}
