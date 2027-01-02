#!/usr/bin/env node
// ============================================================
// STARS Observatory — automated QA gate.
//
// Runs in CI (refresh.yml) after the data pipeline and BEFORE the
// Pages artifact is uploaded: a failure here blocks the deploy.
//
// Checks:
//   1. Citation integrity — the rendered OSCOLA footnote and
//      bibliography forms must match the canonical templates
//      character-for-character, built ONLY from CITATION.cff,
//      site/data/citation.json and the loaded dataset. No URL and
//      no access date may appear in either form.
//   2. Pickability — every rendered object must be selectable via
//      the real pointer pick path (incl. the dense-cluster chooser)
//      and must produce a detail card with its NORAD number.
//   3. Legend footnote — the rocket-body exclusion count shown in
//      the legend must equal catalog R/B minus rendered R/B.
//   4. Time controls — speed changes must never start playback.
//   5. Permalinks — random ?sat= deep links must select the object.
//   6. Console hygiene — no page errors during the run.
//
// Usage: node tests/run_qa.mjs [--quick]
//   --quick samples ~500 objects instead of the full catalog
//           (local smoke runs; CI always runs the full sweep).
// ============================================================
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const SITE = join(ROOT, 'site');
const QUICK = process.argv.includes('--quick');
const PORT = 8931;

let failures = [];
let passes = 0;
// ---------- waiting on conditions, never on the clock ----------
// Each wait returns as soon as the page reaches the state the next check measures, and gives up after
// `ms` so that the check itself reports the failure. Fixed sleeps made the gate depend on the runner's
// speed: one measured the About panel before it had opened and blocked the refresh of 12 October 2026.
const until = (pg, fn, arg = null, ms = 10000) =>
  pg.waitForFunction(fn, arg, { timeout: ms, polling: 50 }).then(() => true, () => false);
// Resolves once the browser has drawn `n` more frames, so a change is on screen (capped at 5 s).
const frames = (pg, n = 2) => pg.evaluate(n => new Promise(r => {
  const f = k => (k ? requestAnimationFrame(() => f(k - 1)) : r()); f(n); setTimeout(r, 5000); }), n);
// The drawer (About and the other panels) is open and has finished sliding in.
const drawerSettled = (pg, ms) => until(pg, () => { const d = document.querySelector('#drawer');
  return d.classList.contains('open') && d.getAnimations().length === 0; }, null, ms);
// A scrolled element has reached its bottom (smooth scrolling included).
const atBottom = (pg, sel) => until(pg, s => { const e = document.querySelector(s);
  return !e || e.scrollTop + e.clientHeight >= e.scrollHeight - 1; }, sel);
// The globe, and nothing laid over it, is under (x, y) and every point within `m` px of it. A dot
// drawn at the edge of a panel cannot be clicked: the panel takes the click, as it should.
const onScene = (pg, x, y, m = 3) => pg.evaluate(([x, y, m]) =>
  [[0, 0], [-m, -m], [0, -m], [m, -m], [-m, 0], [m, 0], [-m, m], [0, m], [m, m]]
    .every(([dx, dy]) => document.elementFromPoint(x + dx, y + dy)?.id === 'scene'), [x, y, m]);

function check(ok, label, detail = '') {
  if (ok) { passes++; console.log(`  ✓ ${label}`); }
  else { failures.push(`${label}${detail ? ' — ' + detail : ''}`); console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); }
}

// ---------- static file server (no deps) ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp' };
const server = createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = normalize(join(SITE, p));
  if (!f.startsWith(SITE) || !existsSync(f) || !statSync(f).isFile()) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'content-type': MIME[extname(f)] || 'application/octet-stream' });
  res.end(readFileSync(f));
});
await new Promise(r => server.listen(PORT, r));

