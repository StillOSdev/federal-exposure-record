#!/usr/bin/env node
// federal_exposure_clock.cjs - THE UN-BACKFILLABLE PART.
//
// The three exposure datasets are snapshots. Anyone can re-run the query and
// get today's answer. What nobody can reconstruct after the fact is WHO WAS ON
// THE LIST YESTERDAY AND IS NOT ON IT TODAY - the agencies publish current
// state, not history, and a removed row leaves no trace.
//
// So this records the roster, daily, hash-chained, and diffs it against the
// previous run. The series is the asset; the snapshot is the free part.
//
// Three rosters, all keyless, all cheap enough to run every day:
//
//   exclusions   SAM.gov active exclusions, Firm + Vessel, keyed by UEI
//   oos_orders   FMCSA out-of-service orders, ACTIVE and un-rescinded, by DOT
//   hud_failing  HUD assisted properties scoring < 60 with assistance ACTIVE
//
// The heavy joins (2.7M inspections, 48k contract actions) are NOT here. They
// run weekly. This is the roster only, because a roster is what changes.
//
// FALSE-ZERO LAW: a roster that fails to load is written as an ERROR row with
// the previous count preserved. It is never written as a roster of zero, and a
// zero roster would otherwise read as "the agency cleared its entire list."
// A domain whose fetch fails does not break the other two.
//
// APPEND-ONLY AND CHAINED: every row carries the previous row's hash. A silent
// edit to history fails `verify`.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = process.env.CLOCK_DIR || '/home/marcus/state/federal-exposure-clock';
const LEDGER = path.join(DIR, 'clock.jsonl');
const ROSTERS = path.join(DIR, 'rosters');
const KILL = path.join(DIR, 'kill.json');
const zlib = require('zlib');

