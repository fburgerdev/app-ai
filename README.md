# app-ai: an inbox for working with Claude

**One screen, one thing at a time.** Claude works on many threads in the background. The app shows you only the next thing that needs you: a question, a draft to approve, a mail to send, a contact worth making. You answer, press Enter, and it moves on. Behind it sits a "second brain", a folder of Markdown notes in git, which gives Claude the context and holds what you decide.

![The inbox: the queue on the left, a thread in the middle, projects and areas on the right](docs/images/inbox.png)

<sub>Screenshots are from `npm run demo`: a made-up vault and a stand-in Claude with canned answers.</sub>

It is a personal tool, built for one person's way of working (Getting Things Done, a git vault, a Raspberry Pi in the corner), and most of it was written by Claude in threads of the app itself. It is public so you can look at how it works and borrow from it.

## The ideas behind it

- **You are the bottleneck, not Claude.** So the app manages your attention. A small model ranks what is waiting and learns from what you reply to, put off or close. Claude's turns run in parallel, and a thread only comes back when it needs you.
- **Finished things, not suggestions.** In the background the app makes *cards*: a LinkedIn note, a first mail or a follow-up, written and ready. You accept, edit in place, or decline with a reason, and it learns from the reason.
- **Memory you can read and correct.** Context lives in a Markdown vault on GitHub. Threads can only read it. Facts reach it only when you press **Update brain**: one run files what *you* said and decided, never Claude's own reasoning, and makes one commit. What it is unsure about comes back to you as a thread of questions.
- **Claude never sends.** A mail is a card with **Put in Gmail** and **Send** buttons, and only you press them. Calendar guests are invited only when you ask for it.
- **It runs where you are.** A laptop does the work. A Raspberry Pi takes over when the laptop sleeps, and you can open the inbox from your phone's browser.

## A tour

| | |
|---|---|
| ![A finished LinkedIn card with Accept and Decline](docs/images/card.png) | ![A mail card in a thread, dark look](docs/images/mail-dark.png) |
| **Cards.** Opportunities, chases for things you are waiting on, and proposals for work Claude could do. Y accepts and copies, N declines. | **Mail.** Claude writes the mail as a card you can edit. Your edits are kept as versions, and the brain update learns your voice from them. |

<p align="center">
  <img src="docs/images/thread-phone.png" width="280" alt="A thread on a phone">
</p>

**On the phone.** The inbox fits in a single column, with the reply box at the bottom.

![Settings → Layout: switch off any part of the page](docs/images/settings-layout.png)

**Layout.** Any part of the page can be switched off, either from the list or by clicking it on the page.

There is more, all of it in the [manual](docs/manual.md):

- **Search and commands.** Ctrl+K finds any thread by its name or by something said in it, or runs a command.
- **Arranged by you.** The order of the buttons, your own reply buttons, the keys with Alt, the accent colour and the text size.
- **Repos.** Any thread can work in a GitHub repo. It gets a branch of its own, and the app runs the tests and merges into main when the turn ends.
- **Events.** Calendar entries worth preparing get a briefing thread the day before.
- **Usage limits.** A turn that hits Claude's limit is held and carries on by itself when the limit lifts.
- **Repairs.** When something breaks, the app opens a thread in which Claude fixes the app's own code.

## How it works

```mermaid
flowchart LR
  subgraph You
    B[Browser on the laptop]
    P[Browser on the phone]
  end
  subgraph Server["Node server (laptop, or the Pi)"]
    Q[Queue and cards]
    R[Thread runner]
    U[Brain update]
  end
  B --> Server
  P -- Tailscale --> Server
  R -- Claude Agent SDK --> C[(Claude, your plan)]
  R -- read only --> V[(Vault clone)]
  U -- one commit per press --> VG[(Vault repo on GitHub)]
  R -- branch, test, merge --> G[(Your code repos)]
  R -- tools --> M[Gmail and Calendar]
  Server -- every 2 min --> D[(Data repo: threads and state)]
```

- **Server:** Node 20+, Express 5 and WebSockets in `server/`. Each Claude turn runs through the [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview), signed in with your Claude subscription rather than an API key.
- **Front end:** plain JavaScript in `public/`, with no build step. It uses marked, DOMPurify, KaTeX and highlight.js.
- **Guard rails in code.** Threads can write only to their own folder, their workbench, and a repo they hold. Push, branch switching and destructive git commands are refused. Sending mail exists only behind a button.
- **Prompts** for each kind of run are in `prompts/`. They point to the rules in the vault instead of repeating them.
- **Tests:** `npm test` runs the whole app against throwaway git repos and a stand-in Claude.

## Try it

