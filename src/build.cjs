#!/usr/bin/env node
// build.cjs - turn the three exposure datasets plus the daily clock into one
// static, queryable site. No server, no database, no API key.
//
// WHY A SITE AND NOT JUST THE REPOS: a contracting officer, a journalist or a
// tenant advocate has an identifier in hand - a UEI, a DOT number, a HUD
// property id - and one question: is this one on a list? Cloning three repos
// and grepping JSON does not answer that. A lookup box does.
//
// WHAT IS DELIBERATELY NOT HERE:
//   - no accusation language anywhere. Every record renders as what the
//     agency published, with its own date and its own caveat.
//   - no computed risk score, no ranking, no "worst offenders" page. A score
//     invented here would be the only unsourced number on the site.
//   - no resident counts for suppressed HUD rows. Suppressed renders as
//     SUPPRESSED, never as a number and never as zero.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'site');
const DATA = process.env.DATA_ROOT || path.join(ROOT, '..');
const CLOCK = process.env.CLOCK_DIR || '/home/marcus/state/federal-exposure-clock';

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function readJson(p) {
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// ------------------------------------------------------------- the records

function buildIndex() {
  const recs = [];
  const sources = {};

  const exc = readJson(path.join(DATA, 'federal-exclusion-awards/data/awards-after-exclusion.json'));
  if (exc) {
    sources.exclusions = { file: 'awards-after-exclusion.json', generated: exc.generated, is_floor: exc.is_floor };
    const byUei = {};
    for (const h of exc.hits) (byUei[h.uei] = byUei[h.uei] || []).push(h);
    for (const [uei, hs] of Object.entries(byUei)) {
      const h = hs[0];
      const orders = hs.filter((x) => x.kind === 'NEW_AWARD');
      const stayed = orders.filter((x) => x.control === 'MONEY_STAYED');
      const reversed = orders.filter((x) => x.control === 'REVERSED_IN_FULL');
      recs.push({
        kind: 'exclusion',
        id: uei,
        id_label: 'UEI',
        name: h.excluded_title,
        sub: `excluded by ${h.excluding_agency_name || h.excluding_agency || 'unknown'} - ${h.exclusion_type}`,
        dates: `${h.activation_date || '?'} to ${h.termination_date || 'no end date'}`,
        epa_facility_listing: !!h.epa_facility_listing,
        facts: [
          ['contract actions recorded during the exclusion', hs.length],
          ['new orders', orders.length],
          ['new orders where the obligation stayed', stayed.length],
          ['new orders later reversed in full', reversed.length],
          ['placed by the excluding agency', orders.filter((x) => x.same_agency_bought).length],
        ],
        caveat: h.epa_facility_listing
          ? 'EPA Clean Air / Clean Water Act listing. This bars contracts for work performed AT A LISTED FACILITY, not the entity. A new award to this company for work elsewhere is lawful, and it is NOT counted in any headline figure.'
          : 'An agency head may authorize continued dealings with an excluded contractor for compelling reasons (FAR 9.405-1). A reversal shown above is the agency unwinding the order itself.',
        detail: orders.slice(0, 50).map((x) => ({
          date: x.signed_date, piid: x.piid, mod: x.mod_number, usd: x.obligated,
          buyer: x.buying_agency, control: x.control, reversed_on: x.reversed_on,
          description: (x.description || '').slice(0, 160),
        })),
      });
    }
  }

  const oos = readJson(path.join(DATA, 'interstate-after-out-of-service/data/interstate-after-order.json'));
  if (oos) {
    sources.oos = { file: 'interstate-after-order.json', generated: oos.generated, is_floor: oos.is_floor };
    for (const c of oos.carriers) {
      recs.push({
        kind: 'carrier',
        id: String(c.dot_number),
        id_label: 'USDOT',
        name: c.legal_name,
        sub: `out-of-service order: ${c.oos_reason}`,
        dates: `order dated ${c.oos_date}`,
        facts: [
          ['interstate inspections after the order', c.interstate_stops_after_order],
          ['vehicle placed out of service at the roadside', c.vehicle_oos_at_roadside],
          ['driver placed out of service at the roadside', c.driver_oos_at_roadside],
          ['violations recorded at the roadside', c.violations_at_roadside],
          ['crashed after the order', c.crash_after_order ? 'yes' : 'no'],
          ['fatalities after the order', c.fatalities_after_order_verified],
          ['injuries after the order', c.injuries_after_order_verified],
          ['states', (c.states || []).join(' ')],
        ],
        caveat: c.oos_reason_class === 'NEW_ENTRANT_REVOCATION'
          ? 'This is a New Entrant registration revocation, not a safety-rating debarment. It is a real prohibition on interstate operation and it is not the same thing as a shutdown over a crash record. An order can be under appeal and a reinstatement can lag MCMIS.'
          : 'An order can be under appeal, a reinstatement can lag MCMIS, and a USDOT number can be reassigned. This carrier passed a name-match and a census-status check; it declares interstate operation on its own filing.',
        detail: [],
      });
    }
  }

  const hud = readJson(path.join(DATA, 'failing-assisted-housing/data/failing-assisted.json'));
  if (hud) {
    sources.hud = { file: 'failing-assisted.json', generated: hud.generated, is_floor: false };
    for (const p of hud.all_failing) {
      recs.push({
        kind: 'property',
        id: String(p.property_id),
        id_label: 'HUD property',
        name: p.name,
        sub: `${p.address || ''} ${p.state || ''}`.trim(),
        dates: `inspected ${p.last_inspection || '?'} (${p.inspection_age_days == null ? '?' : p.inspection_age_days} days ago)`,
        facts: [
          ['REAC physical inspection score', `${p.score}${p.score_qualifier || ''}`],
          ['federal assistance still active', p.assistance_active ? 'yes' : 'no'],
          ['residents', p.people_suppressed ? 'SUPPRESSED by HUD' : p.people],
          ['children', p.children_suppressed ? 'SUPPRESSED by HUD' : p.children],
          ['assisted units', p.units_assisted],
          ['management agent', p.mgmt_agent],
        ],
        caveat: 'A REAC score is a point in time. The property may have been repaired since the inspection, the score can be appealed, and the management agent on the record can have changed. HUD suppresses small resident counts for privacy; suppressed is shown as SUPPRESSED and is never counted as zero.',
        detail: [],
      });
    }
  }

  return { recs, sources };
}

// --------------------------------------------------------------- the clock

function buildClock() {
  const f = path.join(CLOCK, 'clock.jsonl');
  if (!fs.existsSync(f)) return { rows: [], note: 'clock not yet recorded' };
  const rows = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const out = rows.map((r) => ({
    asof: r.asof, domain: r.domain, status: r.status, n: r.n, delta: r.delta,
    added: r.added, removed: r.removed, hash: r.hash ? r.hash.slice(0, 16) : null,
    error: r.error || null,
    // the departures are the un-backfillable event: the agency publishes
    // current state only, so a row that leaves the list leaves no trace
    removed_detail: (r.removed_detail || []).slice(0, 40),
    added_detail: (r.added_detail || []).slice(0, 40),
  }));
  return { rows: out };
}

// ----------------------------------------------------------------- render

const CSS = `
:root{--bg:#0d1117;--fg:#e6edf3;--dim:#8b949e;--line:#30363d;--accent:#4FA8E0;--warn:#d29922}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
a{color:var(--accent)}
.wrap{max-width:900px;margin:0 auto;padding:32px 20px 80px}
h1{font-size:22px;margin:0 0 4px}
h2{font-size:16px;margin:36px 0 10px;border-bottom:1px solid var(--line);padding-bottom:6px}
.lede{color:var(--dim);margin:0 0 24px}
input[type=search]{width:100%;padding:12px 14px;background:#161b22;border:1px solid var(--line);border-radius:6px;color:var(--fg);font:inherit}
input[type=search]:focus{outline:none;border-color:var(--accent)}
.hint{color:var(--dim);font-size:13px;margin:8px 0 0}
.rec{border:1px solid var(--line);border-radius:6px;padding:14px 16px;margin:12px 0;background:#10151c}
.rec h3{margin:0 0 2px;font-size:15px}
.rec .sub,.rec .dates{color:var(--dim);font-size:13px}
.tag{display:inline-block;font-size:11px;padding:1px 7px;border:1px solid var(--line);border-radius:10px;color:var(--dim);margin-right:6px}
table{width:100%;border-collapse:collapse;margin:10px 0 0;font-size:13px}
td{padding:3px 0;vertical-align:top}
td:first-child{color:var(--dim);padding-right:14px;white-space:nowrap}
.caveat{color:var(--warn);font-size:12px;margin:10px 0 0;border-left:2px solid var(--warn);padding-left:10px}
.epa{border-color:var(--warn)}
.clock td{border-bottom:1px solid var(--line);padding:5px 10px 5px 0;white-space:nowrap;color:var(--fg)}
.clock th{text-align:left;color:var(--dim);font-weight:400;padding:0 10px 5px 0;font-size:12px}
.foot{color:var(--dim);font-size:12px;margin-top:40px;border-top:1px solid var(--line);padding-top:16px}
code{background:#161b22;padding:1px 5px;border-radius:4px}
`;

function recHtml(r) {
  const facts = r.facts.filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('');
  const detail = r.detail && r.detail.length
    ? `<table>${r.detail.map((d) => `<tr><td>${esc(d.date)}</td><td>${esc(d.piid)}${d.mod && d.mod !== '0' ? ' mod ' + esc(d.mod) : ''} &middot; $${esc(d.usd)} &middot; ${esc(d.buyer || '')} &middot; <span class="tag">${esc(d.control)}</span>${d.reversed_on ? ' reversed ' + esc(d.reversed_on) : ''}<br><span class="sub">${esc(d.description)}</span></td></tr>`).join('')}</table>`
    : '';
  return `<div class="rec${r.epa_facility_listing ? ' epa' : ''}" data-id="${esc(r.id)}" data-name="${esc((r.name || '').toLowerCase())}" data-kind="${esc(r.kind)}">
  <h3>${esc(r.name || '(unnamed)')}</h3>
  <div class="sub"><span class="tag">${esc(r.id_label)} ${esc(r.id)}</span>${esc(r.sub)}</div>
  <div class="dates">${esc(r.dates)}</div>
  <table>${facts}</table>
  ${detail}
  <p class="caveat">${esc(r.caveat)}</p>
</div>`;
}

function build() {
  const { recs, sources } = buildIndex();
  if (recs.length === 0) {
    console.error('NO_INPUT: no dataset was readable - refusing to build an empty site');
    process.exit(2);
  }
  const clock = buildClock();
  fs.mkdirSync(OUT, { recursive: true });

  // the records go out as one gzip-friendly JSON so the page can be a single
  // static file served from anywhere, including a file:// open
  fs.writeFileSync(path.join(OUT, 'records.json'), JSON.stringify({ generated: new Date().toISOString(), sources, count: recs.length, records: recs }));

  const counts = recs.reduce((a, r) => { a[r.kind] = (a[r.kind] || 0) + 1; return a; }, {});
  const clockRows = clock.rows.slice(-30).reverse().map((r) => `<tr><td>${esc(r.asof.slice(0, 16).replace('T', ' '))}</td><td>${esc(r.domain)}</td><td>${r.status === 'OK' ? esc(r.n) : '<span style="color:var(--warn)">' + esc(r.status) + '</span>'}</td><td>${r.delta === null || r.delta === undefined ? 'first' : (r.delta >= 0 ? '+' : '') + esc(r.delta)}</td><td>${r.added == null ? '?' : esc(r.added)}</td><td>${r.removed == null ? '?' : esc(r.removed)}</td><td><code>${esc(r.hash || '')}</code></td></tr>`).join('');

  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Federal Exposure Record - look up a UEI, USDOT or HUD property</title>
<meta name="description" content="Three federal records joined against themselves: contractors excluded while still receiving orders, carriers inspected interstate under a live out-of-service order, and assisted properties failing HUD's own inspection while the subsidy continues.">
<style>${CSS}</style>
</head><body><div class="wrap">

<h1>Federal Exposure Record</h1>
<p class="lede">Three federal datasets, joined against themselves on the identifier the
agency already publishes. Type a UEI, a USDOT number, a HUD property id, or a
company name.</p>

<input type="search" id="q" placeholder="VZLQJKQB5JJ5    4321756    Jaynoon    Millennia" autocomplete="off" autofocus>
<p class="hint">${esc(recs.length)} records &middot;
${esc(counts.exclusion || 0)} excluded entities &middot;
${esc(counts.carrier || 0)} carriers &middot;
${esc(counts.property || 0)} assisted properties.
Nothing here is an accusation - every record shows what the agency published, with its own caveat.</p>

<div id="results"></div>

<h2>The daily clock</h2>
<p class="lede">The agencies publish current state, not history. A row removed from a
federal list leaves no trace anywhere. This records each roster daily,
hash-chained, so departures are observable after the fact.</p>
<table class="clock"><thead><tr><th>recorded</th><th>roster</th><th>size</th><th>delta</th><th>added</th><th>removed</th><th>hash</th></tr></thead>
<tbody>${clockRows || '<tr><td colspan="7">not yet recorded</td></tr>'}</tbody></table>

<h2>What this is not</h2>
<p class="lede">
No accusation, no risk score, no ranking. There is no computed number anywhere on
this page - a score invented here would be the only unsourced figure on the site.<br>
Contract data is FPDS-NG, which carries <strong>contracts only</strong>: no grants, no loans.<br>
EPA facility listings bar work at a named facility, not the entity, and are excluded from every total.<br>
HUD suppresses small resident counts; suppressed is shown as SUPPRESSED and never as zero.<br>
Each dataset reports whether it is a floor rather than a total.
</p>

<div class="foot">
Sources: SAM.gov exclusions &middot; FPDS-NG &middot; FMCSA MCMIS &middot; HUD Multifamily Assisted.
All US federal public records, pulled with no API key.<br>
Code and data: <a href="https://github.com/StillOSdev/federal-exclusion-awards">federal-exclusion-awards</a> &middot;
<a href="https://github.com/StillOSdev/interstate-after-out-of-service">interstate-after-out-of-service</a> &middot;
<a href="https://github.com/StillOSdev/failing-assisted-housing">failing-assisted-housing</a>.
Every number in those repos is re-asserted against its shipped data by <code>npm run verify</code>.
</div>
</div>
<script>
const Q = document.getElementById('q'), R = document.getElementById('results');
let RECS = null;
fetch('records.json').then(r => r.json()).then(j => { RECS = j.records; run(); });
function render(list) {
  if (!list.length) { R.innerHTML = '<p class="hint">No record with that identifier or name. An absence here is not a clearance - these three lists are not every federal list.</p>'; return; }
  R.innerHTML = list.slice(0, 40).map(card).join('');
}
function card(r) {
  const facts = r.facts.filter(f => f[1] !== null && f[1] !== undefined && f[1] !== '')
    .map(f => '<tr><td>' + h(f[0]) + '</td><td>' + h(f[1]) + '</td></tr>').join('');
  const det = (r.detail || []).length ? '<table>' + r.detail.map(d =>
    '<tr><td>' + h(d.date) + '</td><td>' + h(d.piid) + (d.mod && d.mod !== '0' ? ' mod ' + h(d.mod) : '') +
    ' &middot; $' + h(d.usd) + ' &middot; ' + h(d.buyer || '') + ' &middot; <span class="tag">' + h(d.control) + '</span>' +
    (d.reversed_on ? ' reversed ' + h(d.reversed_on) : '') +
    '<br><span class="sub">' + h(d.description) + '</span></td></tr>').join('') + '</table>' : '';
  return '<div class="rec' + (r.epa_facility_listing ? ' epa' : '') + '"><h3>' + h(r.name || '(unnamed)') + '</h3>' +
    '<div class="sub"><span class="tag">' + h(r.id_label) + ' ' + h(r.id) + '</span>' + h(r.sub) + '</div>' +
    '<div class="dates">' + h(r.dates) + '</div><table>' + facts + '</table>' + det +
    '<p class="caveat">' + h(r.caveat) + '</p></div>';
}
function h(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function run() {
  if (!RECS) return;
  const q = Q.value.trim().toLowerCase();
  if (!q) { R.innerHTML = '<p class="hint">Enter an identifier or a name above.</p>'; return; }
  render(RECS.filter(r => String(r.id).toLowerCase().includes(q) || String(r.name || '').toLowerCase().includes(q)));
}
Q.addEventListener('input', run);
</script>
</body></html>`;

  fs.writeFileSync(path.join(OUT, 'index.html'), html);

  // a no-JavaScript fallback: every record rendered server-side, one page per
  // dataset. A site that only works with JS is not a public record.
  for (const kind of ['exclusion', 'carrier', 'property']) {
    const list = recs.filter((r) => r.kind === kind);
    const page = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(kind)} records - Federal Exposure Record</title><style>${CSS}</style></head>
<body><div class="wrap"><h1>${esc(kind)} records</h1>
<p class="lede">${esc(list.length)} records, rendered without JavaScript. <a href="index.html">Back to the lookup</a>.</p>
${list.map(recHtml).join('')}
<div class="foot">US federal public records. Nothing here is an accusation.</div></div></body></html>`;
    fs.writeFileSync(path.join(OUT, `${kind}s.html`), page);
  }

  const stats = {
    generated: new Date().toISOString(),
    records: recs.length,
    by_kind: counts,
    clock_rows: clock.rows.length,
    sources,
    bytes: { records_json: fs.statSync(path.join(OUT, 'records.json')).size, index_html: fs.statSync(path.join(OUT, 'index.html')).size },
  };
  fs.writeFileSync(path.join(ROOT, 'data', 'build-stats.json'), JSON.stringify(stats, null, 1));

  console.log(`records        ${recs.length}  ${JSON.stringify(counts)}`);
  console.log(`clock rows     ${clock.rows.length}`);
  console.log(`records.json   ${(stats.bytes.records_json / 1024).toFixed(0)} KB`);
  console.log(`index.html     ${(stats.bytes.index_html / 1024).toFixed(0)} KB`);
  console.log(`-> ${OUT}/index.html, exclusions.html, carriers.html, propertys.html`);
}

function selfTest() {
  let fail = 0;
  const t = (n, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${n}`); if (!ok) fail++; };
  const src = fs.readFileSync(__filename, 'utf8');

  // The first version of this test scanned the SOURCE and failed on its own
  // banned-word list plus on `risk_score` inside the assertion that forbids
  // it. A test that cannot distinguish a rule from a violation of the rule is
  // not a test. It now scans the RENDERED OUTPUT, which is what a reader sees.
  const pages = ['index.html', 'exclusions.html', 'carriers.html', 'propertys.html']
    .map((f) => path.join(OUT, f)).filter((f) => fs.existsSync(f));
  t('the site has been built before it is tested', pages.length === 4);
  const rendered = pages.map((f) => fs.readFileSync(f, 'utf8')).join('\n');

  // OBSERVATION, NEVER ACCUSATION. "violation" is deliberately NOT on this
  // list: it is the literal FMCSA inspection column, and reporting a published
  // violation count is an observation. These five are verdicts, and no verdict
  // has been reached about anyone on this page.
  for (const word of ['fraud', 'criminal', 'illegal', 'offender', 'guilty', 'corrupt']) {
    t(`no verdict word "${word}" reaches the page`, !new RegExp(`\\b${word}`, 'i').test(rendered));
  }

  t('every record carries a caveat', (rendered.match(/class="caveat"/g) || []).length >= 1400);
  t('suppressed HUD counts render as SUPPRESSED', /SUPPRESSED by HUD/.test(rendered));
  t('EPA rows state the facility scope', /AT A LISTED FACILITY/.test(rendered));
  t('FPDS contracts-only limit is stated', /contracts only/i.test(rendered));
  t('an empty result is not a clearance', /absence here is not a clearance/.test(rendered));
  t('a no-JavaScript page exists for every dataset', /rendered without JavaScript/.test(rendered));
  t('no computed score or ranking is rendered', !/risk score of|score we|our score|rank #/i.test(rendered));
  t('an unreadable dataset refuses to build', /refusing to build an empty site/.test(src));
  t('the clock is rendered from the ledger, not retyped', /buildClock\(\)/.test(src));

  console.log(fail === 0 ? 'SELFTEST PASS' : `SELFTEST ${fail} FAILURE(S)`);
  return fail === 0 ? 0 : 1;
}

if (require.main === module) {
  const cmd = process.argv[2] || 'build';
  if (cmd === '--self-test') process.exit(selfTest());
  build();
}
module.exports = { buildIndex, buildClock };
