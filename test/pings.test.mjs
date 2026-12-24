// The one line a pinned project's ping shows (server/pings.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import { isOwnPin, pingLine } from '../server/pings.js';

test('the ping line is the Done block title, else the first plain line', () => {
  assert.equal(pingLine('> [!done] v24 of the script · new opening\n> - cut the intro\n\n> [!move] Your move\n> ok?'), 'v24 of the script · new opening');
  assert.equal(pingLine('> [!done]+ worked · merged 12:37\n> - a'), 'worked · merged 12:37');
  assert.equal(pingLine('> [!take]\n> The opening is **tighter** now, see [[Video Effective Altruism]].'), 'The opening is tighter now, see Video Effective Altruism.');
  assert.equal(pingLine('', {}), 'The assistant answered');
  assert.equal(pingLine('anything', { error: 'boom' }), 'Stopped with an error');
  assert.ok(pingLine('x'.repeat(400)).length <= 140);
});

test('only pins he set himself ping', () => {
  assert.equal(isOwnPin({ kind: 'thread', pinned: true, state: 'ready' }), true);
  assert.equal(isOwnPin({ kind: 'event', pinned: true, state: 'ready' }), false);
  assert.equal(isOwnPin({ kind: 'thread', state: 'ready' }), false);
  assert.equal(isOwnPin({ kind: 'thread', pinned: true, state: 'done' }), false);
});
