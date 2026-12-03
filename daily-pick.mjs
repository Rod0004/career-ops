#!/usr/bin/env node
/**
 * daily-pick.mjs — rank every pending posting in data/pipeline.md by fit, then
 * pick the top N (default 5) for today.
 *
 * Read-only on the pipeline: it never edits, reorders or removes a row, never
 * opens a URL, never applies. Rules only, no LLM, so a daily run costs nothing.
 * `--out` writes the ranking to a file of your choice.
 *
 * Fit is scored out of 100 from the fields the scanner already wrote:
 *   role 40 · seniority 25 · location 20 · sector 10 · freshness/trust/source ±
 * A row with a blocker (off-target title, too senior, out-of-band `yrs:`,
 * unworkable location) is ranked but never picked. Below `min_score` a slot
 * stays empty rather than padded with a weak match, and `linkedin_max` caps how
 * many picks may come from LinkedIn, whose rows are unconfirmed until found at
 * the employer (AGENTS.md → Aggregator Listings).
 *
 * Targeting lives in the user layer: the `daily_pick:` block of
 * config/profile.yml (see docs/DAILY_PICK.md). Without it, roles fall back to
 * target_roles and places to location.city / location.country.
 *
 * Usage:
 *   node daily-pick.mjs                        # ranking + today's picks (markdown)
 *   node daily-pick.mjs --top 5 --out output/daily-pick.md
 *   node daily-pick.mjs --pipeline other.md
 *   node daily-pick.mjs --json
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadYaml } from './lib/yaml-document.mjs';
import { getCareerOpsRoot, getProfilePath } from './path-resolver.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

export const DEFAULTS = Object.freeze({
  top: 5,
  min_score: 55,
  linkedin_max: 2,
  roles: { strong: [], adjacent: [], weak: [] },
  seniority: {
    max_years: null,
    stretch_years: 1,
    junior: ['graduate', 'grad', 'junior', 'jr', 'entry level', 'entry-level', 'associate', 'early career', 'new grad', 'i', 'ii'],
    senior: ['senior', 'sr'],
    too_senior: ['staff', 'principal', 'lead', 'head', 'director', 'manager', 'vp', 'chief', 'architect'],
  },
  locations: { best: [], good: [], ok: [], remote_unspecified: 8, unknown: 6 },
  sectors: { keywords: [], companies: [], points: 10 },
});

const POINTS = { strong: 40, adjacent: 22, weak: 10, junior: 25, neutral: 20, senior: 6, stretch: 12, best: 20, good: 18, ok: 8 };
const FRESH_3D = 5;
const FRESH_7D = 3;
const TRUST_BELOW = 80;
const TRUST_PENALTY = -10;
const LINKEDIN_PENALTY = -3;

const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []);
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/** Merge a parsed profile.yml into a full rule set. */
export function rulesFromProfile(profile) {
  const doc = profile && typeof profile === 'object' ? profile : {};
  const dp = doc.daily_pick && typeof doc.daily_pick === 'object' ? doc.daily_pick : {};
  const roles = dp.roles || {};
  const sen = dp.seniority || {};
  const loc = dp.locations || {};
  const sec = dp.sectors || {};

  let strong = list(roles.strong);
  if (!strong.length) {
    const tr = doc.target_roles || {};
    strong = [...list(tr.primary), ...list((tr.archetypes || []).map((a) => a && a.name))];
  }
  let best = list(loc.best);
  let good = list(loc.good);
  if (!best.length && !good.length) {
    const l = doc.location || {};
    best = list([l.city]);
    good = list([l.country]);
  }
  return {
    top: num(dp.top, DEFAULTS.top),
    min_score: num(dp.min_score, DEFAULTS.min_score),
    linkedin_max: num(dp.linkedin_max, DEFAULTS.linkedin_max),
    roles: { strong, adjacent: list(roles.adjacent), weak: list(roles.weak) },
    seniority: {
      max_years: num(sen.max_years, DEFAULTS.seniority.max_years),
      stretch_years: num(sen.stretch_years, DEFAULTS.seniority.stretch_years),
      junior: sen.junior ? list(sen.junior) : DEFAULTS.seniority.junior,
      senior: sen.senior ? list(sen.senior) : DEFAULTS.seniority.senior,
      too_senior: sen.too_senior ? list(sen.too_senior) : DEFAULTS.seniority.too_senior,
    },
    locations: {
      best, good, ok: list(loc.ok),
      remote_unspecified: num(loc.remote_unspecified, DEFAULTS.locations.remote_unspecified),
      unknown: num(loc.unknown, DEFAULTS.locations.unknown),
    },
    sectors: { keywords: list(sec.keywords), companies: list(sec.companies), points: num(sec.points, DEFAULTS.sectors.points) },
  };
}