// ---------- canonical expectations, computed in Node ----------
const cff = readFileSync(join(ROOT, 'CITATION.cff'), 'utf8');
const cffVersion = (cff.match(/^version:\s*["']?([0-9A-Za-z.\-]+)/m) || [])[1];
if (!cffVersion) { console.error('FATAL: no version in CITATION.cff'); process.exit(1); }
const citation = JSON.parse(readFileSync(join(SITE, 'data', 'citation.json'), 'utf8'));
const sats = JSON.parse(readFileSync(join(SITE, 'data', 'sats.json'), 'utf8'));
const loadedSnapshotISO = String(sats.generated).slice(0, 10);

function oscolaDate(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
}
// Templates from the spec — the single source of truth for this test.
// OSCOLA 5: author, title, version, snapshot date, DOI; no URL or access date
// when a DOI is present, and no institution name. URL and access date appear
// in the BibTeX only.
const accessedISO = new Date().toISOString().slice(0, 10);
const expFoot = `Hallam Burnapp, 'STARS Observatory' (version ${citation.version}, data snapshot ${oscolaDate(loadedSnapshotISO)}) DOI: ${citation.version_doi}.`;
const expBib = `Burnapp H, 'STARS Observatory' (version ${citation.version}, data snapshot ${oscolaDate(loadedSnapshotISO)}) DOI: ${citation.version_doi}`;

console.log(`\nQA gate — version ${cffVersion}, snapshot ${loadedSnapshotISO}${QUICK ? ' (quick mode)' : ''}\n`);

// ---------- browser ----------
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--disable-dev-shm-usage'] });
const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
const pageErrors = [];
page.on('pageerror', e => pageErrors.push(String(e)));
page.on('console', m => { if (m.type() === 'error') pageErrors.push(m.text()); });
// privacy (About): the page must make no third-party requests
const foreignHosts = new Set();
page.on('request', r => { const h = new URL(r.url()).host; if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(h) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) foreignHosts.add(h); });

// waitForFunction(fn, arg, options): the options come third. Until 30 November 2026 these waits passed
// them second, as the page function's argument, so each fell back to Playwright's 30 s default; a slow
// runner then took longer than that to reload the app and failed the gate although the site was fine.
async function loadApp(url) {
  const t0 = Date.now();
  await page.goto(url, { timeout: 120000, waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const l = document.querySelector('#loader');
    return l && getComputedStyle(l).display === 'none';
  }, null, { timeout: 180000 });
  return ((Date.now() - t0) / 1000).toFixed(1);
}
const firstLoad = await loadApp(`http://127.0.0.1:${PORT}/`);
await page.waitForFunction(() => window.__QA && __QA.eligible().length > 0, null, { timeout: 60000 });

// ---------- 0. packed catalog is lossless ----------
// The app loads sats.pack.json (compact transport copy); it must decode to
// exactly the records of the canonical, archived sats.json.
console.log(`  app loaded in ${firstLoad} s`);
console.log('[0] Packed catalog');
const pk = await page.evaluate(async () => {
  const canon = await (await fetch('./data/sats.json', { cache: 'no-store' })).json();
  const got = __OBS.data;
  return { source: __OBS.catalogSource, same: JSON.stringify(canon.sats) === JSON.stringify(got.sats)
    && canon.generated === got.generated && JSON.stringify(canon.owners) === JSON.stringify(got.owners)
    && JSON.stringify(canon.constellations) === JSON.stringify(got.constellations), n: got.sats.length };
});
check(pk.source === 'pack', 'app loaded the packed catalog (not the sats.json fallback)', `source=${pk.source}`);
check(pk.same, `packed catalog decodes to exactly the records of sats.json (${pk.n})`);

// ---------- 1. citation integrity ----------
console.log('[1] Citation integrity');
await page.click('#topAbout'); // the citation block lives in the About panel
await page.waitForSelector('#citeOscola', { state: 'visible', timeout: 15000 });
check(citation.version === cffVersion, 'citation.json version equals CITATION.cff version', `${citation.version} vs ${cffVersion}`);
const gotFoot = (await page.textContent('#citeOscola')).trim();
check(gotFoot === expFoot, 'default rendered form is the footnote template, character-for-character', `\n    expected: ${expFoot}\n    got:      ${gotFoot}`);
await page.click('#csBib');
const gotBib = (await page.textContent('#citeOscola')).trim();
check(gotBib === expBib, 'bibliography form matches template, character-for-character', `\n    expected: ${expBib}\n    got:      ${gotBib}`);
check(!gotBib.endsWith('.'), 'bibliography form has no trailing full stop');
for (const [name, s] of [['footnote', gotFoot], ['bibliography', gotBib]]) {
  check(!/https?:\/\/|<http|\baccessed\b/i.test(s), `${name} form contains no URL and no access date (OSCOLA 5, DOI present)`);
  check(!/Aberdeen|University/i.test(s), `${name} form names no institution`);
  check(s.includes(`data snapshot ${oscolaDate(loadedSnapshotISO)}`), `${name} snapshot date equals the loaded dataset date`);
}
await page.click('#csFoot'); // restore default
const bibtex = (await page.textContent('#citeBibtex')).trim();
await page.click('#drawerClose').catch(() => page.keyboard.press('Escape'));
check(bibtex.includes(`version   = {${citation.version}}`) || bibtex.includes(`version = {${citation.version}}`) || bibtex.includes(`version={${citation.version}}`) || new RegExp(`version\\s*=\\s*\\{${citation.version.replace(/\./g, '\\.')}\\}`).test(bibtex), 'BibTeX carries the CITATION.cff version');
check(new RegExp(`\\bdate\\s*=\\s*\\{${citation.date_released}\\}`).test(bibtex), 'BibTeX date (biblatex) is the CITATION.cff ISO release date');
check(/license\s*=\s*\{MIT\}/.test(bibtex), 'BibTeX license is MIT');
check(bibtex.includes(citation.version_doi), 'BibTeX DOI is the version DOI');
check(bibtex.includes(loadedSnapshotISO), 'BibTeX note carries the loaded snapshot date');
check(bibtex.includes(`urldate       = {${accessedISO}}`) && bibtex.includes('url           = {https://starsobservatory.org}'), 'BibTeX carries url and urldate');
check(!/Aberdeen|organization/i.test(bibtex), 'BibTeX names no institution');
const aboutVer = (await page.textContent('#aboutVersion')).trim();
check(!!citation.release_tag && aboutVer.startsWith(citation.release_tag), 'About shows the version from the release tag', `${aboutVer} vs ${citation.release_tag}`);
const footCopy = (await page.textContent('#foot')).replace(/\s+/g, ' ').trim();
check(footCopy === '© 2026 Hallam Burnapp · Code MIT · Data CC BY 4.0 · About · Cite this instrument', 'footer is exactly the copyright, licence, About and citation line', footCopy);
{
  // the footer citation link opens About with the citation section in view
  await page.evaluate(() => { const d = document.querySelector('#drawer .drawer-body'); if (d) d.scrollTop = 0; });
  await page.click('#footCite');
  await drawerSettled(page);
  await until(page, () => { const c = document.querySelector('#citeSec'); const r = c && c.getBoundingClientRect(); return !!r && r.top >= 0 && r.top < innerHeight; });
  const citeInView = await page.evaluate(() => {
    const s = document.querySelector('#citeSec'), a = document.querySelector('#panel-about');
    if (!s || !a || a.offsetParent === null) return false;
    const r = s.getBoundingClientRect();
    return r.top >= 0 && r.top < window.innerHeight;
  });
  check(citeInView, 'footer "Cite this instrument" opens About at the citation section');
}
const aboutTxt = await page.textContent('#panel-about');
check(aboutTxt.includes("The author designed this instrument, defined its legal categories and verified its classifications; software and web design was prepared with agentic coding under the author's direction."), 'About carries the verbatim AI statement');
const provTxt = await page.textContent('#panel-prov');
check(provTxt.includes('It is not the launching State (Liability Convention art I(c); Registration Convention art I(a)), not the State of registry (Outer Space Treaty art VIII)'), 'Provenance carries the verbatim attributed-State paragraph');
check(!/Aberdeen|Ko-fi|agentic/i.test(provTxt), 'Provenance carries no affiliation, support or AI text');
const allText = await page.evaluate(() => document.body.innerText + ' ' + [...document.querySelectorAll('.panel')].map(p => p.textContent).join(' '));
const banned = allText.match(/unregistered|in breach|violation|non-compliant|failed to register|responsible State/gi);
check(!banned, 'no banned wording anywhere in the page text (2.1, 2.4)', banned && [...new Set(banned)].join(', '));
const warnHidden = await page.$eval('#citeWarn', el => el.hidden || getComputedStyle(el).display === 'none');
check(citation.snapshot_date === loadedSnapshotISO ? warnHidden : !warnHidden, 'snapshot mismatch warning correctly ' + (citation.snapshot_date === loadedSnapshotISO ? 'hidden' : 'shown'));
// The header and Provenance give the time the snapshot was actually fetched (GitHub can start the
// scheduled refresh hours late), never a fixed schedule time: in the stamped static HTML and at runtime.
const fetchedHM = String(sats.generated).slice(11, 16) + 'Z';
const staticFetched = [...readFileSync(join(SITE, 'index.html'), 'utf8').matchAll(/data-stat="fetched">([^<]*)</g)].map(m => m[1]);
check(staticFetched.length === 3 && staticFetched.every(v => v === fetchedHM), 'static HTML gives the snapshot fetch time in the header, the compact badge and Provenance', `${JSON.stringify(staticFetched)} vs ${fetchedHM}`);
const badge = await page.$eval('.databadge', el => ({ val: el.querySelector('.val').textContent.trim(), title: el.title }));
check(badge.val === `${loadedSnapshotISO} ${fetchedHM} · daily` && !/\d\d:\d\d/.test(badge.title), 'header shows the snapshot date and fetch time, and no fixed schedule time', JSON.stringify(badge));
const provFetched = await page.$eval('#panel-prov [data-stat="fetched"]', el => el.textContent);
check(provFetched === fetchedHM, 'Provenance gives the snapshot fetch time', provFetched);
check(await page.$eval('#snapBadge', el => getComputedStyle(el).display === 'none'), 'compact snapshot badge is hidden where the header badge fits (1360 px wide)');

// ---------- 2. time controls ----------
console.log('[2] Time controls');
const playingAtLoad = await page.evaluate(() => __QA.playing());
await page.evaluate(() => __QA.pause());
await page.click('.timebar [data-speed="600"]');
check(!(await page.evaluate(() => __QA.playing())), 'speed change while paused stays paused');
const pressed = await page.getAttribute('#tPlay', 'aria-pressed');
check(pressed === 'false', 'play button reflects paused state after speed change', `aria-pressed=${pressed}`);
await page.click('.timebar [data-speed="60"]');
check(!(await page.evaluate(() => __QA.playing())), 'second speed change still does not start playback');
check(playingAtLoad === true, 'app starts in playing state (baseline)');

// ---------- 3. legend footnote ----------
console.log('[3] Legend exclusion footnote');
const rb = await page.evaluate(() => __QA.legendRB());
const note = (await page.textContent('.legend-note').catch(() => '')) || '';
const noteNums = (note.match(/[\d,]+/g) || []).map(s => parseInt(s.replace(/,/g, ''), 10));
check(noteNums[0] === rb.noGP && noteNums[1] === rb.catalogRB, 'legend footnote figures equal catalog R/B minus rendered R/B', `note says ${noteNums[0]}/${noteNums[1]}, computed ${rb.noGP}/${rb.catalogRB}`);

// ---------- 4. pick every rendered object ----------
console.log('[4] Pickability sweep');
const eligible = await page.evaluate(() => __QA.eligible());
const idxs = QUICK ? eligible.filter((_, k) => k % Math.ceil(eligible.length / 500) === 0) : eligible;
console.log(`  rendered objects: ${eligible.length}${QUICK ? `, sampling ${idxs.length}` : ''}`);
let chooserCount = 0, direct = 0, afterZoom = 0;
const failedPicks = [];
const BATCH = 1500;
for (let off = 0; off < idxs.length; off += BATCH) {
  const batch = idxs.slice(off, off + BATCH);
  const res = await page.evaluate((list) => {
    // Retries vary distance AND viewing angle: a co-radial neighbour can sit
    // exactly in front of the target from one angle but not another — exactly
    // what a human does by rotating the globe.
    // low df = zoomed close; non-zero off = click a few px away (chooser path).
    // A click that zooms in to separate overlapping dots is followed by a click on the
    // object itself, as a person would make (pickTest follows up to four zooms).
    // Offset attempts vary direction and angle because a third object can sit
    // on any single offset point — some catalog entries are EXACT duplicates
    // (two NORAD ids propagating to the same position), reachable only via
    // the chooser.
    const ATTEMPTS = [[1.35, 0, 0], [1.15, 4, 0], [1.02, 0, 0], [1.02, 9, 0], [1.8, -7, 0],
                      [1.35, 0, 8], [1.02, 0, 8], [1.02, 0, -8], [1.35, 21, -8],
                      [1.02, 45, 10], [1.6, -18, 8], [1.02, 63, -11]];
    const out = [];
    for (const i of list) {
      let r;
      for (const [df, tilt, off] of ATTEMPTS) { r = __QA.pickTest(i, df, tilt, off); if (r.ok) break; }
      out.push({ i, ok: r.ok, mode: r.mode, why: r.why, hops: r.hops || 0, norad: __QA.norad(i) });
    }
    return out;
  }, batch);
  for (const r of res) {
    if (r.ok) { if (r.mode === 'chooser') chooserCount++; else direct++; if (r.hops) afterZoom++; }
    else failedPicks.push(r);
  }
  process.stdout.write(`  …${Math.min(off + BATCH, idxs.length)}/${idxs.length} (direct ${direct}, chooser ${chooserCount}, failed ${failedPicks.length})\r`);
}
console.log('');
check(failedPicks.length === 0, `every rendered object is pickable with a matching detail card (${direct + chooserCount}/${idxs.length})`,
  failedPicks.length ? `unpickable NORAD IDs: ${failedPicks.slice(0, 25).map(f => `${f.norad}(${f.why})`).join(', ')}${failedPicks.length > 25 ? ` …and ${failedPicks.length - 25} more` : ''}` : '');
if (chooserCount > 0) console.log(`  (${chooserCount} sweep picks resolved via the chooser)`);
if (afterZoom > 0) console.log(`  (${afterZoom} sweep picks opened after the click zoomed in)`);
// A click on two objects drawn within 4 px of each other at a distant view zooms in on them,
// after which each opens its own card (zoomToSeparate).
let zoom = { ok: false, why: 'not-run' };
for (let attempt = 0; attempt < 5 && !zoom.ok; attempt++) {
  zoom = await page.evaluate((s) => __QA.zoomTest(s), attempt);
}
check(zoom.ok, `a click on two objects drawn within 4 px of each other zooms in until each opens its own card (${(zoom.before ?? 0).toFixed(1)} px apart, then ${(zoom.after ?? 0).toFixed(1)} px; ${zoom.ra || '-'} / ${zoom.rb || '-'})`, zoom.why || '');
// Dedicated dense-cluster chooser test: click between two overlapping objects,
// assert the chooser opens, lists them, and resolves the pick correctly.
let chooser = { ok: false, why: 'not-run' };
for (let attempt = 0; attempt < 5 && !chooser.ok; attempt++) {
  chooser = await page.evaluate((s) => __QA.chooserTest(s), attempt);
}
check(chooser.ok, `dense-cluster chooser opens, lists the pair, and resolves the pick (${chooser.rows || 0} rows)`, chooser.why || '');

// ---------- 4b. real pointer events & filter pickability ----------
// The sweep above uses the synthetic pick path; this section drives REAL
// mouse events end-to-end, including the case a user actually hit: with a
// filter active, the dimmed (filtered-out) dots must still open their card.
console.log('[4b] Real pointer events & filters');
await page.evaluate(() => __QA.pause());
async function realClick(idx) {
  const s = await page.evaluate(i => __QA.aimAt(i, 1.02), idx);
  if (!s || s.z > 1) return { ok: false, why: 'offscreen' };
  await page.mouse.click(s.x, s.y);
  await until(page, i => __QA.chooserOpen() || (__QA.selected === i && __QA.detailNorad() !== ''), idx, 5000);
  if (await page.evaluate(() => __QA.chooserOpen())) {
    if (!(await page.evaluate(i => __QA.chooserPick(i), idx))) return { ok: false, why: 'chooser-missing' };
    await until(page, i => __QA.selected === i && __QA.detailNorad() !== '', idx, 5000);
  }
  const rows = await page.evaluate(() => __QA.detailNorad());
  const norad = await page.evaluate(i => __QA.norad(i), idx);
  return rows.includes(norad) ? { ok: true } : { ok: false, why: 'card-mismatch' };
}
// (a) unfiltered: isolated rendered objects must respond to real clicks
// (dense clusters are covered by the dedicated chooser test above).
const rcPool = await page.evaluate(() => {
  const el = __QA.eligible(); const out = [];
  for (let k = 0; k < 150; k++) out.push(el[Math.floor(Math.random() * el.length)]);
  return out;
});
let rcPass = 0, rcTried = 0; const rcFails = [];
for (const idx of rcPool) {
  if (rcTried >= 8) break;
  const s = await page.evaluate(i => __QA.aimAt(i, 1.02), idx);
  if (!s || s.crowd > 0) continue;
  rcTried++;
  const r = await realClick(idx);
  if (r.ok) rcPass++; else rcFails.push(`${await page.evaluate(i => __QA.norad(i), idx)}(${r.why})`);
}
check(rcTried >= 4 && rcPass === rcTried, `real mouse clicks select isolated objects (${rcPass}/${rcTried})`, rcFails.join(', '));
// (b) with the Debris type filter active, dimmed payloads/rocket bodies must STILL be clickable
await page.selectOption('#fType', 'DEB');
await until(page, () => /[?&]type=DEB/.test(location.search));
const dimPool = await page.evaluate(() => {
  const out = [];
  for (const i of __QA.aliveAll()) if (__QA.filteredOut(i)) out.push(i);
  const step = Math.max(1, Math.floor(out.length / 150));
  return out.filter((_, k) => k % step === 0).slice(0, 150);
});
let dimPass = 0, dimTried = 0; const dimFails = [];
for (const idx of dimPool) {
  if (dimTried >= 6) break;
  const s = await page.evaluate(i => __QA.aimAt(i, 1.02), idx);
  if (!s || s.crowd > 0) continue;
  dimTried++;
  const r = await realClick(idx);
  if (r.ok) dimPass++; else dimFails.push(`${await page.evaluate(i => __QA.norad(i), idx)}(${r.why})`);
}
check(dimTried >= 3 && dimPass === dimTried, `dimmed filtered-out objects stay clickable while a filter is active (${dimPass}/${dimTried})`, dimFails.join(', '));
// (c) count consistency: the number beside every filter option / legend swatch
// must equal the propagated population it selects.
await page.selectOption('#fType', '');
await until(page, () => !/[?&]type=/.test(location.search));
const cc = await page.evaluate(() => {
  const d = __QA.datasetCounts();
  const top = Object.entries(d.byOwner).sort((a, b) => b[1] - a[1]).slice(0, 5);
  return { N: d.N, byType: d.byType, top, opts: top.map(([c]) => __QA.stateOption(c)), legend: __QA.legendRows() };
});
for (let k = 0; k < cc.top.length; k++) {
  const [code, n] = cc.top[k];
  const num = ((cc.opts[k] || '').match(/([\d,]+)\s*$/) || [])[1];
  check(num === n.toLocaleString('en-GB'), `state filter option ${code} shows its propagated count`, `option says ${num}, dataset has ${n.toLocaleString('en-GB')}`);
}
const payRow = cc.legend.find(r => r.startsWith('Payload')) || '';
const payNum = (payRow.match(/([\d,]+)/) || [])[1];
check(payNum === cc.byType['PAY'].toLocaleString('en-GB'), 'legend Payload count equals propagated payloads', `legend says ${payNum}, dataset has ${cc.byType['PAY'].toLocaleString('en-GB')}`);
// Selecting the top owner: the "objects shown" line must match its option's
// count (small tolerance: objects that decayed between the snapshot epoch and
// the run's wall-clock time render as absent).
await page.selectOption('#fState', cc.top[0][0]);
await until(page, code => new RegExp(`[?&]state=${code}(&|$)`).test(location.search), cc.top[0][0]);
const shownVis = await page.evaluate(() => __QA.vis());
check(Math.abs(shownVis - cc.top[0][1]) / cc.top[0][1] < 0.04, `selecting ${cc.top[0][0]} shows its labelled count (±4% decay tolerance)`, `shown ${shownVis}, labelled ${cc.top[0][1]}`);
await page.selectOption('#fState', '');
await until(page, () => !/[?&]state=/.test(location.search));

// ---------- 4c. ground truth: click where the dot is DRAWN ----------
// Every check above aims with the app's own projection maths, so a bug in
// that maths (e.g. measuring from the window instead of the canvas, which sits
// below the top bar) passes them all while real users miss every dot. This
// section is independent of the app's projection: it recolours ONE dot,
// screenshot-diffs to find the pixel where it is really drawn, and then
// real-clicks/taps exactly there — resolving any chooser with a real click too.
console.log('[4c] Ground truth: real clicks on drawn dots');
async function groundTruth(pg, { touch = false, n = 10, cam = null, label = '' } = {}) {
  const vp = pg.viewportSize();
  await pg.evaluate(() => { __QA.pause(); const c = document.querySelector('#dClose'); if (c) c.click(); });
  await pg.evaluate(c => __QA.setCam(...c), cam || [6, 10, 36]); // default view unless given
  await pg.addStyleTag({ content: 'body.qa-gt *:not(html):not(body):not(#app):not(main):not(#scene){visibility:hidden!important;transition:none!important;animation:none!important}' });
  await frames(pg, 3);
  const lay = await pg.evaluate(() => { const c = document.querySelector('#scene').getBoundingClientRect(), h = document.querySelector('#scene').parentElement.getBoundingClientRect();
    return { dTop: Math.abs(c.top - h.top), dH: Math.abs(c.height - h.height), dW: Math.abs(c.width - h.width) }; });
  check(lay.dTop < 1 && lay.dH < 1 && lay.dW < 1, `${label}canvas exactly fills its host (not clipped under the top bar)`, JSON.stringify(lay));
  const shot = async () => (await pg.screenshot()).toString('base64');
  const drawnAt = (a, b) => pg.evaluate(async ([a, b]) => {
    const load = async s => { const bm = await createImageBitmap(await (await fetch('data:image/png;base64,' + s)).blob());
      const c = new OffscreenCanvas(bm.width, bm.height), x = c.getContext('2d'); x.drawImage(bm, 0, 0); return x.getImageData(0, 0, bm.width, bm.height); };
    const A = await load(a), B = await load(b); let sx = 0, sy = 0, n = 0;
    for (let i = 0; i < A.data.length; i += 4) {
      // count only pixels that turned towards the flash colour (magenta:
      // +R, -G, +B) so an unrelated change on the canvas (e.g. a late orbit
      // trail from an earlier selection) cannot pull the measurement
      const dr = B.data[i] - A.data[i], dg = B.data[i+1] - A.data[i+1], db = B.data[i+2] - A.data[i+2];
      if (dr - dg > 30 && db - dg > 30) { const p = i / 4; sx += p % A.width; sy += Math.floor(p / A.width); n++; }
    }
    return n ? { x: sx / n, y: sy / n, n } : null;
  }, [a, b]);
  // draw from dots that are on screen, unoccluded and have no neighbour within
  // 8px, so a zoomed-out view still yields enough measurable dots
  const pool = await pg.evaluate(() => { __QA.settle(); const e = __QA.isolatedOnScreen(8);
    for (let i = e.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [e[i], e[j]] = [e[j], e[i]]; }
    return e.slice(0, 600); });
  let tried = 0, ok = 0, worstOff = 0, shots = 0, zoomed = 0; const fails = [];
  for (const idx of pool) {
    if (tried >= n || shots >= n * 3) break;
    await pg.evaluate(() => __QA.settle());
    const s = await pg.evaluate(i => __QA.screenOf(i), idx);
    if (s.z > 1 || s.x < 16 || s.x > vp.width - 16 || s.y < 16 || s.y > vp.height - 16) continue;
    if (!(await onScene(pg, s.x, s.y))) continue; // under a panel or within 3 px of its edge
    if (await pg.evaluate(i => __QA.occluded(i), idx)) continue; // behind the Earth
    shots++;
    await pg.evaluate(() => document.body.classList.add('qa-gt')); await frames(pg, 3);
    const a = await shot();
    await pg.evaluate(i => __QA.flash(i, true), idx); await frames(pg, 3);
    const b = await shot();
    await pg.evaluate(i => __QA.flash(i, false), idx);
    await pg.evaluate(() => document.body.classList.remove('qa-gt')); await frames(pg, 2);
    const g = await drawnAt(a, b);
    if (!g) continue; // dot hidden behind the Earth or another object
    // The click goes to the drawn pixel g, which can lie up to 3 px from the projected point s, so g
    // must pass the same test. On 28 October 2026 s lay 0.3 px right of the Controls panel's edge and
    // g 0.5 px inside it: the panel took the click, the check failed and the day's refresh was blocked.
    if (!(await onScene(pg, g.x, g.y))) continue;
    tried++;
    worstOff = Math.max(worstOff, Math.hypot(g.x - s.x, g.y - s.y));
    const tap = (x, y) => touch ? pg.touchscreen.tap(x, y) : pg.mouse.click(x, y);
    await tap(g.x, g.y); await until(pg, i => __QA.selected === i || __QA.chooserOpen() || __QA.flying, idx, 5000);
    // Several dots in reach: the view zooms in on them (zoomToSeparate). Wait for the move to
    // end, then click the dot again where it is now drawn, as a user would.
    let hops = 0;
    while (hops < 4 && await pg.evaluate(() => __QA.flying)) {
      hops++;
      await until(pg, () => !__QA.flying, null, 5000); await pg.evaluate(() => __QA.settle()); await frames(pg, 2);
      const s2 = await pg.evaluate(i => __QA.screenOf(i), idx);
      if (s2.z > 1 || await pg.evaluate(i => __QA.occluded(i), idx) || !(await onScene(pg, s2.x, s2.y))) break;
      await tap(s2.x, s2.y); await until(pg, i => __QA.selected === i || __QA.chooserOpen() || __QA.flying, idx, 5000);
    }
    if (hops) zoomed++;
    let sel = await pg.evaluate(() => __QA.selected);
    if (sel !== idx && await pg.evaluate(() => __QA.chooserOpen())) {
      const row = pg.locator(`#pickChooser .sr[data-i="${idx}"]`);
      if (await row.count()) {
        await row.scrollIntoViewIfNeeded(); const bb = await row.boundingBox();
        await tap(bb.x + bb.width / 2, bb.y + bb.height / 2); await until(pg, i => __QA.selected === i, idx, 5000);
        sel = await pg.evaluate(() => __QA.selected);
      }
    }
    const card = sel === idx && (await pg.evaluate(() => __QA.detailNorad())).includes(await pg.evaluate(i => __QA.norad(i), idx));
    if (card) ok++; else { const d = await pg.evaluate(([i,x,y]) => ({ el: document.elementFromPoint(x,y)?.id || document.elementFromPoint(x,y)?.className, now: __QA.screenOf(i), occ: __QA.occluded(i), up: __QA.lastUp, closed: __QA.lastClose, t: Math.round(performance.now()), sel: __QA.selected, det: document.querySelector('#detail')?.className }), [idx, g.x, g.y]);
      fails.push(`${await pg.evaluate(i => __QA.norad(i), idx)}→${sel} g=${g.x.toFixed(1)},${g.y.toFixed(1)} s=${s.x.toFixed(1)},${s.y.toFixed(1)} ${JSON.stringify(d)}`); }
    await pg.keyboard.press('Escape').catch(() => {});
    await pg.evaluate(() => { const c = document.querySelector('#dClose'); if (c) c.click(); });
    await until(pg, () => !document.querySelector('#detail').classList.contains('show'), null, 5000);
    if (hops) await pg.evaluate(c => { __QA.setCam(...c); __QA.settle(); }, cam || [6, 10, 36]); // back to this test's view
  }
  check(tried >= Math.ceil(n / 2) && worstOff <= 3, `${label}app projection matches the drawn pixel (worst ${worstOff.toFixed(1)}px over ${tried} dots)`);
  check(tried >= Math.ceil(n / 2) && ok === tried, `${label}real ${touch ? 'taps' : 'clicks'} on drawn dots open that object's card (${ok}/${tried}; ${zoomed} after zooming in)`, fails.join(', '));
}
await groundTruth(page, { n: QUICK ? 8 : 16, label: 'desktop default view: ' });
await groundTruth(page, { n: QUICK ? 6 : 12, cam: [40, 60, 160], label: 'desktop zoomed out: ' });
// Regression check for the edge rule (28 October 2026): the points where that dot was projected
// (0.3 px outside the Controls panel) and drawn (0.5 px inside it) are both refused; a point clear of
// the panel is accepted.
{
  const r = await page.evaluate(() => document.querySelector('#rail').getBoundingClientRect().toJSON());
  const y = Math.round(r.top + r.height / 2);
  const res = { projected: await onScene(page, r.right + 0.3, y), drawn: await onScene(page, r.right - 0.5, y),
    clear: await onScene(page, r.right + 12, y) };
  check(!res.projected && !res.drawn && res.clear, 'drawn-dot clicks: points within 3 px of the Controls panel\'s edge are not used, a point clear of it is', JSON.stringify({ edge: r.right, y, ...res }));
}
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const phone = await ctx.newPage();
  phone.on('pageerror', e => pageErrors.push(String(e)));
  await phone.goto(`http://127.0.0.1:${PORT}/`, { timeout: 120000, waitUntil: 'domcontentloaded' });
  await phone.waitForFunction(() => { const l = document.querySelector('#loader'); return l && getComputedStyle(l).display === 'none'; }, null, { timeout: 180000 });
  await phone.waitForFunction(() => window.__QA && __QA.eligible().length > 0, null, { timeout: 60000 });
  await groundTruth(phone, { touch: true, n: QUICK ? 6 : 12, label: 'phone (touch): ' });
  // A tap on the globe just outside a button must stay on the globe: mobile
  // touch adjustment otherwise retargets it to the button (a dot next to
  // 'Controls & Filters' opened the rail instead of the dot).
  const near = await phone.evaluate(() => { const r = document.querySelector('#railToggle').getBoundingClientRect();
    return [[r.left + r.width / 2, r.top - 7], [r.right + 7, r.top + r.height / 2]]; });
  const got = [];
  for (const [x, y] of near) {
    const under = await phone.evaluate(([x, y]) => document.elementFromPoint(x, y)?.id, [x, y]);
    if (under !== 'scene') continue;
    await phone.evaluate(() => { window.__tapT = null; document.addEventListener('pointerdown', e => { window.__tapT = e.target.id; }, { once: true, capture: true }); });
    await phone.touchscreen.tap(x, y); await until(phone, () => window.__tapT !== null, null, 5000);
    got.push(await phone.evaluate(() => __tapT));
    await phone.evaluate(() => { const r = document.querySelector('#rail'); if (r.classList.contains('open')) document.querySelector('#railToggle').click(); document.querySelector('#dClose')?.click(); }).catch(() => {});
  }
  check(got.length > 0 && got.every(t => t === 'scene'), 'phone (touch): a tap on the globe beside a button is not retargeted to the button', got.join(', '));

  // Phone regression: the object card and the About panel must open with their
  // close control on screen, at least 44x44 px, still on screen after scrolling
  // the content, and closing on a tap (a long card once pushed its x off-screen).
  async function phoneCloseChecks(pg, label) {
    const vp = pg.viewportSize();
    const inView = b => !!b && b.x >= -0.5 && b.y >= -0.5 && b.x + b.width <= vp.width + 0.5 && b.y + b.height <= vp.height + 0.5;
    const big = b => !!b && b.width >= 44 && b.height >= 44;
    // The header badge has no room on a phone; the compact badge shows the snapshot date and fetch time
    // beside Controls & Filters, inside the screen and clear of that button.
    const sb = await pg.evaluate(() => { const b = document.querySelector('#snapBadge'), t = document.querySelector('#railToggle');
      const r = b.getBoundingClientRect(), q = t.getBoundingClientRect();
      return { shown: getComputedStyle(b).display !== 'none', text: b.querySelector('.val').innerText.trim(),
        box: [r.left, r.top, r.width, r.height].map(Math.round), clear: r.left >= q.right + 4 || r.top >= q.bottom, inView: r.left >= 0 && r.right <= innerWidth }; });
    check(sb.shown && sb.text === `${loadedSnapshotISO} ${fetchedHM}` && sb.clear && sb.inView, `${label}snapshot date and fetch time shown beside Controls & Filters`, JSON.stringify(sb));
    const idx = await pg.evaluate(() => __QA.eligible()[0]);
    await pg.evaluate(i => __QA.select(i), idx);
    await until(pg, () => document.querySelector('#detail').classList.contains('show'), null, 5000); await frames(pg, 2);
    const shown = await pg.evaluate(() => document.querySelector('#detail').classList.contains('show'));
    const det = await pg.locator('#detail').boundingBox(); const cls = await pg.locator('#dClose').boundingBox();
    check(shown && inView(det), `${label}object card opens and fits the viewport`, JSON.stringify(det));
    check(await pg.$eval('#snapBadge', el => getComputedStyle(el).display === 'none'), `${label}compact snapshot badge steps aside while the object card is open`);
    check(inView(cls) && big(cls), `${label}object card close control is on screen and at least 44x44`, JSON.stringify(cls));
    await pg.evaluate(() => { document.querySelector('#detail').scrollTop = 1e6; }); await atBottom(pg, '#detail');
    const cls2 = await pg.locator('#dClose').boundingBox();
    check(inView(cls2), `${label}object card close control stays on screen after scrolling the card`, JSON.stringify(cls2));
    if (cls2) await pg.touchscreen.tap(cls2.x + cls2.width / 2, cls2.y + cls2.height / 2);
    await until(pg, () => !document.querySelector('#detail').classList.contains('show'), null, 5000);
    check(!(await pg.evaluate(() => document.querySelector('#detail').classList.contains('show'))), `${label}tapping the close control closes the object card`);
    // The About panel slides in (a 0.3 s CSS transition). On a runner that draws the globe in software the
    // slide can start late, so wait until the panel is open and its animation has finished, not a fixed time
    // (a fixed 800 ms wait measured the closed panel and blocked the refresh of 12 October 2026).
    await pg.evaluate(() => document.querySelector('#topAbout').click());
    await pg.waitForFunction(() => { const d = document.querySelector('#drawer');
      return d.classList.contains('open') && d.getAnimations().length === 0; }, null, { timeout: 15000 }).catch(() => {});
    const open = await pg.evaluate(() => document.querySelector('#drawer').classList.contains('open'));
    const dc = await pg.locator('#drawerClose').boundingBox();
    check(open && inView(dc) && big(dc), `${label}About opens with its close control on screen and at least 44x44`, JSON.stringify(dc));
    await pg.evaluate(() => { const b = document.querySelector('#drawer .drawer-body'); if (b) b.scrollTop = 1e6; }); await atBottom(pg, '#drawer .drawer-body');
    const dc2 = await pg.locator('#drawerClose').boundingBox();
    check(inView(dc2), `${label}About close control stays on screen after scrolling the panel`, JSON.stringify(dc2));
    if (dc2) await pg.touchscreen.tap(dc2.x + dc2.width / 2, dc2.y + dc2.height / 2);
    await until(pg, () => !document.querySelector('#drawer').classList.contains('open'), null, 5000);
    check(!(await pg.evaluate(() => document.querySelector('#drawer').classList.contains('open'))), `${label}tapping the close control closes About`);
  }
  await phoneCloseChecks(phone, 'phone 390x844: ');
  await phone.setViewportSize({ width: 360, height: 800 });
  await until(phone, () => { const c = document.querySelector('#scene'); return innerWidth === 360 && !!c && Math.abs(c.getBoundingClientRect().width - c.parentElement.getBoundingClientRect().width) < 1; });
  await frames(phone, 2);
  await phoneCloseChecks(phone, 'phone 360x800: ');
  await ctx.close();
}

// ---------- 4d. research tools: view links, CSV export ----------
console.log('[4d] View links, CSV export');
{
  await loadApp(`http://127.0.0.1:${PORT}/?color=state&state=PRC&type=PAY`);
  const v = await page.evaluate(() => ({ st: document.querySelector('#fState').value, ty: document.querySelector('#fType').value,
    color: document.querySelector('#colorModes .chip.active')?.dataset.mode, search: location.search, vis: __QA.vis() }));
  check(v.st === 'PRC' && v.ty === 'PAY' && v.color === 'state', 'view link restores colour mode and filters', JSON.stringify(v));
  check(/state=PRC/.test(v.search) && /type=PAY/.test(v.search) && /color=state/.test(v.search), 'address bar keeps the view parameters', v.search);
  await page.selectOption('#fReg', '0');
  await until(page, () => /[?&]reg=0(&|$)/.test(location.search));
  const s2 = await page.evaluate(() => location.search);
  check(/reg=0/.test(s2), 'changing a filter updates the address bar', s2);
  const vis = await page.evaluate(() => __QA.vis());
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.click('#vCsv')]);
  const csv = readFileSync(await dl.path(), 'utf8').trim().split(/\r\n/);
  check(csv[0].startsWith('norad_cat_id,name,intl_designator,object_type,attributed_state_code,attributed_state,'), 'CSV header is present', csv[0]);
  const lagJ = JSON.parse(readFileSync(join(SITE, 'data', 'lag.json'), 'utf8'));
  check('watching_no_un_match' in lagJ && !('watching_unregistered' in lagJ), 'lag.json uses the watching_no_un_match key', Object.keys(lagJ).join(','));
  check(csv.length - 1 === vis, `CSV row count equals the objects shown (${csv.length - 1} vs ${vis})`);
  const bad = csv.slice(1).filter(r => !/,PAY,PRC,/.test(r) || !/,no UN record,/.test(r)).length;
  check(bad === 0, 'every CSV row matches the active filters (PAY, PRC, no UN record)', `${bad} mismatching rows`);
  check(dl.suggestedFilename() === `stars-observatory_${loadedSnapshotISO}_state-PRC_type-PAY_reg-0.csv`, 'CSV filename carries snapshot date and filters', dl.suggestedFilename());
  // exact TLE round trip: first CSV row's lines equal the canonical sats.json record
  const first = csv[1].split(',');
  const rec = sats.sats.find(r => String(r[0]) === first[0]);
  check(rec && csv[1].includes(rec[2]) && csv[1].includes(rec[3]), 'CSV TLE lines are the canonical sats.json element sets');

  // scope freeze (v1.8.0): the national-legislation layer and State dossier are withdrawn
  // (checked on disk, not by fetching it: a 404 would itself be a console error)
  const gone = { panel: await page.evaluate(() => !!document.querySelector('#panel-dossier')),
    file: existsSync(join(SITE, 'data', 'national_law.json')),
    referenced: /national_law|dossier/i.test(readFileSync(join(SITE, 'js', 'app.js'), 'utf8') + readFileSync(join(SITE, 'index.html'), 'utf8')) };
  check(!gone.panel && !gone.file && !gone.referenced, 'State dossier and national_law.json are absent from the release', JSON.stringify(gone));
}

