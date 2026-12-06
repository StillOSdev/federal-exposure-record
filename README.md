# Federal Exposure Record

**A keyless lookup over three federal records joined against themselves, plus the
daily hash-chained clock that makes removals from a federal list observable after
the fact.**

```
npm run build && npm run serve    # http://127.0.0.1:8099
npm test                          # the rendered pages are checked, not the source
```

1,440 records: 128 excluded entities, 533 motor carriers, 779 assisted
properties. One search box, one identifier, one answer.

---

## Why a site and not just the three repos

A contracting officer, a journalist or a tenant advocate has an identifier in
hand — a UEI, a USDOT number, a HUD property id — and one question: is this one
on a list?

Cloning three repositories and grepping JSON does not answer that. A lookup box
does. Same data, same controls, no terminal.

The three underlying repos keep the method and the proofs:

- [federal-exclusion-awards](https://github.com/StillOSdev/federal-exclusion-awards)
- [interstate-after-out-of-service](https://github.com/StillOSdev/interstate-after-out-of-service)
- [failing-assisted-housing](https://github.com/StillOSdev/failing-assisted-housing)

## The clock is the part that compounds

Each of those three datasets is a snapshot. Anyone can re-run the query and get
today's answer.

**What nobody can reconstruct is who was on the list yesterday and is not on it
today.** The agencies publish current state, not history. A row that leaves a
federal list leaves no trace anywhere — not in the file, not in an archive, not
in a changelog.

So `src/federal_exposure_clock.cjs` records three rosters every day at 09:17,
hash-chained, with the previous run's roster as the diff base:

```
exclusions    SAM.gov active exclusions, Firm + Vessel, by UEI
oos_orders    FMCSA out-of-service orders, ACTIVE and un-rescinded, by USDOT
hud_failing   HUD assisted properties scoring < 60 with assistance ACTIVE
```

Each row carries the count, the delta, the named arrivals, the named departures,
the roster digest and the previous row's hash. `npm run clock:verify` walks the
chain and re-hashes every stored roster; a silent edit to history fails it.

In six months this is a record that cannot be bought, scraped or backfilled by
anyone, including the agencies.

## The finding that came out of building the clock

**SAM.gov's paginated search is not stable, and nobody who uses it appears to
know.**

Walking the 8,382 Firm exclusion records twice, back to back, returned 8,382 rows
both times — but **8,382 distinct ids on the first pass and 7,670 on the second.
712 records were served twice and 712 were never served at all.**

Adding an explicit `sort` cuts the loss from 712 to about 1, because page
boundaries stop drifting. It does not eliminate it, because ties still shift.

A daily roster diff built on that would have invented roughly 700 departures per
run and published them as a finding. So the roster is pulled in **three passes
and unioned**, the union is checked against the API's own stated total, and the
per-pass distinct counts are recorded in the ledger so the instability is a
published measurement rather than a hidden defect.

Single pass finds 6,448 UEIs. Three passes find 6,762. **Single-pass was missing
4.6% of the list.**

## What is deliberately not here

- **No accusation language.** Every record renders as what the agency published,
  with its own date and its own caveat. The self-test scans the **rendered
  pages** for verdict words — fraud, criminal, illegal, offender, guilty,
  corrupt — and fails the build if one reaches a reader.
- **No computed risk score, no ranking, no worst-offenders page.** A score
  invented here would be the only unsourced number on the site.
- **No resident counts for suppressed HUD rows.** HUD publishes suppression as a
  negative value; it renders as `SUPPRESSED by HUD`, never as a number and never
  as zero.
- **No implied clearance.** An empty search result says so explicitly: these
  three lists are not every federal list.
- **No JavaScript requirement.** Every record is also rendered server-side at
  `exclusions.html`, `carriers.html` and `propertys.html`. A public record that
  only works with JS enabled is not a public record.

## Caveats carried per record, not in a footer

- EPA Clean Air / Clean Water Act listings bar work **at a named facility**, not
  the entity, and are excluded from every total.
- `FAR 9.405-1` lets an agency head authorize continued dealings with an excluded
  contractor for compelling reasons.
- 477 of the 533 carriers are **New Entrant revocations**, not safety-rating
  debarments, and say so on their own record.
- A REAC score is a point in time, appealable, and the property may have been
  repaired since.
- FPDS carries **contracts only** — no grants, no loans.

## Files

```
src/build.cjs                      the generator, plus a self-test on the OUTPUT
src/federal_exposure_clock.cjs     the daily roster clock, record and verify
site/index.html                    the lookup
site/records.json                  1,440 records, 1.1 MB
site/{exclusions,carriers,propertys}.html   no-JavaScript fallbacks
data/build-stats.json              what the last build produced
```

All data is US federal public record, pulled with no API key. Code is MIT.
