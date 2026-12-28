// What a turn may do, decided here in code, not by asking: nobody is sitting at a prompt.
//   thread   reads the vault, searches the web, writes only into its artifacts folder
//            (what Florian sees) and its workbench, and runs commands on the workbench
//            (scripts that fill a PDF, edit a Word file); once it has opened a repo, also
//            writes and runs commands in that repo. A brain update's thread (`vaultWrite`)
//            also writes the vault, outside its protected paths, while its turn holds it
//   extract  the brain update: reads and writes the vault, no web, no git history
//   plain    no tools at all (used to turn a reply into something to listen to)
//   lookup   like plain, but it may search and read the web
//
// The rules (which folders, which commands) are the app's. The tool names they are
// written against (Read, Write, Edit, Bash …) are Claude Code's, the agent behind the
// Claude provider; another provider maps its own tools or sandbox onto the same rules
// (docs/providers.md).

import fs from 'node:fs';
import path from 'node:path';
import { withEnv } from './secrets.js';
import { isToolServer } from './mcptools.js';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS']);
const FREE_TOOLS = new Set(['WebSearch', 'WebFetch', 'TodoWrite', 'Agent', 'Task', 'Skill', 'ToolSearch', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'BashOutput', 'KillShell', 'KillBash', 'Monitor']);
export const NEVER = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'CronCreate', 'CronDelete', 'CronList'];
const GIT_HISTORY = /\bgit\b[^|;&\n]*\b(commit|push|pull|fetch|reset|rebase|checkout|switch|restore|clean|stash|merge|branch|remote|config)\b/;

// In a repo, Claude commits on its own branch; pushing, switching branches and throwing
// work away are the app's and Florian's.
const REPO_FORBIDDEN = [
  [/\bgit\b[^|;&\n]*\bpush\b/, 'Do not push yourself: when the turn ends the app pushes this thread\'s branch, tests it and merges it into main by itself.'],
  [/\bgit\b[^|;&\n]*\b(switch|worktree)\b|\bgit\b[^|;&\n]*\bcheckout\b(?![^|;&\n]*\s--\s)/, 'Stay on this thread\'s branch: the app manages branches. To undo changes to a file use "git restore <file>".'],
  [/\bgit\b[^|;&\n]*\b(reset\s+--hard|branch\s+-[dD]|remote\s+(add|remove|rm|rename|set-url|set-head|set-branches|prune|update)\b|filter-branch|clean\s+-[a-z]*f)/, 'That git command can lose work or change the repo\'s setup; the app does not allow it.'],
  [/\bgh\b[^|;&\n]*\b(repo\s+(delete|rename|archive)|pr\s+(merge|create))/, 'Use the app\'s GitHub tools; deleting a repo is not possible at all.'],
];

