# The manual

Everything the app does, feature by feature. What it is, how to install it and which setup step is needed for what: the [README](../README.md).

## The screen

- **The top bar** is always there: the inbox button with the number waiting, Focus, the daily reports, which computer does the work, what Claude used today, Video Kit, Code Kit, Talk, Search and Settings.
- **The inbox** is out of the way until you want it: move the pointer to the left edge of the window and it slides in; move away and it leaves. Alt+L or the inbox button does the same, and "Keep open" at its top makes it a fixed column.
- **The outline** on the right: projects and areas, People and Someday (see "The outline" below).
- **Settings** opens as a window: General (light or dark, the colour of what is yours, the size of the text, what quick select starts on, sleep time), Layout (which parts of the page show, the order of the buttons, your own reply buttons), Queue (what the queue has learned), Shortcuts (the keys with Alt can be changed), Connections (Google, calling by phone), Stats, System (version and updates, backup to GitHub, where the app runs). Stats show the last count at once, with its time, and count again in the background at most every five minutes.
- **Layout** (Settings → Layout) switches off what you do not use: buttons of the top bar, the reply box and the thread's header, parts of the inbox drawer, the right bar or its parts, the key hints. **Pick on the page** outlines everything that can go; click a part to hide it, a faded one to bring it back. Saved with the app's state, so laptop, Pi and phone look the same; keys keep working.

## Search and commands

**Ctrl+K** (or the magnifying glass in the top bar, or Alt+P) opens one box for getting anywhere:

- **A thread by its name**, done and archived ones included. Those waiting for you come first.
- **A thread by something that was said in it**: type a few words, and a moment later the threads whose conversation holds all of them are listed under "Said in a thread", each with the place. Opening one jumps to that place.
- **A command**: New thread, Requeue, Done, Update the brain, Daily reports, Focus, any tab of the settings, Pick on the page.

Arrow keys move, Enter opens, Esc closes. With nothing typed it shows the threads you touched last.

## Arranging the page

Beyond switching parts off, these are yours to arrange. All are saved with the app's state, so every device agrees.

- **The order of the buttons** (Settings → Layout → Order of the buttons): the top bar, the reply box and the thread header. Drag a button, or move it with the arrows on it. "↔ gap" is the empty space: what stands after it sits on the right. "The app's own order" puts a row back. A button the app gains later appears behind the one it follows in the app's own order.
- **Your own reply buttons** (same tab): up to eight, each with what it says and what it sends ("Build" → "Build it."). They stand next to Send and send their text with one click, like Agree; what you typed stays in the box.
- **The keys with Alt** (Settings → Shortcuts): "Change", then press a letter or a digit. A key you give to one action is taken from the one that had it, which then shows "no key". The hints on the buttons follow. Enter, Ctrl+Enter, Alt+Enter, Y / N, Ctrl+K and Esc are fixed.
- **The look** (Settings → General): besides light or dark (per device), the colour of what is yours (amber, orange, rose or lime; the other colours each mean a state) and the size of the text in a thread.

## Answering with buttons

- **A question in "Your move"** carries the answers Claude offers as buttons (Yes / No, or named ones). A click only picks one; clicking it again takes it back.
- **What you picked** shows over the reply box, and Send reads "Send 2 answers". Enter or Send sends them, with or without text. Picks you have not sent are kept on that device.
- **Yes to all** stands on a block with three or more yes-or-no lines.
- **Yes / No on a line for your lists** counts for the brain update as soon as you click it, sent or not, so you can click and press Done. It goes to Claude with your next message.
- **Agree** shows when nothing is typed or picked and the reply has no buttons of its own. It sends "Agree, go ahead." and never counts as a Yes to a line.
- **Done** with a picked answer keeps it for the brain update and closes the thread without a reply.

## The queue

The inbox shows what is waiting under **Next up**. The order is not oldest-first: a small model ranks what is waiting, from two things.

- **What it has learned.** Every choice you make is recorded: what you reply to, requeue, close, drag, spin off, open by hand instead of what was offered, which cards you accept or decline, and the reasons you give. Every 30 choices a model rewrites a short profile from the whole record, summed up per kind and one line per thread, as patterns of kinds, projects and times rather than single threads. You can read and correct it: Settings → Queue. Lines you add or change there are yours: they are kept as you wrote them.
- **Otherwise:** things with a date or that block others first, then what has waited longest, kinds mixed.

The order is worked out in the background, so moving on never waits for a model. Under the heading you see in a few words why the first one is first. You can always click any thread yourself.

**Drag a thread** (with a finger: press and hold, then move):

- to another place in **Next up**. It stays there until you have dealt with it, whatever the model thinks; the rest is ordered around it.
- onto **Done** to close it, and from Done back into Next up to reopen it.
- onto a **project or area** on the right to file it there.

**Requeue** (Alt+S) means "not now": the thread goes to the back for 20 minutes and you get the next one.

**Send and done** (Ctrl+Enter), next to Send: your message is kept in the thread and the thread closes, and Claude does not answer it, so it costs no usage. It is for things you only want on record: the next brain update reads them like any other message. If you reopen the thread later, Claude gets those messages together with your next one. Sent while Claude is still working, the thread closes when that turn ends.

**Attach files** with the paperclip, by dropping them on the thread, or by pasting. They upload at once and go out with your next message; Claude reads them (text, images, PDFs; up to 25 MB each). They live in the thread, not in the vault.

**Send into spin-off** (Alt+Enter), next to Send: your message starts a new thread that begins as a copy of this one, files included. Nothing is sent to the thread you are in; it goes to the back of the queue, since you have just dealt with it. The spin-off gets the conversation so far as text, not Claude's working memory of it. The brain update files the copied part from the original only.

You can also ask for a spin-off in the message itself: "…also spin off a new task only about the mail draft". Claude then starts that thread, which works in parallel, and carries on with the rest of your message where you are. It does this only when you ask.

