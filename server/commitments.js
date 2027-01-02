import fs from 'node:fs';
import { lexer } from 'marked';
import { brainStatus, corePath, readVaultFile } from './brain.js';
import { redact } from './secrets.js';

export function inboxCommitments() {
  if (!brainStatus().ready) return null;
  try {
    const note = readVaultFile(corePath('Resolutions 2027.md'));
    if (!note) return null;
    const blocks = lexer(fs.readFileSync(note.full, 'utf8'));
    const start = blocks.findIndex(block => block.type === 'heading' && block.depth === 2 && block.text === 'Inbox commitments');
    if (start < 0) return null;
    const items = [];
    for (const block of blocks.slice(start + 1)) {
      if (block.type === 'heading') break;
      if (block.type !== 'list' || block.ordered) continue;
      for (const item of block.items) {
        if (item.task) continue;
        // Plain reminder text on the first line, followed by optional vault attribution.
        const label = item.text.split('\n', 1)[0].split(' — ', 1)[0].trim();
        if (label) items.push(redact(label));
      }
    }
    return items.length ? { note: note.path, items } : null;
  } catch {
    // The vault can be changing while the inbox is open.
    return null;
  }
}
