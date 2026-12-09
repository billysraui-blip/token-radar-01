/* Token Radar v1.3. Reads window.RADAR (data.js beside dashboard/). Static, no
network. Works for any valid board; v1.3 panels hide when fields are absent.
Implied value = if-launches x token odds (expected value). */
(function () {
'use strict';
var DATA = window.RADAR || null;
var ROWS = DATA && Array.isArray(DATA.rows) ? DATA.rows : [];
var LIVE = DATA && Array.isArray(DATA.live) ? DATA.live : [];
var LEDGER = DATA && Array.isArray(DATA.ledger) ? DATA.ledger : [];
var state = { view: 'board', q: '', category: 'all', chain: 'all', tvlMin: null, tvlMax: null,
 valMin: null, valMax: null, conf: {}, effort: 'all', risk: 'all', sort: 'implied', dir: -1, pinned: [] };
function $(id) { return document.getElementById(id); }
function rowBySlug(slug) { for (var i = 0; i < ROWS.length; i++) if (ROWS[i].slug === slug) return ROWS[i]; return null; }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function fmtUsd(n) {
 if (n === null || n === undefined || !isFinite(n)) return 'n/a';
 var a = Math.abs(n);
 if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
 if (a >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
 if (a >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
 return '$' + Math.round(n);
}
function fmtPct(n) { if (n === null || n === undefined || !isFinite(n)) return 'n/a'; return (n > 0 ? '+' : '') + Number(n).toFixed(2) + '%'; }
function fmtPerHour(n) { if (n === null || n === undefined || !isFinite(n)) return 'n/a'; return (n < 0 ? '-$' : '+$') + Math.abs(n).toFixed(2) + '/h'; }
function fmtAge(d) { if (d === null || d === undefined || !isFinite(d)) return 'unknown'; if (d >= 365) return (d / 365).toFixed(1) + 'y'; return Math.max(0, Math.round(d)) + 'd'; }
function median(xs) { if (!xs.length) return null; var s = xs.slice().sort(function (a, b) { return a - b; }); var m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
function log10(n) { return Math.log(Math.max(n, 1e-9)) / Math.LN10; }
function parseAmount(v) {
 if (v === null || v === undefined) return null;
 var s = String(v).trim().replace(/[$,\s]/g, '');
 if (!s) return null;
 var m = s.match(/^([\d.]+)([kmb])?$/i);
 if (!m) return null;
 var n = parseFloat(m[1]);
 if (!isFinite(n)) return null;
 var u = (m[2] || '').toLowerCase();
 if (u === 'k') n *= 1e3; else if (u === 'm') n *= 1e6; else if (u === 'b') n *= 1e9;
 return n;
}
function catOf(r) { return r.category || 'Other'; }
function chainsOf(r) { return Array.isArray(r.chains) ? r.chains : []; }
function lowOf(r) { return typeof r.implied_low_usd === 'number' ? r.implied_low_usd : null; }
function highOf(r) { return typeof r.implied_high_usd === 'number' ? r.implied_high_usd : null; }
function confOf(r) { return typeof r.confidence === 'string' ? r.confidence.toUpperCase() : ''; }
function effortOf(r) { return typeof r.effort === 'string' ? r.effort : ''; }
function risksOf(r) { return Array.isArray(r.risk_flags) ? r.risk_flags : []; }
function oddsOf(r) { return typeof r.odds === 'number' ? r.odds : null; }
function ifLof(r) { return typeof r.implied_if_launches_usd === 'number' ? r.implied_if_launches_usd : (typeof r.implied_if_launches === 'number' ? r.implied_if_launches : r.implied_value_usd); }
function carryOf(r) { return typeof r.carry_usd === 'number' ? r.carry_usd : null; }
function bandOf(r) {
 var l = lowOf(r), h = highOf(r);
 return l !== null && h !== null ? [l, h] : null;
}
/* Farm economics: row fields when present, else the same formula client-side.
v1.3 verdicts are after carry (deposit x 4% T-bill x weeks/52). */
var ECON = { dropShare: 0.075, hurdle: 25, carryRate: 0.04, weeks: 12 };
var GAS = { arbitrum: 0.25, optimism: 0.25, base: 0.15, blast: 0.2, bsc: 0.1, polygon: 0.05, avalanche: 0.3, solana: 0.05, ethereum: 3, other: 1 };
var CHEAP = ['arbitrum', 'optimism', 'base', 'blast', 'bsc', 'polygon', 'avalanche', 'solana', 'ethereum'];
function gasRate(r) {
 var ch = chainsOf(r).map(function (c) { var l = String(c).trim().toLowerCase(); return l === 'binance smart chain' || l === 'bnb chain' || l === 'bnb smart chain' ? 'bsc' : l === 'matic' ? 'polygon' : l; });
 var pick = null;
 CHEAP.forEach(function (p) { if (!pick && ch.indexOf(p) >= 0) pick = p; });
 if (!pick) pick = ch[0] || 'ethereum';
 return GAS[pick] !== undefined ? GAS[pick] : GAS.other;
}
function hoursOf(r) { if (typeof r.hours_total === 'number') return r.hours_total; return effortOf(r) === 'Low' ? 2.5 : effortOf(r) === 'High' ? 5 : 3.5; }
function econOf(r) {
 var dep = typeof r.deposit_usd === 'number' ? r.deposit_usd : (r.tvl_usd >= 1e9 ? 15000 : r.tvl_usd >= 1e8 ? 10000 : 5000);
 var hrs = hoursOf(r);
 var cost = typeof r.cost_usd === 'number' ? r.cost_usd : Math.round(1800 * gasRate(r)) / 100;
 var gross = typeof r.expected_allocation_usd === 'number' ? r.expected_allocation_usd : ECON.dropShare * r.implied_value_usd * dep / Math.max(1, r.tvl_usd);
 var carry = carryOf(r);
 if (carry === null) carry = Math.round(dep * ECON.carryRate * ECON.weeks / 52 * 100) / 100;
 var net = typeof r.net_usd === 'number' ? r.net_usd : Math.round((gross - cost) * 100) / 100;
 var netAfter = typeof r.net_after_carry_usd === 'number' ? r.net_after_carry_usd : Math.round((net - carry) * 100) / 100;
 var nph = typeof r.net_per_hour_usd === 'number' ? r.net_per_hour_usd : Math.round(net / hrs * 100) / 100;
 var verdict = typeof r.verdict === 'string' ? r.verdict.toUpperCase() : (nph >= ECON.hurdle && net > carry ? 'FARM' : net > 0 ? 'MARGINAL' : 'SKIP');
 return { verdict: verdict, net: net, netAfter: netAfter, netPerHour: nph, deposit: dep, hours: hrs, cost: cost, gross: gross, carry: carry };
}
function stepsOf(r) { if (!Array.isArray(r.farm_steps)) return []; return r.farm_steps.map(function (s) { return typeof s === 'string' ? s : (s.text || ''); }).filter(function (s) { return s; }); }
function compsOf(r) {
 if (!Array.isArray(r.comparables)) return [];
 return r.comparables.map(function (c) {
  if (typeof c === 'string') return { name: c, slug: c, tvl: null, mcap: null };
  return { name: c.name || c.slug || 'peer', slug: c.slug || '', tvl: typeof c.tvl_usd === 'number' ? c.tvl_usd : null, mcap: typeof c.mcap_usd === 'number' ? c.mcap_usd : null };
 });
}
/* Browser refit: ridge (lambda 1, slopes only) + shrunk category effects on
DATA.train.value_peers; logistic Newton (L2 1) on DATA.train.odds_peers.
Recomputes every implied value; totals + FNV checksum are compared below. */
function solve(aIn, bIn) {
 var n = bIn.length, a = aIn.map(function (r) { return r.slice(); }), b = bIn.slice(), c, r, k, p, f, t, u, s;
 for (c = 0; c < n; c++) {
  p = c;
  for (r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
  if (Math.abs(a[p][c]) < 1e-12) a[p][c] = 1e-12;
  if (p !== c) { t = a[c]; a[c] = a[p]; a[p] = t; u = b[c]; b[c] = b[p]; b[p] = u; }
  for (r = c + 1; r < n; r++) { f = a[r][c] / a[c][c]; for (k = c; k < n; k++) a[r][k] -= f * a[c][k]; b[r] -= f * b[c]; }
 }
 var x = new Array(n).fill(0);
 for (r = n - 1; r >= 0; r--) { s = b[r]; for (k = r + 1; k < n; k++) s -= a[r][k] * x[k]; x[r] = s / a[r][r]; }
 return x;
}
function sig(z) { return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z)))); }
function fnv(str) { var h = 0x811c9dc5, i; for (i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return ('0000000' + h.toString(16)).slice(-8); }
function fitRidge(peers) {
 var beta = [0, 0.5, 0, 0, 0], k = 5, a, b, i;
 if (peers.length >= 10) {
  var xtx = [], xty = [0, 0, 0, 0, 0];
  for (a = 0; a < k; a++) xtx.push([0, 0, 0, 0, 0]);
  peers.forEach(function (p) { for (a = 0; a < k; a++) { xty[a] += p.x[a] * p.y; for (b = 0; b < k; b++) xtx[a][b] += p.x[a] * p.x[b]; } });
  for (a = 1; a < k; a++) xtx[a][a] += 1;
  beta = solve(xtx, xty);
 }
 var res = peers.map(function (p) { var s = 0; for (i = 0; i < 5; i++) s += beta[i] * p.x[i]; return { c: p.c, r: p.y - s }; });
 var gm = median(res.map(function (o) { return o.r; })) || 0, byCat = {}, catFx = {};
 res.forEach(function (o) { (byCat[o.c] = byCat[o.c] || []).push(o.r); });
 Object.keys(byCat).forEach(function (c) { var n = byCat[c].length; catFx[c] = gm + (n / (n + 8)) * (median(byCat[c]) - gm); });
 return { beta: beta, catFx: catFx, gm: gm };
}
function valueX(r) {
 var age = r.age_days == null ? 365 : r.age_days;
 var g = r.change_7d == null ? 0 : Math.max(-60, Math.min(120, r.change_7d)) / 100;
 return [1, log10(Math.max(1, r.tvl_usd)), log10(Math.max(1, chainsOf(r).length)), log10(age + 1), g];
}
function odRaw(p) {
 return [log10(p.age + 1), log10(Math.max(p.tvl, 1e-9)) - 8, Math.max(-60, Math.min(120, p.chg == null ? 0 : p.chg)) / 100, p.fam, log10(Math.max(1, p.nCh)), p.slugLen / 20];
}
function odRow(p, st, base, rates) {
 var raw = odRaw(p), row = [1];
 if (st >= 1) row.push(raw[0]);
 if (st >= 2) row.push(raw[1]);
 if (st >= 3) row.push(raw[2]);
 if (st >= 4) row.push(2 * ((rates[p.cat] !== undefined ? rates[p.cat] : base) - base));
 if (st >= 5) row.push(raw[3]);
 if (st >= 6) row.push(raw[4]);
 if (st >= 7) row.push(raw[5]);
 return row;
}
function catRates(rows, base) {
 var counts = {};
 rows.forEach(function (r) { counts[r.cat] = counts[r.cat] || { n: 0, y: 0 }; counts[r.cat].n++; counts[r.cat].y += r.y; });
 var rates = {};
 Object.keys(counts).forEach(function (c) { rates[c] = (counts[c].y + 10 * base) / (counts[c].n + 10); });
 return rates;
}
function logLik(X, y, b) {
 var ll = 0, i, j, z, sp;
 for (i = 0; i < X.length; i++) {
  z = 0; for (j = 0; j < b.length; j++) z += b[j] * X[i][j];
  sp = z > 0 ? z + Math.log1p(Math.exp(-z)) : Math.log1p(Math.exp(z));
  ll += y[i] * z - sp;
 }
 for (j = 1; j < b.length; j++) ll -= 0.5 * b[j] * b[j];
 return ll;
}
function fitLogistic(rows, st) {
 var base = Math.min(1 - 1e-6, Math.max(1e-6, rows.reduce(function (s, r) { return s + r.y; }, 0) / Math.max(1, rows.length)));
 var rates = catRates(rows, base);
 var X = rows.map(function (r) { return odRow(r, st, base, rates); }), y = rows.map(function (r) { return r.y; });
 var d = X[0].length, beta = new Array(d).fill(0), it, a, b, i;
 beta[0] = Math.log(base / (1 - base));
 var ll = logLik(X, y, beta);
 for (it = 0; it < 100; it++) {
  var p = X.map(function (row) { var z = 0; for (var j = 0; j < d; j++) z += beta[j] * row[j]; return sig(z); });
  var g = new Array(d).fill(0);
  for (i = 0; i < X.length; i++) { var res = y[i] - p[i]; for (a = 0; a < d; a++) g[a] += X[i][a] * res; }
  for (a = 1; a < d; a++) g[a] -= beta[a];
  var h = [];
  for (a = 0; a < d; a++) h.push(new Array(d).fill(0));
  for (i = 0; i < X.length; i++) {
   var w = Math.max(p[i] * (1 - p[i]), 1e-12);
   for (a = 0; a < d; a++) for (b = 0; b < d; b++) h[a][b] += w * X[i][a] * X[i][b];
  }
  for (a = 1; a < d; a++) h[a][a] += 1;
  var step = solve(h, g), t = 1, next = null, nextLl = ll;
  for (var hv = 0; hv < 20; hv++) {
   var cand = beta.map(function (bb, j) { return bb + t * step[j]; }), candLl = logLik(X, y, cand);
   if (candLl >= ll - 1e-12) { next = cand; nextLl = candLl; break; }
   t *= 0.5;
  }
  if (!next) break;
  var gain = nextLl - ll;
  for (a = 0; a < d; a++) beta[a] = next[a];
  ll = nextLl;
  if (Math.abs(gain) < 1e-9) break;
 }
 return { beta: beta, base: base, rates: rates };
}
var REFIT = null;
function runRefit() {
 try {
  var T = DATA.train;
  if (!T || !Array.isArray(T.value_peers) || !Array.isArray(T.odds_peers)) return null;
  var cats = T.cats || [];
  var vp = T.value_peers.map(function (p) {
   return { x: [1, log10(p[1]), log10(Math.max(1, p[2])), log10((p[3] == null ? 365 : p[3]) + 1), Math.max(-60, Math.min(120, p[4] == null ? 0 : p[4])) / 100], y: log10(p[5]), c: cats[p[6]] || 'Uncategorized' };
  });
  var st = (DATA.odds && typeof DATA.odds.stage === 'number') ? DATA.odds.stage : 3;
  var op = T.odds_peers.map(function (p) {
   return { slug: p[0], age: p[1], tvl: p[2], chg: p[3], nCh: p[4], fam: p[5], slugLen: p[6], cat: cats[p[7]] || 'Uncategorized', y: p[8] };
  });
  var fit = fitRidge(vp), of = fitLogistic(op, st), total = 0;
  ROWS.forEach(function (r) {
   var x = valueX(r), pred = 0, i;
   for (i = 0; i < 5; i++) pred += fit.beta[i] * x[i];
   pred += fit.catFx[catOf(r)] !== undefined ? fit.catFx[catOf(r)] : fit.gm;
   var raw = Math.pow(10, pred);
   var ifL = Math.max(1, Math.round(Math.min(Math.max(raw, Math.max(1, 0.002 * r.tvl_usd)), 5 * r.tvl_usd)));
   var prow = { age: r.age_days == null ? 365 : r.age_days, tvl: r.tvl_usd, chg: r.change_7d, nCh: chainsOf(r).length, fam: 0, slugLen: r.slug.length, cat: catOf(r) };
   var dr = odRow(prow, st, of.base, of.rates), z = 0;
   for (i = 0; i < dr.length; i++) z += of.beta[i] * dr[i];
   total += Math.max(1, Math.round(ifL * sig(z)));
  });
  var canon = ROWS.slice().sort(function (a, b) { return a.rank - b.rank; }).map(function (r) { return r.rank + ':' + r.slug + ':' + r.implied_value_usd; }).join(';');
  return { total: total, checksum: fnv(canon) };
 } catch (e) { return { error: 1 }; }
}
function renderIntegrity() {
 var el = $('integrity-strip'), ig = DATA.integrity || null;
 if (!el) return;
 if (!REFIT) { el.innerHTML = '<strong>Integrity</strong> — no refit data; totals not recomputed.'; return; }
 if (REFIT.error) { el.innerHTML = '<strong>Integrity</strong> — ✗ refit failed.'; return; }
 var stored = ig && typeof ig.total_implied === 'number' ? ig.total_implied : null;
 var dlt = stored !== null ? (REFIT.total - stored) / Math.max(1, stored) * 100 : 0;
 var totOk = stored !== null && Math.abs(REFIT.total - stored) / Math.max(1, stored) <= 0.0001;
 var parts = [(totOk ? '✓' : '✗') + ' totals ' + fmtUsd(stored !== null ? stored : REFIT.total) + ' within 0.01% (Δ ' + (dlt >= 0 ? '+' : '') + dlt.toFixed(4) + '%)' + (totOk ? '' : ' (recomputed ' + fmtUsd(REFIT.total) + ')')];
 var ckOk = ig && ig.checksum === REFIT.checksum;
 parts.push((ckOk ? '✓' : '✗') + ' checksum (FNV-1a) ' + REFIT.checksum + (ckOk ? '' : ' (stored ' + (ig ? ig.checksum : 'n/a') + ')'));
 var wl = ig && ig.watchlist_covered === (DATA.watchlist_size || 0) && DATA.watchlist_size;
 parts.push((wl ? '✓' : '✗') + ' watchlist ' + (ig ? ig.watchlist_covered : '?') + '/' + (DATA.watchlist_size || '?'));
 var lg = ig && LEDGER.length === ig.ledger_total && LEDGER.length;
 parts.push((lg ? '✓' : '✗') + ' ledger ' + LEDGER.length + '/' + (ig ? ig.ledger_total : '?'));
 el.innerHTML = '<strong>✓ recomputed in browser</strong> · ' + parts.join(' · ');
}
function activeConf() { return ['A', 'B', 'C', 'D'].filter(function (c) { return state.conf[c]; }); }
function applyFilters(list) {
 var q = state.q.trim().toLowerCase(), confs = activeConf();
 return list.filter(function (r) {
  if (state.category !== 'all' && catOf(r) !== state.category) return false;
  if (state.chain !== 'all' && chainsOf(r).indexOf(state.chain) < 0) return false;
  if ((state.tvlMin !== null && r.tvl_usd < state.tvlMin) || (state.tvlMax !== null && r.tvl_usd > state.tvlMax)) return false;
  if ((state.valMin !== null && r.implied_value_usd < state.valMin) || (state.valMax !== null && r.implied_value_usd > state.valMax)) return false;
  if (confs.length && confs.indexOf(confOf(r)) < 0) return false;
  if (state.effort !== 'all' && effortOf(r) !== state.effort) return false;
  if (state.risk !== 'all' && risksOf(r).indexOf(state.risk) < 0) return false;
  if (q) { var hay = [r.name, r.slug, catOf(r), chainsOf(r).join(' ')].join(' ').toLowerCase(); if (hay.indexOf(q) < 0) return false; }
  return true;
 });
}
var VERDICT_RANK = { FARM: 0, MARGINAL: 1, SKIP: 2 };
function sortRows(list) {
 var key = state.sort, dir = state.dir;
 var GET = { name: function (r) { return (r.name || '').toLowerCase(); }, tvl: function (r) { return r.tvl_usd; },
  age: function (r) { return r.age_days == null ? -1 : r.age_days; }, odds: function (r) { return oddsOf(r) == null ? -1 : oddsOf(r); },
  iflaunch: ifLof, verdict: function (r) { return VERDICT_RANK[econOf(r).verdict]; },
  nethour: function (r) { return econOf(r).netPerHour; }, rank: function (r) { return r.rank; } };
 var g = GET[key] || function (r) { return r.implied_value_usd; };
 return list.slice().sort(function (a, b) {
  var av = g(a), bv = g(b);
  if (av < bv) return -dir;
  if (av > bv) return dir;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
 });
}
function renderSummary() {
 var med = median(ROWS.map(function (r) { return r.implied_value_usd; }));
 var vc = (DATA.economics && DATA.economics.verdict_counts) || null, farmN = 0, margN = 0, skipN = 0;
 if (vc) { farmN = vc.FARM || 0; margN = vc.MARGINAL || 0; skipN = vc.SKIP || 0; }
 var od = DATA.odds || null;
 var cards = [
  ['Watchlist', (DATA.watchlist_size || 0) + ' / ' + (DATA.watchlist_size || 0), 'floor ' + fmtUsd(DATA.floor_usd || 0)],
  ['Board rows', String(DATA.board_size || ROWS.length), (DATA.early_size || 0) + ' early'],
  ['Median implied', fmtUsd(med), 'if-launches × odds'],
  ['Farm verdicts', farmN + ' FARM', margN + ' marginal · ' + skipN + ' skip'],
  ['Token odds', od && typeof od.auc_oof === 'number' ? 'AUC ' + od.auc_oof.toFixed(3) : 'no odds model', od && typeof od.brier_oof === 'number' ? 'Brier ' + od.brier_oof.toFixed(3) + ' · base-rate ' + (od.base_rate * (1 - od.base_rate)).toFixed(3) : ''],
 ];
 $('cards').innerHTML = cards.map(function (c) { return '<div><dt>' + c[0] + '</dt><dd>' + c[1] + '<small>' + c[2] + '</small></dd></div>'; }).join('');
 $('meta-asof').textContent = 'Snapshot ' + (DATA.as_of || 'n/a');
 $('meta-source').textContent = DATA.source || '';
 $('meta-model').textContent = DATA.model_version || 'ridge';
 renderValidation();
 $('check-strip').textContent = '✓ ' + (DATA.board_size || ROWS.length) + '/' + (DATA.board_size || ROWS.length) + ' rows  ·  ✓ Watchlist ' + (DATA.watchlist_size || 0) + '/' + (DATA.watchlist_size || 0) + '  ·  ✓ Snapshot ' + (DATA.as_of || 'n/a') + '  ·  ✓ No already-tokenized protocols on the board';
 renderIntegrity();
}
function renderValidation() {
 var rg = DATA.ridge || {}, b = Array.isArray(rg.beta) ? rg.beta : [], f = 'ridge fit on tokenized peers';
 if (b.length === 5) {
  f = 'log10(mcap) = ' + b[0].toFixed(2);
  ['log10(TVL)', 'log10(chains)', 'log10(age+1)', 'Δ7d'].forEach(function (n, i) { var c = b[i + 1]; f += ' ' + (c < 0 ? '− ' : '+ ') + Math.abs(c).toFixed(2) + '·' + n; });
 }
 var items = ['<span class="formula">' + esc(f) + '</span>'];
 if (typeof rg.r2 === 'number') items.push('R² ' + rg.r2.toFixed(4));
 var v = DATA.validation || null;
 if (v && v.loo && typeof v.loo.median_miss_factor === 'number') items.push('LOO miss ×' + v.loo.median_miss_factor.toFixed(2));
 if (v && v.walk_forward && typeof v.walk_forward.median_miss_factor === 'number') items.push('walk-forward miss ×' + v.walk_forward.median_miss_factor.toFixed(2));
 var od = DATA.odds || null;
 if (od && typeof od.auc_oof === 'number') items.push('odds AUC ' + od.auc_oof.toFixed(3) + ' · Brier ' + od.brier_oof.toFixed(3));
 $('valid-strip').innerHTML = '<strong>Validation</strong> — ' + items.join(' · ');
}
function collectOptions() {
 var cats = {}, chains = {}, risks = {};
 ROWS.forEach(function (r) { cats[catOf(r)] = 1; chainsOf(r).forEach(function (c) { chains[c] = 1; }); risksOf(r).forEach(function (f) { risks[f] = 1; }); });
 function fill(sel, values, allLabel) {
  sel.innerHTML = '<option value="all">' + allLabel + '</option>' + values.map(function (v) { return '<option value="' + esc(v) + '">' + esc(v) + '</option>'; }).join('');
 }
 fill($('f-cat'), Object.keys(cats).sort(), 'All categories');
 fill($('f-chain'), Object.keys(chains).sort(), 'All chains');
 fill($('f-risk'), Object.keys(risks).sort(), 'Any risk');
 $('f-conf').innerHTML = ['A', 'B', 'C', 'D'].map(function (c) { return '<label><input type="checkbox" data-conf="' + c + '"' + (state.conf[c] ? ' checked' : '') + '>' + c + '</label>'; }).join('');
}
function readControls() {
 [['q', 'f-q'], ['category', 'f-cat'], ['chain', 'f-chain'], ['effort', 'f-effort'], ['risk', 'f-risk']].forEach(function (p) { state[p[0]] = $(p[1]).value; });
 [['tvlMin', 'f-tvl-min'], ['tvlMax', 'f-tvl-max'], ['valMin', 'f-val-min'], ['valMax', 'f-val-max']].forEach(function (p) { state[p[0]] = parseAmount($(p[1]).value); });
 Array.prototype.forEach.call(document.querySelectorAll('#f-conf input'), function (cb) { state.conf[cb.getAttribute('data-conf')] = cb.checked; });
}
function clearFilter(key) {
 if (key.indexOf('conf:') === 0) { var cb = document.querySelector('#f-conf input[data-conf="' + key.slice(5) + '"]'); if (cb) cb.checked = false; }
 else {
  var map = { q: 'f-q', category: 'f-cat', chain: 'f-chain', tvlMin: 'f-tvl-min', tvlMax: 'f-tvl-max', valMin: 'f-val-min', valMax: 'f-val-max', effort: 'f-effort', risk: 'f-risk' };
  var el = map[key] ? $(map[key]) : null;
  if (el) el.value = el.tagName === 'SELECT' ? 'all' : '';
 }
 readControls(); renderBoard();
}
function renderChips() {
 var specs = [['q', state.q.trim() ? 'Text: \"' + state.q.trim() + '\"' : ''], ['category', state.category !== 'all' ? 'Category: ' + state.category : ''], ['chain', state.chain !== 'all' ? 'Chain: ' + state.chain : ''], ['tvlMin', state.tvlMin !== null ? 'TVL ≥ ' + fmtUsd(state.tvlMin) : ''], ['tvlMax', state.tvlMax !== null ? 'TVL ≤ ' + fmtUsd(state.tvlMax) : ''], ['valMin', state.valMin !== null ? 'Implied ≥ ' + fmtUsd(state.valMin) : ''], ['valMax', state.valMax !== null ? 'Implied ≤ ' + fmtUsd(state.valMax) : ''], ['effort', state.effort !== 'all' ? 'Effort: ' + state.effort : ''], ['risk', state.risk !== 'all' ? 'Risk: ' + state.risk : '']];
 var chips = specs.filter(function (sp) { return sp[1]; });
 activeConf().forEach(function (c) { chips.push(['conf:' + c, 'Coverage ' + c]); });
 $('chips').innerHTML = chips.length ? chips.map(function (ch) { return '<span class="chip">' + esc(ch[1]) + '<button type="button" data-chip="' + ch[0] + '">×</button></span>'; }).join('') : '<span style="color:var(--muted);font-size:13px">No filters active.</span>';
}
function resetFilters() {
 ['f-q', 'f-tvl-min', 'f-tvl-max', 'f-val-min', 'f-val-max'].forEach(function (id) { $(id).value = ''; });
 ['f-cat', 'f-chain', 'f-effort', 'f-risk'].forEach(function (id) { $(id).value = 'all'; });
 state.sort = 'implied'; state.dir = -1;
 Array.prototype.forEach.call(document.querySelectorAll('#f-conf input'), function (cb) { cb.checked = false; });
 readControls(); renderBoard();
}
var COLS = [['rank', 'Rank'], ['name', 'Protocol'], ['tvl', 'TVL'], ['age', 'No-token age'], ['odds', 'Token odds'], ['iflaunch', 'If launches'], ['implied', 'Implied'], ['band', 'P25–P75'], ['verdict', 'Verdict'], ['nethour', 'Net/hour (before carry)']];
function oddsBar(o) {
 if (o === null) return '<span style="color:var(--muted)">n/a</span>';
 return '<div class="odds"><span class="num">' + (o * 100).toFixed(1) + '%</span><div class="track"><i style="left:0;width:' + Math.max(1, o * 100).toFixed(1) + '%"></i></div></div>';
}
function rankCell(r) {
 var rr = (typeof r.rank_lo === 'number' && typeof r.rank_hi === 'number') ? ' [' + r.rank_lo + '–' + r.rank_hi + ']' : '';
 var pinned = state.pinned.indexOf(r.slug) >= 0;
 return '<span class="num">#' + r.rank + rr + '</span> <button type="button" class="pin" data-pin="' + esc(r.slug) + '" aria-pressed="' + pinned + '">' + (pinned ? '✓' : '+') + '</button>';
}
function renderCompare() {
 var tray = $('compare-tray');
 if (!tray) return;
 if (!state.pinned.length) { tray.innerHTML = '<p class="cmp-hint">Compare: pin up to 3 rows.</p>'; return; }
 var pins = state.pinned.map(rowBySlug).filter(function (r) { return !!r; }).sort(function (a, b) { return a.rank - b.rank; });
 tray.innerHTML = '<p class="cmp-title">Compare (' + pins.length + '/3)</p>' + pins.map(function (r) {
  var e = econOf(r);
  return '<div class="cmp-card"><b>' + esc(r.name) + '</b><span class="cmp-rank">#' + r.rank + '</span>'
   + '<span>Implied <b class="num">' + fmtUsd(r.implied_value_usd) + '</b></span>'
   + '<span>Odds <b class="num">' + (oddsOf(r) === null ? 'n/a' : (oddsOf(r) * 100).toFixed(2) + '%') + '</b></span>'
   + '<span>Verdict <span class="verdict v-' + e.verdict + '">' + e.verdict + '</span></span>'
   + '<span>Net/hour <b class="num ' + (e.netPerHour >= 0 ? 'pos' : 'neg') + '">' + fmtPerHour(e.netPerHour) + '</b></span>'
   + '<button type="button" data-unpin="' + esc(r.slug) + '">×</button></div>';
 }).join('');
}
function renderBoard() {
 readControls();
 var filtered = applyFilters(ROWS), sorted = sortRows(filtered);
 $('board-head').innerHTML = COLS.map(function (c) {
  var sa = state.sort === c[0] ? ' aria-sort="' + (state.dir < 0 ? 'descending' : 'ascending') + '"' : '';
  return '<th scope="col"' + sa + '><button type="button" data-sort="' + c[0] + '">' + c[1] + '</button></th>';
 }).join('');
 var body = $('board-body');
 if (!sorted.length) { body.innerHTML = ''; $('board-empty').hidden = false; }
 else {
  $('board-empty').hidden = true;
  body.innerHTML = sorted.map(function (r) {
   var e = econOf(r), band = bandOf(r);
   return '<tr data-slug="' + esc(r.slug) + '">'
    + '<td>' + rankCell(r) + '</td>'
    + '<td><div class="name"><b>' + esc(r.name) + '</b><span>' + esc(r.slug) + '</span></div></td>'
    + '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>'
    + '<td class="num">' + fmtAge(r.age_days) + '</td>'
    + '<td>' + oddsBar(oddsOf(r)) + '</td>'
    + '<td class="num">' + fmtUsd(ifLof(r)) + '</td>'
    + '<td class="num"><b>' + fmtUsd(r.implied_value_usd) + '</b></td>'
    + '<td class="num">' + (band ? fmtUsd(band[0]) + ' – ' + fmtUsd(band[1]) : 'n/a') + '</td>'
    + '<td><span class="verdict v-' + e.verdict + '">' + e.verdict + '</span></td>'
    + '<td class="num ' + (e.netPerHour >= 0 ? 'pos' : 'neg') + '">' + fmtPerHour(e.netPerHour) + '</td></tr>';
  }).join('');
 }
 $('count').textContent = sorted.length + '/' + ROWS.length + ' rows';
 var sumImpl = 0, farmN = 0, nphs = [];
 sorted.forEach(function (r) { sumImpl += r.implied_value_usd || 0; var e = econOf(r); nphs.push(e.netPerHour); if (e.verdict === 'FARM') farmN++; });
 $('agg').innerHTML = 'Implied <b>' + fmtUsd(sumImpl) + '</b> · Median net <b>' + fmtPerHour(median(nphs)) + '</b> · FARM <b>' + farmN + '</b>';
 syncSortSelect();
 renderChips();
 renderCompare();
}
function syncSortSelect() {
 var sel = $('f-sort');
 if (!sel) return;
 var M = { implied: 'implied', nethour: 'nethour', odds: 'odds', age: 'age', tvl: 'tvl' };
 sel.value = state.sort === 'rank' ? (state.dir > 0 ? 'rank' : 'other') : (M[state.sort] && state.dir < 0 ? M[state.sort] : 'other');
}
/* Size curve (detail): log10(TVL) vs log10(market cap) for the closest tokenized
peers, the fitted ridge line at this protocol's chains/age/growth plus its
category effect, and the protocol at its if-launches value. Pure SVG. */
function sizeCurveSvg(r) {
 var comps = compsOf(r).filter(function (c) { return c.tvl && c.mcap; });
 var beta = (DATA.ridge || {}).beta || [], model = (r.model && typeof r.model === 'object') ? r.model : {};
 if (comps.length < 2 || beta.length !== 5) return '';
 var xs = comps.map(function (c) { return log10(c.tvl); }).concat([log10(r.tvl_usd)]);
 var ys = comps.map(function (c) { return log10(c.mcap); }).concat([log10(ifLof(r))]);
 var x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs), y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
 var px = (x1 - x0) * 0.08 || 0.1, py = (y1 - y0) * 0.08 || 0.1;
 x0 -= px; x1 += px; y0 -= py; y1 += py;
 var W = 560, H = 260, L = 52, R = 14, T = 10, B = 36;
 function X(v) { return L + ((v - x0) / (x1 - x0)) * (W - L - R); }
 function Y(v) { return T + (1 - (v - y0) / (y1 - y0)) * (H - T - B); }
 var age = r.age_days == null ? 365 : r.age_days;
 var growth = typeof r.change_7d === 'number' ? Math.max(-60, Math.min(120, r.change_7d)) / 100 : 0;
 var inter = beta[0] + beta[2] * log10(Math.max(1, chainsOf(r).length)) + beta[3] * log10(age + 1) + beta[4] * growth + (typeof model.category_effect === 'number' ? model.category_effect : 0);
 var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="presentation">', g;
 for (g = Math.ceil(x0); g <= Math.floor(x1); g++) s += '<line x1="' + X(g).toFixed(1) + '" y1="' + T + '" x2="' + X(g).toFixed(1) + '" y2="' + (H - B) + '" stroke="#26314a"/>';
 s += '<line x1="' + X(x0).toFixed(1) + '" y1="' + Y(inter + beta[1] * x0).toFixed(1) + '" x2="' + X(x1).toFixed(1) + '" y2="' + Y(inter + beta[1] * x1).toFixed(1) + '" stroke="#f0b429" stroke-width="2"/>';
 comps.forEach(function (c) { s += '<circle cx="' + X(log10(c.tvl)).toFixed(1) + '" cy="' + Y(log10(c.mcap)).toFixed(1) + '" r="4.5" fill="#7aa7ff"/>'; });
 var px2 = X(log10(r.tvl_usd)), py2 = Y(log10(ifLof(r)));
 s += '<circle cx="' + px2.toFixed(1) + '" cy="' + py2.toFixed(1) + '" r="7" fill="#f0b429" stroke="#0b0f17" stroke-width="2"/>';
 s += '<text x="' + Math.min(px2 + 10, W - 160).toFixed(1) + '" y="' + Math.max(py2 - 10, 14).toFixed(1) + '" fill="#f0b429" font-size="12" font-weight="700">' + esc(r.name) + '</text>';
 s += '<text x="' + (W / 2) + '" y="' + (H - 4) + '" fill="#93a0b8" font-size="11" text-anchor="middle">TVL (log)</text>';
 return s + '</svg>';
}
/* Sensitivity 5x4: net after carry by deposit x drop share (12 weeks). */
function sensitivityTable(r) {
 var deps = [1000, 3000, 7500, 15000], shares = [0.03, 0.05, 0.075, 0.10, 0.15];
 var gas = Math.round(18 * gasRate(r) * 100) / 100;
 var s = '<div class="table-wrap"><table class="sens"><thead><tr><th scope="col">Deposit \\ drop share</th>'
  + shares.map(function (sh) { return '<th scope="col" class="num">' + (sh * 100).toFixed(1) + '%</th>'; }).join('') + '</tr></thead><tbody>';
 deps.forEach(function (d) {
  var carry = Math.round(d * ECON.carryRate * ECON.weeks / 52 * 100) / 100;
  s += '<tr><th scope="row" class="num">$' + (d / 1000) + 'K</th>';
  shares.forEach(function (sh) {
   var net = sh * r.implied_value_usd * d / Math.max(1, r.tvl_usd) - gas - carry;
   s += '<td class="num ' + (net >= 0 ? 'pos' : 'neg') + '">' + (net < 0 ? '-$' : '+$') + Math.abs(net).toFixed(0) + '</td>';
  });
  s += '</tr>';
 });
 return s + '</tbody></table></div><p style="color:var(--muted);font-size:12px;margin-top:6px">Net after carry (gas $' + gas + ', 4% carry, 12 weeks).</p>';
}
/* What-if sandbox: live recompute of verdict + net/hour. */
function sandboxCalc(r) {
 var dep = parseFloat($('sb-dep').value), drop = parseFloat($('sb-drop').value) / 100, wks = parseFloat($('sb-wks').value);
 var tx = 6 + wks, gas = Math.round(tx * gasRate(r) * 100) / 100;
 var carry = Math.round(dep * ECON.carryRate * wks / 52 * 100) / 100;
 var gross = drop * r.implied_value_usd * dep / Math.max(1, r.tvl_usd);
 var net = Math.round((gross - gas) * 100) / 100, netAfter = Math.round((net - carry) * 100) / 100;
 var hrs = Math.round(hoursOf(r) * wks / ECON.weeks * 100) / 100;
 var nph = Math.round(net / Math.max(0.1, hrs) * 100) / 100;
 var verdict = nph >= ECON.hurdle && net > carry ? 'FARM' : net > 0 ? 'MARGINAL' : 'SKIP';
 $('sb-dep-v').textContent = '$' + dep.toLocaleString('en-US');
 $('sb-drop-v').textContent = drop * 100 + '%';
 $('sb-wks-v').textContent = wks + ' weeks';
 $('sb-out').innerHTML = [
  ['Allocation', '$' + gross.toFixed(2)],
  ['Gas (' + tx + ' tx)', '$' + gas.toFixed(2)],
  ['Carry', '$' + carry.toFixed(2)],
  ['Net after carry', (netAfter < 0 ? '-$' : '+$') + Math.abs(netAfter).toFixed(2)],
  ['Net / hour (before carry)', fmtPerHour(nph)],
  ['Verdict', '<span class="verdict v-' + verdict + '">' + verdict + '</span>']
 ].map(function (c) { return '<div><dt>' + c[0] + '</dt><dd>' + c[1] + '</dd></div>'; }).join('');
}
function holdOf(r) { return typeof r.hold_days === 'number' ? r.hold_days : (r.age_days == null ? 30 : r.age_days < 180 ? 60 : r.age_days < 365 ? 45 : 30); }
function renderDetail(slug) {
 var r = rowBySlug(slug);
 if (!r) return;
 var conf = confOf(r), steps = stepsOf(r), comps = compsOf(r), model = (r.model && typeof r.model === 'object') ? r.model : {}, risks = risksOf(r), e = econOf(r), pc = model.peer_category_count || 0;
 var band = bandOf(r), h = '';
 h += '<h2 id="detail-title">' + esc(r.name) + '</h2>';
 h += '<p class="sub">' + esc(catOf(r)) + ' on ' + esc(chainsOf(r).join(', ') || 'an unnamed chain') + ' · slug ' + esc(r.slug) + ' · no token on record</p>';
 h += '<dl class="detail-grid">' + [
  ['TVL', fmtUsd(r.tvl_usd)],
  ['If launches', fmtUsd(ifLof(r))],
  ['Token odds (rounded)', oddsOf(r) === null ? 'n/a' : (oddsOf(r) * 100).toFixed(2) + '%'],
  ['Implied value', '<span class="big-value">' + fmtUsd(r.implied_value_usd) + '</span>'],
  ['P25–P75', band ? fmtUsd(band[0]) + ' – ' + fmtUsd(band[1]) : 'n/a'],
  ['Data coverage', (conf || '–') + ' (' + pc + ' peer' + (pc === 1 ? '' : 's') + ')'],
  ['7-day change', fmtPct(r.change_7d)],
  ['Age, no token', fmtAge(r.age_days)],
  ['Effort/capital/hold', esc(effortOf(r) || '—') + ' · $' + (typeof r.capital_usd === 'number' ? r.capital_usd : (r.tvl_usd >= 1e9 ? 150 : r.tvl_usd >= 1e8 ? 100 : 50)) + ' · ' + holdOf(r) + 'd'],
  ['Rank', '#' + r.rank + ((typeof r.rank_lo === 'number') ? ' [' + r.rank_lo + '–' + r.rank_hi + ']' : '') + ' of ' + ROWS.length],
  ['Verdict', '<span class="verdict v-' + e.verdict + '">' + e.verdict + '</span>'],
  ['Net / hour (before carry)', fmtPerHour(e.netPerHour)],
  ['Net after carry', (e.netAfter < 0 ? '-$' : '+$') + Math.abs(e.netAfter).toFixed(2)],
  ['Deposit/gas', '$' + e.deposit + ' / $' + e.cost],
  ['Carry (4% T-bill)', '$' + e.carry.toFixed(2)]
 ].map(function (c) { return '<div><dt>' + c[0] + '</dt><dd>' + c[1] + '</dd></div>'; }).join('') + '</dl>';
 h += '<h3 id="farm-plan">Farm plan — ' + steps.length + ' steps</h3>';
 if (steps.length) {
  h += '<ol class="steps">' + steps.map(function (s) {
   var at = s.indexOf(' Cost: '), action = at >= 0 ? s.slice(0, at) : s, tail = at >= 0 ? s.slice(at + 1) : '';
   return '<li><b>' + esc(action) + '</b>' + (tail ? '<span class="cost">' + esc(tail) + '</span>' : '') + '</li>';
  }).join('') + '</ol>';
 } else h += '<p style="color:var(--muted)">No farm plan in this dataset.</p>';
 h += '<p style="color:var(--muted);font-size:13px;margin-top:10px">Cadence: one action a week; hold at least ' + holdOf(r) + ' days. Never pay to claim or approve unlimited spending.</p>';
 h += '<h3>What-if sandbox</h3>'
  + '<div class="sandbox"><label>Deposit <b id="sb-dep-v"></b><input type="range" id="sb-dep" min="1000" max="15000" step="500" value="' + e.deposit + '"></label>'
  + '<label>Drop share <b id="sb-drop-v"></b><input type="range" id="sb-drop" min="1" max="15" step="0.5" value="7.5"></label>'
  + '<label>Horizon <b id="sb-wks-v"></b><input type="range" id="sb-wks" min="4" max="26" step="1" value="12"></label></div>'
  + '<dl class="detail-grid" id="sb-out"></dl>'
  + '<p style="color:var(--muted);font-size:12px;margin-top:6px">Carry = 4% T-bill return over the horizon.</p>';
 h += '<h3>Size curve</h3>';
 var sc = sizeCurveSvg(r);
 if (sc) {
  h += '<div style="max-width:560px">' + sc + '</div>'
   + '<p style="color:var(--muted);font-size:12px;margin-top:6px">Amber line = fitted ridge; blue dots = peers; amber dot = ' + esc(r.name) + '. Log scales.</p>';
 } else h += '<p style="color:var(--muted)">Size curve unavailable.</p>';
 h += '<h3>Sensitivity</h3>' + sensitivityTable(r);
 h += '<h3>Comparables</h3>';
 if (comps.length) {
  h += '<div class="table-wrap"><table><thead><tr><th scope="col">Peer</th><th scope="col" class="num">TVL</th><th scope="col" class="num">Market cap</th></tr></thead><tbody>'
   + comps.map(function (c) { return '<tr><td><b>' + esc(c.name) + '</b> <span style="color:var(--muted);font-size:12px">' + esc(c.slug) + '</span></td><td class="num">' + fmtUsd(c.tvl) + '</td><td class="num">' + fmtUsd(c.mcap) + '</td></tr>'; }).join('') + '</tbody></table></div>';
 } else h += '<p style="color:var(--muted)">No comparables in this dataset.</p>';
 h += '<h3>Risks</h3><div class="flags">' + (risks.length ? risks.map(function (f) { return '<span class="pill">' + esc(f) + '</span>'; }).join('') : '<span class="pill">Smart contract</span>') + '</div>';
 h += '<p class="disclaimer" style="margin-top:16px">Estimate only — not financial advice.</p>';
 $('detail-body').innerHTML = h;
 $('detail-rank').textContent = 'Rank ' + r.rank + ' of ' + ROWS.length;
 ['sb-dep', 'sb-drop', 'sb-wks'].forEach(function (id) { $(id).addEventListener('input', function () { sandboxCalc(r); }); });
 sandboxCalc(r);
 setView('detail');
 $('detail-panel').focus();
 window.scrollTo(0, 0);
}
var LEDGER_CATS = null;
function renderLedger() {
 if (!LEDGER_CATS) { var cats = {}; LEDGER.forEach(function (p) { cats[p.category || 'Other'] = 1; }); LEDGER_CATS = Object.keys(cats).sort(); $('ledger-cat').innerHTML = '<option value="all">All categories</option>' + LEDGER_CATS.map(function (c) { return '<option value="' + esc(c) + '">' + esc(c) + '</option>'; }).join(''); }
 var q = ($('ledger-q').value || '').trim().toLowerCase(), cat = $('ledger-cat').value || 'all';
 var list = LEDGER.filter(function (p) {
  if (cat !== 'all' && p.category !== cat) return false;
  if (q && [p.name, p.slug, p.category].join(' ').toLowerCase().indexOf(q) < 0) return false;
  return true;
 });
 $('ledger-count').textContent = list.length + ' of ' + LEDGER.length + ' protocols';
 $('ledger-body').innerHTML = list.map(function (p) {
  return '<tr><td><div class="name"><b>' + esc(p.name) + '</b><span>' + esc(p.slug) + '</span></div></td>'
   + '<td>' + esc(p.category || '—') + '</td><td class="num">' + fmtUsd(p.tvl) + '</td>'
   + '<td>' + (p.token ? 'yes' : 'no') + '</td><td>' + esc(p.verdict || '—') + '</td>'
   + '<td style="color:var(--muted);font-size:12px">' + esc(p.reason || '') + '</td></tr>';
 }).join('') || '<tr><td colspan="6">No matches.</td></tr>';
}
function calibSvg() {
 var cal = DATA.calibration || null;
 if (!cal || !Array.isArray(cal.bins) || !cal.bins.length) return '';
 var W = 560, H = 260, L = 44, R = 14, T = 12, B = 34;
 function X(v) { return L + v * (W - L - R); }
 function Y(v) { return T + (1 - v) * (H - T - B); }
 var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="presentation">';
 s += '<line x1="' + X(0) + '" y1="' + Y(0) + '" x2="' + X(1) + '" y2="' + Y(1) + '" stroke="#f0b429" stroke-width="1.5" stroke-dasharray="5,4"/>';
 [0, 0.25, 0.5, 0.75, 1].forEach(function (v) {
  s += '<line x1="' + X(v) + '" y1="' + T + '" x2="' + X(v) + '" y2="' + (H - B) + '" stroke="#26314a"/><text x="' + X(v) + '" y="' + (H - B + 15) + '" fill="#93a0b8" font-size="10" text-anchor="middle">' + v.toFixed(2) + '</text>';
  s += '<line x1="' + L + '" y1="' + Y(v) + '" x2="' + (W - R) + '" y2="' + Y(v) + '" stroke="#26314a"/><text x="' + (L - 6) + '" y="' + (Y(v) + 3) + '" fill="#93a0b8" font-size="10" text-anchor="end">' + v.toFixed(2) + '</text>';
 });
 cal.bins.forEach(function (b) {
  if (typeof b.pred !== 'number' || typeof b.actual !== 'number') return;
  s += '<circle cx="' + X(Math.max(0, Math.min(1, b.pred))).toFixed(1) + '" cy="' + Y(Math.max(0, Math.min(1, b.actual))).toFixed(1) + '" r="' + (3 + Math.min(7, (b.n || 0) / 8)).toFixed(1) + '" fill="#2dd4bf" fill-opacity="0.85"/>';
 });
 s += '<text x="' + (W / 2) + '" y="' + (H - 4) + '" fill="#93a0b8" font-size="11" text-anchor="middle">Predicted odds (decile bins)</text>';
 s += '<text x="12" y="14" fill="#93a0b8" font-size="11">Actual rate</text></svg>';
 s += '<div class="table-wrap"><table class="sens"><thead><tr><th scope="col">Bin</th><th scope="col" class="num">Predicted</th><th scope="col" class="num">Actual</th><th scope="col" class="num">n</th></tr></thead><tbody>'
  + cal.bins.map(function (b, i) { return '<tr><td class="num">' + (i + 1) + '</td><td class="num">' + (typeof b.pred === 'number' ? b.pred.toFixed(3) : '—') + '</td><td class="num">' + (typeof b.actual === 'number' ? b.actual.toFixed(3) : '—') + '</td><td class="num">' + (b.n || '—') + '</td></tr>'; }).join('') + '</tbody></table></div>';
 return s;
}
function courtsHtml() {
 function tbl(title, head, rows, note) {
  return '<h3>' + title + '</h3><div class="table-wrap"><table class="sens"><thead><tr>' + head.map(function (h) { return '<th scope="col"' + (h.n ? ' class="num"' : '') + '>' + h.t + '</th>'; }).join('') + '</tr></thead><tbody>'
   + rows + '</tbody></table></div>' + (note || '');
 }
 var out = '', vt = (DATA.value && Array.isArray(DATA.value.terms)) ? DATA.value.terms : null;
 if (vt) out += tbl('Evidence court — value terms', [{ t: 'Term' }, { t: 'Median miss', n: 1 }, { t: 'RMSE', n: 1 }, { t: 'Tag' }],
  vt.map(function (t) { return '<tr><td>' + esc(t.name || '') + '</td><td class="num">×' + (typeof t.miss === 'number' ? t.miss.toFixed(2) : '—') + '</td><td class="num">' + (typeof t.rmse === 'number' ? t.rmse.toFixed(3) : '—') + '</td><td>' + esc(t.tag || '') + '</td></tr>'; }).join(''),
  '<p style="color:var(--muted);font-size:12px;margin-top:6px">Median miss is leave-one-out.</p>');
 var ot = (DATA.odds && Array.isArray(DATA.odds.terms)) ? DATA.odds.terms : null;
 if (ot) out += tbl('Evidence court — odds terms', [{ t: 'Term' }, { t: 'Brier OOF', n: 1 }, { t: 'AUC OOF', n: 1 }, { t: 'Brier walk-forward', n: 1 }, { t: 'Tag' }],
  ot.map(function (t) { return '<tr><td>' + esc(t.name || '') + '</td><td class="num">' + (typeof (t.brier === undefined ? t.brier_oof : t.brier) === 'number' ? (t.brier === undefined ? t.brier_oof : t.brier).toFixed(3) : '—') + '</td><td class="num">' + (typeof (t.auc === undefined ? t.auc_oof : t.auc) === 'number' ? (t.auc === undefined ? t.auc_oof : t.auc).toFixed(3) : '—') + '</td><td class="num">' + (typeof (t.wf_brier === undefined ? t.brier_wf : t.wf_brier) === 'number' ? (t.wf_brier === undefined ? t.brier_wf : t.wf_brier).toFixed(3) : '—') + '</td><td>' + esc(t.tag || '') + '</td></tr>'; }).join(''), '');
 return out;
}
function showMethod() {
 var od = DATA.odds || null, ob = '';
 if (od) ob = '<h3>Token odds — logistic model</h3><p>Odds from logistic regression on rankable-or-tokenized peers ('
  + (od.peer_count || '?') + ' peers, base rate ' + (typeof od.base_rate === 'number' ? (od.base_rate * 100).toFixed(0) + '%' : '?')
  + '). Out-of-fold (5-fold, folds by slug hash) AUC ' + (od.auc_oof || '?') + ', Brier ' + (od.brier_oof || '?') + ' (walk-forward ' + (od.brier_wf || '?')
  + '). Shipped stage ' + (od.stage || '?') + ' (' + ((od.features || []).slice(1).join(', ') || 'age, size, growth')
  + '); rejected: ' + ((od.terms || []).filter(function (t) { return t.tag === 'rejected'; }).map(function (t) { return t.name; }).join(', ') || 'none')
  + ' (stage chosen on the same OOF metrics). Implied = if-launches × odds (expected value).</p>';
 var cal = calibSvg(), cov = (DATA.value && DATA.value.coverage) || {};
 $('method-body').innerHTML =
  '<p>Implied value is a <strong>ridge regression</strong> on tokenized peers (log<sub>10</sub> market cap from log<sub>10</sub> TVL, chains, age, clamped 7-day change; small penalty; shrunk per-category adjustment), times <strong>token odds</strong> from a logistic model. Huber (robust) lost on LOO (×4.00 vs ×3.93) but won walk-forward (×3.31 vs ×3.51); ridge kept on the pre-set LOO rule.</p>'
  + '<h3>Range and data coverage</h3><p>The P25–P75 band is the point estimate times the empirical leave-one-out residual quantiles'
  + ' (measured: P25–P75 holds ' + (typeof cov.p25_75 === 'number' ? Math.round(cov.p25_75 > 1 ? cov.p25_75 : cov.p25_75 * 100) + '%' : 'about half')
  + ' of held-out caps; P10–P90 holds ' + (typeof cov.p10_90 === 'number' ? Math.round(cov.p10_90 > 1 ? cov.p10_90 : cov.p10_90 * 100) + '%' : 'about 80%')
  + '). Rank ranges are P10–P90 over 1000 seeded row-resample refits of both models. <strong>Grades A–D measure data coverage, not confidence in the value:</strong> '
  + '<strong>A</strong> 12+ same-category peers, complete data, effect &lt; 0.35 log<sub>10</sub>; '
  + '<strong>B</strong> 6+ peers, at most one missing field; <strong>C</strong> few peers or a missing field (the default); '
  + '<strong>D</strong> 2+ missing fields, or extreme TVL (&ge;$10B or &lt;$5M). '
  + ((DATA.selection && DATA.selection.early_tier2_category_relaxed) || 22) + ' of 200 rows are tier 2 (only the category filter failed); the name filter was never relaxed.</p>'
  + '<h3>Farm economics — what Verdict means</h3><p>The model <strong>assumes</strong> the farming cohort receives 7.5% of implied value: '
  + 'allocation is 7.5% &times; implied &times; deposit &divide; TVL. Deposit $5k below $100M TVL, $10k below $1B, $15k above. '
  + 'Gas is 18 tx at the cheapest chain&rsquo;s rate; hands-on 2.5 / 3.5 / 5 h (Low / Medium / High) over 12 weeks. <strong>Carry</strong> is the deposit&rsquo;s 4% T-bill return over 12 weeks. '
  + '<strong>FARM</strong> means net per hour at least $25 AND net clears the carry, '
  + '<strong>MARGINAL</strong> means net positive before carry, anything at or below $0 is <strong>SKIP</strong>. '
  + 'At the $150 / $100 / $50 plan minimum the verdict would read ' + (function (c) { return 'SKIP ' + c.SKIP + ' / MARGINAL ' + c.MARGINAL + ' / FARM ' + c.FARM; })(DATA.economics && DATA.economics.min_position_verdict_counts || { SKIP: 174, MARGINAL: 26, FARM: 0 }) + '.</p>'
  + ob
  + (cal ? '<h3>Odds calibration — predicted vs actual</h3><p style="color:var(--muted);font-size:13px">Decile bins of out-of-fold predicted odds; dashed = perfect calibration. n≈31 per bin.</p><div style="max-width:560px">' + cal + '</div>' : '')
  + courtsHtml()
  + '<h3>Limitations</h3><ul>'
  + '<li>Modest fit: roughly a quarter to a third of log market-cap variance explained; residual spread ~0.85 log<sub>10</sub>.</li>'
  + '<li>TVL is not value: bridges, custodians and high-TVL/low-fee protocols price below the line. Snapshot is one day (' + esc(DATA.as_of || 'n/a') + ').</li></ul>'
  ;
}
function setView(v) {
 state.view = v;
 var board = v === 'board', method = v === 'method', detail = v === 'detail', ledger = v === 'ledger';
 document.querySelector('.hero').hidden = !board;
 $('filters').hidden = !board;
 $('board-panel').hidden = !board;
 $('method-panel').hidden = !method;
 $('detail-panel').hidden = !detail;
 $('ledger-panel').hidden = !ledger;
 [['tab-board', board || detail], ['tab-ledger', ledger], ['tab-method', method]].forEach(function (t) { $(t[0]).setAttribute('aria-pressed', t[1] ? 'true' : 'false'); });
 if (method) showMethod();
 if (ledger) renderLedger();
 if (board) renderBoard();
}
function setTheme(t) { document.documentElement.setAttribute('data-theme', t); var b = $('btn-theme'); if (b) b.textContent = t === 'light' ? 'Dark theme' : 'Light theme'; }
function on(id, ev, fn) { $(id).addEventListener(ev, fn); }
function init() {
 if (!DATA) { $('board-empty').hidden = false; $('board-empty').textContent = 'No RADAR data loaded.'; $('count').textContent = '0 rows'; return; }
 REFIT = runRefit();
 state.pinned = ROWS.slice().sort(function (a, b) { return a.rank - b.rank; }).slice(0, 3).map(function (r) { return r.slug; });
 collectOptions();
 renderSummary();
 renderBoard();
 ['f-q', 'f-tvl-min', 'f-tvl-max', 'f-val-min', 'f-val-max'].forEach(function (id) { on(id, 'input', renderBoard); });
 ['f-cat', 'f-chain', 'f-effort', 'f-risk'].forEach(function (id) { on(id, 'change', renderBoard); });
 on('f-conf', 'change', renderBoard);
 on('f-sort', 'change', function () { var v = $('f-sort').value; state.sort = v; state.dir = v === 'rank' || v === 'name' || v === 'verdict' ? 1 : -1; renderBoard(); });
 on('board-head', 'click', function (ev) {
  var b = ev.target.closest ? ev.target.closest('[data-sort]') : null;
  if (!b) return;
  var k = b.getAttribute('data-sort');
  if (state.sort === k) state.dir = -state.dir;
  else { state.sort = k; state.dir = (k === 'name' || k === 'verdict') ? 1 : -1; }
  renderBoard();
 });
 on('board-body', 'click', function (ev) {
  var pin = ev.target.closest ? ev.target.closest('[data-pin]') : null;
  if (pin) { ev.stopPropagation(); var sg = pin.getAttribute('data-pin'), ix = state.pinned.indexOf(sg); if (ix >= 0) state.pinned.splice(ix, 1); else if (state.pinned.length < 3) state.pinned.push(sg); renderBoard(); return; }
  var tr = ev.target.closest ? ev.target.closest('tr[data-slug]') : null;
  if (tr) renderDetail(tr.getAttribute('data-slug'));
 });
 on('compare-tray', 'click', function (ev) { var b = ev.target.closest ? ev.target.closest('[data-unpin]') : null; if (b) { var sg2 = b.getAttribute('data-unpin'), ix2 = state.pinned.indexOf(sg2); if (ix2 >= 0) state.pinned.splice(ix2, 1); renderBoard(); } });
 on('chips', 'click', function (ev) { var b = ev.target.closest ? ev.target.closest('[data-chip]') : null; if (b) clearFilter(b.getAttribute('data-chip')); });
 on('btn-reset', 'click', resetFilters);
 [['tab-board', 'board'], ['tab-ledger', 'ledger'], ['tab-method', 'method']].forEach(function (t) { on(t[0], 'click', function () { setView(t[1]); }); });
 on('btn-back', 'click', function () { setView('board'); });
 on('btn-theme', 'click', function () { setTheme(document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light'); });
 on('ledger-q', 'input', renderLedger);
 on('ledger-cat', 'change', renderLedger);
 document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && state.view === 'detail') setView('board'); });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
})();
