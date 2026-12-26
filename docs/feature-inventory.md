# app-ai feature inventory

Review proposal for making the standalone app reusable. The inventory covers the app at `7f7ae4c` on 26 December 2026. The categories describe where each feature should land. The last column describes what that feature would need for reuse, or what belongs in a personal profile.

| Category | Meaning |
| --- | --- |
| **Everyone** | Part of the standard app because it serves the basic inbox workflow. |
| **Optional** | Reusable by people who want a particular workflow, integration or deployment. Enable through configuration where that is enough, or package separately where it brings its own policy or dependencies. |
| **Personal** | A particular user's rules, data layout, accounts, machine setup or companion-app wiring. Keep these in that user's profile or plugin. |
| **Outside the personal setup** | Existing features outside the active personal setup and its routine testing. Daily reports remain available as a reusable option. Retirement candidates stay provisional. |

The core works with an optional vault. The proposed default is a single-user inbox on one machine, with local state and one configured AI provider. A fresh install can open a thread, receive a reply, hand over a file and move through the inbox before the user connects a vault, Google or GitHub. Auto-running jobs and external writes each need their own enablement or user action.

Prioritize routine verification of the core and the plugins in active personal use. Keep the four retirement candidates outside that setup while deciding their status. The inventory records the proposed dispositions and the capabilities each depends on.

## 1. Inbox and threads

| Feature | Category | For reuse |
| --- | --- | --- |
| Thread lifecycle | Everyone | Keep New, Send, Send and done, Done, reopen, archive, delete and manual retry available with local state. Provide an archive path independent of Update brain, which currently clears filed threads from Done. |
| Inbox and manual triage | Everyone | Keep the one-at-a-time queue, Enter-to-next, Requeue, drag ordering and manual selection. Give a fresh inbox a predictable built-in order. |
| Search and commands | Everyone | Search titles and conversation text, jump to a match and show commands for the features present in the installation. |
| Titles, labels and projects | Everyone | Keep manual names and grouping plus automatic titles. Let enabled workflows supply project choices, thread types and classification examples. |
| Pins, Focus and Catch-up | Everyone | Keep quiet pinned threads, one-line pings, Later and focus by project or personal work. Make the two-pin limit, expiry and calendar or mail exceptions configurable where applicable. |
| Reply buttons and rendered blocks | Everyone | Keep structured replies, answer buttons, pending picks and Agree. Give generic replies a neutral vocabulary and let workflows register what a confirmation means. |
| Decision blocks that file to named lists | Personal | Keep the current mapping from confirmation buttons to the four action files and the rules that decide which lines require confirmation. |
| Layout and access | Everyone | Keep responsive browser and installable app views, keyboard shortcuts, custom reply buttons, button order, hide/show, appearance and text sizing. |
| Learned queue ranking | Outside the personal setup | Retirement candidate. It learns a profile from triage choices and uses it to rank the inbox. Preserve the built-in queue order, manual ordering and Requeue. |
| Pomodoro and sleep screen | Optional | Make the timer, break pattern, sleep hours and blocking behaviour user choices. |

Present in `public/app.js`, `public/reply-blocks.js`, `server/queue.js`, `server/labels.js`, `server/pings.js`, `server/store.js` and `prompts/pick.md`.

## 2. Running agents

| Feature | Category | For reuse |
| --- | --- | --- |
| Parallel turns and live status | Everyone | Keep independent threads, bounded concurrency, streamed replies, tool activity and stop controls. |
| Steering and queued messages | Everyone | Keep Add now and Next, editable queued messages, and visible status when Next is held. Expose which providers can steer a live turn. |
| Spin-offs | Everyone | Keep user-requested copies of conversation context and files. Make the cloned context visible to the user. |
| Provider adapters and session continuity | Everyone | Keep the common runner and the existing Claude and Codex adapters. One sign-in should suffice. Show which provider ran and make fallback a user choice. |
| Model and effort controls | Everyone | Keep per-turn choice, quick-select buttons and an automatic option. Use available models and efforts from the configured provider. |
| Personal effort presets | Personal | Keep the current model pairings, tier names and thresholds for using extra capacity overnight in the profile. |
| Recovery and continuation | Everyone | Keep retries, recovery after interruption, explicit delayed continuation and holds for usage limits. Surface when work will resume and let users cancel a hold. |
| Model-based supervisor | Optional | Keep reply assessment, automatic go-aheads and deciding whether to start a queued Next. Let operators set the actions it may start and its retry budget. |
| Usage and diagnostics | Everyone | Keep recent runs, activity, errors and available plan-limit information. Take provider-specific counters from the adapter. Keep detailed diagnostic logging configurable. |

Present in `server/runner.js`, `server/providers/`, `server/retry.js`, `server/supervise.js`, `server/limits.js`, `server/plan.js` and `docs/providers.md`.

