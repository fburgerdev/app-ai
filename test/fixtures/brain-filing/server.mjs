export const filing = {
  prompt: 'File the new material from {{transcriptsDir}}.',
  shortenPrompt: 'Shorten these notes: {{notes}}',
  actionNotes(thread) {
    const lines = [];
    if (thread.nextAction && !thread.nextAction.removed) {
      lines.push(`Woken from Next Actions: Florian started this thread from the line "${thread.nextAction.text}" under "${thread.nextAction.project}"`);
    }
    if (thread.deferred) lines.push('Deferred by Florian');
    return lines;
  },
  followUpPrompt: 'File the update’s answers.',
  followUpSystem: 'This turn writes into the vault.',
};
