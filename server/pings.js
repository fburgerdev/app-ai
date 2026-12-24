// Pinned projects (Florian, 01-12-2026): deep work sits in a pin, pull only, outside the
// queue. When a turn in a pin he set himself ends, one acknowledge-only ping goes into
// Next up with one line of what changed; clearing it leaves the pin quiet again.

// At most this many pins of his own (events do not count). His button, 01-12-2026.
export const MAX_OWN_PINS = 2;

// A pin he set by hand: events are pinned by their own rule and never ping.
export const isOwnPin = (t) => Boolean(t) && t.kind !== 'card' && t.kind !== 'event' && t.pinned === true && t.state !== 'done';

// The one line of what changed: the title of the reply's "Done" block where it has one
// (that is what it is for), else the reply's first plain line.
export function pingLine(text, { error = '' } = {}) {
  if (error) return 'Stopped with an error';
  const lines = String(text || '').split(/\r?\n/);
  const done = lines.map((l) => l.match(/^\s*>\s*\[!done\][+-]?\s*(.*)$/i)).find((m) => m && m[1].trim());
  const pick = done ? done[1] : lines.find((l) => l.trim() && !/^\s*>\s*\[![a-z]+\]/i.test(l)) || '';
  const clean = pick.replace(/^\s*(?:>\s*)+/, '').replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').replace(/^#+\s*/, '')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'The assistant answered';
  return clean.length > 140 ? `${clean.slice(0, 139).trimEnd()}…` : clean;
}
