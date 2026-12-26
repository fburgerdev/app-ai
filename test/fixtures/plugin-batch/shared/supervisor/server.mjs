import fs from 'node:fs';

const prompt = fs.readFileSync(new URL('./supervise.md', import.meta.url), 'utf8');

export function normalizeSettings(data) {
  return {
    continueWhenNoDecision: data?.continueWhenNoDecision !== false,
    reviewQueuedNext: data?.reviewQueuedNext !== false,
  };
}

export function supervisor(data) {
  return { ...normalizeSettings(data), prompt };
}

export function update(data, action, value) {
  const settings = normalizeSettings(data);
  if (!Object.hasOwn(settings, action) || typeof value !== 'boolean') return undefined;
  return { ...data, ...settings, [action]: value };
}
