// What a tool call looks like in the interface: one short line per call.
// The names it knows are Claude Code's tools; a provider with other tool names maps
// them before calling describeTool (docs/providers.md).

import path from 'node:path';

// A shell command as Florian can read it in one line: the leading `cd` into the
// workbench or repo goes (every command starts with one, and its long path filled the
// line), and the absolute paths left are cut to the part that says something: relative
// to the folder the thread works in, after the thread's id (work/…, artifacts/…), inside
// a repo, or else the last two folders.
export function shortCommand(command, cwd = '') {
  let c = String(command || '').trim();
  const cdLead = /^\s*(?:cd|chdir|pushd|Set-Location|Push-Location|sl)\s+(?:\/d\s+)?(?:-(?:Literal)?Path\s+)?(?:"[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;|\n)\s*/i;
  while (cdLead.test(c)) c = c.replace(cdLead, '');
  const norm = (p) => p.replace(/\\/g, '/').replace(/^\/([a-z])\//i, '$1:/').replace(/\/+$/, '');
  const base = norm(String(cwd || '')).toLowerCase();
  const shorten = (p) => {
    const n = norm(p);
    if (base && (n.toLowerCase() === base)) return '.';
    if (base && n.toLowerCase().startsWith(`${base}/`)) return n.slice(base.length + 1);
    let m = /\/threads\/[^/]+\/((?:work|artifacts)(?:\/.*)?)$/i.exec(n);
    if (m) return m[1];
    m = /\/repos\/[^/]+\/[^/]+\/(.+)$/i.exec(n);
    if (m) return m[1];
    m = /\/repos\/[^/]+\/([^/]+)$/i.exec(n);
    if (m) return m[1];
    const parts = n.split('/').filter(Boolean);
    return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : n;
  };
  // Quoted absolute paths first (they may hold spaces), then bare ones.
  c = c.replace(/(["'])((?:[A-Za-z]:[\\/]|\/[a-z]\/|~\/|\/(?:home|Users|tmp|var|opt|srv)\/)[^"']*)\1/g, (_, q, p) => {
    const s = shorten(p);
    return /\s/.test(s) ? `${q}${s}${q}` : s;
  });
  c = c.replace(/(^|[\s=(])((?:[A-Za-z]:[\\/]|\/[a-z]\/|~\/|\/(?:home|Users|tmp|var|opt|srv)\/)[^\s"';&|)]*)/g, (_, pre, p) => pre + shorten(p));
  return c.replace(/\s*\n\s*/g, ' ⏎ ').replace(/[ \t]+/g, ' ').trim();
}

// A short line for the interface saying what a tool call does.
export function describeTool(name, input = {}, cwd = '') {
  const rel = (p) => {
    if (!p) return '';
    const r = path.relative(cwd, path.resolve(cwd, String(p)));
    return (r.startsWith('..') ? path.basename(String(p)) : r).split(path.sep).join('/');
  };
  const clip = (s, n = 90) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
  switch (name) {
    case 'Read': return `Read ${rel(input.file_path)}`;
    case 'Write': return `Wrote ${rel(input.file_path)}`;
    case 'Edit':
    case 'MultiEdit': return `Edited ${rel(input.file_path)}`;
    case 'Glob': return `Looked for files matching ${clip(input.pattern, 60)}`;
    case 'Grep': return `Searched the vault for "${clip(input.pattern, 60)}"`;
    case 'WebSearch': return `Searched the web for "${clip(input.query, 70)}"`;
    case 'WebFetch': {
      try { return `Read ${new URL(String(input.url)).hostname}`; } catch { return 'Read a web page'; }
    }
    case 'Bash':
    case 'PowerShell': return `Ran ${clip(shortCommand(input.command, cwd) || input.description || 'a command', 110)}`;
    case 'mcp__app__pi_shell': return `Ran on the Pi: ${clip(shortCommand(input.command, cwd) || 'a command', 100)}`;
    case 'Agent':
    case 'Task': return `Started a helper: ${clip(input.description || 'subtask', 70)}`;
    case 'mcp__app__open_repo': return `Opened the repo ${input.repo || ''}`.trim();
    case 'mcp__app__list_repos': return 'Listed the repos';
    case 'mcp__app__github_rename_repo': return `Renamed the repo ${input.repo} to ${input.new_name}`;
    case 'mcp__app__github_create_repo': return `Created the repo ${input.name}`;
    case 'mcp__app__github_describe_repo': return `Described the repo ${input.repo}`;
    case 'mcp__app__spin_off': return `Spun off a thread: ${clip(input.title, 60)}`;
    case 'mcp__app__stack_task': return `Started the subthread "${clip(input.title, 60)}"`;
    case 'mcp__app__stack_message': return `Wrote to the subthread "${clip(input.task, 60)}"`;
    case 'mcp__app__stack_drop': return `Dropped the subthread "${clip(input.task, 60)}"`;
    case 'mcp__app__stack_status': return 'Looked at the stack';
    case 'mcp__app__stack_wait': return 'Waits for the stack';
    case 'mcp__app__move_event': return `Moved ${input.event ? `the event "${clip(input.event, 50)}"` : 'this event'} in Events`;
    case 'mcp__app__run_brain_update_again': return 'Runs the brain update again';
    case 'mcp__app__mark_pressing': return input.pressing ? `Marked the reply as pressing: ${clip(input.why || '', 60)}` : 'Marked the reply as not pressing';
    case 'mcp__app__continue_later': return `Carries on by itself in ${Math.round(Number(input.minutes) || 10)} min: ${clip(input.why || 'work still running', 60)}`;
    case 'mcp__google__gmail_search': return `Searched your mail for "${clip(input.query, 70)}"`;
    case 'mcp__google__gmail_read_thread': return 'Read a mail thread';
    case 'mcp__google__gmail_download_attachment': return 'Downloaded a mail attachment';
    case 'mcp__google__calendar_list': return 'Looked at your calendar';
    case 'mcp__google__calendar_create': return `Added to your calendar: ${clip(input.title, 60)}${input.guests?.length ? `, inviting ${clip(input.guests.join(', '), 60)}` : ''}`;
    case 'TodoWrite':
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'TaskList':
    case 'TaskGet':
    case 'ToolSearch': return null;
    default: return name;
  }
}
