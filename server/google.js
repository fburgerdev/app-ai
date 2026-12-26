// Gmail and Google Calendar for threads.
//
// The app talks to Google directly, signed in as you through your own Google Cloud
// project (docs/google.md). Claude gets a small set of tools: search and read mail,
// download an attachment onto the thread's workbench, read the calendar, add a calendar
// entry. There is no tool that sends mail or deletes
// anything, so a thread cannot do those whatever it is told. A calendar entry can carry
// guests, who get Google's invitation (Florian's yes, 17-11-2026); the thread then gets a
// note saying who was invited.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, GOOGLE_TOKEN_FILE, log } from './config.js';
import { defineServer, defineTool } from './mcptools.js';
import { decryptBytes, encryptToOwnKey, secretsEnabled } from './secrets.js';
import { legacyGmail } from './gmail-policy.js';
import { calendarProfile } from './calendar-policy.js';

const scopeUrl = (scope) => `https://www.googleapis.com/auth/${scope}`;
const MODIFY = 'https://www.googleapis.com/auth/gmail.modify';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CALENDAR = 'https://www.googleapis.com/calendar/v3';
const SHARED_FILE = path.join(DATA_DIR, 'google-connection.age');

let config;
let selectGmail = () => legacyGmail;
let http = (...args) => fetch(...args);
const pendingStates = new Map(); // state -> { redirectUri, expires }
let sharedToken; // undefined: no shared record; null: disconnected or unavailable
let sharedBytes;
let sharingError = '';
let changingConnection = false;
let storage = Promise.resolve();

export function initGoogle(cfg, gmail = () => legacyGmail) {
  config = cfg;
  selectGmail = gmail;
}

// For tests: replace the network.
export function setHttp(fn) {
  http = fn;
}

const configured = () => Boolean(config?.google?.clientId && config.google.clientSecret);
const usesSharedData = () => Boolean(config?.hubHandover && config.dataRepo);
export const canShareConnection = () => usesSharedData() && configured() && secretsEnabled();
export const changingGoogleConnection = () => changingConnection;

function withStorage(fn) {
  const next = storage.then(fn);
  storage = next.catch(() => {});
  return next;
}

async function changeConnection(fn) {
  if (changingConnection) throw new Error('Another Google connection change is in progress. Try again in a moment.');
  changingConnection = true;
  try { return await fn(); } finally { changingConnection = false; }
}

function readLocalToken() {
  try {
    return JSON.parse(fs.readFileSync(GOOGLE_TOKEN_FILE, 'utf8'));
  } catch {
    return null;
  }
}

const readToken = () => sharedToken === undefined ? readLocalToken() : sharedToken;

function writeLocalToken(token) {
  fs.writeFileSync(GOOGLE_TOKEN_FILE, JSON.stringify(token, null, 2), { mode: 0o600 });
}

function removeLocalToken() {
  try { fs.rmSync(GOOGLE_TOKEN_FILE, { force: true }); } catch (err) {
    log(`google: could not remove the old local token file (${err.code || 'file error'})`);
  }
}

export function reloadSharedConnection() {
  if (!usesSharedData()) return;
  return withStorage(async () => {
    let bytes;
    try { bytes = fs.readFileSync(SHARED_FILE); } catch (err) {
      sharedBytes = undefined;
      sharedToken = err.code === 'ENOENT' ? undefined : null;
      sharingError = err.code === 'ENOENT' ? '' : 'The shared Google connection file could not be read.';
      return;
    }
    if (sharedBytes?.equals(bytes)) return;
    sharedBytes = bytes;
    sharedToken = null;
    sharingError = '';
    try {
      if (!secretsEnabled()) throw new Error('No age key');
      const { version, connection } = JSON.parse(Buffer.from(await decryptBytes(bytes)).toString('utf8'));
      if (version !== 1 || (connection !== null && (
        typeof connection?.clientId !== 'string' || typeof connection.refresh_token !== 'string' || !connection.refresh_token
      ))) {
        sharingError = 'This shared Google connection has an unsupported format.';
        return;
      }
      if (connection && connection.clientId !== config.google.clientId) {
        sharingError = 'The shared sign-in uses a different Google OAuth client. Set the same client ID and secret on both instances.';
        return;
      }
      sharedToken = connection ? {
        refresh_token: connection.refresh_token, scope: connection.scope || '', email: connection.email || '',
      } : null;
      // An existing shared record, including a disconnect, supersedes any legacy login.
      removeLocalToken();
    } catch {
      sharingError = 'This instance could not open the shared Google connection. Check that both instances use the same age key.';
    }
  });
}

