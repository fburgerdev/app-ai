import test from 'node:test';
import assert from 'node:assert/strict';
import { learnInput, ownLines } from '../server/queue.js';

const day = 86_400_000;
const now = Date.UTC(2026, 11, 1, 12);
const at = (ts, extra) => ({ ts, hour: 12, weekday: 'Tue', mood: '', project: '', position: 1, ...extra });

test('the learner reads one line per thread, not one per choice', () => {
  const all = [
    // A long chat: opened by hand while something else was first, many replies, closed.
    at(now - 2 * day, { id: 'a', action: 'opened', kind: 'chat', title: 'Long chat', position: 3 }),
    ...Array.from({ length: 12 }, (_, i) => at(now - 2 * day + i * 60_000, { id: 'a', action: 'replied', kind: 'chat', title: 'Long chat', position: 1 })),
    at(now - day, { id: 'a', action: 'done', kind: 'chat', title: 'Long chat' }),
    // A card taken when first, declined with a reason.
    at(now - day, { id: 'b', action: 'declined', kind: 'chase:mail', title: 'Chase X', reason: 'wait 10 days' }),
    // An old choice without a thread id, outside the last 21 days.
    at(now - 30 * day, { action: 'requeued', kind: 'mail-reply', title: 'Old mail', position: 2 }),
  ];
  const text = learnInput(all, { now, own: ['Never mails before 10h'] });
  assert.match(text, /- Never mails before 10h/);
  assert.match(text, /chat: 1 threads, taken when the queue put it first 0%, opened by hand while something else was first 100%/);
  assert.match(text, /chase: 1 threads, taken when the queue put it first 100%.*accepted 0, declined 1/);
  assert.match(text, /his reason: wait 10 days/);
  const threads = text.split('Threads of the last 21 days')[1].trim().split('\n').slice(1);
  assert.equal(threads.length, 2, 'the old thread is left out, the long chat is one line');
  assert.match(threads[0], /"Long chat".*opened 1×, replied 12×, done Tue 12h/);
});

test('lines he added to the profile are told apart from the learned ones', () => {
  const written = '- Opens chats first\n- Declines chases';
  assert.deepEqual(ownLines('- Opens chats first\n- My rule: cards after lunch\n- Declines chases\n', written), ['- My rule: cards after lunch']);
  assert.deepEqual(ownLines('- Something\n', ''), ['- Something'], 'before the first learning, every line is his');
});
