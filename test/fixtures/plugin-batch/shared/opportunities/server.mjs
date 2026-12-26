export const opportunities = {
  perRun: 3,
  maxProposals: 2,
  reply: `Search Gmail for in:inbox before making other cards. Start with up to 25 recent results, then refine by active topics or contacts to cover older mail. Include read and unread mail. Read the whole conversation. Draft only when the latest message is incoming, still in the inbox and calls for an answer.

Skip newsletters, notifications, acknowledgements that need no response, threads already handled in the app, threads with any Gmail draft, and answers that depend on a decision the user has yet to make. Check the conversation and available context for evidence the user already answered. Give urgent and overdue replies that move current work the first slots. An outgoing message still awaiting an answer is not an inbox reply.

Write a complete plain-text reply in the conversation's language and the user's voice as shown by their earlier messages. Use the thread's subject and reply recipient. Keep any commitments grounded in what the user already agreed to. Leave the optional sender empty unless the available rules identify an applicable sending address.`,
  proposals: `Offer a concrete piece of work the assistant can do in a new thread, such as research, a draft, a timeline or preparation for a decision. Ground it in the active threads or available project context. Avoid work already under way or previously declined. Use a project label from the supplied context if it fits, or leave it empty.

Use at most seven words for the title and fifteen for why this would help now. Make the brief at most 50 words. Start with one bold sentence naming the work, then add a "You get" bullet naming the deliverable and a "From" bullet naming inputs if needed. Leave the brief ready for the user to edit before accepting.`,
};
