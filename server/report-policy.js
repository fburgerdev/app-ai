import { readFileSync } from 'node:fs';

export const DAILY_REPORT_PLUGIN = 'daily-reports';

// The built-in policy is available for compatibility before the plugin is installed.
// The host supplies its old schedule when the previous installation used one.
export const legacyReport = {
  template: readFileSync(new URL('../prompts/day.md', import.meta.url), 'utf8').trim(),
};

let selectReport = () => legacyReport;

// The host selects from current settings. Return null while off, or a profile
// with a template and an optional local time in `at` for automatic generation.
export function initReportPolicy(select = () => legacyReport) {
  selectReport = select;
}

export const reportProfile = () => selectReport() ?? null;
