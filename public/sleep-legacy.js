// Compatibility for a pinned Wellbeing revision that predates sleepSchedule.
// The shared package takes over as soon as the library is updated.
export function mountLegacySleep({ h, clock, toast, sleepSchedule }) {
  const message = h('p', { class: 'sleep-text' });
  const screen = h('div', { class: 'sleep sleep-night', hidden: true, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Time to sleep' },
    h('div', { class: 'sleep-inner' },
      h('div', { class: 'sleep-moon', 'aria-hidden': 'true' }),
      h('h1', { class: 'sleep-title' }, 'Time to sleep.'), message,
      h('button', { type: 'button', class: 'btn btn-quiet sleep-pass sleep-settings', onclick: sleepSchedule.openSettings }, 'Settings')));
  const minutes = value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3)) : NaN;
  document.body.append(screen);
  let panel;
  let fields;

  function update() {
    const sleep = sleepSchedule.read();
    const now = new Date();
    const minute = now.getHours() * 60 + now.getMinutes();
    const from = minutes(sleep?.from);
    const to = minutes(sleep?.to);
    const inside = from < to ? minute >= from && minute < to : from > to && (minute >= from || minute < to);
    const show = sleep?.on === true && inside;
    if (show) message.textContent = `It is ${clock(now.getTime())}. The queue keeps until ${sleep.to}.`;
    sleepSchedule.show(screen, show);
    if (!fields || !sleep) return;
    fields.on.checked = sleep.on;
    for (const key of ['from', 'to']) {
      if (fields[key].value !== sleep[key]) fields[key].value = sleep[key];
    }
  }
  const timer = setInterval(update, 1000);
  document.addEventListener('visibilitychange', update);

  return {
    update,
    settings(body) {
      panel?.remove();
      const save = async (input, patch) => {
        input.disabled = true;
        try { await sleepSchedule.save(patch); }
        catch (error) { toast(error.message); }
        finally { input.disabled = false; update(); }
      };
      const time = (key, label) => h('label', {}, label, ' ', h('input', { class: 'sleep-time', type: 'time',
        onchange: ({ target }) => target.value ? save(target, { [key]: target.value }) : update() }));
      const on = h('input', { type: 'checkbox', onchange: ({ target }) => save(target, { on: target.checked }) });
      const from = time('from', 'From');
      const to = time('to', 'Until');
      fields = { on, from: from.querySelector('input'), to: to.querySelector('input') };
      panel = h('div', {},
        h('p', { class: 'panel-note' }, 'Update the Wellbeing library to get a separate sleep screen switch.'),
        h('div', { class: 'sleep-fields' }, h('label', { class: 'check' }, on, ' Use sleep schedule'), from, to));
      body.append(panel);
      update();
    },
    dispose() {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
      sleepSchedule.show(screen, false);
      screen.remove();
      panel?.remove();
      fields = undefined;
    },
  };
}
