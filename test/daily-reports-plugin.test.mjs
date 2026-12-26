import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { until } from './helpers.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-report-plugin-'));
process.env.APP_AI_DATA = path.join(root, 'data');
fs.mkdirSync(process.env.APP_AI_DATA);
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const { mountPlugins } = await import('../server/plugins.js');
const { getState, setState, readPad } = await import('../server/state.js');
const { appendMessage, createThread } = await import('../server/store.js');
const { initBrain } = await import('../server/brain.js');
const { DAILY_REPORT_PLUGIN, initReportPolicy, reportProfile } = await import('../server/report-policy.js');
const days = await import('../server/days.js');

test('the distributable report package works on request or on a schedule without a vault', async (t) => {
  const libraries = path.join(root, 'libraries');
  fs.cpSync(new URL('./fixtures/plugin-batch/shared/daily-reports/', import.meta.url), path.join(libraries, 'shared', 'daily-reports'), { recursive: true });
  const plugins = mountPlugins(express(), libraries, assert.fail);
  assert.deepEqual(plugins.catalog().entries.map(e => e.id), [DAILY_REPORT_PLUGIN]);
  const set = async (enabled, data) => {
    setState({ plugins: { [DAILY_REPORT_PLUGIN]: { enabled, data } } });
    await plugins.prepareBackend(DAILY_REPORT_PLUGIN);
    days.policyChanged();
  };
  initReportPolicy(() => {
    const policy = plugins.backend(DAILY_REPORT_PLUGIN)?.dailyReports;
    return policy ? { ...policy, at: policy.schedule(getState().plugins[DAILY_REPORT_PLUGIN].data) } : null;
  });
  initBrain({ brainRepo: '' });
  let ownsBackground = false;
  days.initDays({ fake: true, report: { auto: true } }, { mayRun: () => ownsBackground });
  t.after(() => initReportPolicy());

  const today = days.dayOf();
  const yesterday = days.shiftDay(today, -1);
  const { from } = days.dayWindow(yesterday);
  const clock = t.mock.method(Date, 'now', () => from + 10 * 3600_000);
  const thread = createThread({ title: 'Workshop' });
  appendMessage(thread.id, { role: 'user', text: 'Agreed on the venue.' });
  clock.mock.restore();
  appendMessage(thread.id, { role: 'user', text: 'Sent the invitations.' });
  const evening = from + 16 * 3600_000;

  assert.equal(days.status().enabled, false);
  assert.throws(() => days.request(yesterday), /Enable Daily reports/);
  ownsBackground = true;
  days.tick(evening);
  assert.equal(days.reportsRunning(), '');
  assert.equal(days.readReport(yesterday), null);

  await set(true);
  assert.equal(days.status().at, '');
  assert.match(reportProfile().template, /DAY-REPORT/);
  assert.doesNotMatch(reportProfile().template, /Florian|KStW/);
  const { update } = plugins.backend(DAILY_REPORT_PLUGIN);
  for (const bad of ['24:00', '21:60', { at: '21:00' }, null]) {
    assert.throws(() => update({}, 'schedule', bad), { code: 'PLUGIN_INPUT' });
  }
  days.tick(evening);
  assert.equal(days.reportsRunning(), '', 'manual-only has no automatic run');
  days.request(today);
  const manual = await until(() => days.readReport(today), 'manual report');
  assert.deepEqual(manual.items.flatMap(item => item.sources.map(source => source.id)), [thread.id]);
  assert.deepEqual(manual.split, [{ area: 'Other', n: 1 }]);

  days.addLine(today, 'I also sent the catering order.');
  const revised = await until(() => {
    const report = days.readReport(today);
    return report?.items.some(item => item.text.includes('A1')) && report;
  }, 'report with the added note');
  assert.equal(revised.added[0].text, 'I also sent the catering order.');
  assert.equal(readPad('notes'), '', 'standalone notes stay with the report');

  const schedule = update({}, 'schedule', ' 4:00 ');
  assert.deepEqual(schedule, { at: '04:00' });
  await set(true, schedule);
  assert.equal(days.status().at, '04:00');
  ownsBackground = false;
  days.tick(evening);
  assert.equal(days.reportsRunning(), '');
  ownsBackground = true;
  await set(false, schedule);
  days.tick(evening);
  assert.equal(days.reportsRunning(), '');
  assert.equal(days.readReport(yesterday), null, 'off wins over the saved time and legacy auto');
  assert.throws(() => days.addLine(today, 'A rejected note.'), /Enable Daily reports/);

  await set(true, schedule);
  assert.deepEqual(days.readReport(today), revised, 'history and additions survive toggling');
  days.tick(evening);
  assert.equal(days.reportsRunning(), yesterday);
  const scheduled = await until(() => days.readReport(yesterday), 'scheduled report');
  assert.equal(scheduled.items[0].sources[0].id, thread.id);

  await set(true, update(schedule, 'schedule', ''));
  assert.equal(days.status().at, '');
  const older = days.shiftDay(yesterday, -1);
  days.request(older);
  days.request(today);
  await set(false);
  await until(() => !days.reportsRunning(), 'cancelled report settled');
  assert.deepEqual(days.status().pending, []);
  assert.equal(days.readReport(older), null, 'the cancelled run wrote no report');
  assert.deepEqual(days.readReport(today), revised, 'a queued run did not overwrite history');
});
