# Running app-ai on multiple devices

## Autostart

| Platform | Install | Uninstall |
| --- | --- | --- |
| Windows | Double-click `deploy\windows\install-autostart.cmd`. | Double-click `deploy\windows\uninstall-autostart.cmd`. The current session can finish normally. |
| Linux with systemd | Run `./deploy/linux/install-autostart.sh` as your regular user after installing Node.js and Git. It starts the app now and enables the app and updater at login. | Run `./deploy/linux/uninstall-autostart.sh` as the same user. It stops the app and updater and removes their autostart units. |

Both uninstallers leave the app checkout, configuration and data in place.
On an always-on hub, enable the user manager at boot as described in [the Pi setup](pi.md#5-keep-it-running).

## Shared inbox with equal devices

Click the device badge at the top of the inbox and choose **Handover to** the device you want. If there are several destinations, choose one in the menu first. The active device finishes its turns, saves to the shared data repository, and gives up ownership. The destination opens the saved revision before accepting work. Any online standby forwards the browser and incoming peer Handoff requests to the owner. The owner's own address works directly. You can see the full device list under **Settings → Connections → Device handover**.

The private data repository coordinates ownership. Each enrolled device needs access to the same `dataRepo` and `dataBranch` and can use its own Git URL. The app keeps a separate branch named `app-ai-devices-<group>` with the authenticated device list and ownership record. Leave that branch and each device's local `device-ownership.json` in place. The owner can work through a network outage. Transfers wait for the data repository and destination, and a standby never takes over because it cannot reach the owner. If publication is interrupted after the old owner has stepped down, the app retries when it reconnects.

### Set up or upgrade an inbox

1. Update app-ai on every device. For a controller/receiver pair, check that the handover is settled and save on the device that owns the inbox. Keep the existing data folders and `link.json` files. For an older heartbeat pair, use durable handover first.
2. Stop all app-ai processes that use this inbox. Retire any profiles you will leave out. Choose a group and a unique ID for each device using lowercase letters, digits and hyphens. Generate one random 32-byte key, for example with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`, and copy it privately into the local `config.json` on each device.
3. Add `deviceMembership` to each device. Set `initialize` on the device that currently owns the inbox. List that device and the existing candidate addresses you want to carry over. Keep the old role fields in `config.json` for the migration check. Here is an example of the new section on the owner. Replace the example key and addresses with yours.

   ```json
   {
     "deviceMembership": {
       "group": "home-inbox",
       "id": "desk",
       "key": "<64 lowercase hexadecimal characters>",
       "initialize": [
         { "id": "desk", "name": "Desk", "url": "https://desk.example.ts.net" },
         { "id": "hub", "name": "Hub", "url": "https://hub.example.ts.net" }
       ]
     }
   }
   ```

4. On the other devices, set the same group and key, set each device's own `id`, and omit `initialize`. Each saved address must lead to the same device from all members. Use private HTTPS origins or loopback tunnels with consistent port mappings. Put the device's own endpoint host in its local `allowedHosts` when needed. Start the owner and then the other devices. Settings will show the current owner. Initial candidate addresses are verified before the first transfer to each.
5. To add another device later, configure it with its own ID, the shared group and key, shared Git data, and an allowed private address. Start it, then use **Register or update a device** in Connections on any member. The owner verifies the endpoint before saving it. To change the current owner's address, first transfer to another device. If a local ownership record is lost, keep that installation out of service while its identity is recovered. Each device needs its own data folder and local ownership record.

The shared key stays in local configuration. Use private transport between members and keep write access to the data repository within the trusted group. The saved role fields and `link.json` remain useful during migration. After enrollment, keep every profile in membership mode, including while its device is offline.

Provider sign-ins, vault permissions, and work in local repo checkouts still belong to each installation. Push repo work before continuing it on another device. With the same OAuth client and age key on both devices, [Google sign-in](google.md#one-sign-in-across-the-laptop-and-hub) can follow the inbox. Use the owner's address for a new sign-in, or set the owner's `google.bridgeOrigin` to the browser's bridge address. The shared inbox carries its Handoff identity and pairing credentials across ownership changes in its encrypted Handoff state.

Workflows can read the verified advertised origins through `link.advertisedDeviceEndpoints()` or `GET /api/devices/endpoints`. A device's own `local` endpoint becomes available after registration is verified. The shared `owner` endpoint follows the ownership record, and `activeHere` tells whether this host has finished taking ownership. Device onboarding supplies these addresses.

### Tailscale for Handoff

Follow these steps on each Windows or Linux device that should receive cross-device Handoff traffic, including any registered standby.

1. Install Tailscale, connect the device to the tailnet, and enable HTTPS certificates for the tailnet if prompted. Allow the paired devices to reach each other's Serve ports through your tailnet policy.
2. On that device, open its app-ai at `http://localhost:4317` (use that installation's port) and go to **Settings → Connections → Tailscale for Handoff**. The local browser address selects the device even while it forwards inbox work to the owner. For a headless device, open its loopback app through an SSH tunnel that keeps the same port.
3. If the panel proposes a new route, choose **Enable private route**. app-ai calls the local Tailscale CLI as its own account to add a dedicated HTTPS mount for `/api/handoff/peer`, then verifies that it reaches this app-ai listener. If the route is already configured, choose **Verify**.
4. If the panel shows **permission needed**, run its displayed command on that device, using a Linux terminal with `sudo` or Administrator PowerShell on Windows as shown. app-ai does not elevate its privileges. Return to the same Connections panel and choose **Verify**. Wait for the **verified** status.
5. In **Settings → Plugins**, use **Update** on the shared library if it is already installed. An installed library stays pinned until updated. Enable **Handoff**, enter the inbox name, and [pair the two inboxes once](plugins.md#handoff).

The verified HTTPS host and port are admitted locally for authenticated Handoff traffic at `/api/handoff/peer`. Leave this dedicated route out of **Allowed hosts**. Use **Allowed hosts** for full app access through a proxy or a full app Serve origin, including its nonstandard port when applicable. Settings entries for Allowed hosts sync with the inbox, while the verified Handoff route is saved on the device that serves it.

Keep the full app origins registered under **Device handover** for ownership checks, transfers, browser access and forwarding between members. The shared inbox advertises member Handoff routes with the current owner's route first. A member can also receive Handoff at the peer path on its registered full app origin when that origin is usable for Handoff. If the direct route fails, a reachable standby can forward to the current owner. This requires the owner to be reachable from the standby. Changing owners keeps the pairing.

## Device handover

For a legacy pair, choose one device as the controller and prepare one or more receivers. Open the inbox at the controller's usual address. The controller starts with the inbox and each receiver waits in standby. Sleep, restart and disconnection preserve the selected owner.

On both installations, set `dataRepo` and `dataBranch` to the same private repository and branch. Each installation can use its own Git URL for the repository. This is the same configuration used for ordinary backup and restore on one device.

Make the receiver reachable from the controller at a private origin. An SSH loopback tunnel or a private reverse proxy into the receiver's loopback listener can provide this address. For example, forward the receiver's port 4318 with `ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:4318:127.0.0.1:4318 user@receiver`. Keep the protocol reachable only by the trusted devices.

Set these fields in the receiver’s `config.json`.

```json
{
  "deviceHandover": {
    "role": "receiver",
    "localName": "Workshop",
    "peerName": "Desk"
  }
}
```

Confirm each device's AI sign-in. On the controller, install or update the shared library in **Settings → Plugins** and turn on **Device handover**. Open the controller's local app address, then go to **Settings → Connections → Device handover**. Enter the receiver's name and private address, such as `http://127.0.0.1:4318`, and click **Add device**. An existing receiver from `config.json` already appears in the **Handover candidate** list. Select the destination there, then choose **Handover to** that device in the inbox status menu.

For Tailscale, enter the receiver's private HTTPS address from Tailscale Serve. Use **Edit device** to change the selected receiver's name or address and **Check connections** to see which saved addresses answer from the controller. Set up and sign in to Tailscale on the devices. [Private access over Tailscale](pi.md#3-tailscale)

The first transfer brings the shared plugin settings to a receiver in standby. Both devices verify the revision before accepting work. The controller then forwards the interface, Settings and Google sign-in to the receiver. With the same OAuth client and age key on both, a [Google sign-in](google.md#one-sign-in-across-the-laptop-and-hub) can follow the inbox.

Use the controller's status menu to take back the inbox. Wait for the receiver to reconnect if necessary. The receiver saves and pauses before the controller resumes. You can add candidates and use **Remove unused devices** from the controller's Connections page while a receiver owns the inbox. Take back the inbox before selecting, editing or removing the receiver in use. Device names must be unique. The candidate list and the selected destination live on the controller. Each device keeps its own `link.json` with its ownership record. Keep those files when upgrading. The controller must own the inbox to change the Device handover switch. Removing the library or losing access to it pauses new transfers and leaves take-back available.

Video Kit and Code Kit run on the controller. Use **Fetch repos** in the status menu to fetch published branches while the receiver owns the inbox. Existing checkouts stay on their current branches. **Settings → System** shows the receiver and controller versions during handover.

### Upgrading an existing pair

Existing pairs using `hubHandover: true` and `remote` keep their device roles and owner. Update the app, then update the shared library. The plugin adopts an existing pair on discovery when no switch is saved. To move to the new configuration fields, use the same receiver origin and remove `hubHandover` and `remote` from your local configs. Keep each installation's data directory and ownership record.

## Earlier Pi setup

The instructions below describe the older heartbeat-based pairing. Its background lease
expires after three minutes without the laptop. A hub deployment that must preserve a
laptop exception through disconnection needs durable ownership. Set up durable handover
before adding more candidates.

### Setting up an earlier Pi pair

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
   and the keys in `config.json`.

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