/** Pending rows of data/pipeline.md: positional cells plus labeled segments. */
export function parsePipeline(text) {
  const rows = [];
  let inPending = false;
  for (const line of String(text).split(/\r?\n/)) {
    if (/^##\s+/.test(line)) {
      inPending = /pending|pendientes|inbox/i.test(line);
      continue;
    }
    const m = line.match(/^\s*-\s*\[ \]\s+(.*)$/);
    if (!m || !inPending) continue;
    const labeled = {};
    const positional = [];
    for (const cell of m[1].split(' | ').map((c) => c.trim())) {
      const lab = cell.match(/^(posted|trust|yrs|note|rank):\s*(.*)$/i);
      if (lab) labeled[lab[1].toLowerCase()] = lab[2];
      else positional.push(cell);
    }
    const [url = '', company = '', title = '', location = '', comp = ''] = positional;
    rows.push({ url, company, title, location, comp, ...labeled });
  }
  return rows;
}

const norm = (s) => ` ${String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}+#().,\- ]+/gu, ' ').replace(/\s+/g, ' ')} `;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasPhrase = (text, phrase) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(phrase.toLowerCase())}([^\\p{L}\\p{N}]|$)`, 'u').test(text);
const firstHit = (text, phrases) => [...phrases].sort((a, b) => b.length - a.length).find((p) => hasPhrase(text, p));

export function scoreRow(row, rules, today = new Date()) {
  const title = norm(row.title);
  const loc = norm(row.location);
  const reasons = [];
  const flags = [];
  let blocker = null;

  // Role
  let role = 0;
  const strong = firstHit(title, rules.roles.strong);
  const adjacent = !strong && firstHit(title, rules.roles.adjacent);
  const weak = !strong && !adjacent && firstHit(title, rules.roles.weak);
  if (strong) { role = POINTS.strong; reasons.push(`role: ${strong}`); }
  else if (adjacent) { role = POINTS.adjacent; reasons.push(`adjacent role: ${adjacent}`); }
  else if (weak) { role = POINTS.weak; reasons.push(`mentions ${weak}`); }
  else if (rules.roles.strong.length) blocker = 'off-target role';

  // Seniority
  let seniority = POINTS.neutral;
  const tooSenior = firstHit(title, rules.seniority.too_senior);
  const senior = firstHit(title, rules.seniority.senior);
  const junior = firstHit(title, rules.seniority.junior);
  if (tooSenior) { seniority = 0; blocker ??= `too senior (${tooSenior})`; }
  else if (senior) { seniority = POINTS.senior; flags.push('Senior title, check years'); }
  else if (junior) { seniority = POINTS.junior; reasons.push('early-career level'); }
  const yrs = String(row.yrs ?? '').trim();
  if (/above band/i.test(yrs)) {
    seniority = 0;
    blocker ??= `asks ${yrs.replace(/\s*above band/i, '')} yrs`;
  } else if (rules.seniority.max_years != null && /^\d/.test(yrs)) {
    const n = Number(yrs.match(/^(\d+)/)[1]);
    const max = rules.seniority.max_years;
    if (n <= max) { seniority = POINTS.junior; reasons.push(`asks ${n} yrs`); }
    else if (n <= max + rules.seniority.stretch_years) { seniority = POINTS.stretch; flags.push(`asks ${n} yrs (stretch)`); }
    else { seniority = 0; blocker ??= `asks ${n}+ yrs`; }
  }

  // Location
  const L = rules.locations;
  const placesSet = L.best.length + L.good.length + L.ok.length > 0;
  let location = 0;
  let hit;
  if ((hit = firstHit(loc, L.best))) { location = POINTS.best; reasons.push(row.location.trim()); }
  else if ((hit = firstHit(loc, L.good))) { location = POINTS.good; reasons.push(row.location.trim()); }
  else if ((hit = firstHit(loc, L.ok))) { location = POINTS.ok; flags.push(`check location (${row.location.trim()})`); }
  else if (hasPhrase(loc, 'remote')) { location = L.remote_unspecified; flags.push('remote, country not stated'); }
  else if (!row.location.trim()) { location = L.unknown; flags.push('no location'); }
  else if (placesSet) blocker ??= `location: ${row.location.trim()}`;
  else location = L.unknown;

  // Sector
  let sector = 0;
  const companyText = norm(row.company);
  const sectorHit = firstHit(norm(`${row.company} ${row.title} ${row.note ?? ''}`), rules.sectors.keywords)
    || rules.sectors.companies.find((c) => companyText.includes(norm(c)) || hasPhrase(companyText, c));
  if (sectorHit) { sector = rules.sectors.points; reasons.push(`preferred sector (${sectorHit})`); }

  // Freshness, trust, source
  let extra = 0;
  if (/^\d{4}-\d{2}-\d{2}$/.test(row.posted ?? '')) {
    const days = (today - new Date(`${row.posted}T00:00:00Z`)) / 86_400_000;
    if (days <= 3) extra += FRESH_3D;
    else if (days <= 7) extra += FRESH_7D;
  }
  const trust = Number(String(row.trust ?? '').split(/\s/)[0]);
  if (row.trust && Number.isFinite(trust) && trust < TRUST_BELOW) {
    extra += TRUST_PENALTY;
    flags.push(`low trust ${trust}`);
  }
  const linkedin = /(^|\.|\/\/)linkedin\.com/i.test(row.url);
  if (linkedin) { extra += LINKEDIN_PENALTY; flags.push('LinkedIn, confirm at employer'); }

  const score = Math.max(0, Math.min(100, role + seniority + location + sector + extra));
  return { ...row, score, parts: { role, seniority, location, sector, extra }, reasons, flags, blocker, linkedin };
}

export function rankAndPick(rows, rules, { top = rules.top, today = new Date() } = {}) {
  const ranked = rows.map((r) => scoreRow(r, rules, today))
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r.blocker ? 1 : 0) - (b.r.blocker ? 1 : 0) || b.r.score - a.r.score || a.i - b.i)
    .map(({ r }) => r);
  const picks = [];
  const heldByCap = [];
  let fromLinkedin = 0;
  for (const row of ranked) {
    if (picks.length >= top) break;
    if (row.blocker || row.score < rules.min_score) continue;
    if (row.linkedin && fromLinkedin >= rules.linkedin_max) { heldByCap.push(row); continue; }
    if (row.linkedin) fromLinkedin += 1;
    picks.push(row);
  }
  return { ranked, picks, heldByCap, top };
}

const cell = (s) => String(s ?? '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();

export function renderMarkdown({ ranked, picks, heldByCap, top }, rules, today = new Date()) {
  const out = [`# Daily pick, ${today.toISOString().slice(0, 10)}`, '', `## Today's ${picks.length} of ${top}`, ''];
  picks.forEach((r, i) => {
    out.push(`${i + 1}. **${cell(r.company)} — ${cell(r.title)}** (${r.score}/100)${r.location ? ` · ${cell(r.location)}` : ''}`);
    out.push(`   ${cell(r.reasons.join(', '))}${r.flags.length ? ` · ⚠ ${cell(r.flags.join(', '))}` : ''}`);
    out.push(`   ${r.url}`);
  });
  if (picks.length < top) {
    out.push('', `_${top - picks.length} slot(s) left empty: no other row scored ${rules.min_score}+ without a blocker._`);
  }
  if (heldByCap.length) {
    out.push('', `_Held back by the LinkedIn cap (${rules.linkedin_max}): ${heldByCap.map((r) => `${cell(r.company)} (${r.score})`).join(', ')}._`);
  }
  out.push('', '## All pending postings, ranked', '', '| # | Score | Company | Title | Location | Why | Blocker / check |', '|---|---|---|---|---|---|---|');
  ranked.forEach((r, i) => {
    out.push(`| ${i + 1} | ${r.blocker ? '—' : r.score} | ${cell(r.company)} | ${cell(r.title)} | ${cell(r.location)} | ${cell(r.reasons.join(', '))} | ${cell(r.blocker ? `✗ ${r.blocker}` : r.flags.join(', '))} |`);
  });
  return `${out.join('\n')}\n`;
}