**Stacks.** When you ask a thread on a repo to build several things at once, it can lead a stack: it cuts the work into tasks, and hidden subthreads build them side by side, each in a worktree of its own, merging into a branch of the stack. In the inbox the lead looks like a small stack of cards with how many tasks are in ("Stack 2/3"). While it waits for its subthreads it stays out of your queue; it comes back when it has something for you. Under its title, a line shows each subthread: click one to watch it (you cannot write there, you tell the lead). Once all are in, the stack goes into main by itself, as one piece. Subthreads are saved nowhere and go once you close the lead. Details in [repos](repos.md#stacks-one-thread-leading-several).

**Try again**, in the header of a thread that stopped with an error, runs it once more from where it stopped, without your having to write. **Copy**, under a reply when the pointer is on it, copies the reply as Claude wrote it.

**Delete**, in a thread's header, removes it for good after a second click: for chats that were a test, random, or nothing for the brain. What an update already filed from it stays in the brain.

| Key | What it does |
|---|---|
| Enter | Send, then open what the queue puts next |
| Shift+Enter | New line |
| Ctrl+Enter | Send and done |
| Alt+Enter | Send into a spin-off |
| Alt+N | New thread |
| Alt+S | Requeue |
| Alt+X | Done: close this thread |
| Alt+J / Alt+K | Next / previous thread in the inbox |
| Y / N | On a card: accept / decline. While typing in the card: Ctrl+Enter accepts, Alt+N declines |
| Alt+L | Show or hide the inbox |
| Alt+A | Show or hide the files Claude made in this thread |
| Esc | Close the side panel or the settings window |
| Alt+U | Update the brain |
| Ctrl+K, Alt+P | Search every thread, or run a command |

The keys with Alt are the app's own; you can change them (see "Arranging the page").

## What a message is worth

Five tiers, cheapest first: **Cheap** (Haiku, medium effort: brainless tasks, a search that can also do things), **Low** (Sonnet, medium: thinking something through, nothing to do), **Default** (Opus, medium: real work, ordinary code), **High** (Opus, high: complex considerations, code that has to be right), **Extra** (Fable, high). Florian's split, 30-11-2026. The picker in the composer is one switch, the same in every thread.

- **Auto**: before each turn a cheap model reads the message and picks one of the first four, so there is nothing to choose; threads the app starts by itself are picked the same way. Fable is only for when there is room: during your sleep time (Settings, 00:00 to 08:00 by default), or when the week has used at most 60 % of its share so far and the five-hour window is under half. Then work Auto rates High runs on Extra instead; otherwise nothing runs on Fable unless you choose it.
- **Quick select** instead asks on sending: five buttons over the box, 1 to 5 or a click. The arrow keys move the highlight, and Enter, or Send once more, takes the highlighted one; every message starts on Default (3) again, or on the tier you set in Settings → General → Quick select (Low, say, when you run low on tokens). Escape goes back to writing. It asks where a message starts new work (Send, Start, a spin-off, a "Next"). It does not ask for Done, which Claude does not answer, nor for a message added into the running turn, which runs on the tier of the work it belongs to.
- **Your own buttons**: Settings → General → Quick select → "Make my own buttons" starts from the five tiers, and each button gets its name, model (Haiku, Sonnet, Opus, Fable) and effort (low, medium, high). Up to nine, in the order you set with ↑; quick select then shows yours instead of the five, and any of them can be the one Enter takes. "Back to the five tiers" removes them. Auto still picks from the five, and "one tier up" after one of your buttons is the next button in your row.
- **ChatGPT buttons**: each of your own buttons also has an AI, Claude or ChatGPT. A message sent with a ChatGPT button runs on ChatGPT through Codex, under the same rules as Claude: the vault stays read-only, files go into the artifacts folder, the workbench or an opened repo, and the app's tools (repos, show_file, Gmail, Calendar …) work. A thread can change between Claude and ChatGPT from one message to the next; the other AI starts from the thread's text. Where ChatGPT is not signed in or at its limit, the turn runs on Claude and the thread says so. Stack tasks inherit the lead’s tier. ChatGPT workbench scripts can use saved secrets by name.
- Enable **Use one set of Quick select buttons for both AIs** in Settings → General → Quick select. The button immediately right of **Effort** shows the selected AI. Click it to switch between Claude and ChatGPT for this chat. Auto and Quick select use that AI. The numbered effort buttons keep their names and order. Haiku pairs with Luna, Sonnet with Terra, Opus with Sol, and Fable with Astra. ChatGPT’s xhigh, max and ultra run at high on Claude.
- **Automatic jobs run on** defaults to **Follow chat**. Brain and Gmail updates take the AI of the open chat. Background jobs follow the last chat you wrote to. Choose Claude or ChatGPT in this setting to pin those jobs.
- The tier a turn used is shown in the thread header; clicking it runs the same message again one tier up and keeps that tier for the thread, until you pick Auto or Quick select there again.

Auto does not step down to a cheaper model in a conversation that is still fresh (its last turn less than an hour ago, and more than a few pages long): Claude keeps what it has read ready per model, so a turn on the other model reads the whole conversation again at full price, which costs more than the easier message saves. It takes the current model's lowest tier instead (Extra on Fable, Default on Opus, Low on Sonnet). Stepping up, the effort, and your own choice are not touched.

## A thread's name, project and type

A new thread is named by the first line of what you wrote. After Claude's first answer, and once more when you press Done or Defer, a small model reads the conversation and gives it a name by its topic, the project or area it belongs to (read against the vault's Projects Index, or none), and a type (Thinking, Mail, Build, Document, Question; threads the app started keep theirs, such as Event or Mail to answer). A name you typed and a project you chose are never changed.

## Pinned threads

The top of the inbox is **Pinned**. Events from the calendar are there from the start; any other thread gets there with **Pin** in its header or by dragging it onto the section. Pinned threads are not part of the queue: the app never jumps to one by itself. Events always come first, by date, and cannot be reordered; events not open yet are folded under "N coming", which unfolds on a click. Below a thin line are the threads you pinned, which you drag into your own order. That order is kept with the thread, so every device shows the same. Unpin (the button, or drag it into Next up) puts a thread back among the others. Done or Defer takes the pin off.