// ---------- 4e. search counts and the search filter ----------
// Expected counts come from sats.json on disk: a search matches object names and, from constellation
// labels, the constellation and its operator ("Starlink (SpaceX, US)": "Starlink", "SpaceX"), not the
// country. Queries of four or more letters cannot match an international designator.
console.log('[4e] Search counts and the search filter');
{
  const constText = sats.constellations.map(l => {
    const m = /^(.*?)\s*\((.*)\)\s*$/.exec(l || '');
    return (m ? [m[1], ...m[2].split(',').slice(0, -1)] : [l || '']).join(' ').trim().toLowerCase();
  });
  const matches = (q, name, ci) => name.toLowerCase().includes(q.toLowerCase()) || (constText[ci] || '').includes(q.toLowerCase());
  const expected = q => sats.sats.filter(r => matches(q, r[1], r[6])).length;
  // A name query: the commonest leading word of four or more letters shared by 20-500 objects (e.g. ICEYE).
  const lead = new Map();
  for (const r of sats.sats) { const w = String(r[1]).split(/[\s\-_/.()]+/)[0]; if (/^[A-Za-z]{4,}$/.test(w)) lead.set(w, (lead.get(w) || 0) + 1); }
  const nameQ = [...lead].filter(([, n]) => n >= 20 && n <= 500).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
  // A company query: the operator named in a constellation label, e.g. "SpaceX" in "Starlink (SpaceX, US)".
  const opLabel = sats.constellations.find(l => /\(([^,()]+),[^()]*\)$/.test(l || ''));
  const coQ = opLabel ? /\(([^,()]+),/.exec(opLabel)[1].trim() : null;
  await loadApp(`http://127.0.0.1:${PORT}/`);
  const allShown = await page.evaluate(() => __QA.vis());
  const searchFor = async q => {
    await page.fill('#satSearch', q);
    await until(page, q => (document.querySelector('#searchResults .sr-count')?.textContent || '').includes(q), q);
    return page.evaluate(() => ({ n: parseInt((document.querySelector('#searchResults .sr-count b')?.textContent || '').replace(/[^0-9]/g, ''), 10),
      rows: document.querySelectorAll('#searchResults .sr').length,
      text: document.querySelector('#searchResults .sr-sum')?.innerText || '' }));
  };
  const nameR = await searchFor(nameQ), nameN = expected(nameQ);
  const coR = coQ ? await searchFor(coQ) : null, coN = coQ ? expected(coQ) : null;
  check(nameR.n === nameN && nameR.rows === Math.min(nameN, 50) && (!coQ || (coR.n === coN && coR.text.includes(opLabel))),
    `search shows how many objects match a name (${nameR.n} for "${nameQ}") and a company named in a constellation label (${coR ? coR.n : 'n/a'} for "${coQ}")`,
    JSON.stringify({ nameQ, expected: nameN, shown: nameR.n, rows: nameR.rows, coQ, coExpected: coN, coShown: coR && coR.n }));
  await searchFor(nameQ);
  await page.click('#searchResults .sr-all');
  await until(page, () => /[?&]q=/.test(location.search));
  const applied = await page.evaluate(() => ({ vis: __QA.vis(), search: location.search, chip: !document.querySelector('#qFilter').hidden }));
  check(applied.vis === nameN && new URLSearchParams(applied.search).get('q') === nameQ && applied.chip,
    `"Show all" puts exactly the matches on the globe and in the address bar (${applied.vis} shown, ${applied.search})`, JSON.stringify(applied));
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.click('#vCsv')]);
  const rows = readFileSync(await dl.path(), 'utf8').trim().split(/\r\n/).slice(1);
  const nameIdx = 1, constIdx = 6, byLabel = new Map(sats.constellations.map((l, k) => [l, k]));
  const strays = rows.filter(r => { const c = r.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map(x => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
    return !matches(nameQ, c[nameIdx], byLabel.get(c[constIdx]) ?? 0); }).length;
  check(rows.length === nameN && strays === 0 && dl.suggestedFilename() === `stars-observatory_${loadedSnapshotISO}_q-${nameQ}.csv`,
    `CSV of a search lists exactly the matches (${rows.length} rows, ${dl.suggestedFilename()})`, `${strays} rows that do not match`);
  await loadApp(`http://127.0.0.1:${PORT}/?q=${encodeURIComponent(nameQ)}`);
  const linked = await page.evaluate(() => ({ vis: __QA.vis(), chip: document.querySelector('#qFilterText').textContent }));
  await page.click('#qFilterClear');
  await until(page, () => !/[?&]q=/.test(location.search));
  const cleared = await page.evaluate(() => ({ vis: __QA.vis(), search: location.search, chip: document.querySelector('#qFilter').hidden }));
  check(linked.vis === nameN && linked.chip.includes(nameQ) && cleared.vis === allShown && cleared.chip && !/[?&]q=/.test(cleared.search),
    'a link with a search restores it, and clearing the search shows every object again', JSON.stringify({ linked, cleared, allShown }));
}