const USAGE = `Usage: node daily-pick.mjs [--top N] [--out FILE] [--pipeline FILE] [--json]

Ranks every pending row of data/pipeline.md by fit and picks the top N (default 5).
Read-only on the pipeline; settings come from daily_pick: in config/profile.yml.
See docs/DAILY_PICK.md.`;

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const root = getCareerOpsRoot();
  const pipelinePath = arg('--pipeline') || process.env.CAREER_OPS_PIPELINE || join(root, 'data', 'pipeline.md');
  const profilePath = getProfilePath();
  if (!existsSync(pipelinePath)) {
    console.error(`daily-pick: no pipeline at ${pipelinePath}`);
    process.exit(1);
  }
  const profile = existsSync(profilePath) ? loadYaml(readFileSync(profilePath, 'utf8')) : {};
  const rules = rulesFromProfile(profile);
  if (!rules.roles.strong.length) {
    console.error('daily-pick: no target roles (daily_pick.roles.strong or target_roles in config/profile.yml); role fit is not scored.');
  }
  const topArg = Number(arg('--top'));
  const result = rankAndPick(parsePipeline(readFileSync(pipelinePath, 'utf8')), rules, Number.isInteger(topArg) && topArg > 0 ? { top: topArg } : {});
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ top: result.top, picks: result.picks, ranked: result.ranked }, null, 2));
    return;
  }
  const md = renderMarkdown(result, rules);
  const outPath = arg('--out');
  if (outPath) writeFileSync(outPath, md);
  process.stdout.write(md);
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2));