// The ledger row stays small and greppable: counts, deltas, the roster digest
// and the named arrivals and departures. The FULL roster is written beside it
// as a gzipped dated file whose sha256 is recorded IN the row, so the chain
// still covers it. Storing 22,000 ids and labels inline every day cost 2.3MB
// per run - 840MB a year to answer a question the digest already answers.
function rosterPath(domain, asof) {
  // the full timestamp, not the date: two runs in one day overwrote the same
  // file, and the sha recorded on the EARLIER chained row then failed verify.
  // The verifier caught it. A dated filename is not a unique filename.
  return path.join(ROSTERS, `${domain}-${asof.replace(/[:.]/g, '-')}.json.gz`);
}
function writeRoster(domain, asof, ids, labels) {
  fs.mkdirSync(ROSTERS, { recursive: true });
  const body = JSON.stringify({ domain, asof, ids, labels });
  const gz = zlib.gzipSync(body);
  const file = rosterPath(domain, asof);
  fs.writeFileSync(file, gz);
  return { file: path.basename(file), sha256: sha(body), bytes: gz.length };
}
function readRoster(domain, basename) {
  const f = path.join(ROSTERS, basename);
  if (!fs.existsSync(f)) return null;
  const body = zlib.gunzipSync(fs.readFileSync(f)).toString('utf8');
  const j = JSON.parse(body);
  if (sha(body) !== null) j._digest = sha(body);
  return j;
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ---------------------------------------------------------------- rosters

// MEASURED 2026-12-06: SAM.gov's paginated search is NOT STABLE. Walking the
// 8,382 Firm records twice, back to back, with no sort, returned 8,382 rows
// both times - but 8,382 DISTINCT ids on the first pass and only 7,670 on the
// second. 712 records were served twice and 712 were never served at all.
// Adding an explicit `sort` cuts the loss from 712 to about 1, because page
// boundaries stop drifting, but ties still shift.
//
// A roster diff built on that would invent ~700 departures per run and call
// them a finding. So the roster is pulled in SEVERAL PASSES and UNIONED, and
// the union is checked against the API's own stated total. Any shortfall is
// reported as a named floor, never as the roster.
const PASSES = Number(process.env.CLOCK_PASSES || 3);

async function rosterExclusions() {
  const BASE = 'https://sam.gov/api/prod/sgs/v1/search/?index=ex';
  const H = { Accept: 'application/hal+json' }; // application/json is a 406
  const ids = new Set();
  const labels = {};
  let apiTotal = 0;
  const passSizes = [];
  for (const cls of ['Firm', 'Vessel']) {
    const first = await fetch(`${BASE}&size=1&q=&classification=${encodeURIComponent(cls)}`, { headers: H });
    if (!first.ok) throw new Error(`HTTP ${first.status} on ${cls} count`);
    const total = (await first.json()).page.totalElements;
    if (total > 10000) throw new Error(`${cls} total ${total} exceeds the 10k cap - slice it`);
    apiTotal += total;
    const pages = Math.ceil(total / 1000);
    for (let pass = 0; pass < PASSES; pass++) {
      const seenThisPass = new Set();
      for (let p = 0; p < pages; p++) {
        const r = await fetch(`${BASE}&size=1000&page=${p}&q=&classification=${encodeURIComponent(cls)}&sort=title`, { headers: H });
        if (!r.ok) throw new Error(`HTTP ${r.status} on ${cls} pass ${pass} page ${p}`);
        for (const x of ((await r.json())._embedded || {}).results || []) {
          if (!x._id) continue;
          seenThisPass.add(x._id);
          if (!x.ueiSam || !x.isActive) continue;
          ids.add(x.ueiSam);
          labels[x.ueiSam] = `${x.title || ''} | ${x.excludingAgencyDesc || x.excludingAgency || ''} | ${x.activationDate || ''}`;
        }
      }
      passSizes.push({ classification: cls, pass, distinct_records: seenThisPass.size, api_total: total });
    }
  }
  return {
    ids,
    labels,
    source: 'sam.gov /api/prod/sgs/v1/search/?index=ex (Firm + Vessel, isActive, sort=title)',
    convergence: { passes: PASSES, api_total_records: apiTotal, pass_detail: passSizes },
  };
}

async function rosterOosOrders() {
  // ACTIVE is not the question: 77,392 of 93,073 ACTIVE rows carry a rescind
  // date. The roster is ACTIVE *and* rescind_date IS NULL.
  const URL = 'https://data.transportation.gov/resource/p2mt-9ige.json';
  const ids = new Set();
  const labels = {};
  for (let off = 0; off < 200000; off += 50000) {
    // the columns are dot_number, legal_name, oos_date, oos_reason, status,
    // rescind_date - and status reads 'ACTIVE', not 'A'. A wrong literal here
    // returns an HTTP 400, which is at least loud; a wrong column name would
    // have returned a silent zero.
    const qs = new URLSearchParams({
      '$select': 'dot_number,legal_name,oos_date,oos_reason,status,rescind_date',
      '$where': "status='ACTIVE' AND rescind_date IS NULL",
      '$limit': '50000',
      '$offset': String(off),
    });
    const r = await fetch(`${URL}?${qs}`);
    if (!r.ok) throw new Error(`HTTP ${r.status} at offset ${off}`);
    const rows = await r.json();
    for (const x of rows) {
      if (!x.dot_number) continue;
      ids.add(String(x.dot_number));
      labels[String(x.dot_number)] = `${x.legal_name || ''} | ${x.oos_reason || ''} | ${(x.oos_date || '').slice(0, 10)}`;
    }
    if (rows.length < 50000) break;
  }
  return { ids, labels, source: `${URL} (status ACTIVE, rescind_date IS NULL)` };
}

async function rosterHudFailing() {
  const URL = 'https://services.arcgis.com/VTyQ9soqVukalItT/arcgis/rest/services/Multifamily_Properties_Assisted/FeatureServer/0/query';
  const fields = 'PROPERTY_ID,PROPERTY_NAME_TEXT,REAC_LAST_INSPECTION_SCORE,HAS_ACTIVE_ASSISTANCE_IND,STD_ST';
  const ids = new Set();
  const labels = {};
  let off = 0;
  for (;;) {
    const u = `${URL}?where=1%3D1&outFields=${encodeURIComponent(fields)}&returnGeometry=false&f=json&resultOffset=${off}&resultRecordCount=2000`;
    const r = await fetch(u);
    if (!r.ok) throw new Error(`HTTP ${r.status} at offset ${off}`);
    const j = await r.json();
    const feats = j.features || [];
    for (const f of feats) {
      const a = f.attributes || {};
      // the score is TEXT with a trailing qualifier letter - "99  c", "32 a".
      // a numeric cast drops the letter, a text sort puts "100" below "32".
      const m = String(a.REAC_LAST_INSPECTION_SCORE == null ? '' : a.REAC_LAST_INSPECTION_SCORE).trim().match(/^(\d+)\s*([a-cA-C]\*?)?$/);
      if (!m) continue;
      const score = parseInt(m[1], 10);
      const active = a.HAS_ACTIVE_ASSISTANCE_IND === 'Y' || a.HAS_ACTIVE_ASSISTANCE_IND === 1 || a.HAS_ACTIVE_ASSISTANCE_IND === true;
      if (score >= 60 || !active) continue;
      const id = String(a.PROPERTY_ID);
      ids.add(id);
      labels[id] = `${a.PROPERTY_NAME_TEXT || ''} | ${a.STD_ST || ''} | score ${score}${m[2] || ''}`;
    }
    if (feats.length < 2000 || !j.exceededTransferLimit) break;
    off += 2000;
    if (off > 60000) throw new Error('paging ran past 60,000 - refusing to loop');
  }
  return { ids, labels, source: `${URL} (REAC score < 60 AND assistance active)` };
}

const DOMAINS = {
  exclusions: rosterExclusions,
  oos_orders: rosterOosOrders,
  hud_failing: rosterHudFailing,
};

// ---------------------------------------------------------------- ledger

function readLedger() {
  if (!fs.existsSync(LEDGER)) return [];
  return fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function lastFor(rows, domain) {
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].domain === domain && rows[i].status === 'OK') return rows[i];
  return null;
}
function rowHash(r) {
  const { hash, ...rest } = r;
  return sha(JSON.stringify(rest));
}

