import { readFileSync } from 'node:fs';

const load = name => readFileSync(new URL(name, import.meta.url), 'utf8').trim();
const prepare = load('./prepare.md');
const briefing = load('./briefing.md');
const mail = load('./mail-history.md');

export const calendar = {
  scopes: ['calendar.events'],
  tools: ['list', 'create'],
  prepare,
  prepareFor({ gmailConnected = false, vaultConnected = false } = {}) {
    return [
      prepare,
      vaultConnected ? 'Use the connected vault for context and set `project` only when it shows a matching project or area.' : '',
      gmailConnected ? 'Gmail is connected. Search the preceding weeks for the conversation that led to the entry, using its participants and subject. Put up to three relevant Gmail thread ids in `mailThreads`, most relevant first. Leave the list empty if you find none.' : '',
    ].filter(Boolean).join('\n\n');
  },
  event: {
    importantLeadMs: 24 * 3600_000,
    morningHour: 7,
    minimumLeadMs: 3600_000,
    debriefCutoffHour: 20,
    briefing(thread) {
      const { start, where } = thread.event;
      return `Event: ${thread.title}, ${new Date(start).toString().slice(0, 21)}${where ? `, ${where}` : ''}.\n\n${briefing}`;
    },
    mailHistory(thread, { file, failed, gmailConnected, filename, link }) {
      if (file) return `Read the mail conversation in "${file.name}" (${file.path}) before briefing. Refer to it for what the user asked or agreed to.\n\n`;
      if (!gmailConnected) return '';
      const find = failed && thread.event.mailThreads?.length
        ? `The app could not fetch Gmail threads ${thread.event.mailThreads.join(', ')}: ${failed}. Read them with the Gmail tools.`
        : 'Search Gmail for the conversation that led to this event. Match the participants, topic and timing.';
      return `${find}\n\n${mail.replace('{{filename}}', () => filename).replace('{{link}}', () => link)}\n\n`;
    },
    debrief: 'How did it go? Tell me what was said, what people committed to, and what comes next. I can draft any follow-ups. Your reply moves this thread from Events to the inbox.',
  },
};
