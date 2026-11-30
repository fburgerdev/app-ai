// The app's own tools (open_repo, show_file, spin_off, Gmail, Calendar …) described
// without any AI provider's SDK: a name, a description, a zod shape for the arguments,
// and a handler that returns an MCP result ({ content: [{ type: 'text', text }], isError }).
//
// A provider adapter turns such a server into what its agent takes: the Claude adapter
// into an in-process SDK server (providers/claude.js); another agent that speaks MCP can
// be given the same tools over an MCP transport. See docs/providers.md.

export const ok = (text) => ({ content: [{ type: 'text', text }] });
export const fail = (err) => ({ content: [{ type: 'text', text: err?.message || String(err) }], isError: true });

export function defineTool(name, description, shape, handler) {
  return { name, description, shape: shape || {}, handler };
}

export function defineServer({ name, version = '1.0.0', instructions = '', tools = [] }) {
  return { kind: 'app-tools', name, version, instructions, tools };
}

export const isToolServer = (s) => s?.kind === 'app-tools';
