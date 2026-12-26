import { readFileSync } from 'node:fs';

const localTime = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;
const normalize = value => value.padStart(5, '0');

export const dailyReports = {
  template: readFileSync(new URL('./report.md', import.meta.url), 'utf8').trim(),
  schedule(data) {
    const at = typeof data?.at === 'string' ? data.at.trim() : '';
    return localTime.test(at) ? normalize(at) : '';
  },
};

export function update(data, action, value) {
  if (action !== 'schedule') return undefined;
  const at = typeof value === 'string' ? value.trim() : null;
  if (at === null || (at && !localTime.test(at))) {
    throw Object.assign(new Error('Enter a local time in HH:MM format, or leave it empty for manual reports.'), { code: 'PLUGIN_INPUT' });
  }
  return { ...data, at: at ? normalize(at) : '' };
}
