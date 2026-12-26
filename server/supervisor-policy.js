import fs from 'node:fs';

export const SUPERVISOR_PLUGIN = 'supervisor';

// Keep the bundled prompt for existing setups while their plugin library is updated.
// The host applies the installation's previous go-ahead preference when selecting it.
export const legacySupervisor = Object.freeze({
  continueWhenNoDecision: true,
  reviewQueuedNext: true,
  get prompt() {
    return fs.readFileSync(new URL('../prompts/supervise.md', import.meta.url), 'utf8');
  },
});

let selectProfile = () => legacySupervisor;

// The selector can use the enabled backend's supervisor(saved.data) export.
// A saved off switch or unavailable enabled backend selects null. Only the
// host's pre-plugin compatibility path should select legacySupervisor.
export function initSupervisor(select = () => legacySupervisor) {
  selectProfile = select;
}

export function supervisorProfile() {
  try {
    return selectProfile() ?? null;
  } catch {
    return null;
  }
}