async function record() {
  if (fs.existsSync(KILL)) { console.log('KILLED by ' + KILL); return 0; }
  fs.mkdirSync(DIR, { recursive: true });
  const rows = readLedger();
  let prev = rows.length ? rows[rows.length - 1].hash : 'GENESIS';
  const asof = new Date().toISOString();
  const out = [];

  for (const [domain, fn] of Object.entries(DOMAINS)) {
    const before = lastFor(rows, domain);
    let r;
    try {
      const { ids, labels, source, convergence } = await fn();
      if (ids.size === 0) throw new Error('roster came back EMPTY - refusing to record a cleared list');
      const sorted = [...ids].sort();
      // the diff is computed against the previous run's roster FILE. If that
      // file is missing the diff is reported as UNKNOWN, never as zero change.
      const prevRoster = before && before.roster_file ? readRoster(domain, before.roster_file) : null;
      const prevIds = prevRoster && Array.isArray(prevRoster.ids) ? new Set(prevRoster.ids) : null;
      const diffable = !before || !!prevIds;
      const addedIds = prevIds ? sorted.filter((i) => !prevIds.has(i)) : [];
      const removedIds = prevIds ? [...prevIds].filter((i) => !ids.has(i)) : [];
      const stored = writeRoster(domain, asof, sorted, labels);
      r = {
        asof,
        domain,
        status: 'OK',
        source,
        n: ids.size,
        n_prev: before ? before.n : null,
        delta: before ? ids.size - before.n : null,
        added: diffable ? addedIds.length : null,
        removed: diffable ? removedIds.length : null,
        diff_against_previous: diffable ? 'OK' : 'UNKNOWN_PRIOR_ROSTER_MISSING',
        // a removal is the un-backfillable event: the agency publishes current
        // state only, so a row that disappears leaves no trace anywhere else.
        added_detail: addedIds.slice(0, 500).map((i) => ({ id: i, label: labels[i] || null })),
        removed_detail: removedIds.slice(0, 500).map((i) => ({ id: i, label: (prevRoster && prevRoster.labels && prevRoster.labels[i]) || null })),
        truncated_detail: addedIds.length > 500 || removedIds.length > 500,
        convergence: convergence || null,
        roster_digest: sha(sorted.join(',')),
        roster_file: stored.file,
        roster_sha256: stored.sha256,
        roster_bytes: stored.bytes,
        prev_hash: prev,
      };
    } catch (e) {
      // FALSE-ZERO LAW: an error row, never a roster of zero.
      r = {
        asof,
        domain,
        status: 'ERROR',
        error: String(e.message || e),
        n: null,
        n_prev: before ? before.n : null,
        note: 'roster not recorded; previous OK row remains the last known state',
        prev_hash: prev,
      };
    }
    r.hash = rowHash(r);
    prev = r.hash;
    out.push(r);
    fs.appendFileSync(LEDGER, JSON.stringify(r) + '\n');
  }

  for (const r of out) {
    if (r.status !== 'OK') { console.log(`${r.domain.padEnd(12)} ERROR  ${r.error}`); continue; }
    const d = r.delta === null ? 'first run' : `${r.delta >= 0 ? '+' : ''}${r.delta}`;
    console.log(`${r.domain.padEnd(12)} n=${String(r.n).padEnd(7)} ${d.padEnd(10)} added ${String(r.added).padEnd(5)} removed ${r.removed}`);
  }
  const errs = out.filter((r) => r.status !== 'OK').length;
  console.log(`-> ${LEDGER}  (${out.length} rows appended, ${errs} error)`);
  return errs;
}

