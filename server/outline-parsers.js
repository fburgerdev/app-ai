// Compatibility for writable vaults and pinned outline plugins without parser hooks.
// The personal brain-outline package carries its own copy of this Markdown format.
const linesOf = (text) => String(text).split(/\r?\n/);
const wikiLink = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/;
const link = (text) => wikiLink.exec(text)?.[1].trim() || '';
const unlink = (text) => text.replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, '$1');

export function parseIndex(text) {
  const groups = [];
  let group = null;
  for (const line of linesOf(text)) {
    const head = /^##\s+(.*)$/.exec(line);
    if (head) {
      const area = link(head[1]);
      group = { name: area || head[1].trim(), isArea: Boolean(area), projects: [] };
      groups.push(group);
      continue;
    }
    const item = /^[-*]\s+(.*)$/.exec(line);
    if (item && group) {
      const name = link(item[1]);
      if (!name) continue;
      const about = item[1].split(/\s[—–-]\s/).slice(1).join(' — ').trim();
      group.projects.push({ name, about, delegated: /\[delegated\]/i.test(item[1]) });
    }
  }
  return groups;
}

export function parseCause(text) {
  const id = /^id:[ \t]*([a-z0-9]+(?:-[a-z0-9]+)*)[ \t]*$/m.exec(text)?.[1];
  if (!id) return null;
  const membership = /^areas:[ \t]*(.*)$/m.exec(text)?.[1] || '';
  const areas = [...membership.matchAll(new RegExp(wikiLink, 'g'))].map((match) => match[1].trim());
  return { id, areas };
}

export function parseProjectStatus(text) {
  return (/^Status:\s*([a-z]+)/im.exec(text.slice(0, 600))?.[1] || 'active').toLowerCase();
}

export function parseProjectRepo(text) {
  const line = /^repo:\s*`?([^`\s,]+)`?/im.exec(text.slice(0, 3000));
  return line ? line[1].replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '') : '';
}

const ddmmyyyy = (text) => {
  const date = /(\d{2})-(\d{2})-(\d{4})/.exec(text);
  return date ? new Date(Number(date[3]), Number(date[2]) - 1, Number(date[1]), 12).getTime() : 0;
};

export function parsePerson(text) {
  const contacted = /^Last contacted:\s*(.*)$/im.exec(text)?.[1] || '';
  const threads = (/^Open threads:\s*(.*)$/im.exec(text)?.[1] || '').trim();
  const nothing = !threads || /^(none|nothing)\b/i.test(threads);
  const role = unlink(/^role:\s*(.*)$/im.exec(text)?.[1] || '').trim();
  const status = unlink((/^Status:\s*(.*)$/im.exec(text.slice(0, 1500))?.[1] || '').trim());
  let group = nothing ? 'none' : 'move';
  let waitsFor = '';
  if (/^your move/i.test(status)) group = 'move';
  else if (/^keep warm/i.test(status)) group = 'warm';
  else if (/^waiting/i.test(status)) {
    group = 'waiting';
    waitsFor = status.replace(/^waiting\s*(for)?\s*:?\s*/i, '');
  } else if (/^nothing open|^dormant/i.test(status)) group = 'none';
  return { about: threads ? `Open: ${unlink(threads)}` : role, open: !nothing, group, waitsFor, contacted: ddmmyyyy(contacted) };
}

export function parseSomeday(text) {
  const items = [];
  let parked = false;
  linesOf(text).forEach((line, lineIndex) => {
    if (/^##\s/.test(line)) parked = /parked/i.test(line);
    const item = /^[-*]\s+(.*)$/.exec(line);
    if (!item) return;
    const text = unlink(item[1]).replace(/\*\*/g, '').trim();
    items.push({ text, short: text.split(/(?<=[.!?])\s/)[0].slice(0, 140), parked, lineIndex });
  });
  return items;
}

// Use the numbered lines under Order, or the whole file in earlier versions.
export function parseRanks(text) {
  const out = new Map();
  const lines = linesOf(text);
  const start = lines.findIndex((line) => /^##\s+Order\b/i.test(line));
  let section = lines;
  if (start >= 0) {
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => /^#{1,2}\s/.test(line));
    section = end < 0 ? rest : rest.slice(0, end);
  }
  for (const line of section) {
    const item = /^\s*\d+[.)]\s+\**\[\[([^\]|]+)(?:\|[^\]]+)?\]\]\**\s*(?:[—–:-]\s*)?(.*)$/.exec(line);
    if (!item) continue;
    const name = item[1].trim();
    if (!out.has(name)) out.set(name, { rank: out.size + 1, goal: unlink(item[2]).replace(/\*\*/g, '').trim() });
  }
  return out;
}

export function parseNextActions(text) {
  const out = [];
  let project = '';
  for (const line of linesOf(text)) {
    const head = /^##\s+(.*)$/.exec(line);
    if (head) {
      project = unlink(head[1]).trim();
      continue;
    }
    const item = /^[-*]\s+\[ \]\s+(.*)$/.exec(line);
    if (item) out.push({ project, text: item[1].trim(), show: unlink(item[1]).trim() });
  }
  return out;
}