async function writeSharedConnection(token) {
  const connection = token ? {
    clientId: config.google.clientId,
    refresh_token: token.refresh_token,
    scope: token.scope || '',
    email: token.email || '',
  } : null;
  const bytes = await encryptToOwnKey(JSON.stringify({ version: 1, connection }));
  const tmp = SHARED_FILE + '.tmp';
  fs.writeFileSync(tmp, bytes, { mode: 0o600 });
  fs.renameSync(tmp, SHARED_FILE);
  sharedBytes = bytes;
  sharedToken = token;
  sharingError = '';
  removeLocalToken();
}

// Only the active instance seeds the shared connection, just before it hands off.
export function shareExistingConnection() {
  if (!canShareConnection() || sharedToken !== undefined) return;
  return changeConnection(() => withStorage(async () => {
    if (sharedToken !== undefined || fs.existsSync(SHARED_FILE)) return;
    const token = readLocalToken();
    if (token?.refresh_token) await writeSharedConnection(token);
  }));
}

export function googleStatus() {
  const token = readToken();
  const connected = Boolean(configured() && token?.refresh_token);
  const gmailEnabled = Boolean(selectGmail());
  const gmailConnected = gmailEnabled && connected && hasGmailGrant(token);
  const calendarEnabled = Boolean(calendarProfile());
  const calendarConnected = calendarEnabled && connected && hasCalendarGrant(token);
  // A sign-in from before archiving existed holds no record of its permissions; it has
  // to be made again before Send can archive.
  const canArchive = gmailConnected && String(token.scope || '').split(' ').includes(MODIFY);
  return {
    configured: configured(), connected, gmailEnabled, gmailConnected, calendarEnabled, calendarConnected,
    canArchive, email: token?.email || '',
    shared: sharedToken !== undefined && !sharingError, canShare: canShareConnection(), sharingError,
    needsAgeKey: usesSharedData() && !secretsEnabled(),
  };
}

export const googleConnected = () => googleStatus().connected;
export const gmailConnected = () => googleStatus().gmailConnected;
export const gmailEnabled = () => Boolean(selectGmail());
export const calendarConnected = () => googleStatus().calendarConnected;

// Old saved tokens didn't always keep the scope. New calendar-only sign-ins do.
export function hasGmailGrant(token = readToken()) {
  return Boolean(token?.refresh_token && (!token.scope || /\/auth\/gmail\.(readonly|modify|compose)\b/.test(token.scope)));
}

// Older sign-ins without saved scopes were made when Calendar was always requested.
export function hasCalendarGrant(token = readToken()) {
  const scopes = String(token?.scope || '').trim().split(/\s+/).filter(Boolean);
  return Boolean(token?.refresh_token && (!scopes.length ||
    ['calendar.events', 'calendar'].some(scope => scopes.includes(scopeUrl(scope)))));
}

function requireCalendar() {
  if (!calendarProfile()) throw new Error('Enable Calendar in Settings → Plugins.');
  if (!hasCalendarGrant()) throw new Error('Calendar access is missing. Connect Google under Connections.');
}

function requireGmail() {
  const policy = selectGmail();
  if (!policy) throw new Error('Enable Gmail in Settings → Plugins.');
  return policy;
}

// ---------- signing in ----------

