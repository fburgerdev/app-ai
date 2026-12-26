// Compatibility for connections made before Gmail was moved into the shared library.
export const legacyGmail = {
  scopes: ['gmail.readonly', 'gmail.compose', 'gmail.modify'],
  tools: ['search', 'read', 'attachment'],
  query(since, until) {
    return `after:${Math.floor(since / 1000)} -in:drafts -in:spam -in:trash -category:promotions -category:social before:${Math.floor(until / 1000) + 1}`;
  },
};

export const GMAIL_PLUGIN = 'gmail';
