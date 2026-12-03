// Did the files a reply speaks of reach Florian? An agent sometimes says a document is
// "attached" when it only copied it into the artifacts folder with a command (which the
// app does not show) or left it in a repo. At the end of a turn the app checks the reply
// against what was shown: a file it names that a script left in the artifacts folder is
// shown after all, and a document it claims to hand over that is nowhere gets a note.

// The kinds of file a reply hands over, as opposed to code or vault notes it mentions.
const DOCUMENT = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|csv|png|jpe?g|gif|webp|svg|html?|zip|mp4|mov|mp3|wav|m4a|ics|txt|md)$/i;
// Hand-over words, in English and German.
const CLAIM = /\b(attached|attach(ing)? it|anbei|angehängt|im anhang|in (this|the) thread|im thread|shown to you|here for you|ready for you|in the artifacts)\b/i;

const base = (p) => String(p).split(/[\\/]/).pop().trim();

// File names a reply mentions: in backticks, in quotes, or as a bare word with an extension.
export function namedFiles(text) {
  const out = new Set();
  const s = String(text || '');
  for (const m of s.matchAll(/`([^`\n]{1,200})`|"([^"\n]{1,200})"|“([^”\n]{1,200})”|„([^“\n]{1,200})“/g)) {
    const raw = m[1] || m[2] || m[3] || m[4];
    // A document in the vault's Files/ goes on a mail as an attach: line, not into the thread.
    if (/(^|[\\/])Files[\\/]/.test(raw)) continue;
    const name = base(raw);
    if (DOCUMENT.test(name)) out.add(name);
  }
  for (const m of s.matchAll(/(?:^|[\s(])([\w.\-–äöüÄÖÜß/\\]+\.[A-Za-z0-9]{2,4})(?=$|[\s),.;:!?])/g)) {
    if (/(^|[\\/])Files[\\/]/.test(m[1])) continue;
    if (DOCUMENT.test(m[1])) out.add(base(m[1]));
  }
  return [...out];
}

// Whether a reply says it hands something over.
export const claimsHandover = (text) => CLAIM.test(String(text || ''));

// `shown`: names in the artifacts index (shown in this thread, ever); `unshown`: names a
// script left in the artifacts folder this turn. Returns which unshown files to show now
// (the reply names them, so they were meant for him) and which named documents are missing.
export function checkReply(text, { shown = [], unshown = [] } = {}) {
  const named = namedFiles(text);
  const low = (n) => base(n).toLowerCase();
  const shownSet = new Set(shown.map(low));
  const byName = new Map(unshown.map((n) => [low(n), n]));
  const serve = [];
  const missing = [];
  for (const name of named) {
    const key = name.toLowerCase();
    if (shownSet.has(key)) continue;
    if (byName.has(key)) { serve.push(byName.get(key)); continue; }
    // .md and .txt are named often as vault notes or repo files, and the file tools
    // show those anyway: they are never reported as missing.
    if (!/\.(md|txt)$/i.test(name)) missing.push(name);
  }
  return { serve, missing: claimsHandover(text) ? missing : [] };
}