export function authUrl(redirectUri) {
  const state = crypto.randomBytes(16).toString('hex');
  const scopes = [...new Set([...(selectGmail()?.scopes || []), ...(calendarProfile()?.scopes || [])])].map(scopeUrl).join(' ');
  if (!scopes) throw new Error('Enable Calendar or Gmail in Settings → Plugins before connecting Google.');
  pendingStates.set(state, { redirectUri, scopes, expires: Date.now() + 10 * 60_000 });
  const params = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

async function tokenRequest(fields) {
  const res = await http('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.google.clientId, client_secret: config.google.clientSecret, ...fields }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google refused the sign-in: ${data.error_description || data.error || res.status}`);
  return data;
}

export async function finishAuth({ code, state }) {
  const pending = pendingStates.get(state);
  pendingStates.delete(state);
  if (!pending || pending.expires < Date.now()) throw new Error('This sign-in link has expired. Start again from Connections.');
  return changeConnection(async () => {
    if (sharingError) throw new Error(sharingError);
    const data = await tokenRequest({ code, redirect_uri: pending.redirectUri, grant_type: 'authorization_code' });
    if (!data.refresh_token) throw new Error('Google sent no long-lived token. Remove the app under myaccount.google.com/permissions and connect again.');
    const token = {
      refresh_token: data.refresh_token,
      access_token: data.access_token,
      expires: Date.now() + (data.expires_in || 3600) * 1000,
      scope: data.scope || pending.scopes,
      email: '',
    };
    if (hasGmailGrant(token) && gmailEnabled()) try {
      token.email = (await api(`${GMAIL}/profile`, { access: token.access_token })).emailAddress || '';
    } catch (err) {
      log(`google: connected, but the address could not be read: ${err.message}`);
    }
    await withStorage(async () => {
      if (sharingError) throw new Error(sharingError);
      if (canShareConnection()) await writeSharedConnection(token);
      else writeLocalToken(token);
    });
    return token.email;
  });
}

export function disconnect() {
  return changeConnection(() => withStorage(async () => {
    if (sharingError) throw new Error(sharingError);
    pendingStates.clear();
    if (sharedToken !== undefined || canShareConnection()) {
      // Keep an explicit disconnected record so a peer's legacy file cannot revive it.
      await writeSharedConnection(null);
    } else {
      fs.rmSync(GOOGLE_TOKEN_FILE, { force: true });
    }
  }));
}

async function accessToken() {
  const token = readToken();
  if (!token?.refresh_token) throw new Error('Gmail and Calendar are not connected. Florian connects them in the app under Connections.');
  if (token.access_token && token.expires > Date.now() + 60_000) return token.access_token;
  let data;
  try {
    data = await tokenRequest({ refresh_token: token.refresh_token, grant_type: 'refresh_token' });
  } catch (err) {
    throw new Error(`${err.message}. Florian has to connect Google again in the app under Connections.`);
  }
  const current = readToken();
  if (current?.refresh_token !== token.refresh_token) throw new Error('The Google connection changed. Try again.');
  current.access_token = data.access_token;
  current.expires = Date.now() + (data.expires_in || 3600) * 1000;
  if (sharedToken === undefined) writeLocalToken(current);
  return current.access_token;
}

async function api(url, { method = 'GET', body, access } = {}) {
  const res = await http(url, {
    method,
    headers: { Authorization: `Bearer ${access ?? await accessToken()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google answered ${res.status}: ${data.error?.message || 'no detail'}`);
  return data;
}

// ---------- mail ----------

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const isAscii = (s) => /^[\x20-\x7e]*$/.test(s);
const encodeWord = (s) => (isAscii(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

// "Jörg Beispiel <j@example.org>, other@example.org" with names made safe for a header.
function encodeAddresses(list) {
  return String(list || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const m = /^(.*)<([^>]+)>$/.exec(part);
      if (!m) return part;
      const name = m[1].trim().replace(/^"|"$/g, '');
      if (!name) return `<${m[2].trim()}>`;
      return `${isAscii(name) ? `"${name.replace(/"/g, '')}"` : encodeWord(name)} <${m[2].trim()}>`;
    })
    .join(', ');
}

// What kind of file an attachment is, from its name.
const FILE_TYPES = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=UTF-8', '.md': 'text/markdown; charset=UTF-8', '.csv': 'text/csv; charset=UTF-8', '.html': 'text/html; charset=UTF-8', '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel',
  '.odt': 'application/vnd.oasis.opendocument.text', '.zip': 'application/zip', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.ics': 'text/calendar; charset=UTF-8',
};
export const fileType = (name) => FILE_TYPES[/\.[^.]+$/.exec(String(name).toLowerCase())?.[0]] || 'application/octet-stream';

const wrap76 = (b64) => b64.replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');

// Builds the message in the form Gmail's API takes it. `attachments` are files that go
// along: [{ name, data (a Buffer), type? }]. Without any, the message is plain text, as
// it always was; with them it is the text followed by the files.
export function buildRawMessage({ from, to, cc, bcc, subject, body, inReplyTo, references, attachments = [] }) {
  const clean = (v) => String(v || '').replace(/[\r\n]+/g, ' ').trim();
  const headers = [];
  if (from) headers.push(`From: ${encodeAddresses(clean(from))}`);
  if (to) headers.push(`To: ${encodeAddresses(clean(to))}`);
  if (cc) headers.push(`Cc: ${encodeAddresses(clean(cc))}`);
  if (bcc) headers.push(`Bcc: ${encodeAddresses(clean(bcc))}`);
  headers.push(`Subject: ${encodeWord(clean(subject))}`);
  if (inReplyTo) headers.push(`In-Reply-To: ${clean(inReplyTo)}`);
  if (references) headers.push(`References: ${clean(references)}`);
  const text = Buffer.from(String(body || '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64');
  if (!attachments.length) {
    headers.push('MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64');
    return b64url(`${headers.join('\r\n')}\r\n\r\n${text.replace(/(.{76})/g, '$1\r\n')}`);
  }
  const boundary = `=_app_${crypto.randomBytes(12).toString('hex')}`;
  headers.push('MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${boundary}"`);
  const parts = [`--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(text)}`];
  for (const file of attachments) {
    // The name twice: the old way (every mail program reads it) and the new one (for umlauts).
    const name = clean(file.name).replace(/["\\]/g, '') || 'file';
    const plain = isAscii(name) ? name : encodeWord(name);
    parts.push([
      `--${boundary}`,
      `Content-Type: ${file.type || fileType(name)}; name="${plain}"`,
      `Content-Disposition: attachment; filename="${plain}"${isAscii(name) ? '' : `; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`}`,
      'Content-Transfer-Encoding: base64',
      '',
      wrap76(Buffer.from(file.data).toString('base64')),
    ].join('\r\n'));
  }
  return b64url(`${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}\r\n--${boundary}--\r\n`);
}

const header = (message, name) => (message.payload?.headers || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

function bodyText(payload) {
  if (!payload) return '';
  const find = (part, type) => {
    if (part.mimeType === type && part.body?.data) return fromB64url(part.body.data);
    for (const child of part.parts || []) {
      const hit = find(child, type);
      if (hit) return hit;
    }
    return '';
  };
  const plain = find(payload, 'text/plain');
  if (plain) return plain;
  const html = find(payload, 'text/html');
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function gmailSearch({ query, max = 10 }) {
  requireGmail();
  const n = Math.min(Math.max(Number(max) || 10, 1), 25);
  const list = await api(`${GMAIL}/messages?${new URLSearchParams({ q: query, maxResults: String(n) })}`);
  const out = [];
  for (const { id } of list.messages || []) {
    const m = await api(`${GMAIL}/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`);
    out.push({
      threadId: m.threadId,
      date: header(m, 'Date'),
      from: header(m, 'From'),
      to: header(m, 'To'),
      subject: header(m, 'Subject'),
      snippet: m.snippet || '',
      labels: (m.labelIds || []).filter((l) => ['SENT', 'INBOX', 'DRAFT', 'UNREAD'].includes(l)),
    });
  }
  return out;
}

// The files a message carries: every part with a file name, by its part id, which stays
// the same for a message (Gmail's attachment ids do not). Pictures shown inside the text
// (a logo in a signature) are marked inline, so they can be told from real attachments.
function walkParts(payload, fn) {
  const walk = (part) => {
    if (!part) return;
    fn(part);
    for (const child of part.parts || []) walk(child);
  };
  walk(payload);
}

export function attachmentsOf(payload) {
  const out = [];
  walkParts(payload, (part) => {
    if (!part.filename || !(part.body?.attachmentId || part.body?.data)) return;
    const disposition = (part.headers || []).find((h) => h.name.toLowerCase() === 'content-disposition')?.value || '';
    out.push({
      part: String(part.partId ?? ''),
      name: part.filename,
      type: part.mimeType || fileType(part.filename),
      size: part.body.size || 0,
      ...(/^\s*inline/i.test(disposition) ? { inline: true } : {}),
    });
  });
  return out;
}

export async function gmailReadThread({ threadId }) {
  requireGmail();
  const thread = await api(`${GMAIL}/threads/${encodeURIComponent(threadId)}?format=full`);
  return (thread.messages || []).map((m) => {
    let text = bodyText(m.payload);
    if (text.length > 20_000) text = `${text.slice(0, 20_000)}\n[cut: the message is longer]`;
    const files = attachmentsOf(m.payload);
    return {
      messageId: m.id,
      date: header(m, 'Date'),
      from: header(m, 'From'),
      to: header(m, 'To'),
      cc: header(m, 'Cc') || undefined,
      subject: header(m, 'Subject'),
      labels: (m.labelIds || []).filter((l) => ['SENT', 'INBOX', 'DRAFT'].includes(l)),
      text,
      ...(files.length ? { attachments: files } : {}),
    };
  });
}

// One attachment of a message, whole: { name, type, data (a Buffer), mail }. Fetched by
// the message and the part, so it can be fetched again later (on another computer, by
// the brain update) without anything stored but those two.
export async function gmailAttachment({ messageId, part }) {
  requireGmail();
  const m = await api(`${GMAIL}/messages/${encodeURIComponent(messageId)}?format=full`);
  let found = null;
  walkParts(m.payload, (p) => { if (!found && p.filename && String(p.partId) === String(part)) found = p; });
  if (!found) throw new Error(`The mail ${messageId} has no attachment in part "${part}". Read its thread again for the list of its attachments.`);
  let b64 = found.body?.data;
  if (!b64) {
    if (!found.body?.attachmentId) throw new Error(`The attachment "${found.filename}" is empty.`);
    b64 = (await api(`${GMAIL}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(found.body.attachmentId)}`)).data;
  }
  return {
    name: found.filename,
    type: found.mimeType || fileType(found.filename),
    data: Buffer.from(String(b64 || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64'),
    mail: { threadId: m.threadId, subject: header(m, 'Subject'), from: header(m, 'From'), date: header(m, 'Date') },
  };
}

// Creates a draft, or replaces one saved earlier (so a revised mail stays one draft).
export async function gmailSaveDraft({ draftId, replyToThreadId, from, to, cc, bcc, subject, body, attachments }) {
  requireGmail();
  let inReplyTo = '';
  let references = '';
  if (replyToThreadId) {
    // A conversation that is not there (a wrong id from a card run, a deleted mail) must
    // not keep the mail from going out: it then goes as a mail of its own.
    const thread = await api(`${GMAIL}/threads/${encodeURIComponent(replyToThreadId)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References`)
      .catch((err) => { if (/answered 40[04]\b/.test(err.message)) return null; throw err; });
    if (!thread) replyToThreadId = '';
    const last = (thread?.messages || []).filter((m) => !(m.labelIds || []).includes('DRAFT')).at(-1);
    if (last) {
      inReplyTo = header(last, 'Message-ID');
      references = `${header(last, 'References')} ${inReplyTo}`.trim();
    }
  }
  const message = { raw: buildRawMessage({ from, to, cc, bcc, subject, body, inReplyTo, references, attachments }) };
  if (replyToThreadId) message.threadId = replyToThreadId;
  const draft = draftId
    ? await api(`${GMAIL}/drafts/${encodeURIComponent(draftId)}`, { method: 'PUT', body: { message } })
    : await api(`${GMAIL}/drafts`, { method: 'POST', body: { message } });
  return { draftId: draft.id, replaced: Boolean(draftId) };
}

// Sends a mail. Only ever called from the Send button in the app, after Florian confirms;
// no tool Claude has leads here.
export async function gmailSend({ draftId, replyToThreadId, from, to, cc, bcc, subject, body, attachments }) {
  if (!String(to || '').trim()) throw new Error('The mail has no recipient.');
  const saved = await gmailSaveDraft({ draftId, replyToThreadId, from, to, cc, bcc, subject, body, attachments });
  const sent = await api(`${GMAIL}/drafts/send`, { method: 'POST', body: { id: saved.draftId } });
  return { messageId: sent.id, threadId: sent.threadId };
}

// Archives a conversation: it leaves the Gmail inbox and stays in All Mail. A later
// answer brings it back to the inbox, as in Gmail itself. Only ever called after the
// Send button sent a reply in it; no tool Claude has leads here.
export async function gmailArchiveThread({ threadId }) {
  if (!googleStatus().canArchive) throw new Error('Gmail has not allowed archiving yet. Connect Google again under Connections.');
  await api(`${GMAIL}/threads/${encodeURIComponent(threadId)}/modify`, { method: 'POST', body: { removeLabelIds: ['INBOX'] } });
}

// Automated mail: no person wrote it and nobody answers it. Mail Florian sent is never
// automated. Judged from the headers alone, so its text is never fetched.
const AUTOMATED_FROM = /(^|[<\s"])(no-?reply|do-?not-?reply|donotreply|notifications?|notify|mailer-daemon|postmaster|bounces?)[^@\s]*@/i;
export function isAutomated(headers, labels = []) {
  if (labels.includes('SENT')) return false;
  const get = (name) => headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';
  if (AUTOMATED_FROM.test(get('From'))) return true;
  const auto = get('Auto-Submitted');
  if (auto && !/^no$/i.test(auto.trim())) return true;
  // Newsletters and mailing lists: sent in bulk, with a way to unsubscribe.
  if (/^(bulk|list|junk)$/i.test(get('Precedence').trim())) return true;
  if (get('List-Unsubscribe') && (get('List-Id') || /^(bulk|list)$/i.test(get('Precedence').trim()) || get('Feedback-ID'))) return true;
  return false;
}

// Mail that arrived or went out after a moment, newest last, grouped by conversation.
// This is what the brain update reads. All of it, however much there is: the list is
// read page by page, because whatever is left out here is never read later (the update
// counts everything up to its start as read). Left out on purpose: drafts, spam, trash,
// Gmail's Promotions and Social tabs, and automated mail (judged from the headers, so
// skipping it costs one small request each). Returns the threads and what was skipped.
export async function gmailSince(sinceMs, untilMs = Date.now()) {
  const q = requireGmail().query(sinceMs, untilMs);
  const ids = new Set();
  const pages = new Set();
  let pageToken = '';
  do {
    const list = await api(`${GMAIL}/messages?${new URLSearchParams({ q, maxResults: '500', ...(pageToken ? { pageToken } : {}) })}`);
    for (const m of list.messages || []) ids.add(m.id);
    pageToken = list.nextPageToken || '';
    if (pageToken && pages.has(pageToken)) throw new Error('Gmail repeated a page. No mail progress was saved.');
    if (pageToken) pages.add(pageToken);
  } while (pageToken);
  const threads = new Map();
  let skipped = 0;
  const kept = [];
  for (const id of [...ids].reverse()) {
    const meta = await api(`${GMAIL}/messages/${id}?${new URLSearchParams([['format', 'metadata'], ...['From', 'Auto-Submitted', 'Precedence', 'List-Unsubscribe', 'List-Id', 'Feedback-ID'].map((h) => ['metadataHeaders', h])])}`);
    if (Number(meta.internalDate) <= sinceMs || Number(meta.internalDate) > untilMs) continue;
    if (isAutomated(meta.payload?.headers || [], meta.labelIds || [])) { skipped += 1; continue; }
    kept.push(id);
  }
  // Long texts are cut; shorter still when there is a lot, so a long absence stays readable.
  const limit = kept.length > 150 ? 2500 : 8000;
  for (const id of kept) {
    const m = await api(`${GMAIL}/messages/${id}?format=full`);
    let text = bodyText(m.payload);
    if (text.length > limit) text = `${text.slice(0, limit)}\n[cut: the message is longer]`;
    const entry = threads.get(m.threadId) || { threadId: m.threadId, subject: header(m, 'Subject'), messages: [] };
    entry.messages.push({
      sent: (m.labelIds || []).includes('SENT'),
      date: header(m, 'Date'),
      from: header(m, 'From'),
      to: header(m, 'To'),
      cc: header(m, 'Cc') || '',
      text,
    });
    threads.set(m.threadId, entry);
  }
  return Object.assign([...threads.values()], { read: kept.length, skipped });
}

// ---------- calendar ----------

const meetLink = (e) => e.hangoutLink || (e.conferenceData?.entryPoints || []).find((p) => p.entryPointType === 'video')?.uri || '';

const eventLine = (e) => ({
  id: e.id,
  title: e.summary || '(no title)',
  start: e.start?.dateTime || e.start?.date,
  end: e.end?.dateTime || e.end?.date,
  location: e.location || undefined,
  description: e.description ? e.description.slice(0, 500) : undefined,
  with: (e.attendees || []).map((a) => a.email).slice(0, 12),
  meet: meetLink(e) || undefined,
});

export async function calendarList({ from, to, query, max = 50 }) {
  requireCalendar();
  const params = new URLSearchParams({
    timeMin: new Date(from).toISOString(),
    timeMax: new Date(to).toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: String(Math.min(Math.max(Number(max) || 50, 1), 100)),
  });
  if (query) params.set('q', query);
  const data = await api(`${CALENDAR}/calendars/primary/events?${params}`);
  return (data.items || []).map(eventLine);
}

// Entries Claude makes are Pumpkin (orange) in Google Calendar, so Florian can tell them
// from his own.
const CLAUDE_COLOR = '6';

// Adds an entry to your own calendar. With meet, Google makes a Meet link for it. With
// guests (plain mail addresses), Google sends each of them an invitation at once; without,
// nobody hears of the entry and Florian passes the link on himself.
const ADDRESS = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;
export async function calendarCreate({ title, start, end, allDay, location, description, meet, guests }) {
  requireCalendar();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const when = (v) => (allDay ? { date: String(v).slice(0, 10) } : { dateTime: new Date(v).toISOString(), timeZone: zone });
  const invited = [...new Set((Array.isArray(guests) ? guests : []).map((g) => String(g).trim().toLowerCase()).filter(Boolean))];
  const wrong = invited.filter((g) => !ADDRESS.test(g));
  if (wrong.length) throw new Error(`Not a mail address: ${wrong.join(', ')}. Give each guest as a plain address (name@example.org). Nothing was added to the calendar.`);
  if (invited.length > 20) throw new Error('At most 20 guests. Nothing was added to the calendar.');
  const body = { summary: title, start: when(start), end: when(end), location, description, colorId: CLAUDE_COLOR };
  if (meet) body.conferenceData = { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } };
  if (invited.length) body.attendees = invited.map((email) => ({ email }));
  const query = new URLSearchParams({ ...(meet ? { conferenceDataVersion: '1' } : {}), ...(invited.length ? { sendUpdates: 'all' } : {}) }).toString();
  const event = await api(`${CALENDAR}/calendars/primary/events${query ? `?${query}` : ''}`, { method: 'POST', body });
  const out = { id: event.id, link: event.htmlLink };
  if (invited.length) out.invited = invited;
  if (meet) {
    const url = meetLink(event);
    if (url) out.meet = url;
    else out.note = 'The entry was made, but Google gave no Meet link for it. Florian can add one in the entry himself.';
  }
  return out;
}

// ---------- the tools a thread gets ----------

// `onInvite({ title, start, invited })` is told when an entry went out with guests.
// `saveAttachment(file, { messageId, part })` keeps a downloaded attachment on the
// thread's workbench and says where; without it there is no download tool.
export async function buildGoogleServer({ onInvite, saveAttachment } = {}) {
  const { z } = await import('zod');
  const tool = defineTool;
  const reply = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }] });
  const guarded = (fn) => async (args) => {
    try {
      return reply(await fn(args));
    } catch (err) {
      return { content: [{ type: 'text', text: err.message }], isError: true };
    }
  };
  const mailTools = hasGmailGrant() ? selectGmail()?.tools || [] : [];
  const calendarTools = hasCalendarGrant() ? calendarProfile()?.tools || [] : [];
  const instructions = [
    ...(calendarTools.length ? ['Google Calendar.'] : []),
    ...(mailTools.length ? ['Gmail. Draft mail as a file for the user to review and send.'] : []),
  ].join(' ');
  return defineServer({
    name: 'google',
    version: '1.0.0',
    instructions,
    tools: [
      ...(mailTools.includes('search') ? [tool('gmail_search', 'Search mail with Gmail search syntax (from:, to:, subject:, newer_than:7d, in:sent, is:unread …). Returns the newest matching messages with their thread ids.',
        { query: z.string(), max: z.number().int().min(1).max(25).optional() }, guarded(gmailSearch))] : []),
      ...(mailTools.includes('read') ? [tool('gmail_read_thread', 'Read every message of one mail thread, oldest first. A message with files lists them under `attachments` (part, name, type, size; `inline` for pictures inside the text, like a logo).',
        { threadId: z.string() }, guarded(gmailReadThread))] : []),
      ...(saveAttachment && mailTools.includes('attachment') ? [tool('gmail_download_attachment', 'Download one attachment of a mail onto this thread\'s workbench. The messageId and part come from gmail_read_thread. Download only what the task needs.',
        { messageId: z.string(), part: z.string() }, guarded(async ({ messageId, part }) => saveAttachment(await gmailAttachment({ messageId, part }), { messageId, part })))] : []),
      ...(calendarTools.includes('list') ? [tool('calendar_list', 'List the entries in the user’s calendar between two moments (ISO 8601).',
        { from: z.string(), to: z.string(), query: z.string().optional(), max: z.number().int().min(1).max(100).optional() }, guarded(calendarList))] : []),
      ...(calendarTools.includes('create') ? [tool('calendar_create', 'Add an entry to the user’s own calendar. For allDay give dates (YYYY-MM-DD) with the end date being the day after the last day. With `guests`, Google sends each of them an invitation by mail at once.',
        {
          title: z.string(),
          start: z.string().describe('ISO 8601 with offset, or YYYY-MM-DD for all-day'),
          end: z.string(),
          allDay: z.boolean().optional(),
          location: z.string().optional(),
          description: z.string().optional(),
          meet: z.boolean().optional().describe('true to attach a Google Meet link'),
          guests: z.array(z.string()).max(20).optional().describe('Mail addresses to invite. Google mails each an invitation at once and it cannot be taken back: only people the user named, or agreed to, as guests of this entry in this thread. Leave out otherwise.'),
        }, guarded(async (args) => {
          const out = await calendarCreate(args);
          if (out.invited?.length) { try { onInvite?.({ title: args.title, start: args.start, invited: out.invited }); } catch { /* the entry is made either way */ } }
          return out;
        }))] : []),
    ],
  });
}
