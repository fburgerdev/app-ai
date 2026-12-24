// The inbox's reply blocks share the renderer for Markdown callouts.
export const BLOCK_ALIAS = { you: 'move', yourmove: 'move', mytake: 'take', sofar: 'yours', briefing: 'brief' };
export const BLOCK_TITLE = { move: 'Your move', take: 'My take', found: 'Found', done: 'Done', confirm: 'To confirm', stage: 'Stage', yours: 'So far', brief: 'Briefing' };

const QUOTE = /^ {0,3}>[ \t]?/;
const MARKER = /^ {0,3}\[!(\w+)\][+-]?(?=[ \t]|$)/i;
const STAGE = /^ {0,3}Stage [1-5] · \S/i;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function isReplyMarker(line) {
  const kind = MARKER.exec(line)?.[1].toLowerCase();
  return Object.hasOwn(BLOCK_TITLE, BLOCK_ALIAS[kind] || kind);
}

// Repair missing quote prefixes for display. Reuse the normal callout renderer so
// recovered blocks get the same buttons, Markdown and folding as quoted blocks.
export function normalizeReplyBlocks(text) {
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim());
  const next = lines.slice(first + 1).find((line) => line.trim());
  if (STAGE.test(lines[first] ?? '') && next && isReplyMarker(next.replace(QUOTE, ''))) {
    lines[first] = `> [!stage] ${lines[first].trim()}`;
  }

  const out = [];
  let bare = false;
  let fence = null;
  for (const line of lines) {
    const quoted = QUOTE.test(line);
    const content = line.replace(QUOTE, '');

    if (fence && (!fence.quoted || quoted)) {
      out.push(bare && !fence.quoted ? `> ${line}` : line);
      const end = FENCE.exec(fence.quoted ? content : line);
      if (end && end[1].startsWith(fence.marker) && !end[2].trim()) fence = null;
      continue;
    }

    if (isReplyMarker(content)) {
      if (out.at(-1)?.trim()) out.push('');
      bare = !quoted;
    }
    out.push(bare && !quoted ? `> ${line}` : line);

    const start = FENCE.exec(content);
    fence = start && !(start[1][0] === '`' && start[2].includes('`'))
      ? { marker: start[1], quoted }
      : null;
  }
  return out.join('\n');
}