// ---------- 5. permalinks ----------
console.log('[5] Permalinks');
const alive = await page.evaluate(() => __QA.eligible().map(i => __QA.norad(i)));
for (let k = 0; k < 3; k++) {
  const norad = alive[Math.floor(Math.random() * alive.length)];
  console.log(`  ?sat=${norad}: app loaded in ${await loadApp(`http://127.0.0.1:${PORT}/?sat=${norad}`)} s`);
  await page.waitForFunction(() => document.querySelector('#detail')?.classList.contains('show'), null, { timeout: 30000 }).catch(() => {});
  const shown = await page.$eval('#detail', el => el.classList.contains('show')).catch(() => false);
  const hasNorad = shown && (await page.textContent('#dRows')).includes(norad);
  check(shown && hasNorad, `?sat=${norad} permalink selects the object and shows its card`);
}

// ---------- 6. console hygiene ----------
console.log('[6] Console hygiene');
const realErrors = pageErrors.filter(e => !/favicon|swiftshader|GPU stall|WebGL.*fallback|Automatic fallback/i.test(e));
check(realErrors.length === 0, 'no page errors or console errors', realErrors.slice(0, 5).join(' | '));
check(foreignHosts.size === 0, 'the page makes no third-party requests (fonts and libraries are self-hosted)', [...foreignHosts].join(', '));

await browser.close();
server.close();

console.log(`\n${passes} checks passed, ${failures.length} failed.`);
if (failures.length) {
  console.error('\nQA GATE FAILED:\n' + failures.map(f => ' - ' + f).join('\n'));
  process.exit(1);
}
console.log('QA gate passed — deploy may proceed.');