**Proposed addition: scheduled tasks.** Let a user schedule a thread task or an enabled plugin job for a particular time or on a recurring basis. Persist the schedule across restarts, expose the next run and let the user pause or cancel it. The current app has job-specific timers and delayed continuation for a running thread. The night prune uses an external timer to trigger its own endpoint.

## 3. Files, reference material and memory

| Feature | Category | For reuse |
| --- | --- | --- |
| Attachments and versioned artifacts | Everyone | Keep upload, drag and paste, previews, open or download, edits and version diffs. The thread owns its files and explicitly publishes deliverables. |
| Workbench and file tools | Everyone | Keep per-thread script space and explicit file handover under configurable permissions. Allow an installation to run with script execution disabled. |
| Shared project documents | Optional | Keep the live working copy across threads on a project. Let a vault connection choose whether and where to mirror those files. Current mirroring uses `Work/<Project>/`. |
| Read notes and instructions from a vault | Optional | Connect a Git repo of Markdown files. The app keeps a local copy, loads rules and relevant project notes into threads, and lets the user open notes beside the chat. Ordinary threads get read-only access. Configure the repo, branch, note paths and which files to load automatically. |
| Update brain engine | Optional | Keep the manual run, per-thread water levels, transcript export, review questions and controlled commits. Let the vault profile supply the update rules, write targets and input sources. |
| Project and task outline | Optional | The host renders the outline and keeps the existing Brain checkout and caches. Brain outline supplies the layout and parsing policy for the connected vault. |
| Current GTD vault and filing policy | Personal | The personal Brain outline package contains the GTD parsers and wake instructions. Brain filing supplies the update rules, write targets and filing conventions. |
| Feedback capture and learning pools | Personal | Keep the current artifact categories, draft/sent pairs, thinking-session records, format pools and rules for when feedback becomes writing guidance. This is separate from the optional learned inbox ranking. |
| Note length limits during Update brain | Personal | Keep the current project and area word limits and shortening rules in the vault profile. Update brain applies these rules itself. |
| Night prune | Outside the personal setup | Retirement candidate. A timer triggers a dedicated vault clean-up that archives or removes outdated notes in batches, updates indexes, commits each batch, and collects unresolved questions for the morning. Its schedule is one possible use of generic scheduled tasks. |
| Secrets and encrypted documents | Optional | Keep named placeholders, explicit reveal or use, and tool-specific access. Configure the key, encrypted store and document paths independently of the current vault layout. |

Present in `server/store.js`, `server/workfiles.js`, `server/brain.js`, `server/extract.js`, `server/threadexport.js`, `server/projects.js`, `server/checkins.js`, `server/nextactions.js`, `server/prune.js`, `server/notelimits.js` and `server/secrets.js`. The filing prompts and policy are supplied by the Brain filing plugin.

## 4. Cards, email, calendar and reports

| Feature | Category | For reuse |
| --- | --- | --- |
| Cards and decisions | Everyone | Keep editable cards, accept or decline, optional reasons, and the ability to open work as a thread. Let workflows define card sources and the actions each card offers. |
| Opportunities, follow-ups and work proposals | Optional | The shared Opportunities package supplies the reply and work proposal policies. The host runs the jobs, checks duplicates and keeps editable drafts and decisions. A vault is optional. |
| Current outreach and chases | Personal | The personal Opportunity rules package supplies outreach, Waiting For chases and vault-specific context. It has a separate switch and requires shared Opportunities with a writable Brain. |
| Mail drafting and Gmail | Optional | Keep editable drafts and attachment handling, plus Gmail search, draft and send buttons after connection. Keep delivery behind the user's action and let them configure sender identities. |
| Inbox import and suggested replies | Optional | Keep incremental mail import, reply suggestions and mail-triggered threads. Let a workflow define eligibility, priority, and which details go to memory or tasks. |
| Current mail policy | Personal | Keep sender aliases, rules for relevant contacts and topics, Waiting For filing, writing rules and the criteria for a “Today” reply. |
| Calendar connection and event threads | Optional | The shared Calendar package supplies Google scopes, tool selection, preparation and briefing policy, and event timing. The host manages the sign-in and stores events. Calendar discovery works without a vault or Opportunities. Gmail adds mail history when enabled and connected. |
| Daily reports | Outside the personal setup | Keep available as a reusable, opt-in feature. Allow a user to pick sources, schedule, day boundary and what counts as a result. |

Present in `server/cards.js`, `server/mail.js`, `server/google.js`, `server/events.js`, `server/mailhistory.js`, `server/days.js`, `prompts/cards.md`, `prompts/cards-calendar.md` and `prompts/day.md`.

