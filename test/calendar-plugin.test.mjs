import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-ai-calendar-plugin-'));
process.env.APP_AI_DATA = path.join(root, 'data');
fs.mkdirSync(process.env.APP_AI_DATA);
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const { mountPlugins } = await import('../server/plugins.js');
const { setState } = await import('../server/state.js');
const { getThread } = await import('../server/store.js');
const { createEvent, upcomingEvents, openNow, tick, mailNote } = await import('../server/events.js');
const { CALENDAR_PLUGIN, calendarPreparation, calendarProfile, initCalendar, legacyCalendar } = await import('../server/calendar-policy.js');
const google = await import('../server/google.js');

test('the distributable Calendar package loads outside app-ai and pauses existing Events when switched off', async (t) => {
  const libraries = path.join(root, 'libraries');
  fs.cpSync(new URL('./fixtures/plugin-batch/shared/calendar/', import.meta.url), path.join(libraries, 'shared', 'calendar'), { recursive: true });

  const plugins = mountPlugins(express(), libraries, assert.fail);
  assert.ok(plugins.catalog().entries.some(entry => entry.id === CALENDAR_PLUGIN));
  assert.equal(calendarProfile(), legacyCalendar);
  const enable = enabled => setState({ plugins: { [CALENDAR_PLUGIN]: { enabled } } });
  enable(true);
  await plugins.prepareBackend(CALENDAR_PLUGIN);
  initCalendar(() => plugins.backend(CALENDAR_PLUGIN)?.calendar);
  t.after(() => initCalendar());
  const profile = calendarProfile();
  assert.deepEqual(profile.scopes, ['calendar.events']);
  assert.match(profile.prepare, /List Google Calendar/);
  assert.doesNotMatch(calendarPreparation(), /Gmail|vault|Florian/i);
  assert.match(calendarPreparation({ gmailConnected: true }), /Search the preceding weeks/);
  assert.match(calendarPreparation({ vaultConnected: true }), /connected vault/);

  const start = new Date(Date.now() + 4 * 24 * 3600_000).toISOString();
  const thread = createEvent({ key: 'prep:workshop', title: 'Workshop', start, text: 'Bring the agenda.' });
  assert.equal(getThread(thread.id).event.showAt, Date.parse(start) - profile.event.importantLeadMs);
  assert.match(profile.event.briefing(getThread(thread.id)), /Workshop.*\n\n.*opened this thread/s);
  assert.equal(mailNote(getThread(thread.id)), '', 'standalone briefing can be written without Gmail');
  assert.match(profile.event.debrief, /How did it go/);

  google.initGoogle({ google: { clientId: 'test-client', clientSecret: 'test-secret' } }, () => null);
  fs.writeFileSync(path.join(process.env.APP_AI_DATA, 'google-token.json'), JSON.stringify({ refresh_token: 'test-grant' }));
  google.setHttp(async () => assert.fail('No real Google requests are needed'));
  const { tools } = await google.buildGoogleServer();
  assert.deepEqual(tools.map(tool => tool.name), ['calendar_list', 'calendar_create']);
  const guests = tools.find(tool => tool.name === 'calendar_create').shape.guests;
  assert.match(guests.description, /only people the user named, or agreed to/);
  assert.equal(google.gmailConnected(), false);
  assert.equal(mailNote(getThread(thread.id)), '', 'a Calendar grant alone does not trigger a mail search');

  enable(false);
  assert.equal(calendarProfile(), null);
  tick();
  assert.deepEqual(upcomingEvents(), []);
  assert.throws(() => openNow(thread.id), /Enable Calendar/);
  assert.equal(getThread(thread.id).event.started, false);
  assert.equal(google.hasCalendarGrant(), true);
  enable(true);
  assert.deepEqual(upcomingEvents().map(event => event.id), [thread.id]);
});
