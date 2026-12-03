// The app's own tools for a thread (open_repo, show_file, spin_off, the stack, the Pi …),
// described without any provider's SDK (mcptools.js).

import { defineServer, defineTool, ok, fail } from './mcptools.js';

// The app's own tools for a thread, free of any provider's SDK (mcptools.js); the
// provider adapter turns them into what its agent takes. `spinOff` starts a new thread.
export async function buildAppServer({ spinOff, stackTools, repoTools, showFile, piShell, moveEvent, useDocument, continueLater, markPressing, rerunBrain }) {
  const { z } = await import('zod');
  const tool = defineTool;
  return defineServer({
    name: 'app',
    version: '1.0.0',
    instructions: 'Tools of Florian\'s inbox app itself.',
    tools: [
      ...(repoTools ? [
        tool('open_repo', 'Open one of Florian\'s GitHub repos to work in it during this turn: the app clones or updates it and puts this thread on its own branch. Call it before reading or changing the code, in every turn that needs the code. Most repos take one thread at a time; a repo whose .app/repo.json says "parallel": true lets threads work side by side, each in a worktree of its own. If the repo is in use, this waits a few minutes; after that the turn is parked: end it with one line, and the app starts it again by itself the moment the repo is free. Set exclusive: true when the work needs nobody else working in the repo at the same time: a migration, renaming or moving folders, a dependency upgrade, changing .app/repo.json, writing into a shared read-only folder. Take it on your own judgement, without asking Florian, and say in your reply that you took it and why. Returns the folder to work in.',
          {
            repo: z.string().optional().describe('owner/name or just the name (owner fburgerdev); leave out for this thread\'s own repo'),
            exclusive: z.boolean().optional().describe('Hold the repo alone: other threads wait until this turn ends. Only for work that needs the repo quiet.'),
          },
          async ({ repo, exclusive }) => {
            try {
              const r = await repoTools.open(repo, { exclusive: exclusive === true });
              const shared = r.shared && (r.shared.readonly.length || r.shared.addonly.length)
                ? ` Shared folders, the same for every thread: ${[...r.shared.readonly.map((p) => `${p} (read-only${r.exclusive ? ', open to you while you hold the repo alone' : ''})`), ...r.shared.addonly.map((p) => `${p} (add-only: new files go in, an existing file is never changed or deleted)`)].join(', ')}.`
                : '';
              const how = r.parallel ? (r.exclusive ? ' You hold this repo alone until the turn ends; other threads wait.' : ' Other threads may work in this repo at the same time, each in a worktree of its own; this one is yours.') : '';
              return ok(`Opened ${r.full} at ${r.dir}, on the branch ${r.branch} (made from ${r.base}).${how}${shared} Work only inside that folder: start shell commands with cd "${r.dir}". Commit as you go with clear messages. Do not push, merge or switch branches yourself: when the turn ends the app commits whatever you left uncommitted, pushes this branch, runs the repo's tests and, if they pass, merges it into main by itself. End the turn only with work that may go live.`);
            } catch (err) { return fail(err); }
          }),
        tool('list_repos', 'List Florian\'s GitHub repos.', {}, async () => {
          try { return ok((await repoTools.list()).join('\n') || 'No repos found.'); } catch (err) { return fail(err); }
        }),
        tool('github_rename_repo', 'Rename one of Florian\'s GitHub repos. Only when Florian asks for it. GitHub forwards the old address; the app moves its own copy and the threads that use it.',
          { repo: z.string().describe('owner/name or name'), new_name: z.string().describe('the new name, without the owner') },
          async (args) => { try { return ok(`Renamed to ${await repoTools.rename(args)}.`); } catch (err) { return fail(err); } }),
        tool('github_create_repo', 'Create a new GitHub repo for Florian. Only after he agreed in this thread, to the repo and to its name (lowercase with hyphens: what it is first, then a very concise description, e.g. "website-mensa-mail", "ytvideo-gtd-framework"). Private unless he says otherwise. Open it with open_repo afterwards.',
          { name: z.string(), private: z.boolean().optional(), description: z.string().optional() },
          async (args) => { try { return ok(`Created ${await repoTools.create(args)}. Open it with open_repo to work in it.`); } catch (err) { return fail(err); } }),
        tool('github_describe_repo', 'Set the description of one of Florian\'s GitHub repos.',
          { repo: z.string(), description: z.string() },
          async (args) => { try { return ok(`Description of ${await repoTools.describe(args)} set.`); } catch (err) { return fail(err); } }),
      ] : []),
      ...(piShell ? [tool('pi_shell', 'Run a shell command on Florian\'s Raspberry Pi, which is yours to administer: install and update software, read logs, manage the app\'s services (systemctl --user ... app-ai), check disk and memory. Runs as the user florian with passwordless sudo, in bash, from the home folder. Commands that would wipe a disk, delete a system or home folder, reboot it, or cut off SSH or Tailscale are refused until Florian has agreed in the thread; then call again with confirmed: true. Returns the exit code and the output.',
        { command: z.string().describe('The bash command'), confirmed: z.boolean().optional().describe('Only after Florian agreed to a command that was refused'), timeout_minutes: z.number().optional().describe('Up to 60; default 10') },
        async (args) => { try { return ok(await piShell(args)); } catch (err) { return fail(err); } })] : []),
      ...(showFile ? [tool('show_file', 'Show Florian a file a script or a build made: it is copied into this thread\'s artifacts folder and appears in the thread. It takes a file on the workbench, in the artifacts folder, or in the repo this turn opened (a PDF built there). Files you write into the artifacts folder with your file tools are shown already; a file a command copies there is not, so pass it here. Only once this answers "Shown to Florian" is the file in the thread. Only for files he should see: never for libraries, scripts or intermediate files.',
        { path: z.string().describe('The file, absolute or relative to the workbench'), name: z.string().optional().describe('The name he sees, if different from the file\'s; a name he would recognise') },
        async (args) => { try { return ok(await showFile(args)); } catch (err) { return fail(err); } })] : []),
      ...(useDocument ? [tool('use_document', "Decrypt one of Florian's encrypted documents (a file in the vault's Files/ folder whose name ends in .age: a certificate, a contract, his signature) onto this thread's workbench, for a script that needs it (putting his signature into a form, attaching a certificate). Returns the path of the decrypted copy, which is deleted when the turn ends. Hand it to the script; do not read it yourself unless the task needs its content, and never copy what it holds into a reply or a file. To send a document by mail, use an `attach: Files/….age` line instead: the app decrypts it when the mail goes out.",
        { path: z.string().describe('The document in the vault, like "Files/2026-11-14 Unterschrift Florian Burger.png.age"') },
        async (args) => { try { return ok(await useDocument(args)); } catch (err) { return fail(err); } })] : []),
      ...(moveEvent ? [tool('move_event', 'Move one of the app\'s events (the threads in Events, made from his calendar) to a new time. Call it as soon as Florian says an entry was postponed, moved or brought forward, in any thread, so Events shows the new time at once and the briefing opens by it. Without `event`, in an event\'s own thread, it moves that one. It changes only the app; it does not change Google Calendar.',
        {
          event: z.string().optional().describe('The event\'s thread id, or words from its title ("Blom"); leave out in the event\'s own thread'),
          start: z.string().describe('The new start, ISO 8601 with offset'),
          end: z.string().optional().describe('The new end; left out, the event keeps its length'),
          where: z.string().optional().describe('The new place, if that changed too'),
        },
        async (args) => { try { return ok(moveEvent(args)); } catch (err) { return fail(err); } })] : []),
      ...(continueLater ? [tool('continue_later', 'Have the app start a new turn in this thread by itself after `minutes`, to carry on with work that cannot finish in this turn because something is still running or not ready yet (a render, a build, an install, a long test run, a job on the Pi). Start such a job so it outlives this turn (in the background, writing to a log file) before you call this; then end the turn with one or two lines on where it stands. Use it instead of asking Florian to say "go on", "continue" or "try again". Do not use it to wait for Florian, and do not call it again if nothing has moved since your last look.',
        {
          minutes: z.number().describe('When to look again, in minutes (1 to 60): about how long the job still needs'),
          why: z.string().describe('What you are waiting for, in a few words ("the v14 render", "npm install on the Pi")'),
        },
        async (args) => { try { return ok(await continueLater(args)); } catch (err) { return fail(err); } })] : []),
      ...(rerunBrain ? [tool('run_brain_update_again', 'Run the brain update again in this thread, after it failed or when Florian asks for it ("retry"). It starts once this turn has ended; end the turn right after calling it, with one short line.',
        {},
        async () => { try { return ok(await rerunBrain()); } catch (err) { return fail(err); } })] : []),
      ...(markPressing ? [tool('mark_pressing', 'In a thread answering a mail: say whether the reply has to go out today. A pressing reply reaches Florian even while he focuses on one project or on deep work; any other waits for Catch-up. Pressing means: a deadline today or tomorrow, a call or meeting with the sender today, or the sender already waiting longer than they should. Not pressing just because it is polite to answer soon. Call it once, after reading the mail, with a one-line reason he sees beside the thread ("call with her at 15:00"); call it again with pressing false if that changes.',
        {
          pressing: z.boolean().describe('true when the reply has to go out today'),
          why: z.string().describe('One short line, the reason'),
        },
        async (args) => { try { return ok(markPressing(args)); } catch (err) { return fail(err); } })] : []),
      ...(stackTools ? [
        tool('stack_task', 'Start a subthread of this thread\'s stack: a hidden thread that builds one task in the repo, in a worktree of its own, from this brief alone (it does not see this conversation). Its branch goes into the stack\'s branch, and once every task is in and a turn of yours ends, the stack goes into main by itself. Use it when Florian wants features built and they split into parts that can be built side by side. Cut the parts along the code\'s boundaries (the architecture docs, where the repo has them) so no two tasks change the same files; a part that reshapes what others build on (a rename, a migration) is a task of its own that the others wait for. At most three run at once; more wait their turn. You write no code for the tasks yourself.',
          {
            title: z.string().describe('A short name, at most six words'),
            goal: z.string().describe('What to build and why, complete enough for a thread that knows nothing else: the behaviour wanted, the constraints Florian named, where it fits'),
            files: z.array(z.string()).optional().describe('The files and folders this task owns, as paths or globs ("server/talk.ts", "client/**"); changes outside them are reported to you'),
            done: z.string().optional().describe('What counts as done: what works, which tests pass'),
            repo: z.string().optional().describe('owner/name or name; leave out for this thread\'s repo'),
          },
          async (args) => { try { return ok(await stackTools.task(args)); } catch (err) { return fail(err); } }),
        tool('stack_message', 'Write to one of this stack\'s subthreads: answer what it asked in its report, correct it, or give a stuck one another try. It works on it at once.',
          { task: z.string().describe('The task\'s title (or part of it)'), text: z.string().describe('What it should know or do') },
          async (args) => { try { return ok(await stackTools.message(args)); } catch (err) { return fail(err); } }),
        tool('stack_drop', 'Give up one of this stack\'s tasks: it stops, and its work stays out of the stack.',
          { task: z.string().describe('The task\'s title (or part of it)') },
          async (args) => { try { return ok(await stackTools.drop(args)); } catch (err) { return fail(err); } }),
        tool('stack_status', 'Where this thread\'s stack stands: each task, its state and its last report.', {},
          async () => { try { return ok(await stackTools.status()); } catch (err) { return fail(err); } }),
        tool('stack_wait', 'Wait for the stack: this thread stays at work, out of Florian\'s inbox, until a subthread finishes; then the app starts a turn here with its report. Call it after starting tasks when you have nothing for Florian yet, then end the turn.', {},
          async () => { try { return ok(await stackTools.wait()); } catch (err) { return fail(err); } }),
      ] : []),
      tool('spin_off', 'Start a new thread that begins as a copy of this conversation and works on one task by itself. Use it only when Florian asks in his message for something to be spun off into its own thread or task. The new thread sees the conversation so far and its files, then gets `task` as its instruction, so write `task` to stand alone: what to do, what to hand back, and what to leave to this thread.',
        { title: z.string().describe('A short name for the new thread, at most eight words'), task: z.string().describe('The complete instruction for the new thread') },
        async (args) => {
          try {
            return { content: [{ type: 'text', text: await spinOff(args) }] };
          } catch (err) {
            return { content: [{ type: 'text', text: err.message }], isError: true };
          }
        }),
    ],
  });
}
