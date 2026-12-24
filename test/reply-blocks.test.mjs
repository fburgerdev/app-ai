import assert from 'node:assert/strict';
import test from 'node:test';
import { marked } from 'marked';
import { normalizeReplyBlocks } from '../public/reply-blocks.js';

test('a reply with bare markers reaches the callout renderer as separate quotes', () => {
  const reply = [
    'Stage 1 · Purpose',
    '[!yours] Atlas as your own work tool',
    'You want to take on the work yourself.',
    '',
    '[!found] A starting point at The Oater',
    'You chose to run orders@ for a stretch.',
    '',
    '[!take] My take',
    'Start with a responsibility you’d be willing to own.',
    '',
    '[!move] First responsibility',
    'Would you **run Oater orders**? [Yes, start with orders] [A different Oater role] [Start elsewhere]',
  ].join('\n');

  const blocks = marked.lexer(normalizeReplyBlocks(reply)).filter((token) => token.type === 'blockquote');
  assert.deepEqual(blocks.map((block) => block.text.split('\n')[0]), [
    '[!stage] Stage 1 · Purpose',
    '[!yours] Atlas as your own work tool',
    '[!found] A starting point at The Oater',
    '[!take] My take',
    '[!move] First responsibility',
  ]);
  assert.match(blocks.at(-1).text, /Would you \*\*run Oater orders\*\*\? \[Yes, start with orders\] \[A different Oater role\] \[Start elsewhere\]/);
});

test('quoted and bare headers can be adjacent, including an open Done block', () => {
  const reply = '> [!done]+ Worked\n> - One change\n[!yourmove] Check\n> Does it work? [Yes] [No]\n> [!confirm]\n> 1. Send the draft';
  const blocks = marked.lexer(normalizeReplyBlocks(reply)).filter((token) => token.type === 'blockquote');
  assert.deepEqual(blocks.map((block) => block.text), [
    '[!done]+ Worked\n- One change',
    '[!yourmove] Check\nDoes it work? [Yes] [No]',
    '[!confirm]\n1. Send the draft',
  ]);
});

test('ordinary Markdown, code examples and existing separated callouts are preserved', () => {
  const reply = [
    'Stage 1 · Purpose',
    'A standalone heading belongs to the prose.',
    '',
    '```md',
    '[!move] An example',
    '```',
    '',
    '> [!take] An example inside a block',
    '> ~~~md',
    '> [!found] Literal text',
    '> ~~~',
    '',
    '> [!note] A general callout',
    '> Its body',
  ].join('\n');
  assert.equal(normalizeReplyBlocks(reply), reply);
});

test('a fenced example inside a bare block stays inside that block', () => {
  const reply = '[!take] Example\n~~~md\n[!move] Literal text\n~~~\n[!move] Next';
  const blocks = marked.lexer(normalizeReplyBlocks(reply)).filter((token) => token.type === 'blockquote');
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].tokens.find((token) => token.type === 'code').text, '[!move] Literal text');
  assert.equal(blocks[1].text, '[!move] Next');
});
