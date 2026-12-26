export function mount({ h, read, dispatch }) {
  return {
    settings(body) {
      const time = h('input', { type: 'time', class: 'sleep-time' });
      time.value = read()?.at || '';
      const save = h('button', { type: 'submit', class: 'btn btn-brain' }, 'Save');
      const message = h('p', { class: 'panel-note', role: 'status' });
      const form = h('form', { class: 'repo-pick', onsubmit: async (event) => {
        event.preventDefault();
        time.disabled = save.disabled = true;
        try {
          await dispatch('schedule', time.value);
          message.textContent = 'Saved.';
        } catch (error) {
          message.textContent = error.message;
        } finally {
          time.disabled = save.disabled = false;
        }
      } }, h('label', {}, 'Daily report time ', time), save);
      body.append(form, h('p', { class: 'panel-note' }, 'Leave the time empty to write reports on request.'), message);
    },
    update() {},
    dispose() {},
  };
}