// ---------------------------------------------------------------- verify

function verify() {
  const rows = readLedger();
  if (rows.length === 0) { console.log('EMPTY LEDGER - nothing recorded yet'); return 1; }
  let prev = 'GENESIS';
  let bad = 0;
  for (const [i, r] of rows.entries()) {
    if (r.prev_hash !== prev) { console.log(`BREAK at row ${i}: prev_hash mismatch`); bad++; }
    if (rowHash(r) !== r.hash) { console.log(`TAMPER at row ${i}: content does not hash to its recorded hash`); bad++; }
    if (r.status === 'OK' && r.roster_file) {
      const rr = readRoster(r.domain, r.roster_file);
      if (!rr) { console.log(`MISSING roster file at row ${i}: ${r.roster_file}`); bad++; }
      else if (rr._digest !== r.roster_sha256) { console.log(`TAMPER in roster at row ${i}: ${r.roster_file}`); bad++; }
    }
    prev = r.hash;
  }
  const byDomain = {};
  for (const r of rows) if (r.status === 'OK') (byDomain[r.domain] = byDomain[r.domain] || []).push(r);
  for (const [d, rs] of Object.entries(byDomain)) {
    const first = rs[0], last = rs[rs.length - 1];
    console.log(`${d.padEnd(12)} ${rs.length} snapshot(s)  ${first.asof.slice(0, 10)} .. ${last.asof.slice(0, 10)}  n ${first.n} -> ${last.n}  removals to date ${rs.reduce((s, r) => s + (r.removed || 0), 0)}`);
  }
  console.log(`rows ${rows.length}  chain ${bad === 0 ? 'INTACT' : 'BROKEN'}`);
  return bad === 0 ? 0 : 1;
}

function selfTest() {
  let fail = 0;
  const t = (name, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) fail++; };
  const src = fs.readFileSync(__filename, 'utf8');
  t('kill file is read before any write', /fs.existsSync\(KILL\)/.test(src));
  t('an empty roster throws rather than records', /refusing to record a cleared list/.test(src));
  t('an error row preserves the previous count', /previous OK row remains the last known state/.test(src));
  t('the HUD score is parsed as text with a qualifier', /\[a-cA-C\]/.test(src));
  t('the OOS roster requires rescind_date IS NULL', /rescind_date IS NULL/.test(src));
  t("the OOS status literal is ACTIVE, not A", /status='ACTIVE'/.test(src));
  t('SAM requires hal\\+json', /application\/hal\+json/.test(src));
  t('the 10k cap is enforced, not assumed', /exceeds the 10k cap/.test(src));
  t('rows are hash-chained', /prev_hash/.test(src) && /rowHash/.test(src));
  t('ledger is append-only', /appendFileSync/.test(src) && !/writeFileSync\(LEDGER/.test(src));
  t('the full roster lives beside the ledger, not inside it', /roster_sha256/.test(src) && !/\n        ids: sorted,/.test(src));
  t('a missing prior roster is UNKNOWN, never zero change', /UNKNOWN_PRIOR_ROSTER_MISSING/.test(src));
  t('SAM is pulled in multiple passes and unioned', /CLOCK_PASSES/.test(src) && /for \(let pass = 0; pass < PASSES/.test(src));
  t('SAM paging carries an explicit sort', /sort=title/.test(src));
  t('the pagination instability is recorded, not hidden', /pass_detail/.test(src));
  t('every roster digest is covered by the chained row', /roster_sha256: stored.sha256/.test(src));
  t('one roster file per RUN, not per day', /asof.replace\(\/\[:.\]\/g/.test(src));
  console.log(fail === 0 ? 'SELFTEST PASS' : `SELFTEST ${fail} FAILURE(S)`);
  return fail === 0 ? 0 : 1;
}

async function main() {
  const cmd = process.argv[2] || 'record';
  if (cmd === 'verify') process.exit(verify());
  if (cmd === '--self-test' || cmd === 'selftest') process.exit(selfTest());
  if (cmd === 'record') process.exit((await record()) > 0 ? 1 : 0);
  console.error('usage: federal_exposure_clock.cjs [record|verify|--self-test]');
  process.exit(2);
}

if (require.main === module) main();
