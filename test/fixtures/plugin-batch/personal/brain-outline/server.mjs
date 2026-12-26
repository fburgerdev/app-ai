import fs from 'node:fs';
import * as parsers from './outline-parsers.mjs';

export const outline = {
  projectIndex: 'Projects/Projects Index.md',
  projects: 'Projects',
  areas: 'Areas',
  people: 'People',
  peopleExcluded: ['People Index', 'PBU Community Members'],
  someday: 'Someday.md',
  ranks: 'Horizons/30,000 ft Goals.md',
  actions: 'Next Actions.md',
  wakePrompt: fs.readFileSync(new URL('./wake.md', import.meta.url), 'utf8'),
  parsers,
};