You need [Node.js](https://nodejs.org) 20 or newer and Git.

```
git clone https://github.com/fburgerdev/app-ai
cd app-ai
npm install
npm run demo
```

`npm run demo` needs no account. It builds a throwaway vault, starts the app with a stand-in Claude and opens it in the browser.

## Setting it up for real: what you need for what

Only the first row is required. Everything else adds one feature and can be left out.

| You want | You need | Guide |
|---|---|---|
| **The app itself** (threads, queue and files) | Node 20+ and Git. Sign in with `npm run login` for Claude or `npm run login -- codex` for ChatGPT, then run `npm start`. | [AI providers](docs/providers.md) |
| Vault context and Update brain | A Git repository with your Markdown vault, set as `brainRepo` in `config.json` | [With your own vault](#with-your-own-vault) |
| Threads and state kept on GitHub, and taken over by another computer | A private GitHub repository selected with `npm run setup` | [New instance](#set-up-a-new-instance) |
| Start the app automatically on Windows or Linux | Run the installer in `deploy/windows` or `deploy/linux` | [laptop.md](docs/laptop.md#autostart) |
| Gmail and Calendar (mail cards that send, events, mail threads) | Your own Google Cloud OAuth client, about 10 minutes, free | [google.md](docs/google.md) |
| The app on your phone | Tailscale on both devices, plus `tailscale serve` and `allowedHosts` | [pi.md](docs/pi.md#without-a-pi-reaching-the-laptop-from-the-phone) |
| Work going on while the laptop sleeps | A Raspberry Pi 4/5 (64-bit) with Tailscale, the systemd units in `deploy/`, and `remote` in the laptop's config | [pi.md](docs/pi.md), [laptop.md](docs/laptop.md) |
| Claude renaming and creating repos | Nothing if git on the machine is signed in; otherwise a GitHub token | [repos.md](docs/repos.md) |
| Claude running commands on the Pi (`pi_shell`) | An SSH key from the laptop to the Pi, and a sudoers entry | [pi.md](docs/pi.md#claude-runs-the-pi) |
| Video Kit and Code Kit | The optional Companion apps plugin and Git access to each app's own repo | [plugin setup](docs/plugins.md#companion-apps) |

### Set up a new instance

Clone the app-ai code repository you want to run and open that checkout. Choose an existing private GitHub repository that this computer can read and write with Git. Then run:

```sh
npm run setup -- fburgerdev/app-ai-data
npm start
```

`npm run setup` prompts for the repo and asks whether to use Claude or ChatGPT for new chats. It checks the selected sign-in and opens the login flow if needed. Run it again from the same checkout to change the default. For scripted setup, pass `--provider claude` or `--provider chatgpt` and install dependencies and sign in separately.

The selected repo holds the app's inbox and state. A fresh instance restores any state already on the data repository's `main` branch at startup.

For a second independent inbox on the same device, use a separate code checkout, a separate data repository, and a different port, for example `npm run setup -- theoater/data --port 4318`. Setup creates `.app-data/` inside each new checkout. The code repository ignores this folder. The two repository names appear in **Settings → System → Repositories**. Install and pair the [Handoff plugin](docs/plugins.md#handoff) to pass threads between the inboxes.

Existing installations keep their current data directory. To move one, stop the app and its autostart service, run `npm run setup -- --migrate-data` from its code checkout, then restart it. The command copies the local profile, including unpublished data, and keeps the original folder as a backup. Keep the checkout when you need its local data, and avoid Git cleanup commands that remove ignored files. Installations that set `APP_AI_DATA` keep using the directory set by that override.

### With your own vault

For read-only thread context, connect a Markdown repository in Settings → Plugins → Vault context. See [plugin setup](docs/plugins.md#vault-context).

The existing Brain and Update brain workflow uses a vault with a specific layout. Run `npm start` once to create `config.json` in the data folder (`%LOCALAPPDATA%\app-ai` on Windows, `~/.local/share/app-ai` on Linux). Set your repo and restart the app:

```json
"brainRepo": "https://github.com/you/your-vault.git",
"dataRepo": ""
```

The app expects a vault laid out like this. A missing file only switches off the part that reads it:

```
AGENTS.md                      how the assistant should work with you (any agent reads it)
CLAUDE.md                      one line, @AGENTS.md, so Claude Code reads it too
Agent/Instructions.md         the rules, put into every thread
Agent/Thinking With Me.md     how thinking sessions run, put into every thread
Core/Projects/Projects Index.md   projects listed under "## [[Area]]" headings
Core/Projects/*.md, Core/Areas/*.md   one note each, with a "Status:" line for projects
Core/People/*.md               "Last contacted:" and "Status:" lines
Core/Next Actions.md           "- [ ] …" lines under "## [[Project]]"
Core/Waiting For.md, Core/Someday.md, Core/Horizons/30,000 ft Goals.md
```

`npm start` then opens http://localhost:4317. To give it its own window, use **Install** in Chrome or Edge.

Be warned that the prompts in `prompts/` are written for one person and use his name. Adapting them is the real work if you want to use this yourself.

## Docs

- [docs/manual.md](docs/manual.md): every feature, every key, and every setting in `config.json`
- [docs/laptop.md](docs/laptop.md): autostart, and handing over between the laptop and the Pi
- [docs/pi.md](docs/pi.md): running it on a Raspberry Pi, and reaching it from the phone
- [docs/google.md](docs/google.md): connecting Gmail and Google Calendar
- [docs/repos.md](docs/repos.md): threads that work in GitHub repos

## Layout of the repo

```
server/     the app: runner, queue, cards, brain update, mail, repos, sync
public/     the browser interface (index.html, app.js)
prompts/    the instructions for each kind of Claude run
deploy/     autostart for Windows and Linux, systemd units and the Linux updater
scripts/    login, demo, read-log viewer
test/       node --test suites, run against a stand-in Claude
docs/       the guides above
```
