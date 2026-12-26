import fs from 'node:fs';

export const CALENDAR_PLUGIN = 'calendar';

const LEAD = (t) => `This is the thread for an entry in Florian's calendar: ${t.title}, ${new Date(t.event.start).toString().slice(0, 21)}${t.event.where ? `, ${t.event.where}` : ''}. The app made it by itself; it is not in his inbox but in Events. He uses it to prepare before the entry, to dictate notes during it (keep those short and sorted by person), and to debrief after it, so this thread is also where what came out of it gets recorded for the brain update. Once the entry is over the app asks him how it was; his first answer is the debrief: turn it into the follow-up mail drafts and proposed action lines. Do what the brief says, then end your turn with the first question of the preparation session.

How the briefing is written (Florian, 23-11-2026): it goes into a file, and the file holds everything; he reads it beside the chat during the entry. The file starts with an "Abstract" of three to five lines: what the entry is (when, where, who), what he wants out of it, what is open with the people there, and what to have on screen. The rest follows below it. Your reply does not retell the file: one line naming it, then only the \`> [!move]\` block with the first question of the preparation session, and a folded \`> [!done]\` line for what you checked; what you found goes into the briefing, not into the reply. On a new version of the briefing, the same: one line on what changed, then the move. During the entry he types notes into a notes field under the briefing (Enter makes a new line); they come to you when he sends them for the debrief, as his message.`;

function mailHistory(t, { file = null, failed = '', gmailConnected, filename, link }) {
  if (file) {
    return `The app has put the mail conversation that led to this entry into this thread, word for word, as the file "${file.name}" (${file.path}). Florian reads it beside your briefing, to see what he asked and agreed himself, not only your summary of it. Read it before you brief; where it matters, point to it ("as you asked on 12-11") instead of retelling it, and do not write it out again.\n\n`;
  }
  if (!gmailConnected) return '';
  return `${failed ? `The app found the mail conversation that led to this entry (Gmail thread ${(t.event.mailThreads || []).join(', ')}) but could not fetch it: ${failed}. Fetch it yourself. ` : 'Search his mail with the mail tools for the conversation that led to this entry: with the people in it, about its subject, in the weeks before. '}Florian wants to read what he asked and agreed himself, not only your summary of it, so show it to him word for word: write it into the artifacts folder as "${filename}", with the Gmail link (${link}) at the top and then every mail oldest first, each under a heading with its date (DD-MM-YYYY HH:MM), sender and recipients, and its text exactly as in the mail; earlier mails quoted at the bottom of a reply may be left off. Base the briefing on it and point to it rather than retelling it. If there is no such conversation (an entry he made himself, a call arranged by phone), say so in one line.\n\n`;
}

// Compatibility for installations that used the built-in Calendar before pinning a library.
export const legacyCalendar = {
  scopes: ['calendar.events'],
  tools: ['list', 'create'],
  get prepare() {
    return fs.readFileSync(new URL('../prompts/cards-calendar.md', import.meta.url), 'utf8').trim();
  },
  event: {
    importantLeadMs: 24 * 3600_000,
    morningHour: 7,
    minimumLeadMs: 3600_000,
    debriefCutoffHour: 20,
    briefing: LEAD,
    mailHistory,
    debrief: 'It is over: how was it? Tell me, typed or spoken: what was said, what you promised, what they promised, and what comes next. I turn it into the follow-up mails and the lines for your lists. Your answer takes this thread out of Events into your queue.',
  },
};

let selectCalendar = () => legacyCalendar;

export function initCalendar(select = () => legacyCalendar) {
  selectCalendar = select;
}

export const calendarProfile = () => selectCalendar() ?? null;

// Installed profiles can tailor their planning template to the connections available.
export function calendarPreparation(context) {
  const profile = calendarProfile();
  return profile?.prepareFor?.(context) ?? profile?.prepare ?? '';
}
