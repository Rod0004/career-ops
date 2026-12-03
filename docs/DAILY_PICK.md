# Daily pick: rank by fit, then pick 5

`daily-pick.mjs` ranks every pending posting in `data/pipeline.md` by fit and picks
the top few (5 by default) for the day. It reads the pipeline and `config/profile.yml`,
writes nothing unless you pass `--out`, opens no URL and spends no tokens, so it is
safe to run from a scheduled task right after the scan.

```bash
node daily-pick.mjs                                     # ranking + today's picks
node daily-pick.mjs --out output/daily-pick.md          # also save it
node daily-pick.mjs --top 3                             # pick 3 instead of 5
node daily-pick.mjs --json                              # for another script
```

## How a posting is scored (out of 100)

| Part | Points | Rule |
|---|---|---|
| Role | 40 / 22 / 10 | Title matches a `strong`, `adjacent` or `weak` role phrase. No match is a blocker. |
| Seniority | 25 / 20 / 12 / 6 | Junior-level word = 25, no level word = 20, `yrs:` one year over `max_years` = 12, Senior = 6 (flagged). Staff, principal, lead, head, manager and similar are blockers, and so is `yrs:` above `max_years + stretch_years` or marked `above band`. |
| Location | 20 / 18 / 8 | `best` / `good` / `ok` places. "Remote" with no country = 8, no location = 6. Any other place is a blocker. |
| Sector | +10 | A sector keyword in company, title or note, or a listed company. |
| Extras | +5 / +3 / −10 / −3 | Posted within 3 / 7 days; scanner trust under 80; a LinkedIn row (unconfirmed until found at the employer). |

**Picking:** highest score first, skipping blocked rows. At most `linkedin_max` picks
come from LinkedIn. A posting needs `min_score` to be picked; below it the slot stays
empty rather than filled with a weak match.

The `yrs:` segment exists only when `experience_filter` is on in `portals.yml`. Turn it
on so a "Senior" title that asks for 5+ years is caught by the number, not the word.

## Settings: `daily_pick:` in config/profile.yml

Everything is optional. Without `roles.strong`, the role phrases come from
`target_roles`; without any places, `location.city` is `best` and `location.country`
is `good`.

Example for early-career AI agent / forward deployed roles in London or UK remote,
preferring healthcare:

```yaml
daily_pick:
  top: 5
  min_score: 55          # below this a slot stays empty
  linkedin_max: 2        # at most 2 of the picks from LinkedIn
  roles:
    strong: [forward deployed, forward-deployed, fde, ai agent, agentic, agent engineer,
             applied ai, ai engineer, llm engineer, genai engineer, generative ai,
             ai solutions engineer]
    adjacent: [machine learning engineer, ml engineer, solutions engineer,
               deployment engineer, customer engineer, ai product engineer,
               prompt engineer, ai developer, automation engineer]
    weak: [ai, llm, ml, nlp]
  seniority:
    max_years: 3
    stretch_years: 1
  locations:
    best: [london]
    good: ["remote (uk)", "remote uk", "uk remote", "remote - uk", "remote, uk",
           "united kingdom", "uk (remote)", england]
    ok: [manchester, cambridge, oxford, bristol, edinburgh, leeds, birmingham,
         glasgow, reading, emea, europe]
  sectors:
    keywords: [health, healthcare, medical, medtech, clinical, nhs, patient, pharma,
               biotech, hospital, life sciences]
    companies: []        # healthcare companies with a neutral name
```

## Using it in a scheduled run

Replace a "pick 5" step in a scheduled prompt with:

```text
After the scan, run `node daily-pick.mjs --out output/daily-<YYYY-MM-DD>/daily-pick.md`.
Use only the postings under "Today's N of 5" as today's picks, in that order. If fewer
than 5 are listed, pick fewer; do not fill empty slots. For a pick flagged "LinkedIn,
confirm at employer", find the same role on the employer's careers page and use that
URL, or drop it.
```

The pick only decides which postings get a full evaluation first. It never replaces
the evaluation, and nothing is applied to without review (AGENTS.md → Ethical Use).