// The app is a node.exe like every dev server a thread starts, so a command that stops
// processes by name or by a pattern over all of them stops the app too, and every turn
// with it. On 30-11-2026 a thread cleaned up its test server with "every node.exe whose
// command line has server\index.js, except app-ai\server", and the app (started as the
// relative "node server\index.js") went down three times. So a thread stops only what it
// started: by the PID it got, or by the port it listens on, never the app's own ports.
const OWN_PORTS = [4317, 4400, 4600]; // the app and the default companion ports for Video Kit and Code Kit
const KILL_VERB = /\b(Stop-Process|spps|taskkill|pkill|killall|kill)\b|\.Kill\s*\(|\bTerminate\s*\(|\bcall\s+terminate\b/i;
const BROAD_SELECT = /\b(Win32_Process|Get-WmiObject|gwmi|Get-CimInstance|gcim|Get-Process|gps|ps|tasklist|wmic|pgrep|pidof)\b|\/IM\b|-(Process)?Name\b|\bpkill\b|\bkillall\b/i;
const STOP_RIGHT = 'Stop only the process you started: by the PID you got when you started it (PowerShell: $p = Start-Process node -ArgumentList ... -PassThru, later Stop-Process -Id $p.Id; Bash: cmd & echo $! , later kill <pid>), or by the port it listens on (Get-NetTCPConnection -LocalPort <port> -State Listen). Never by name or by searching all processes: Florian\'s app is a node.exe too, and stopping it ends every running turn.';
export function killRefusal(command, { ports = OWN_PORTS, pid = process.pid } = {}) {
  const c = String(command || '');
  if (!KILL_VERB.test(c)) return null;
  if (BROAD_SELECT.test(c)) return `That would stop processes by name or by a search over all of them, which takes down Florian's app. ${STOP_RIGHT}`;
  const own = [...ports, pid].find((n) => new RegExp(`(^|\\D)${n}(\\D|$)`).test(c));
  if (own) return `${own} is the app itself (or its Video Kit or Code Kit); a thread never stops it. ${STOP_RIGHT}`;
  return null;
}

function isInside(file, root) {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Whether a shell command starts by going into `dir` (or a folder inside it):
// `cd "<dir>"`, `Set-Location`, `pushd`. That is where a thread without a repo runs its
// scripts. It is a rule Claude is held to, not a sandbox: a script can still reach
// other folders, so the vault's own safety net (stray changes are thrown away) stays.
export function startsIn(command, dir) {
  const m = /^\s*(?:cd|chdir|pushd|Set-Location|Push-Location|sl)\s+(?:\/d\s+)?(?:-(?:Literal)?Path\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/i.exec(String(command || ''));
  if (!m) return false;
  let p = m[1] || m[2] || m[3];
  // Git Bash writes C:\Users as /c/Users.
  const drive = /^\/([a-zA-Z])\/(.*)$/.exec(p);
  if (drive && process.platform === 'win32') p = `${drive[1]}:/${drive[2]}`;
  return isInside(path.resolve(p), dir);
}

export function allow(input) {
  return { behavior: 'allow', updatedInput: input };
}

export function deny(message) {
  return { behavior: 'deny', message };
}

// What the file tools may do in a repo's shared folders (repos.js): read-only ones are
// written only by an exclusive turn, add-only ones take new files but no change to an
// existing one, and the repo's settings file is changed only by an exclusive turn.
// Shell commands are not checked here; Windows' access rules and the check at the end of
// the turn hold them. Returns a reason to refuse, or null.
export function sharedRefusal(file, rules) {
  if (!rules || rules.exclusive) return null;
  if (rules.parallel && rules.settingsFile && path.resolve(file).toLowerCase() === path.resolve(rules.settingsFile).toLowerCase()) {
    return 'The repo\'s settings (.app/repo.json) are changed only with the repo to yourself: open it again with open_repo and exclusive: true.';
  }
  if ((rules.readonly || []).some((d) => isInside(file, d))) return 'That folder is shared by every thread in this repo and read-only: nothing in it is changed, added or deleted, except by a turn that holds the repo alone (open_repo with exclusive: true).';
  if ((rules.addonly || []).some((d) => isInside(file, d)) && fs.existsSync(file)) return 'That folder is shared by every thread in this repo and add-only: new files go in, but a file already there is never changed or deleted. Write a new file with a new name (a new version number), or work on a copy in a folder of this worktree.';
  return null;
}

// Builds the function the SDK calls before every tool use that needs a decision.
export function buildPolicy({ mode, cwd, artifactsDir, workDir = '', readDirs = [], protectedPaths = [], shell = false, artifactsShell = false, google = false, odysseus, repoDir = () => null, reposDir = '', repoRoots = [], repoShared = () => null, secretsKey = '', vaultWrite = false }) {
  const readable = [cwd, artifactsDir, workDir, ...readDirs, reposDir, ...repoRoots].filter(Boolean);
  const browserTools = mode === 'thread' && isToolServer(odysseus)
    ? new Set(odysseus.tools.map(tool => `mcp__odysseus__${tool.name}`))
    : new Set();
  const target = (input) => {
    const p = input.file_path || input.notebook_path || input.path;
    return p ? path.resolve(cwd, String(p)) : null;
  };

  return async (toolName, input) => {
    if (WRITE_TOOLS.has(toolName)) {
      const file = target(input);
      if (!file) return deny('No file path given.');
      if (mode === 'thread') {
        if (isInside(file, artifactsDir)) return allow(input);
        if (workDir && isInside(file, workDir)) return allow(input);
        const repo = repoDir();
        if (repo && isInside(file, repo)) {
          if (isInside(file, path.join(repo, '.git'))) return deny('The .git folder is the app\'s to manage.');
          const refused = sharedRefusal(file, repoShared());
          return refused ? deny(refused) : allow(input);
        }
        // A shared store reached by its own path rather than through the worktree's link.
        const rules = repo ? repoShared() : null;
        if (rules && [...(rules.readonly || []), ...(rules.addonly || [])].some((d) => isInside(file, d))) {
          const refused = sharedRefusal(file, rules);
          return refused ? deny(refused) : allow(input);
        }
        if ((reposDir && isInside(file, reposDir)) || repoRoots.some((r) => r && isInside(file, r))) return deny('Open that repo with open_repo first: only the repo this thread holds can be changed, in the folder open_repo names.');
        if (vaultWrite && isInside(file, cwd)) {
          if (isInside(file, path.join(cwd, '.git'))) return deny('The .git folder is the app\'s to manage.');
          for (const p of protectedPaths) {
            if (isInside(file, path.join(cwd, p))) return deny(`"${p}" is Florian's own or written by the app; it is never edited here.`);
          }
          return allow(input);
        }
        return deny(
          `Threads in this app cannot write there. Write files only into the artifacts folder: ${artifactsDir}. ` +
          'The vault is written by the brain update, which Florian starts himself.',
        );
      }
      if (!isInside(file, cwd)) return deny('The brain update writes only inside the vault.');
      for (const p of protectedPaths) {
        if (isInside(file, path.join(cwd, p))) return deny(`"${p}" is Florian's own or shared; the brain update never writes it.`);
      }
      return allow(input);
    }

    if (READ_TOOLS.has(toolName)) {
      const file = target(input);
      if (!file || readable.some((root) => isInside(file, root))) return allow(input);
      return deny('That path is outside the vault and this thread\'s folders.');
    }

    if (FREE_TOOLS.has(toolName)) {
      if (mode === 'extract' && (toolName === 'WebSearch' || toolName === 'WebFetch')) {
        return deny('The brain update works only from the transcripts and the vault.');
      }
      return allow(input);
    }

    if (SHELL_TOOLS.has(toolName)) {
      if (mode === 'thread') {
        const killing = killRefusal(input.command);
        if (killing && (toolName === 'Bash' || toolName === 'PowerShell')) return deny(killing);
        const repo = repoDir();
        if (repo) {
          const command = String(input.command || '');
          for (const [pattern, why] of REPO_FORBIDDEN) if (pattern.test(command)) return deny(why);
          return allow(input);
        }
        if (shell) return allow(input);
        const bench = workDir || artifactsDir;
        if (!artifactsShell || !bench) return deny('Shell commands work only in a repo: call open_repo first. Otherwise they are turned off for threads in this app.');
        // Without a repo: scripts on the thread's own files, run from its workbench.
        if (toolName !== 'Bash' && toolName !== 'PowerShell') return allow(input); // the output of a command already allowed, or stopping it
        const command = String(input.command || '');
        if (/(^|[\s;&|(])(git|gh)(\.exe)?\s/i.test(command)) return deny('No git here: the vault is the app\'s to manage, and code lives in repos. Call open_repo to work in one.');
        if (!startsIn(command, bench)) return deny(`Without a repo, commands run on this thread's workbench: start the command with cd "${bench}". Keep scripts, libraries and everything made on the way there, and hand the finished file over with show_file: a file a command puts into the artifacts folder is not shown. Never write into the vault.`);
        // Florian's secrets, as APP_SECRET_<NAME> for this command only (a form a script
        // fills). Only a path to a file holding them goes in front of the command.
        if (secretsKey) return allow({ ...input, command: withEnv(command, secretsKey, toolName) });
        return allow(input);
      }
      const command = String(input.command || '');
      if (GIT_HISTORY.test(command)) {
        return deny('Do not use git here beyond "git mv" and "git rm": the app commits and pushes when you finish.');
      }
      return allow(input);
    }

    // Gmail and Calendar: the app's own tools, which can read, draft and add, never send.
    if (toolName.startsWith('mcp__google__')) {
      return mode === 'thread' && google ? allow(input) : deny('Gmail and Calendar are not connected in this app.');
    }

    if (browserTools.has(toolName)) return allow(input);

    // The app's own tools for a thread (spinning off another thread).
    if (toolName.startsWith('mcp__app__')) {
      return mode === 'thread' ? allow(input) : deny('That is only available in a thread.');
    }

    return deny(`${toolName} is not available in this app.`);
  };
}
