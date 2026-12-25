# Connecting Gmail and Google Calendar

The app signs in to Google as you, through a Google Cloud project that belongs to you. Nobody else is involved, and it costs nothing. Setting it up takes about ten minutes, once. Google renames its console pages now and then, so a label below may read slightly differently.

## What threads can do afterwards

- Threads can download a mail's attachments onto their own workbench, to read them, fill them in or show them to you. One goes into the vault's `Files/` only when you ask for it in the thread; the brain update files it. Reading mail already covers attachments, so there is nothing to connect again.
- Threads can search and read your mail, read your calendar, and add an entry to it. Entries they add are orange (Pumpkin) and can carry a Google Meet link. Guests are invited only when you ask for it in the thread: Google then mails them the invitation, and the thread gets a note saying who was invited.
- A mail Claude writes gets two buttons: **Put in Gmail** (a draft) and **Send** (after one confirmation). Only your click uses them.
- Sending a reply archives its conversation in Gmail (out of the inbox, still in All Mail; an answer brings it back) and closes the thread in the app.
- "Update brain" also reads the mail that arrived and went out since the last update.

Claude has no tool for saving drafts, sending mail, deleting anything or inviting people, so a thread cannot do those, whatever it is told. Sending exists only behind the Send button.

## Steps

1. Open https://console.cloud.google.com and create a project (any name, for example "Inbox").
2. **Enable two APIs**: under "APIs & Services" → "Library", search for and enable **Gmail API** and **Google Calendar API**.
3. **Consent screen**: under "APIs & Services" → "OAuth consent screen" (or "Google Auth Platform"), choose **External**, give the app a name and your mail address. Add your own Google address under **Test users**.
4. **Publish it**: on the same page, set the publishing status to **In production**. You do not need to submit it for verification. Without this step Google signs you out every seven days.
5. **Create the client**: under "Credentials" → "Create credentials" → "OAuth client ID", type **Web application**. Under "Authorized redirect URIs" add:
   - `http://localhost:4317/auth/google/callback`
   - if you run the app on the Pi: `https://<the Pi's tailnet name>/auth/google/callback` as well
6. Copy the **client ID** and **client secret** into `config.json` in the app's data folder:
   ```json
   "google": { "clientId": "….apps.googleusercontent.com", "clientSecret": "…" }
   ```
7. Restart the app, then open **Settings** (top right) → **Connections** and press **Connect Google**. Sign in with the account that holds your mail (if you have several, the one the others forward into). If you already connected Google on the laptop, use the handover setup below to reuse that connection.
8. Google shows a warning that the app is not verified. That is expected for your own project: choose "Advanced" → "Go to … (unsafe)", then tick every permission Google lists (mail, drafts, managing mail, calendar entries).

Connections now shows "connected". Every new turn in every thread can use mail and calendar.

## One sign-in across the laptop and hub

With hub handover enabled, use the same Google OAuth client ID and secret on both instances, the same `app-ai-data` repository and the same age identity configured as `secretsKey` on each. Keep the OAuth client settings and age key on the two machines.

An existing laptop sign-in moves the next time the laptop hands over to the hub. If the hub already owns the inbox, take work back to the laptop once before handing it over again. New sign-ins on either active instance are shared as soon as the app data saves. The shared repo stores the refresh token and connection details encrypted in `google-connection.age`. Short-lived access tokens for the shared sign-in stay in the app’s memory.

**Disconnect** clears the shared connection when app data syncs. Old commits still contain the encrypted record. To revoke the Google grant itself, remove the app from [your Google Account permissions](https://myaccount.google.com/permissions).

## Good to know

- A machine-local sign-in is kept in `google-token.json`, which is excluded from data sync. "Disconnect" in Connections deletes that local sign-in.
- After handover, the laptop bridge forwards both the start of sign-in and the callback to the active host. The browser returns to `http://localhost:4317` by default, and the active host saves the token. If the bridge uses a different address, set `google.bridgeOrigin` on the active host to that browser origin and register its `/auth/google/callback` URI in Google Cloud. When you open the hub directly, register the callback for the address you open it at.
- A mail is a file in its thread. You can edit it there, and every version is kept, yours and Claude's.
- If a thread reports that Google refused the sign-in, connect again in Connections.
- A sign-in from before 17-11-2026 cannot archive. Connections then shows **Connect Google again**; press it and allow everything.