**Pinned projects** are for deep work you do in your own time (an offline mode beside the inbox's juggling): at most two pins of your own, events not counted. A pin asks for nothing: it shows "Claude…" while Claude works and nothing while it rests. Sending in a pin keeps you there, as in an event. When a turn in it ends, one **ping** appears at the top of Next up: the thread's name and one line of what changed (the title of the reply's Done block). ✓ clears it; clicking the line opens the pin and clears it too; sitting in the pin while Claude finishes clears it by itself. A ping you leave stays and blocks nothing; the next turn replaces it. In Focus on one project, only that project's pings show.

## Catch-up and Focus

The switch in the top bar opens a small menu with three ways of working:

- **Catch-up**: everything. Piled-up work, mail to answer, cards and opportunities, in the queue's order.
- **Focus: deep work**: your own threads, on anything. What the app started by itself and you have not answered yet waits under one folded line in the inbox ("3 waiting for later"): opportunity and chase cards, proposals, the brain update's questions, mail that can wait, check-ins, repairs. Ends by itself at your sleep time (midnight if the sleep screen is off), so a day never starts in it by accident.
- **Focus: one project**: only the threads of one project, or of an area and its projects. Everything else waits under "waiting for later", your own threads on other things included. It lasts until you end it, until tonight, or until a day you pick.

In both kinds of Focus, events come through, and so does mail that has to go out today: Claude marks a reply **Today** when it drafts it (a deadline today or tomorrow, a call with the sender today, someone already waiting too long), with the reason on the tag. No new cards are made; "Look for opportunities" still works when you click it.

When the app sorts a thread wrongly, correct it with **Later** in the thread's header: in Focus the thread then waits under "waiting for later", even if it is your own and you keep writing in it. On a thread that waits there, the same button says **Back to focus** and keeps it in your queue, even a card. Dragging a thread onto the "waiting for later" line marks it Later, and dragging one out of it into the queue brings it back to focus. Your mark stays until you flip it, and wins in both kinds of Focus. In Catch-up it changes nothing; threads you marked Later are only shown dimmed.

## Events after they happen

When an event is over, its thread asks "how was it?". Your first message after the end is the debrief: Claude turns it into follow-up mails and lines for your lists, and the thread leaves Events for your queue as an ordinary thread until you close it. Messages during the event (notes from a conference) do not unpin it. An event you never debrief leaves Events by itself at 20:00 the day after. A pin you set yourself stays.

## Next actions, Done and Defer

A line in `Core/Next Actions.md` and a thread in the inbox are two states of the same to-do.

- The lines show in **Brain** (the outline on the right, or the Brain tab in the inbox drawer) under **Next actions**, just before Someday, asleep, laid out like Someday and grouped under their area (numbered in the order of 30,000 ft). Click a line to read the file; click its + and click again to confirm, and it **wakes**: it becomes a thread in the inbox that opens with a brief, and the next brain update takes the line out of the file.
- **Defer**, next to Send, puts any thread to sleep: it moves under Next actions, and the next brain update writes its to-do into `Next Actions.md` (with where you left off; text in the box is kept for that) and deletes the thread. Replying in a deferred thread wakes it again.
- **Done** is the same button as "Send and done": with an empty box it closes the thread (also Alt+X), with text it keeps the message and closes without an answer.

## What the colours mean

In the inbox a thread carries a bar in its own colour: **green** waiting for you, **yellow** Claude is working, **blue** done, **purple** an event from the calendar, **grey** a next action asleep. The same colours carry the thread's state wherever it is shown.

## Cards: opportunities, chases and proposals

A card is one finished message: a LinkedIn note, a first mail, a follow-up on something you are waiting for. It appears in the queue between your threads.

- Click into the text and change it right there. No editor opens.
- **Y** accepts: the text is copied and the person's page opens, if there is one. **N** declines. Either way the card is done and the next thing comes up.
- A mail card has **Put in Gmail** and **Send** instead; using either accepts the card.
- **A line for your reason**, under the text, for either verdict: why not, or what the card got wrong ("this is outdated, we already met"). It is optional. It is kept with the decision, the queue and the next card run read it, and the next brain update files it: a reason as a rule about that kind of card, a correction as a fact in the note it concerns.

A **proposal** is a third kind of card: a piece of work Claude offers to do in a thread for one of your projects or areas, such as research for a next step, a first draft, a timeline, or checking where something quiet stands. The text is the brief, editable like any card. **Accept and start** opens the thread in that project and Claude begins; decline, with a reason if you like, and it is not proposed again.

Cards are made in the background by a run that reads the vault and searches the web for the right person. It starts by itself when fewer than three unseen opportunity or proposal cards are left while you work the queue, at most every 45 minutes (six hours after a run that found no opportunity), or when you press "Look for opportunities". Each run makes up to three opportunity and proposal cards, at least one of them an opportunity: someone new, or a contact gone quiet; logistics with people you already work with is never one. Chase cards come on top, at most five a run, from rows in `Core/Waiting For.md` whose chase date has passed, and do not count towards the three.

Nothing is proposed twice, whether you accepted or declined it. What you edited before accepting is recorded too, and both the queue and the next card run learn from it. Every card you decide on is one line in `cards/log.jsonl` in the data folder: what was proposed and why, to whom, on which channel, what you did with it and how, your reason, whether and how you edited it, the text as proposed and as accepted, when it was made and how long it waited.

## Events

What is coming up in your calendar is not in the inbox. With the calendar connected, the card run looks at it every three hours, and each entry worth preparing (a meeting, a fair, a talk) gets a thread of its own under **Events** in the top bar: important ones (a fair, a talk, a first meeting) open a day before, smaller ones at 07:00 on the day, each with a briefing from the vault and the first question of a preparation session. When the entry came out of a mail exchange, the mails come with it as a file, `Mailverlauf — <entry>.md`: every mail oldest first, as written, with a link to the conversation in Gmail, so you can read what you asked yourself next to the briefing. Click one waiting in "Coming" twice to prepare it now. The thread stays until you mark it done, so after the entry it is the place to debrief ("How did it go?"); the brain update files what came out of it. Sending in an event thread keeps you there instead of moving on to the next thread. When you tell Claude in any thread that an entry moved, it moves the event in the app (the Google entry you move yourself).

## Mail and calendar

A mail Claude writes shows up in the thread as a mail card: To, Subject and the text, all editable in place.

- **Files go along** when the mail file names them, one `attach:` line each: a file Claude made in the thread, a file you attached to a message, or a document from the vault's `Files/` folder. Ask Claude ("send me the sketch as a PDF by mail", "attach the concept"). The card lists them under **Attached**; × takes one off. A name that leads to no file stops the mail, so nothing goes out missing what it promises. 15 MB together at most.
- **Put in Gmail** saves it as a draft. After further changes the button updates that same draft.
- **Send…** asks once, showing recipient and subject, then sends. Sending a reply archives its conversation in Gmail and closes the thread.
- Your own edits are kept as versions marked as yours; "versions" shows what changed.
- When you send, the thread gets a note. The next brain update files the version Claude wrote and the version you sent side by side, which is what "improve on writing mails" learns from.

Claude itself cannot put anything into Gmail or send. Only these two buttons can, and only when you press them.

**Calendar.** Claude can read your calendar and add entries: orange (Pumpkin), with a Meet link when it is a call. When you ask for people to be invited, it passes them as guests and Google mails them the invitation; the thread then carries a note saying who was invited. Without your asking, an entry has no guests.

This needs Google connected, once: [google.md](google.md). Without it the mail card still works for editing and copying.

## Updating the brain: the water level

Every thread has a line: **In the brain up to here**. Everything above it has been filed.

"Update brain" (Alt+U, at the bottom of the inbox) raises that line, in every thread at once, to where each thread stood when you pressed. You can keep working while it runs; whatever you write after pressing stays below the line and waits for the next update.

The same press also takes in:

- **New mail**, as "Update Gmail" below does.
- **Cards you decided**, with your reasons, so sent messages and their Waiting For rows land in the vault.

For every thread in which Claude made something (a mail, a document, a deck, a script) the update also does the first two stages of the vault's `Agent/Learning From Feedback.md`:

- **Capture, every time.** Your feedback rounds in your words, the first and the latest version as outlines, your own edits, and what you praised go into the piece's capture file under `Artifacts/<Format>/`. A thinking session gets its session file in `Artifacts/Thinking/`.
- **Extract, once you closed the thread.** A thread marked Done means the piece is finished: its learnings go into that format's `Pool.md`.
- Turning a pool into rules ("improve on mails" and the like) stays your call and is not something the update does.

**The threads themselves go into the vault too.** Before the commit, the app writes every thread you said or did something in as a Markdown file into `Threads/` (`YYYY-MM-DD Title.md`): the conversation, each turn labelled with who said it, and the final text of the files Claude made. No tool output, and no model is involved: `server/threadexport.js` makes the files from the app's data, which stays the original, and writes each one again on every update, so the two cannot drift. A thread the app has deleted since keeps its file. The vault then has two layers: `Core/` (the notes: dense, current, read by default) and `Threads/` with `Archive/` (finished projects' notes, frozen), which a thread only searches. One exception: a thread on a project is told which thread on that project came last, and reads it in full once.

**A project's working documents go into `Work/<Project>/`.** Florian's decision, 05-12-2026: the documents a thread makes are working objects, Claude's drafts that sharpen as he works on them, so they are neither Core (his facts) nor `Artifacts/` (captures for learning). Whenever a thread on a project gets a new version of a document (Claude wrote it, or he edited it), that version becomes the project's copy in the app's data (`project-files/<Project>/`), so the next thread on the project sees it at once and the data sync carries it to the other computer. Mails, cards and threads without a project stay out. A thread on the project is told the folder and its files, and revises a document under the same name. The brain update writes the folders into the vault's `Work/` before its commit (`server/workfiles.js`, no model): there is no commit per turn. A project whose folder was moved to `Archive/Work/` has ended; the next update drops its live copy.

Then the app makes one `thinking:` commit and pushes.

**Each update runs in a thread of its own**, "Brain update DD-MM-YYYY HH:MM", made the moment you press the button (click "Updating the brain" in the drawer to watch its steps; pressing again while it runs opens it). It ends in one short sentence, its questions and any problem, and nothing else. With no questions and no problem it closes itself and never enters the inbox. Otherwise it waits in the inbox, and in Focus. Answer there: that thread writes your answers into the vault and commits them at once (`thinking: answers in the brain update, …`), so they do not wait for the next press. What the vault says needs your confirmation is asked there and not written until you answer. If the update fails, it says so in the same thread instead of opening a Repair thread: say "retry" and it runs again in that thread, or ask Claude there to look into it. The night prune's morning thread works the same way.

**Update Gmail**, next to it, is the mail part by itself, with its own water level: everything received and sent since mail was last taken in (the first time: the last day). What matters is filed in the brain, sent mail gets its Waiting For row, and a mail that needs your answer becomes a thread in the queue with Claude already drafting the reply. Under the buttons you see up to when mail has been taken in.

**Done stays short.** A closed thread whose content is entirely in the brain is archived by the next "Update brain" and leaves the Done list. A thread closed with nothing of yours left to file is archived by the press alone, even when there is nothing else to file. Archived threads are kept in the app's data, not deleted; reopening one brings it back.

These two buttons are the only things in the app that file facts into the vault, and they run only when you press them. Changes to the vault itself (renaming a folder, a rule in `Agent/`, a change that goes with a change to the app) are made by the thread doing that work, in the vault's repo like in any other: on its own branch, merged into main by the app when the turn ends. The two never write at the same time: an update waits for a thread that is working in the vault ("Waiting for … which is changing the vault"), and a thread that opens the vault during an update waits for the update.

## The night prune

"Prune brain" without you there: a pass through `Core/` that runs at night, started once by a timer on the Pi (`POST /api/prune/start`; there is no button). Before it touches anything it checks that Claude answers, that a push to GitHub works and that the vault can be written. Then it goes part by part (People in groups, Organizations, Projects and Areas, Learnings, the indexes), each part one Claude run ending in its own commit and push, so the brain update can go in between. A usage limit makes it wait and carry on with the same part until 07:00; a restart picks up where it was (`prune-run.json`, never synced). In the morning one thread says what went in, what failed, and asks the questions it could not ask in the night, in one batch.

## The outline

The outline on the right, **Brain**, has four slides; scroll sideways (it snaps) or click the switch on top. People, Next and Someday can be switched off in Settings → Layout. The row on top, the GitHub mark with its name and the repo, opens the vault's repo (`brainRepo`) on GitHub.

- **Projects**: the **areas** in the order of `Core/Horizons/30,000 ft Goals.md` (a numbered list, `1. [[Area]] — where it should stand`; areas not in it follow alphabetically, and the line at the foot opens that file), each with its active projects below it, most recently dealt with first (your latest message in one of its threads, or the last change to its note). Paused projects (`Status: paused` in the project's note) are folded away under their own line and unfold on hover. An area with no project right now is grey.
- **Next**: the lines of `Core/Next Actions.md`, asleep, and deferred threads (see "Next actions, Done and Defer").
- **Someday**: each item newest first, the parked old actions under their own heading; **+** starts a thread on the item: do it now, keep it, or fold it.
- **People**: everyone in `Core/People/`, in four groups from the `Status:` line in each person's file: **Your move**, **Keep warm**, **Waiting** (hover for what), **Nothing open**. Inside a group, longest since you dealt with them first. **+** starts a thread on the person.

On every slide:

- A dot after a name means it has open threads; the project of the open thread is highlighted. A long name runs onto a second line; the full name is in the tooltip.
- Hover a row for **+**: a new thread on it, with its notes loaded. Click a row to read its note. Drag a thread from the inbox onto a row to file it there.
- At the foot of Projects: **Start a thread on every** active or paused project, or area (about which project to start there). Each asks once more, and skips what already has an open thread.
- When the window is too narrow for the outline (and on the phone), or the right bar is switched off in Layout, it is the **Brain** tab in the inbox, with the slides one below the other and the link to GitHub on top. Inbox and Brain sit side by side: swipe sideways (or scroll sideways on a trackpad) and the drawer snaps to the other one; the arrow keys on the tabs do the same. Carrying a thread over the Brain tab slides the drawer there, so it can be dropped on a folder.

The order is the vault's, not the app's: change a `Status:` line or the 30,000 ft list (ask Claude in a thread) and the outline follows.

## Repos

Any thread can work in any of your GitHub repos: from the project's `repo:` line, by naming it in the thread, or by picking it in the repo panel (the repo button in the thread header). The repo is cloned the moment Claude opens it; one thread works in a repo at a time, the others wait; every thread gets a branch of its own. Claude commits; when its turn ends the app pushes the branch, runs the repo's tests (`npm test`, if it has any) and, if they pass, merges it into main by itself, with a note in the thread. Failing tests or a clash with main leave the branch on GitHub, and the note says why. The panel's buttons are still there for doing it by hand. Claude can rename and create repos when you ask. Detail, and the token for renaming: [repos.md](repos.md).

## Scripts on files

A thread without a repo can run scripts in a workbench of its own (`threads/<id>/work/`): filling a PDF form, reading or editing a Word or Excel file, converting a file. Every command has to start with `cd` into that folder, and git is refused. Only what Claude hands over (with its `show_file` tool, from the workbench, the artifacts folder or the repo the turn opened) appears in the thread; the workbench itself is never saved, and exists from the thread's first turn. At the end of a turn the app checks the reply: a file it names that a command copied into the artifacts folder is shown after all, and a document it claims to hand over that is nowhere gets a note in the thread. `artifactsShell: false` turns this off.

## Secrets

The brain keeps high-risk data only encrypted with age: `Core/Secrets.md.age` (one `name: value` line per secret) and documents in `Files/` with `.age` added to their names. The app is the only thing with the key: `secretsKey` in config.json is the path to an age identity file (from `age-keygen`), outside the data folder (a key inside it is refused, and `*.agekey` is never saved). Without it, secrets are off.

- **Adding one:** Settings → Connections → Secrets. A name (lowercase letters, digits and underscores, such as `lexware_key`) and the value in a hidden field; never type a value into a thread. The app takes the brain clone as its writer (it says so and saves nothing while a brain update writes), decrypts `Core/Secrets.md.age` with its key, adds the line or replaces the one of that name, encrypts it again to the recipient of that same key (never to a public key read from the vault, which a thread could change), adds the name, never the value, to `Core/Stammdaten.md` if it is not named there yet, makes sure the vault's `.gitattributes` says `*.age binary` (a short encrypted file may hold no zero byte, and git on Windows would then change its line endings and break it), and commits it as `thinking: secret <name> added in the app's settings, DD-MM-YYYY` and pushes. The answer names the secret only. Without a key the block says secrets are off and saves nothing.
- **What was typed before** is cleaned up at once: the threads the app holds in memory (title, gist, a kept prompt) and their files, the conversation files, and the thread files already in the brain's `Threads/` get the placeholder in place of the value. A new value makes the data sync read every thread file again, not only the changed ones. Not covered: copies already in the data repo's git history, and Claude's own session logs on this computer; for a key that matters, make a new one too.
- Claude writes `{{secret:name}}` where a value belongs. The app fills it in only at the last step: Copy, Download, Open in app, Put in Gmail and Send. The view in the app keeps the placeholder. A mail with a placeholder this computer cannot fill is not sent.
- A script on a thread's workbench gets the values as `APP_SECRET_<NAME>` (only that command, through a file in the system's temp folder that goes when the turn ends). An `attach: Files/….age` line sends the decrypted document; the `use_document` tool decrypts one onto the workbench for a script, also only until the turn ends.
- What the app writes elsewhere has every known value replaced by its placeholder: the thread files in the brain's `Threads/`, the conversation files saved to the data repo, and, as a last check, any text file a brain update commits (its report names the file).
- Not covered: a binary file a script made with a value in it (a filled PDF) is saved like any other artifact. Claude can see a value if a script prints it.

## Video Kit

Video Kit, the player for your videos' scripts, versions and comments (repo `app-ytvideo-kit`), starts with the app on http://localhost:4400 and starts again if it stops; **Video Kit** in the top bar opens it. It runs from a copy of its own that always follows GitHub's main: every three minutes the app looks for a new version and, if there is one, starts Video Kit again on it, so a change merged into `app-ytvideo-kit` is live within minutes without restarting the app. It shows every `ytvideo-*` repo of yours: the app clones the ones not here yet, and keeps the copies no thread is working in on main and up to date (every ten minutes, and when Video Kit opens a video). What you type there (scripts, comments) is saved through the app: committed onto main and pushed, after the thread working in that repo, if any, is done. Renders and recordings are not in git; they stay in the copy on this computer. Turned off with `"videoKit": { "enabled": false }` in config.json; another port with `"port"`.

## Code Kit

Code Kit (repo `app-code-kit`) starts with the app on http://localhost:4600 and is kept on GitHub's main the same way as Video Kit; **Code Kit** in the top bar opens it. It shows every repo of yours with an architecture folder (`docs/architecture/` or `architecture/`) in two views: **Architecture**, the documents in order, and **Game**, where **Play** copies the version you picked (main, or any branch a thread pushed), installs, builds and runs it in the window. **Comment** or F8 pauses the game and writes your comment into the session's log; every comment is also collected in `codekit-data/logs/<repo>/comments.md` in the app's folder, which a thread reads when you say "look at the comments". What a repo has to do for this is in Code Kit's README. Turned off with `"codeKit": { "enabled": false }` in config.json; another port with `"port"`.

## Talk: the host

`/walk`, or **Talk** in the top bar. You speak or type to the **host**, a small model (Haiku) that sits between you and the threads. For everything you say it decides where it goes:

- **To the open thread.** After a thread has been read to you, what you say is your reply to it. It is sent, and the next thread is read out. No closing keyword is needed.
- **To a new thread**, when it is a new piece of work for Claude ("ask Claude to find out when the board meets").
- **To the app**, when it is a command: next, done, repeat, read all, new thread, cancel, goodbye. A thread by name works too ("open the grant one").
- **Nowhere: it answers itself.** Ask what is waiting, what a thread said, or anything a chatbot can answer. Questions that need more (something current from the web, careful thought) go to a stronger model (Sonnet), which may search the web. The host keeps the conversation in mind, so you can ask follow-ups, and "make that a thread" turns the conversation into one.

The short commands and "…and send it" at the end of a sentence work without the model, at once. If the model fails, nothing is lost: say "send" to give what you said to the open thread as it is.

**A better ear and voice.** By default the page uses the phone's own speech recognition and voice. With a Groq key the page records you itself and Groq's Whisper transcribes, which is far more accurate; with Piper installed the app speaks in its own voice, made on the machine it runs on. Both work from the Pi with the laptop off: [voice.md](voice.md).

How it listens and speaks with the phone's own engines:

- **Pauses.** The phone stops listening after every sentence. The page joins the pieces and hands them on only after a pause (2.5 seconds; settable), so a thought with a breath in it stays one message. A bar under the text shows the pause running. If you break off mid-thought, the host holds it and adds what comes next.
- **Mistakes.** The host gets the phone's other guesses along with its first one, and the names you use: your project names, plus any you list under "Names and words I use" in the settings. It repairs clear mishearings and leaves the rest as you said it. A reply sent by voice is marked as dictated.
- **Reading aloud** goes sentence by sentence in a voice you can choose, at a speed you can set. Tap the big button, or use a chip, to interrupt. With "I am wearing headphones" on, the page keeps listening while it speaks and you can talk over it.
- **Sounds.** A short tone tells you that something was taken, and another where it went, so you do not have to look.
- **The screen** shows the conversation, the open thread and, under everything you said, where it went.
- **A dropped connection** (a tunnel, a dead spot) is picked up again by itself. What you said meanwhile is delivered then, and what the host said meanwhile is read out then.
- **English and German.** Set what you speak in the settings; the host and the summaries of the threads follow.
- "What happened" in the settings lists the page's last steps, with a Copy button, for when something does not work.

Good to know:

- Speaking needs Chrome (Android or computer) and, on the phone, the app reachable over https: [pi.md](pi.md) (the Tailscale part works for a laptop too). Typing works everywhere.
- Chrome stops listening when the screen goes off. The page keeps the screen on; "Lock for the pocket" covers it with a dark shield that ignores touches.
- Cards are left out; they are for reading and editing.
- Every thing you say costs one small Haiku request. The conversation with the host itself is not kept and does not go into the brain; only what it passes to a thread does.

A real phone number does the same through Twilio, for a per-minute price: [calling.md](calling.md).

## On the phone

The whole app works in the phone's browser under the same address as Talk. One column: the top bar, the thread, the reply box at the bottom. The inbox and the folders are behind the inbox button. On a card, swipe right to accept and left to decline, or use the buttons; the text is edited in place. "Add to Home screen" in the browser's menu makes it open like an app.

## Daily reports

**Reports** in the top bar opens a window with the days on the left and one day's report on the right (arrow keys page through the days). A report lists what you did, the things that count most first:

- **Results**: something outside you changed through what you did that day. What merely reached you is not in it.
- **Put out**: sent or said, what comes of it is open. A draft is not.
- **Made**: built, written, cut. Work on the app is one line.
- **Decided and thought**: last, and faint.

Inside a level, the larger consequence comes first, then the order of the areas in 30,000 ft. Each line names where it comes from and opens it. The app throws away a line that rests on nothing recorded, and a merge never counts as a result. Below stands where your messages went, by area.

It is written at 21:00 (`report.at` in config.json), and again after the day has ended if you did something later; a day runs from 04:00 to 04:00. **Write it so far** writes it now; **Write this day** does it for a day without one. A dot on the button means a report you have not opened.

It is made from your threads, the mails you sent, the cards you took, what the brain updates filed with the day's date, what the repos recorded and your calendar. What it cannot see, you type into **What's missing?**: it goes into the report, and onto the notes for Claude, so the next brain update files it as your words. Reports are Claude's selection: they stay in the app (`reports/` in the data folder) and are never written into the vault.

## Sleep time

From 00:00 to 08:00 the app shows a go-to-sleep screen instead of the queue. There is no way past it until the hours are over. Change the hours or turn it off in Settings → General.

## Pomodoro

**Pomodoro** in the top bar starts 25 minutes of work; the button counts the minutes down. When they are up, the app covers itself like at sleep time, and you start the break yourself: **5 minutes**, and after every fourth pomodoro **1 hour**. The break covers the app too, with its countdown; when it is over, **Start pomodoro 2** (and so on) starts the next one. **Stop pomodoros** on the screen, or clicking the top-bar button twice, ends the round and the count starts at 1 again. The timer is kept in the app's state, so laptop, Pi and phone show the same one; the sleep screen comes before it. A soft chime rings when the 25 minutes or a break are up, on every device you have clicked in since it opened (browsers allow sound only after a click). Hide the button in Settings → Layout.

## The laptop and the Pi

The laptop does the work and is where the app is installed from (`http://localhost:4317`), so it opens whether or not the Pi is on. With the Pi's address as `remote` in the laptop's `config.json`, the app has **Hand over to the Pi** (for when the laptop sleeps; it waits for Claude to finish and then says when it is safe to suspend) and **Take back**. In between, both sides sync through the data repo every two minutes. Setup and the odd cases: [laptop.md](laptop.md).

### The status item: four stages

The dot in the top bar says where the computer stands. **Locked** means the app starts nothing by itself; anything you send unlocks it again.

| Dot | What it means |
|---|---|
| Green | Locked and nothing running: safe to suspend |
| Blue | Locked, still finishing what was running |
| Yellow | Something running, not locked |
| Grey | Nothing running, but not locked: the app may start something by itself |

**Get ready to suspend** locks it: what is running finishes, nothing new starts (no cards, no events, no sorting), everything is saved to GitHub, and the dot turns green. It works whether or not the Pi is reachable. **Handover** gives everything to the Pi (see above).

Most of the time the status is only the small item in the top bar. The row under it opens only when something bigger is going on: getting ready to suspend, a handover, saving to GitHub failing, or the Pi not answering. Repo branches that are only on this computer (a turn still working on one counts as neither) are in the item's panel, and open the row only while you are getting ready to suspend or handing over, when they would be left behind.

## The app looks after itself

- **It updates itself, without cutting Claude off.** A new version is noticed right after a thread merges into the app's repo, and otherwise every ten minutes. When nothing is running, the app takes it at once, restarts, and goes back if the new version does not start; the page reloads by itself. The Pi does the same through `deploy/update.sh` ([pi.md](pi.md)). While Claude works, or a thread's branch is being tested and merged into main, it never restarts by itself: a line at the top says **New version of the app**, with two buttons:
  - **Lock for update**: what runs finishes; everything new (your messages, Claude carrying on, retries, threads the app starts, the brain update) waits, shown in teal as *Queued for the update*. As soon as nothing runs, the app restarts and starts what waited, in the order it came. **Unlock** undoes it, and what waited starts at once. A message into a queued thread goes along with it.
  - **Update now**: at once; what runs is cut off and carries on by itself after the restart. A merge into main cut off this way (or by a crash, or the laptop shutting down) is tried again by itself half a minute after the app is back, so a finished branch is never left behind.
- **Handing over to the Pi locks the same way.** From the click until the handover has gone through, everything new waits in teal as *Queued for the handover*, and the Pi starts it once it has taken over.
- **The network is away** (the laptop just woke, GitHub cannot be reached): the app tries again by itself with growing pauses and says nothing, unless it lasts more than ten minutes. The same holds when the other computer saved first, and when Claude's usage limit stops a background run: neither is said, and neither opens a Repair thread.
- **The page lost the app for a moment** (a restart for an update, a phone waking up): a pill at the top says so, and when the app is back the open thread is brought up to date where it stands. What you were typing, the cursor and the scroll position stay.
- **A message nobody answered.** A message sent just as the work moved between the laptop and the Pi could end up in a thread with no turn to take it up. The app looks for such messages every minute (on the computer doing the work, for messages of the last six hours) and starts the turn itself, with a note in the thread. After Stop it does not.
- **Anything else fails** (the card run, saving, updating, a crash): the app opens a **Repair** thread by itself. Claude gets the error and the end of the log, finds the cause, and if it is a bug fixes it in the app's own repo. Its fix is tested and merged like any thread's work, the thread closes, and the self-update takes it (and goes back if the new version does not start). If the tests fail, the thread waits in the inbox. One repair thread per kind of error per day. Turn it off with `"repair": { "auto": false }`, or only its merging with `"repair": { "autoMerge": false }`.

### Usage limits: held, then carried on

When Claude's five-hour or weekly limit cuts a turn off, the thread does not come back with an error. It stays out of the inbox and says "Held by the five-hour limit: carries on by itself at 02:43". Three minutes after the limit lifts, the app starts the turn again and tells Claude to carry on where it stopped. So you can send something late, go to sleep, and find it done.

- The time comes from Claude's own report (an exact time, and which limit), so a weekly limit is held until its day, not until the same clock time tonight. With no time given, the app tries again after 15 minutes.
- What you send into a held thread waits in the same hold and goes in with the next try. "Cancel the hold" gives the thread back to you as it is.
- The hold is saved with the thread, not kept as a timer. It survives a restart and an update of the app, and it travels to the Pi when you hand over: whichever computer does the work when the limit lifts carries on. A held thread does not keep the laptop from handing over or going to sleep.
- A turn cut off while working in a repo leaves its work on the thread's branch on GitHub but is not merged into main. That happens when the turn has finished.
- A brain update cut off by the limit files nothing and runs again by itself when the limit lifts. Cards skip their round while a limit is on.
- The times are in `config.json` under `limits` (`marginMs`, `fallbackMs`, `checkMs`).

### While Claude works, and the supervisor

- **Sending while Claude works** asks "When?", as a quick select (1, 2, arrows, Enter or Send again):
  - **Add now**, the default: Claude reads it at its next step, in the running turn. It shows where Claude read it, with Claude's reply so far above it.
  - **Next**: it waits under the live reply ("Next, when this turn ends") and runs after the turn as a new command, on the tier you pick for it. Change or × takes it back.
- **The status line** at the end of the live reply always says what Claude is doing and for how long. While a background job runs (a render), it also shows the last line the job wrote.
- **Long jobs** keep the turn open for up to three hours: Claude runs them in the background and is woken when they end. The app keeps its line to Claude Code open for as long as a background job (or a helper Claude started) can still wake it. Until 25-11-2026 it closed the line at Claude's first reply, also while a job still ran, and the first tool call after the job failed with "Stream closed"; the retry then picked the work up, with a note in the thread.
- **The supervisor** is the app acting by itself. Its messages have their own colour, and "What Claude got" shows what it sent. When a turn ends, a cheap model reads the reply:
  - it only waits for a go-ahead ("say go on when you're back"): the supervisor tells Claude to carry on a minute later;
  - it asks you something only you can decide: it waits for you, and so does a queued Next ("Held by the supervisor: …", with **Run it**; writing again sends the held Next first, then your message);
  - otherwise a queued Next runs at once.
- The supervisor also speaks for the app's other automatic starts: a retry after an error, the end of a `continue_later` wait, a merge fix, a usage limit that lifted. A turn whose line to Claude Code broke, or that showed no sign of life for 20 minutes, ends as an error and is tried again.
- The brakes: at most **10** automatic runs since your last message, at most three errors in a row without work done, and nothing goes ahead by itself after a reply in which Claude did no work. When one is reached, the supervisor says so and the thread comes to you. They are in `config.json` under `autoRetry` (`maxRuns`, `errorTries`, `goaheadDelayMs`).

## Usage

The amount in the top bar is what Claude used through this app today, counted at API prices as the Agent SDK reports it per run; click it for the last five hours, seven days, and today by kind. It covers both computers. It is not your plan's limit: the app cannot read how much of that is left.

## How the brain is handled

- **One clone stays on disk** in the app's data folder. Before a turn starts, the app brings it up to GitHub's state. Claude never clones, pulls, commits or pushes in it.
- **Threads only read the app's clone.** That is enforced in code: a thread can write into its own files folder, its workbench, and a repo it holds, nowhere else. To change the vault's structure or rules, a thread opens the vault's repo (`brain`) like any other; facts stay with the brain update.
- **The current rules ride along.** The vault files under `preload` (`Agent/Instructions.md` and `Agent/Thinking With Me.md`) are put into every thread's instructions fresh each turn.
- **Only the brain update files facts**, as described above.

The prompts are in `prompts/`. They point at the vault's rules rather than repeating them.

## Where things are, and how the state is saved

App data is in its own folder, outside the vault (`APP_AI_DATA` sets another):

| | |
|---|---|
| Windows | `%LOCALAPPDATA%\app-ai` |
| macOS | `~/Library/Application Support/app-ai` |
| Linux | `~/.local/share/app-ai` |

That folder is a git repository. Every two minutes, and after every brain update, the app commits what changed and pushes it to the data repo (`dataRepo`): threads and their files, water levels, the tier setting, the queue's record and profile, the card log. Settings → System → Backup to GitHub shows when it last saved.

Never committed: `config.json` and `google-token.json` (they hold secrets), the brain clone, the repo clones, logs, and each thread's workbench (`threads/<id>/work/`).

A computer that starts with an empty data folder takes over the saved state. Two computers share it only through the handover described in [laptop.md](laptop.md); without `remote` set, run the app in one place at a time.

## Settings

`config.json` in the data folder, created on first start. Restart the app after changing it.

| Setting | Default | Meaning |
|---|---|---|
| `port` | `4317` | The local address. |
| `brainRepo`, `brainBranch` | `fburgerdev/brain`, `main` | The vault to clone. |
| `dataRepo`, `dataSyncMinutes` | `fburgerdev/app-ai-data`, `2` | Where and how often the app's state is saved. Empty repo: not saved. |
| `preload` | Instructions, Thinking With Me | Vault files put into every thread's instructions. |
| `protectedPaths`, `hiddenPaths` | Scratchpad, .obsidian, For Claude, For Florian | Never written by the app / never on its disk. All gone from the vault since 13-11-2026; harmless. |
| `remote` | empty | On the laptop: the Pi's address, for handing over ([laptop.md](laptop.md)). Empty on the Pi. |
| `allowedHosts` | empty | Other addresses the app answers under (Tailscale). |
| `maxParallel` | `6` | Turns that run at once. Your own messages go first; work the app started by itself leaves one slot free for you. Use 2 on a Pi with 2 GB. |
| `queue` | Haiku ranks, Sonnet learns, every 30 choices, requeue 20 min | The queue's models and rhythm. |
| `routeModel` | `haiku` | The model that picks a tier under Auto. |
| `report` | automatic, 21:00, Opus | The daily report: when it is written in the evening, and by which model. `auto: false` writes it only on request. |
| `cards` | automatic, keep 3 ready, 3 per run, 45 min pause, calendar every 3 h | The card run, which also looks at the calendar. `auto: false` makes cards and preparations only on request. |
| `google` | empty | Client id and secret of your Google Cloud project ([google.md](google.md)). |
| `github` | owner `fburgerdev`, no token | For renaming and creating repos; the token only if git's own does not work ([repos.md](repos.md)). |
| `secretsKey` | `""` | The age identity file that decrypts the brain's secrets. Outside the data folder. Empty: secrets are off. See "Secrets". |
| `artifactsShell` | `true` | Whether a thread without a repo may run scripts on its workbench. It is a rule the app checks, not a sandbox: a script can still reach other folders on the computer. |
| `threadShell` | `false` | Whether Claude may run shell commands in threads outside a repo. Once a thread has opened a repo, it can always run them there; push, branch switching and destructive git commands are refused. |
| `autoPush`, `autoMerge` | `true`, `true` | Whether a thread's branch is pushed when its turn ends, and then merged into main once the repo's tests pass (or at once if it has none). |
| `repair` | on, merges | The self-repair threads (see "The app looks after itself"). |
| `selfUpdate`, `selfUpdateMinutes` | on Windows, `10` | Taking new versions while running. The Pi uses `deploy/update.sh` instead. |
| `limits` | 3 min margin, 15 min fallback | When a turn held by a usage limit is tried again. |
| `leftOver` | every minute, messages 1 min to 6 h old | Looking for a message of yours that no turn took up. |
| `voice` | off | `groqKey`, `speak`, `piper`, `openaiKey`: the Talk page's ear and voice ([voice.md](voice.md)). Calling through Twilio ([calling.md](calling.md)). Also `hostModel` (`haiku`) and `thinkModel` (`sonnet`). |
| `pi` | on, SSH host `pi` | Claude's `pi_shell` tool; `"host"` names another SSH host, `"enabled": false` turns it off ([pi.md](pi.md)). |
| `videoKit` | on | `"enabled": false` turns Video Kit off; `"port"` moves it. |
| `codeKit` | on | `"enabled": false` turns Code Kit off; `"port"` moves it. |
| `readLog` | `false` | Recording what is read from the vault (`reads.jsonl`, `npm run reads`). |

## Tests

```
npm test
```

Runs the whole app against throwaway repos with the stand-in Claude.

## Not built yet

Threads that wait for a mail reply and wake up when it arrives. A desktop app of its own (it is a page in the browser). The host's conversations are not kept. Nothing acts on the read log.
