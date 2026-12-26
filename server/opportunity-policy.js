import { brainStatus, vaultWritable } from './brain.js';

export const OPPORTUNITIES_PLUGIN = 'opportunities';
export const OPPORTUNITY_RULES_PLUGIN = 'opportunity-rules';

// Transitional profile for existing writable Brain installations. Its instructions
// point to the existing vault rules until the two plugin packages are installed.
export const legacyOpportunity = {
  opportunities: {
    perRun: 3,
    maxProposals: 2,
    reply: `Search Gmail for in:inbox, with up to 25 recent results and searches by project or contact for older mail. Include read and unread mail. Read the whole conversation before drafting and consult the relevant vault notes. Draft only when the latest message is incoming, remains in the inbox and calls for the user's answer. Skip notifications, newsletters, courtesy acknowledgements, conversations already handled in the app or elsewhere, threads with a Gmail draft and answers that need a decision first. Prioritize urgent and overdue replies that move current work.`,
    proposals: `Propose a piece of work the assistant can do in a new thread, such as research, a draft, a timeline or preparation for a decision. Give it a title of at most seven words, a reason of at most fifteen words, and a brief of at most 50 words. Start the brief with a bold sentence naming the work followed by a "You get" bullet with the deliverable and an optional "From" bullet with the inputs. Avoid work already under way or previously declined.`,
  },
  opportunityRules: {
    maxChases: 5,
    context: 'Read AGENTS.md, Agent/Instructions.md, Agent/Finding Opportunities.md and Agent/Writing Mails.md. Use the Opportunities section and the opportunity log.',
    reply: 'Apply the opportunity scope and mail-writing rules. Use the PBU sender in the optional from field when writing in that role.',
    chases: `Check Core/Waiting For.md for "Waiting on a person" rows whose Chase by date is today or earlier. Skip rows marked not to chase and cards already made. Draft a short, friendly follow-up referring to the ask and its date, in the original channel where known.

For mail chases and outreach revivals, search for and read the original conversation if Gmail is available. Skip after an answer or if there is already a draft. Use its thread id in replyTo and a Re: subject. Without access or a match, leave replyTo empty and use a subject without Re:.`,
    outreach: 'Follow the opportunity scope, priorities, sourcing, outreach and rotation rules in the vault. Offer at least one outreach item if no inbox reply qualified and there is room.',
    proposals: 'Use the project notes and Core/Next Actions.md to find work that moves the project towards its goal or unblocks a next action. Favour stale projects. Use the exact name of the project or area note.',
  },
};

// select() returns null to disable Opportunities, or { opportunities, opportunityRules? }.
// The shared export is required. Add the personal export only if separately enabled.
// To migrate, use legacyOpportunity for pre-plugin writable Brain installs before a
// shared plugin preference exists. An explicit switch always takes precedence.
let selectProfile = () => vaultWritable() && brainStatus().ready ? legacyOpportunity : null;

export function initOpportunities(select) {
  selectProfile = select;
}

export function opportunityProfile() {
  const profile = selectProfile();
  return profile?.opportunities ? profile : null;
}
