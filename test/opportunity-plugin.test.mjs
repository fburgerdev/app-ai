import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as brain from '../server/brain.js';
import * as cards from '../server/cards.js';
import { DATA_DIR } from '../server/config.js';
import { OPPORTUNITIES_PLUGIN, OPPORTUNITY_RULES_PLUGIN, initOpportunities, legacyOpportunity, opportunityProfile } from '../server/opportunity-policy.js';
import { initQueue } from '../server/queue.js';
import { setState } from '../server/state.js';
import * as store from '../server/store.js';
import { opportunities } from './fixtures/plugin-batch/shared/opportunities/server.mjs';
import { opportunityRules } from './fixtures/plugin-batch/personal/opportunity-rules/server.mjs';

const config = { fake: true, cards: { auto: false }, queue: { learnEvery: 100 } };
const readyCards = () => store.listThreads().filter((t) => t.kind === 'card' && t.state === 'ready');
const cardTypes = () => readyCards().map((t) => t.card.type).sort();

test('opportunity packages expose independent API v1 policies', () => {
  for (const [library, id] of [['shared', OPPORTUNITIES_PLUGIN], ['personal', OPPORTUNITY_RULES_PLUGIN]]) {
    const manifest = JSON.parse(fs.readFileSync(new URL(`./fixtures/plugin-batch/${library}/${id}/plugin.json`, import.meta.url), 'utf8'));
    assert.equal(manifest.id, id);
    assert.equal(manifest.apiVersion, 1);
  }
  assert.match(opportunities.reply, /in:inbox/);
  assert.doesNotMatch(JSON.stringify(opportunities), /Florian|PBU|Waiting For|Core\//);
  assert.match(opportunityRules.chases, /Waiting For/);
  assert.match(opportunityRules.outreach, /food-system change/);
});

test('standalone and vault card runs enforce policy, retain card history and keep calendar independent', async () => {
  cards.initCards(config);
  initQueue(config);
  brain.initBrain({ brainRepo: '' });
  assert.equal(opportunityProfile(), null);

  let profile = { opportunities };
  initOpportunities(() => profile);
  assert.equal(opportunityProfile(), profile);
  assert.equal((await cards.makeCards()).lastError, '');
  assert.deepEqual(cardTypes(), ['proposal'], 'the fake runner offers a chase and outreach too, but the host discards them');
  const proposal = readyCards()[0];
  const decline = cards.decideCard(proposal, 'declined', '', 'Already in progress');
  assert.equal(decline.reason, 'Already in progress');
  await cards.makeCards();
  assert.deepEqual(cardTypes(), [], 'the declined proposal is deduplicated on the next run');

  profile = { opportunityRules };
  assert.equal(opportunityProfile(), null, 'personal rules alone never enable cards');

  const source = path.join(DATA_DIR, 'seed');
  fs.mkdirSync(source, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'test vault');
  brain.initBrain({ brainRepo: source, brainDir: path.join(DATA_DIR, 'vault'), brainBranch: 'main' });
  assert.equal((await brain.ensureClone()).ready, true);

  profile = null;
  assert.equal((await cards.makeCards()).lastError, '');
  assert.ok(store.listThreads().some((t) => t.kind === 'event'), 'calendar preparation works with Opportunities disabled');
  assert.deepEqual(cardTypes(), []);

  profile = legacyOpportunity;
  assert.equal((await cards.makeCards()).lastError, '');
  assert.deepEqual(cardTypes(), ['chase', 'opportunity'], 'legacy profile preserves the writable Brain workflow');
  for (const card of readyCards()) cards.decideCard(card, 'accepted', 'copied');

  profile = { opportunities, opportunityRules };
  setState({ seekOpportunities: false });
  assert.equal((await cards.makeCards()).lastError, '');
  assert.deepEqual(cardTypes(), ['chase'], 'the legacy seeking switch leaves due chases enabled');
  const chase = readyCards()[0];
  const edited = store.readArtifactText(chase.id, cards.CARD_FILE).replace('ob es schon Neuigkeiten gibt.', 'ob der Termin steht.');
  fs.writeFileSync(path.join(store.artifactsDir(chase.id), cards.CARD_FILE), edited);
  store.scanArtifacts(chase.id, 'user', { serve: [cards.CARD_FILE] });
  const opened = cards.decideCard(chase, 'opened-chat');
  assert.equal(opened.edited, true);
  assert.equal(opened.started.gmailThreadId, '18c2f0a1b2c3d4e5');
  assert.equal(store.readArtifactText(opened.started.id, cards.CARD_FILE), edited);
  assert.equal(store.getThread(chase.id).state, 'done');
  assert.deepEqual(cards.readCardLog().filter((e) => e.type !== 'prep').map((e) => e.outcome), ['declined', 'accepted', 'accepted', 'opened-chat']);
});

test('replies have priority and proposal and chase caps are independent', () => {
  const input = ['proposal', 'proposal', 'opportunity', 'chase', 'chase', 'reply'].map((type, key) => ({ type, key }));
  assert.deepEqual(cards.pickCards(input, 3, { maxChases: 1, maxProposals: 1 }).map((c) => c.type), ['chase', 'reply', 'opportunity', 'proposal']);
  assert.deepEqual(cards.pickCards(input, 0).map((c) => c.type), ['chase', 'chase']);
});
