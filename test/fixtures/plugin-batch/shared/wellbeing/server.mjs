const OFF = { phase: 'off', until: 0, count: 0, long: false };
export const POMODORO = { work: 25 * 60_000, short: 5 * 60_000, long: 60 * 60_000, every: 4 };

export function disable(current) {
  return { ...current, ...OFF };
}

export function update(current, action, value) {
  if (action === 'sleepScreen' && typeof value === 'boolean') return { ...current, sleepScreen: value };
  return pomodoroFrom(action, current);
}

export function pomodoroFrom(action, current = OFF, now = Date.now()) {
  const count = Number.isInteger(current?.count) && current.count >= 0 ? current.count : 0;
  if (action === 'stop') return disable(current);
  if (action === 'start') {
    if (current?.phase === 'work' && now < current.until) return undefined;
    return { ...current, phase: 'work', until: now + POMODORO.work, count: current?.phase === 'off' ? 0 : count, long: false };
  }
  if (action === 'break') {
    if (current?.phase !== 'work' || now < current.until - 5000) return undefined;
    const done = count + 1;
    const long = done % POMODORO.every === 0;
    return { ...current, phase: 'break', until: now + (long ? POMODORO.long : POMODORO.short), count: long ? 0 : done, long };
  }
  return undefined;
}
