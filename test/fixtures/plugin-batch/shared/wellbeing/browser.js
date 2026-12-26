function minutesOf(value) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return NaN;
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

export function inSleepWindow(schedule, now = new Date()) {
  if (schedule?.on !== true) return false;
  const from = minutesOf(schedule.from);
  const to = minutesOf(schedule.to);
  const minute = now.getHours() * 60 + now.getMinutes();
  return from < to ? minute >= from && minute < to : from > to && (minute >= from || minute < to);
}

export function mount({ h, svg, clock, toast, button, read, dispatch, canCover, closePickers, sleepSchedule }) {
  const POMO_EVERY = 4;
  const pomoScreen = h('div', { class: 'sleep wellbeing pomo', hidden: true, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Pomodoro' });
  document.body.append(pomoScreen);
  let pomoKey = '';
  let pomoLeft = null;
  let stopPrompt;
  let disposed = false;
  let pomoArmed = 0;
  const pomoNow = () => read() || { phase: 'off', until: 0, count: 0 };
  const mmss = (ms) => {
    const seconds = Math.max(0, Math.ceil(ms / 1000));
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  };
  function pomoStage(p = pomoNow(), now = Date.now()) {
    if (p.phase === 'work') return now < p.until ? 'work' : 'due';
    if (p.phase === 'break') return now < p.until ? 'break' : 'over';
    return 'off';
  }
  async function pomodoro(action) {
    try { await dispatch(action); }
    catch (error) { if (!disposed) toast(error.message); }
    if (!disposed) update();
  }
  function renderPomoButton(stage, p) {
    if (!button) return;
    const n = (p.count % POMO_EVERY) + 1;
    button.classList.toggle('is-on', stage !== 'off');
    button.classList.toggle('is-armed', Boolean(pomoArmed));
    button.title = stage === 'off' ? 'Start a pomodoro: 25 minutes, then the app closes until you take the break.'
      : pomoArmed ? 'Click again to stop the pomodoros.'
        : 'Pomodoro ' + n + ' of ' + POMO_EVERY + ', until ' + clock(p.until) + '. Click twice to stop.';
    const label = stage === 'off' ? 'Pomodoro' : pomoArmed ? 'Stop?' : stage === 'work' ? Math.max(1, Math.ceil((p.until - Date.now()) / 60_000)) + ' min' : 'Break';
    if (button.dataset.label === label) return;
    button.dataset.label = label;
    button.replaceChildren(svg('<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13.5" r="7"/><path d="M12 6.5V4M9.5 4.5h5M12 13.5V10"/></svg>'),
      h('span', { class: 'top-label' }, label));
  }
  function onPomoClick() {
    if (pomoStage() === 'off') { pomodoro('start'); return; }
    if (pomoArmed && Date.now() - pomoArmed < 4000) { pomoArmed = 0; pomodoro('stop'); toast('Pomodoros stopped.'); return; }
    pomoArmed = Date.now();
    clearTimeout(stopPrompt);
    stopPrompt = setTimeout(() => { pomoArmed = 0; update(); }, 4100);
    update();
  }
  button?.classList.add('top-pomodoro');
  button?.addEventListener('click', onPomoClick);

  // Schedule against the audio clock so a throttled background tab still chimes on time.
  let pomoAudio = null;
  let pomoChime = { at: 0, nodes: [] };
  function pomoAudioOn() {
    if (sleepScreen && !sleepScreen.hidden) return;
    try {
      pomoAudio ||= new (window.AudioContext || window.webkitAudioContext)();
      if (pomoAudio.state === 'suspended') pomoAudio.resume().catch(() => {});
    } catch { pomoAudio = null; }
  }
  document.addEventListener('pointerdown', pomoAudioOn, { capture: true });
  document.addEventListener('keydown', pomoAudioOn, { capture: true });
  function scheduleChime(at, quiet) {
    if (pomoChime.at === at) return;
    if (quiet || pomoChime.at > Date.now()) {
      for (const node of pomoChime.nodes) {
        try { node.stop(); } catch { /* already done */ }
      }
    }
    pomoChime = { at, nodes: [] };
    if (!at) return;
    if (!pomoAudio || pomoAudio.state !== 'running') { pomoChime.at = 0; return; }
    if (at <= Date.now()) return;
    const start = pomoAudio.currentTime + Math.max(0, (at - Date.now()) / 1000);
    for (const [freq, delay] of [[660, 0], [880, 0.35], [990, 0.7]]) {
      const osc = pomoAudio.createOscillator();
      const gain = pomoAudio.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const t = start + delay;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
      osc.connect(gain).connect(pomoAudio.destination);
      osc.start(t);
      osc.stop(t + 1.7);
      pomoChime.nodes.push(osc);
    }
  }

  function checkPomodoro(now, schedule, sleeping) {
    const p = pomoNow();
    const stage = pomoStage(p, now.getTime());
    renderPomoButton(stage, p);
    const quiet = sleeping || inSleepWindow(schedule, new Date(p.until));
    scheduleChime(!quiet && (stage === 'work' || stage === 'break') ? p.until : 0, quiet);
    const show = ['due', 'break', 'over'].includes(stage) && canCover() && !sleeping;
    if (!show) {
      if (!pomoScreen.hidden) { pomoScreen.hidden = true; document.body.classList.remove('is-pomo'); }
      pomoKey = '';
      return;
    }
    const key = stage + ':' + p.until;
    if (key !== pomoKey) {
      pomoKey = key;
      const done = p.count + 1;
      const long = done % POMO_EVERY === 0;
      const stop = h('button', { class: 'btn btn-quiet sleep-pass', type: 'button', onclick: () => pomodoro('stop') }, 'Stop pomodoros');
      pomoLeft = null;
      let body;
      if (stage === 'due') {
        body = [h('h1', { class: 'sleep-title' }, 'Pomodoro ' + (((done - 1) % POMO_EVERY) + 1) + ' done.'),
          h('p', { class: 'sleep-text' }, long ? 'That was the fourth. Take an hour: everything here keeps.' : 'Five minutes away from the screen. ' + (POMO_EVERY - (done % POMO_EVERY)) + ' to go until the long break.'),
          h('button', { class: 'btn pomo-go', type: 'button', onclick: () => pomodoro('break') }, long ? 'Start the 1-hour break' : 'Start the 5-minute break'), stop];
      } else if (stage === 'break') {
        pomoLeft = h('div', { class: 'pomo-left' });
        body = [h('h1', { class: 'sleep-title' }, p.long ? 'Long break.' : 'Break.'), pomoLeft,
          h('p', { class: 'sleep-text' }, 'Back at ' + clock(p.until) + '.'), stop];
      } else {
        const next = (p.count % POMO_EVERY) + 1;
        body = [h('h1', { class: 'sleep-title' }, 'Break over.'),
          h('p', { class: 'sleep-text' }, 'Pomodoro ' + next + ' of ' + POMO_EVERY + ' is next: 25 minutes.'),
          h('button', { class: 'btn pomo-go', type: 'button', onclick: () => pomodoro('start') }, 'Start pomodoro ' + next), stop];
      }
      pomoScreen.replaceChildren(h('div', { class: 'sleep-inner' }, h('div', { class: 'pomo-mark', 'aria-hidden': 'true' }), ...body));
    }
    if (pomoLeft) pomoLeft.textContent = mmss(p.until - now.getTime());
    if (pomoScreen.hidden) {
      pomoScreen.hidden = false;
      document.body.classList.add('is-pomo');
      closePickers();
      if (!document.querySelector('dialog[open]')) pomoScreen.querySelector('button').focus();
    }
  }

  const sleepMessage = sleepSchedule && h('p', { class: 'sleep-text' });
  const sleepScreen = sleepSchedule && h('div', { class: 'sleep wellbeing sleep-night', hidden: true, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Time to sleep' },
    h('div', { class: 'sleep-inner' },
      h('div', { class: 'sleep-moon', 'aria-hidden': 'true' }),
      h('h1', { class: 'sleep-title' }, 'Time to sleep.'), sleepMessage,
      h('button', { type: 'button', class: 'btn btn-quiet sleep-pass sleep-settings', onclick: sleepSchedule.openSettings }, 'Settings')));
  if (sleepScreen) document.body.append(sleepScreen);
  let panel;
  let syncFields;

  function update() {
    const now = new Date();
    const schedule = read()?.sleepScreen !== false ? sleepSchedule?.read() : undefined;
    const sleeping = inSleepWindow(schedule, now);
    if (sleepScreen) {
      if (sleeping) {
        const message = 'It is ' + clock(now.getTime()) + '. The queue keeps until ' + schedule.to + '.';
        if (sleepMessage.textContent !== message) sleepMessage.textContent = message;
      }
      sleepSchedule.show(sleepScreen, sleeping);
    }
    checkPomodoro(now, schedule, sleeping);
    syncFields?.();
  }

  function settings(body) {
    if (!sleepSchedule) return;
    panel?.remove();
    const status = h('p', { class: 'panel-note', role: 'status' });
    const change = (save) => async ({ target }) => {
      target.disabled = true;
      status.textContent = '';
      try { await save(target); }
      catch (error) { status.textContent = error.message; }
      finally { target.disabled = false; if (!disposed) update(); }
    };
    const screen = h('input', { type: 'checkbox', onchange: change(({ checked }) => dispatch('sleepScreen', checked)) });
    const on = h('input', { type: 'checkbox', onchange: change(({ checked }) => sleepSchedule.save({ on: checked })) });
    const time = (key) => h('input', { type: 'time', class: 'sleep-time',
      onchange: change(({ value }) => value && sleepSchedule.save({ [key]: value })) });
    const from = time('from');
    const to = time('to');
    const setTime = (input, value) => {
      if (!input.disabled && input !== document.activeElement && input.value !== value) input.value = value || '';
    };
    syncFields = () => {
      const schedule = sleepSchedule.read();
      if (!screen.disabled) screen.checked = read()?.sleepScreen !== false;
      if (!on.disabled) on.checked = schedule?.on === true;
      setTime(from, schedule?.from);
      setTime(to, schedule?.to);
    };
    panel = h('div', { class: 'wellbeing-schedule' },
      h('p', { class: 'panel-note' }, 'The sleep schedule also sets the end of deep Focus and the overnight hours for automatic model selection.'),
      h('label', { class: 'check' }, screen, ' Show sleep screen during scheduled hours'),
      h('div', { class: 'sleep-fields' },
        h('label', { class: 'check' }, on, ' Use sleep schedule'),
        h('label', {}, 'From ', from), h('label', {}, 'Until ', to)), status);
    body.append(panel);
    syncFields();
  }

  const interval = setInterval(update, 1000);
  document.addEventListener('visibilitychange', update);
  update();
  return {
    settings,
    update,
    dispose() {
      disposed = true;
      clearTimeout(stopPrompt);
      clearInterval(interval);
      document.removeEventListener('visibilitychange', update);
      document.removeEventListener('pointerdown', pomoAudioOn, true);
      document.removeEventListener('keydown', pomoAudioOn, true);
      button?.removeEventListener('click', onPomoClick);
      if (pomoAudio && pomoAudio.state !== 'closed') pomoAudio.close().catch(() => {});
      if (sleepScreen) {
        sleepSchedule.show(sleepScreen, false);
        sleepScreen.remove();
      }
      panel?.remove();
      pomoScreen.remove();
      document.body.classList.remove('is-pomo');
    },
  };
}
