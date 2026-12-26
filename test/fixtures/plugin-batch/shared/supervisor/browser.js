const switches = [
  ['continueWhenNoDecision', 'Continue when no decision is needed'],
  ['reviewQueuedNext', 'Review queued Next messages'],
];

export function mount({ h, read, dispatch, toast }) {
  let panel;
  let inputs = [];

  function update() {
    const data = read();
    for (const [key, input] of inputs) input.checked = data?.[key] !== false;
  }

  return {
    settings(body) {
      panel?.remove();
      inputs = [];
      const rows = switches.map(([key, label]) => {
        const input = h('input', {
          type: 'checkbox',
          onchange: async () => {
            input.disabled = true;
            try { await dispatch(key, input.checked); }
            catch (error) { toast(error.message); }
            finally {
              input.disabled = false;
              update();
            }
          },
        });
        inputs.push([key, input]);
        return h('div', {}, h('label', { class: 'check' }, input, label));
      });
      panel = h('div', {}, rows);
      body.append(panel);
      update();
    },
    update,
    dispose() {
      panel?.remove();
      inputs = [];
      panel = undefined;
    },
  };
}
