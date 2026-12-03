import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePipeline, rulesFromProfile, scoreRow, rankAndPick, renderMarkdown } from '../daily-pick.mjs';

const TODAY = new Date('2026-12-03T12:00:00Z');

const profile = {
  daily_pick: {
    roles: {
      strong: ['forward deployed', 'ai agent', 'applied ai', 'ai engineer', 'llm engineer'],
      adjacent: ['machine learning engineer'],
      weak: ['ai'],
    },
    seniority: { max_years: 3 },
    locations: { best: ['london'], good: ['remote (uk)', 'united kingdom'], ok: ['manchester'] },
    sectors: { keywords: ['health', 'medical'], companies: ['Cera'] },
  },
};
const rules = rulesFromProfile(profile);

const PIPELINE = `# Pipeline

## Pending

- [ ] https://jobs.ashbyhq.com/acme/1 | Acme Health | Forward Deployed Engineer | London, UK | posted: 2026-12-02
- [ ] https://www.linkedin.com/jobs/view/111 | Foo | AI Engineer | London | posted: 2026-12-03
- [ ] https://www.linkedin.com/jobs/view/112 | Bar | AI Agent Engineer | Remote (UK) | posted: 2026-12-03
- [ ] https://www.linkedin.com/jobs/view/113 | Baz | Applied AI Engineer | London | posted: 2026-12-03
- [ ] https://www.linkedin.com/jobs/view/114 | Qux | Software Engineer | London
- [ ] https://boards.greenhouse.io/x/2 | Xco | Staff AI Engineer | London
- [ ] https://boards.greenhouse.io/y/3 | Yco | Senior Forward Deployed Engineer | London | yrs: 5+ above band
- [ ] https://boards.greenhouse.io/z/4 | Zco | Machine Learning Engineer | Remote
- [ ] https://jobs.lever.co/w/5 | Cera | Junior AI Engineer | Manchester, UK
- [ ] https://jobs.lever.co/v/6 | Vco | AI Engineer | San Francisco, CA

## Processed

- [x] https://old | Old | AI Engineer | London
`;

test('parses pending rows only, with labeled segments', () => {
  const rows = parsePipeline(PIPELINE);
  assert.equal(rows.length, 10);
  assert.equal(rows[0].posted, '2026-12-02');
  assert.equal(rows[6].yrs, '5+ above band');
  assert.equal(rows.some((r) => r.company === 'Old'), false);
});

test('blocks off-target, too-senior, above-band and out-of-area rows', () => {
  const byCo = Object.fromEntries(rankAndPick(parsePipeline(PIPELINE), rules, { today: TODAY }).ranked.map((r) => [r.company, r]));
  assert.equal(byCo.Qux.blocker, 'off-target role');
  assert.match(byCo.Xco.blocker, /too senior/);
  assert.match(byCo.Yco.blocker, /5\+/);
  assert.match(byCo.Vco.blocker, /location/);
  assert.equal(byCo.Cera.reasons.some((r) => r.includes('preferred sector')), true);
});

test('caps LinkedIn picks and never pads with a weak match', () => {
  const { picks, heldByCap } = rankAndPick(parsePipeline(PIPELINE), rules, { today: TODAY });
  assert.equal(picks[0].company, 'Acme Health');
  assert.equal(picks.filter((p) => p.linkedin).length, 2);
  assert.equal(heldByCap.length, 1);
  assert.equal(picks.some((p) => p.company === 'Zco'), false, 'adjacent role with unknown country stays below min_score');
  assert.equal(picks.length, 4);
});

test('years within band score as early career; one year over is a stretch', () => {
  const base = { url: 'https://x', company: 'A', title: 'AI Engineer', location: 'London' };
  assert.equal(scoreRow({ ...base, yrs: '3+' }, rules, TODAY).parts.seniority, 25);
  assert.equal(scoreRow({ ...base, yrs: '4+' }, rules, TODAY).parts.seniority, 12);
  assert.match(scoreRow({ ...base, yrs: '6+' }, rules, TODAY).blocker, /6\+/);
  assert.equal(scoreRow({ ...base, yrs: 'pref 5+' }, rules, TODAY).blocker, null);
});

test('falls back to target_roles and location.city without a daily_pick block', () => {
  const fallback = rulesFromProfile({ target_roles: { primary: ['Data Analyst'] }, location: { city: 'Austin', country: 'United States' } });
  assert.deepEqual(fallback.roles.strong, ['Data Analyst']);
  assert.deepEqual(fallback.locations.best, ['Austin']);
  assert.deepEqual(fallback.locations.good, ['United States']);
  assert.equal(fallback.top, 5);
});

test('markdown names empty slots and the cap', () => {
  const md = renderMarkdown(rankAndPick(parsePipeline(PIPELINE), rules, { today: TODAY }), rules, TODAY);
  assert.match(md, /## Today's 4 of 5/);
  assert.match(md, /1 slot\(s\) left empty/);
  assert.match(md, /Held back by the LinkedIn cap/);
});
