# Running app-ai on the hub

## Autostart

| Platform | Install | Uninstall |
| --- | --- | --- |
| Windows | Double-click `deploy\windows\install-autostart.cmd`. | Double-click `deploy\windows\uninstall-autostart.cmd`. The current session can finish normally. |
| Linux with systemd | Run `./deploy/linux/install-autostart.sh` as your regular user after installing Node.js and Git. It starts the app now and enables the app and updater at login. | Run `./deploy/linux/uninstall-autostart.sh` as the same user. It stops the app and updater and removes their autostart units. |

Both uninstallers leave the app checkout, configuration and data in place.
On an always-on hub, enable the user manager at boot as described in [the Pi setup](pi.md#5-keep-it-running).

## Hub setup

The intended everyday host is the hub. Open the inbox from the laptop and leave the work
on the hub. Take it back explicitly for an exception, then hand it back to the hub.
Laptop sleep, wake and loss of connectivity should preserve the selected host.

Both devices run the standalone app-ai checkout. Set `hubHandover: true` in both
profiles. On the hub, use an empty `remote` and a private bare data repository.
On the laptop, set `remoteName` to `Hub` and point `dataRepo` to the same repository
over SSH. A fresh hub waits for an explicit handover. During an exception the hub
remembers the laptop owns the inbox, including through a restart.

For the staged installation the hub service is `app-ai.service` under `flo@hub`,
with the checkout at `~/app-ai`, loopback port 4318 and the bare repository at
`/home/flo/.local/share/app-ai-handover/data.git`. The laptop repository address is
`flo@hub:/home/flo/.local/share/app-ai-handover/data.git`. When putting the pair into
service, forward port 4318 privately with
`ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:4318:127.0.0.1:4318 flo@hub`
and set the laptop remote to `http://127.0.0.1:4318`. Reopen the tunnel after a
disconnect. The selected owner survives the interruption.

Activate these laptop settings when ready to sync the live profile. The normal data
timer can publish as soon as the laptop restarts. Confirm the app's provider sign-ins,
start the hub service in standby and use the laptop's handover switch for the first move.
Both hosts check that they received the saved revision before accepting work.

After handover, keep using the laptop’s usual app address. The laptop provides the
handover controls and forwards the interface, Settings, Google sign-in and Talk to the
hub. Personal display choices such as the light or dark theme stay in the browser.
With the same Google OAuth client and age key on both hosts, one [Google sign-in](google.md#one-sign-in-across-the-laptop-and-hub) follows the handover.

Video Kit and Code Kit run on the laptop. While the hub owns the inbox, open the
handover menu and choose **Fetch Hub repos** to clone the hub's repos or fetch their
published branches from GitHub into the laptop's repo folder. Existing checkouts stay
on their current branches, and the hub keeps working. Fetch again once the hub has
pushed any work you want to review.

Reload the inbox on the laptop to check for app updates on both hosts. Each host
restarts when idle. **Settings → System** shows the hub and bridge versions when
handed over. On Linux, run the app under `app-ai.service` so its updater can replace
the running process and verify the new revision.

## Earlier Pi setup

The instructions below describe the older heartbeat-based pairing. Its background lease
expires after three minutes without the laptop. A hub deployment that must preserve a
laptop exception through disconnection needs durable ownership.

## Setting it up on the laptop

1. **Start the app with Windows.** Double-click `deploy\windows\install-autostart.cmd` once.
   From then on the app starts by itself, without a window, when you log in. It keeps itself
   up to date: every ten minutes it looks for a newer version on GitHub, takes it as soon as
   Claude is not working on anything, and restarts; the open window reloads by itself. If a
   new version does not start, it goes back to the one before. If it stops unexpectedly (a
   crash, or something stopped its process), it starts again by itself after five seconds,
   up to 20 times; `start.cmd` does the same. A thread never stops processes by name or
   the app's own ports: the app refuses such commands (30-11-2026). Settings → System shows
   the version that runs. What happens at start is in `%LOCALAPPDATA%\app-ai\startup.txt`. To undo: Win+R, `shell:startup`, delete
   "Brain app.vbs".
2. **Install the app from the laptop, not from the Pi.** Open `http://localhost:4317` in
   Chrome or Edge and install it from there (the install icon in the address bar). Remove the
   one you installed from the Pi's Tailscale address: that one only opens while the Pi is on.
3. **Tell the laptop where the Pi is.** In the laptop's `config.json`
   (`%LOCALAPPDATA%\app-ai\config.json`) add the address you use for the Pi:
   `"remote": "https://<your-pi>.<tailnet>.ts.net"`. Restart the app. Without this line the
   laptop simply works alone and shows no switch. The Pi's own `config.json` needs nothing.
4. **Each computer has its own sign-ins.** They are never synced: Claude (the laptop needs
   Claude Code signed in, like the Pi), Google (Settings → Connections, once per computer),
   and the keys in `config.json` (Groq and the like).

## The status line

Under the top bar, on the laptop, one line says where things stand:

- **Which side does the work**: Laptop or Pi.
- **Whether the laptop can sleep.** "Everything is saved. Safe to suspend the Laptop." when
  nothing is running and everything is on GitHub. While Claude is working, a brain update or
  a card run is going, or changes are not on GitHub yet, it says so: keep the laptop awake.
- **Whether the Pi could take over**: "Pi is ready", "Pi: waits for one thing" (hover to see
  what), or "Pi is off". Repo work that is only on the laptop (branches not pushed) is named
  too; it does not travel, so push it first in the thread's repo panel.

**Hand over to the Pi** starts the takeover. If Claude is still working here, the line says
it hands over as soon as that is finished (Cancel stops it). Then the laptop saves to GitHub,
the Pi takes everything in, and the line turns green: "Handed over … Safe to suspend the
Laptop." From then on the laptop's window only passes everything on to the Pi.

**Take back to the Laptop** brings everything back, and only that click does: the laptop
remembers the handover (in `link.json` in its data folder, never synced), so it stays on the Pi
when the app restarts or updates itself, when the laptop wakes up, and when the Pi stops
answering for a while. In that last case the row says the Pi is not answering and offers the
take-back; the laptop then works with what the Pi last saved. The Pi saves first if it can.

Background work (new cards, opening events, sorting threads into projects) runs on one side
only: on the laptop while it does the work, on the Pi while the laptop is handed over or off.

## How the threads stay together

Both computers keep their state in the same data repo on GitHub (`app-ai-data`). Every two
minutes each one takes in what the other saved and saves its own; the laptop also tells the Pi
the moment it has saved. A handover does the same at once, in both directions. So:

- What you do on the phone (which talks to the Pi) shows up on the laptop within a couple of
  minutes, and the other way round.
- Threads are separate folders, so work on different threads never collides. If the same
  thread got messages on both sides, the conversation keeps both. A thread's status changed
  on both sides is taken from the side that is further on: the one that knows more of the
  conversation, then the one that runs its turn, then the one changed last. For any other
  file changed on both sides (a setting), the version saved to GitHub first wins.
- With the Pi off, the laptop just works; nothing can sync to the Pi until it is back, and
  when it is, it catches up by itself.
- If the Pi goes off without warning while it has everything, the laptop stays handed over
  until you take it back; then it carries on with what the Pi last saved (at most two minutes
  old). The rest comes in when the Pi is back.
- No internet at all: the laptop works on what it has and saves when it is online again.

What does not travel: a turn Claude is in the middle of (it finishes where it started), and
work in a repo that is not pushed. Push a thread's branch (repo panel → Only push) before you
continue it on the other side.

## The phone

The phone keeps using the Pi's Tailscale address, so it needs the Pi to be on. With the Pi off
for days, the laptop can stand in while it is awake: `tailscale serve --bg 4317` on the laptop
and its Tailscale name in the laptop's `allowedHosts`, as in [pi.md](pi.md).