Install or update the shared and personal libraries under **Settings → Plugins** as described in [Plugins](plugins.md). Existing Google grants and writable Brain installations retain their compatibility workflows during the library update. The saved switches control each service after discovery. Calendar and Gmail share a sign-in, and Calendar preparation is independent of the Opportunities plugin and the general seeking switch.

## 5. Coding and companion apps

| Feature | Category | For reuse |
| --- | --- | --- |
| Repos in threads | Optional | Keep opening one or more repos in a turn, project defaults, branches, a diff and explicit push/merge actions. Resolve repos against the user's accounts and each repo's base branch. |
| Parallel repo work and stacks | Optional | Keep leases, worktrees, exclusive operations and the lead/subthread workflow that integrates a stack. Let repo policy say how to split, test and integrate changes. |
| Test and ship | Optional | Keep local tests or GitHub Actions, retryable merges and follow-up on failed tests or conflicts. Make test commands, automatic push and automatic merge explicit choices for each repo. |
| GitHub repo administration | Optional | Keep list, create and rename behind the user's account and authorization. Load owner, visibility and naming conventions from their setup. |
| Repair threads | Optional | Keep automatic issue capture and an opt-in repair workflow. Configure the target repo, diagnostic inputs and approval for integrating a fix. |
| Companion-app integration | Optional | Allow selected tools to expose an app link, open or refresh a repo version and coordinate access when they edit the same repo. Extract only the capabilities the companion apps actually share. |
| Current Video Kit and Code Kit wiring | Personal | Keep the specific repos, local ports, repo discovery, video save/lock handover and the Code Kit launch and review conventions in their respective integrations. The companion apps could be reused separately. |

Present in `server/repos.js`, `server/ship.js`, `server/stack.js`, `server/repair.js`, `server/companion-apps.js`, `server/videokit.js` and `docs/repos.md`.

## 6. Talk and phone

| Feature | Category | For reuse |
| --- | --- | --- |
| Browser Talk | Optional | Keep reading the inbox, dictating with the browser's built-in recognition, reading aloud with the device's voice, routing to threads or commands, asking the host a question and handling brief disconnects. Configure languages, names and command vocabulary. |
| Extra speech backends | Outside the personal setup | Retirement candidate. Covers Groq transcription and Piper and OpenAI voices. Browser Talk has its own device-based speech path. |
| Phone-number access | Outside the personal setup | Retirement candidate. Covers dialing the inbox through Twilio. The calling guide records simulated testing. |
| Personal speech vocabulary | Personal | Keep the preferred languages, contact and project names, and recurring corrections in the user's profile. |

Present in `public/walk.js`, `server/host.js`, `server/speech.js`, `server/voice.js`, `docs/voice.md` and `docs/calling.md`.

## 7. Setup, storage and deployment

| Feature | Category | For reuse |
| --- | --- | --- |
| Local setup and demo | Everyone | Keep a local start path, provider setup and a demo with sample data. Start with neutral config, sample prompts and no personal remotes. |
| Local persistence and permissions | Everyone | Keep thread state and files on the machine, with explicit workbench and repo boundaries. Each installation owns its data and policy. |
| Git backup and device sync | Optional | Keep backup, restoration and state sync through a user-selected private repo. Specify which files and credentials can travel. |
| Hub/laptop ownership and handover | Optional | Keep same-user handover, standby and reconnect, the browser bridge, published repo fetching and optional encrypted Google sign-in sharing. Support a configurable primary host. |
| Autostart and app updates | Optional | Keep service installers, idle update locks, restart recovery and rollback. Use the installed app's chosen update source and supported platform. |
| Installed machine settings and admin tools | Personal | Keep the actual hub/laptop pairing, SSH details, network addresses, Pi administration, repository defaults and machine-specific deployment settings in the installation profile. |

Present in `server/config.js`, `server/state.js`, `server/datasync.js`, `server/link.js`, `server/gate.js`, `server/selfupdate.js`, `server/pi.js`, `scripts/demo.mjs`, `deploy/` and `docs/laptop.md`.

## Where to start generalizing

1. **Start on one machine.** Run the basic inbox with a fresh data folder and one provider. Check that it can create, answer, search, close and reopen a thread, as well as upload and receive a file, with zero calls to personal repos.
2. **Try the same inbox with two different vault layouts.** Move project discovery, rules and filing targets behind the vault profile. Keep the current GTD behaviour as one profile and use a differently structured Markdown repo as the second. Verify that each writes only where its own profile allows.
3. **Enable one connection at a time.** Try Gmail and repo work with separate accounts and decide which choices need user settings. Apply those same boundaries to cards, Talk, the hub and the companion apps as they come up.

This is a source inventory based on the shipped UI, server modules, prompts and setup guides. It does not certify integrations on a fresh install. Handover in the inventory is between devices running the same user's inbox. Sending a thread between independent installations and integrating a company vault with permission-specific views are separate roadmap items.
