(function () {
'use strict';
var DATA = window.RADAR || null;
var ROWS = DATA && Array.isArray(DATA.rows) ? DATA.rows : [];
var LEDGER = DATA && Array.isArray(DATA.ledger) ? DATA.ledger : [];
var state = { view: 'board', q: '', category: 'all', chain: 'all', sort: 'implied', dir: -1, dep: 0, drop: 0, wks: 0 };
function $(id) { return document.getElementById(id); }
function rowBySlug(slug) { for (var i = 0; i < ROWS.length; i++) if (ROWS[i].slug === slug) return ROWS[i]; return null; }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function fmtUsd(n) {
 if (n === null || n === undefined || !isFinite(n)) return 'n/a';
 var a = Math.abs(n);
 if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
 if (a >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
 if (a >= 1e3) return '$' + (n / 1e3).toFixed(2) + 'K';
 return '$' + Math.round(n);
}
function fmtPct(n) { if (n === null || n === undefined || !isFinite(n)) return 'n/a'; return (n > 0 ? '+' : '') + Number(n).toFixed(2) + '%'; }
function fmtPerHour(n) { if (n === null || n === undefined || !isFinite(n)) return 'n/a'; return (n < 0 ? '-$' : '+$') + Math.abs(n).toFixed(2) + '/h'; }
function fmtAge(d) { if (d === null || d === undefined || !isFinite(d)) return 'unknown'; if (d >= 365) return (d / 365).toFixed(1) + 'y'; return Math.max(0, Math.round(d)) + 'd'; }
function median(xs) { if (!xs.length) return null; var s = xs.slice().sort(function (a, b) { return a - b; }); var m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
function log10(n) { return Math.log10(Math.max(n, 1e-9)); }
function catOf(r) { return r.category || 'Other'; }
function chainsOf(r) { return Array.isArray(r.chains) ? r.chains : []; }
function oddsOf(r) { return typeof r.odds === 'number' ? r.odds : null; }
function ifLof(r) { return typeof r.implied_if_launches_usd === 'number' ? r.implied_if_launches_usd : (typeof r.implied_if_launches === 'number' ? r.implied_if_launches : r.implied_value_usd); }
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
function hoursOf(r) { if (typeof r.hours_total === 'number') return r.hours_total; var ef = typeof r.effort === 'string' ? r.effort : ''; return ef === 'Low' ? 2.5 : ef === 'High' ? 5 : 3.5; }
function econOf(r) {
 var ov = state.dep || state.drop || state.wks;
 var dep = state.dep || (typeof r.deposit_usd === 'number' ? r.deposit_usd : (r.tvl_usd >= 1e9 ? 15000 : r.tvl_usd >= 1e8 ? 10000 : 5000));
 var wks = state.wks || ECON.weeks;
 var hrs = hoursOf(r) * wks / ECON.weeks;
 var cost = ov ? Math.round((6 + wks) * gasRate(r) * 100) / 100 : (typeof r.cost_usd === 'number' ? r.cost_usd : Math.round(1800 * gasRate(r)) / 100);
 var gross = ov ? (state.drop || ECON.dropShare) * r.implied_value_usd * dep / Math.max(1, r.tvl_usd) : (typeof r.expected_allocation_usd === 'number' ? r.expected_allocation_usd : ECON.dropShare * r.implied_value_usd * dep / Math.max(1, r.tvl_usd));
 var carry = ov ? Math.round(dep * ECON.carryRate * wks / 52 * 100) / 100 : (typeof r.carry_usd === 'number' ? r.carry_usd : Math.round(dep * ECON.carryRate * ECON.weeks / 52 * 100) / 100);
 var net = ov ? Math.round((gross - cost) * 100) / 100 : (typeof r.net_usd === 'number' ? r.net_usd : Math.round((gross - cost) * 100) / 100);
 var netAfter = ov ? Math.round((net - carry) * 100) / 100 : (typeof r.net_after_carry_usd === 'number' ? r.net_after_carry_usd : Math.round((net - carry) * 100) / 100);
 var nph = ov ? Math.round(net / hrs * 100) / 100 : (typeof r.net_per_hour_usd === 'number' ? r.net_per_hour_usd : Math.round(net / hrs * 100) / 100);
 var verdict = ov ? (nph >= ECON.hurdle && net > carry ? 'FARM' : net > 0 ? 'MARGINAL' : 'SKIP') : (typeof r.verdict === 'string' ? r.verdict.toUpperCase() : (nph >= ECON.hurdle && net > carry ? 'FARM' : net > 0 ? 'MARGINAL' : 'SKIP'));
 return { verdict: verdict, net: net, netAfter: netAfter, netPerHour: nph, deposit: dep, hours: hrs, cost: cost, gross: gross, carry: carry };
}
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
var SUPER = { vaults: 'Yield,Yield Aggregator,Risk Curators,Onchain Capital Allocator,Liquidity Manager,Token Locker,Indexes,Collateral Management,DOR', money: 'Lending,CDP,Uncollateralized Lending,Interest Rate Derivatives,Collateral Markets', trading: 'Dexs,Derivatives,Options,Synthetics,Prediction Market,Leveraged Farming,OTC Marketplace,NFT Marketplace,Basis Trading', bridges: 'Bridge,Canonical Bridge,Cross Chain Bridge', staking: 'Liquid Staking,Liquid Restaking,Restaking,Restaked BTC,Staking Pool,Anchor BTC,Decentralized BTC', realworld: 'RWA,Stablecoin Issuer,Dual-Token Stablecoin,Algo-Stables,Stablecoin Wrapper,CeDeFi,Payments,Crypto Card Issuer,Reserve Currency,CEX,Chain,Launchpad,Privacy,AI Agents,Decentralized AI,Governance Incentives,Insurance,Farm' };
var SUPER_OF = {};
Object.keys(SUPER).forEach(function (g) { SUPER[g].split(',').forEach(function (c) { SUPER_OF[c] = g; }); });
function fitOLS(peers) {
 var beta = [0, 0.5], W = 2 / Math.LN10, a, b;
 if (peers.length >= 10) {
  var xtx = [[0, 0], [0, 0]], xty = [0, 0];
  peers.forEach(function (p) { var x = [1, p.x[1]]; for (a = 0; a < 2; a++) { xty[a] += x[a] * p.y; for (b = 0; b < 2; b++) xtx[a][b] += x[a] * x[b]; } });
  beta = solve(xtx, xty);
 }
 var res = peers.map(function (p) { return { c: p.c, r: Math.max(-W, Math.min(W, p.y - (beta[0] + beta[1] * p.x[1]))) }; });
 var gm = median(res.map(function (o) { return o.r; })) || 0, byCat = {}, bySup = {}, catFx = {}, supFx = {};
 res.forEach(function (o) { (byCat[o.c] = byCat[o.c] || []).push(o.r); var g = SUPER_OF[o.c]; if (g) (bySup[g] = bySup[g] || []).push(o.r); });
 Object.keys(bySup).forEach(function (g) { var n = bySup[g].length; supFx[g] = gm + (n / (n + 40)) * (median(bySup[g]) - gm); });
 Object.keys(byCat).forEach(function (c) { var n = byCat[c].length, pr = SUPER_OF[c] ? (supFx[SUPER_OF[c]] !== undefined ? supFx[SUPER_OF[c]] : gm) : gm; catFx[c] = pr + (n / (n + 40)) * (median(byCat[c]) - pr); });
 return { beta: beta, catFx: catFx, gm: gm };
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
var FIT2 = null;
var TOK = [];
LEDGER.forEach(function (l) { if (l.token) TOK.push(l.slug); });
function famOf(s) { var t = s.split('-')[0], i, q; for (i = 0; i < TOK.length; i++) { q = TOK[i]; if (q === s) continue; if (q.split('-')[0] === t) return 1; if (s.indexOf(q + '-') === 0 || q.indexOf(s + '-') === 0) return 1; } return 0; }
function runRefit() {
 try {
  var T = DATA.train;
  if (!T || !Array.isArray(T.value_peers) || !Array.isArray(T.odds_peers)) return null;
  var cats = T.cats || [];
  var vp = T.value_peers.map(function (p) {
   return { x: [1, log10(p[1])], y: log10(p[5]), c: cats[p[6]] || 'Uncategorized' };
  });
  var st = (DATA.odds && typeof DATA.odds.stage === 'number') ? DATA.odds.stage : 3;
  var op = T.odds_peers.map(function (p) {
   return { slug: p[0], age: p[1], tvl: p[2], chg: p[3], nCh: p[4], fam: p[5], slugLen: p[6], cat: cats[p[7]] || 'Uncategorized', y: p[8] };
  });
  var fit = fitOLS(vp), of = fitLogistic(op, st), total = 0;
  FIT2 = { beta: fit.beta, catFx: fit.catFx, gm: fit.gm, ob: of.beta, base: of.base, rates: of.rates, st: st };
  ROWS.forEach(function (r) {
   var pred = fit.beta[0] + fit.beta[1] * log10(Math.max(1, r.tvl_usd)) + (fit.catFx[catOf(r)] !== undefined ? fit.catFx[catOf(r)] : fit.gm);
   var raw = Math.pow(10, pred);
   var ifL = Math.max(1, Math.round(Math.min(Math.max(raw, Math.max(1, 0.002 * r.tvl_usd)), 5 * r.tvl_usd)));
   var prow = { age: r.age_days == null ? 365 : r.age_days, tvl: r.tvl_usd, chg: r.change_7d, nCh: chainsOf(r).length, fam: famOf(r.slug), slugLen: r.slug.length, cat: catOf(r) };
   var dr = odRow(prow, st, of.base, of.rates), z = 0, i;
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
 var parts = [(totOk ? '✓' : '✗') + ' totals ' + fmtUsd(stored !== null ? stored : REFIT.total) + ' within 0.01% vs board.json (Δ ' + (dlt >= 0 ? '+' : '') + dlt.toFixed(4) + '%)' + (totOk ? '' : ' (recomputed ' + fmtUsd(REFIT.total) + ')')];
 var ckOk = ig && ig.checksum === REFIT.checksum;
 parts.push((ckOk ? '✓' : '✗') + ' checksum (FNV-1a) ' + REFIT.checksum + (ckOk ? '' : ' (stored ' + (ig ? ig.checksum : 'n/a') + ')'));
 var wl = ig && ig.watchlist_covered === (DATA.watchlist_size || 0) && DATA.watchlist_size;
 parts.push((wl ? '✓' : '✗') + ' watchlist ' + (ig ? ig.watchlist_covered : '?') + '/' + (DATA.watchlist_size || '?'));
 var lg = ig && LEDGER.length === ig.ledger_total && LEDGER.length;
 parts.push((lg ? '✓' : '✗') + ' ledger ' + LEDGER.length + '/' + (ig ? ig.ledger_total : '?'));
 el.innerHTML = '<strong>✓ recomputed in browser</strong> · ' + parts.join(' · ');
}
function applyFilters(list) {
 var q = state.q.trim().toLowerCase();
 return list.filter(function (r) {
  if (state.category !== 'all' && catOf(r) !== state.category) return false;
  if (state.chain !== 'all' && chainsOf(r).indexOf(state.chain) < 0) return false;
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
function farmCount() { var vc = (DATA.economics && DATA.economics.verdict_counts) || null; return vc ? (vc.FARM || 0) : 0; }
function renderSummary() {
 var med = median(ROWS.map(function (r) { return r.implied_value_usd; }));
 var vc = (DATA.economics && DATA.economics.verdict_counts) || null;
 var od = DATA.odds || null, vt = (DATA.value && Array.isArray(DATA.value.terms)) ? DATA.value.terms : [];
 var ot = (DATA.odds && Array.isArray(DATA.odds.terms)) ? DATA.odds.terms : [];
 var vk = vt.filter(function (t) { return t.tag === 'kept'; }).length;
 var ok = ot.filter(function (t) { return t.tag === 'kept'; }).length;
 var cov = (DATA.value && DATA.value.coverage) || {};
 var cards = [
  ['LOO miss', '×' + (DATA.validation && DATA.validation.loo ? DATA.validation.loo.median_miss_factor.toFixed(2) : '—'), '128 peers'],
  ['Range honesty', Math.round(cov.p25_75 || 0) + '% / ' + Math.round(cov.p10_90 || 0) + '%', 'P25–P75 / P10–P90'],
  ['Token odds', od && typeof od.auc_oof === 'number' ? 'AUC ' + od.auc_oof.toFixed(3) : 'no odds model', od && typeof od.brier_oof === 'number' ? 'Brier ' + od.brier_oof.toFixed(3) + ' · WF ' + od.brier_wf.toFixed(3) : ''],
  ['Terms kept', vk + '/' + vt.length + ' value · ' + ok + '/' + ot.length + ' odds', 'kept terms'],
  ['Farm verdicts', farmCount() + ' FARM of ' + ROWS.length, (vc ? (vc.MARGINAL || 0) + ' marginal · ' + (vc.SKIP || 0) + ' skip' : '')],
  ['Watchlist', (DATA.watchlist_size || 0) + ' / ' + (DATA.watchlist_size || 0), 'median implied ' + fmtUsd(med)],
 ];
 $('cards').innerHTML = cards.map(function (c) { return '<div><dt>' + c[0] + '</dt><dd>' + c[1] + '<small>' + c[2] + '</small></dd></div>'; }).join('');
 $('meta-asof').textContent = 'Snapshot ' + (DATA.as_of || 'n/a');
 $('meta-source').textContent = DATA.source || '';
 $('meta-model').textContent = DATA.model_version || 'ols';
 var opt = document.querySelector('#f-sort option[value="nethour"]');
 if (opt) opt.textContent = 'FARM verdicts (' + farmCount() + '/' + ROWS.length + ')';
 renderValidation();
 renderAcct();
 renderIntegrity();
}
function renderAcct() {
 var el = $('acct-bar');
 if (!el) return;
 var tok = LEDGER.filter(function (l) { return l.token; }).length, tot = LEDGER.length || 758, set = tot - ROWS.length - tok;
 function pc(n) { return (n / tot * 100).toFixed(1); }
 el.innerHTML = '<p><strong>' + tot + ' protocols = ' + ROWS.length + ' ranked + ' + tok + ' live-token + ' + set + ' set aside</strong> · set aside: 92 above floor · 36 category · 9 versioned · 5 wrapped</p>'
  + '<div class="acct-bar"><i style="width:' + pc(ROWS.length) + '%;background:var(--accent)"></i><i style="width:' + pc(tok) + '%;background:var(--teal)"></i><i style="width:' + pc(set) + '%;background:var(--red)"></i></div>';
}
function renderValidation() {
 var ol = DATA.ols || {}, b = Array.isArray(ol.beta) ? ol.beta : [];
 var cv = (DATA.coefficients && DATA.coefficients.value) || null;
 var vse = (cv && Array.isArray(cv.se)) ? cv.se : null;
 function bs(i) { var v = b[i].toFixed(2); return v + ((vse && typeof vse[i] === 'number') ? ' ± ' + vse[i].toFixed(2) : ''); }
 var f = 'Implied = if-launches × odds — OLS on 128 peers · logistic on 542 peers · TVL, 7-day growth, no-token age.';
 if (b.length === 2) f = 'log10(mcap) = ' + bs(0) + ' + ' + bs(1) + '·log10(TVL) + category effect · R² ' + (typeof ol.r2 === 'number' ? ol.r2.toFixed(4) : '—');
 $('valid-strip').innerHTML = '<strong>Model</strong> — ' + esc(f);
}
function collectOptions() {
 var cats = {}, chains = {};
 ROWS.forEach(function (r) { cats[catOf(r)] = 1; chainsOf(r).forEach(function (c) { chains[c] = 1; }); });
 function fill(sel, values, allLabel) {
  sel.innerHTML = '<option value="all">' + allLabel + '</option>' + values.map(function (v) { return '<option value="' + esc(v) + '">' + esc(v) + '</option>'; }).join('');
 }
 fill($('f-cat'), Object.keys(cats).sort(), 'All categories');
 fill($('f-chain'), Object.keys(chains).sort(), 'All chains');
}
function readControls() {
 [['q', 'f-q'], ['category', 'f-cat'], ['chain', 'f-chain']].forEach(function (p) { state[p[0]] = $(p[1]).value; });
}
function clearFilter(key) {
 if (key === 'sort') { state.sort = 'implied'; state.dir = -1; renderBoard(); return; }
 var map = { q: 'f-q', category: 'f-cat', chain: 'f-chain' };
 var el = map[key] ? $(map[key]) : null;
 if (el) el.value = el.tagName === 'SELECT' ? 'all' : '';
 readControls(); renderBoard();
}
function renderChips() {
 var specs = [['q', state.q.trim() ? 'Text: "' + state.q.trim() + '"' : ''], ['category', state.category !== 'all' ? 'Category: ' + state.category : ''], ['chain', state.chain !== 'all' ? 'Chain: ' + state.chain : '']];
 var chips = specs.filter(function (sp) { return sp[1]; });
 if (state.sort === 'nethour') chips.push(['sort', 'FARM · net/hour']);
 $('chips').innerHTML = chips.length ? chips.map(function (ch) { return '<span class="chip">' + esc(ch[1]) + '<button type="button" data-chip="' + ch[0] + '">×</button></span>'; }).join('') : '';
}
function resetFilters() {
 $('f-q').value = '';
 $('f-cat').value = 'all'; $('f-chain').value = 'all';
 state.sort = 'implied'; state.dir = -1;
 readControls(); renderBoard();
}
var COLS = [['rank', 'Rank'], ['name', 'Protocol'], ['tvl', 'TVL'], ['age', 'No-token age'], ['odds', 'Token odds'], ['iflaunch', 'If launches'], ['implied', 'Implied'], ['verdict', 'Verdict'], ['nethour', 'Net/hour (before carry)']];
function oddsBar(o) {
 if (o === null) return '<span style="color:var(--muted)">n/a</span>';
 return '<div class="odds"><span class="num">' + (o * 100).toFixed(1) + '%</span><div class="track"><i style="left:0;width:' + Math.max(1, o * 100).toFixed(1) + '%"></i></div></div>';
}
function rankCell(r) {
 var rr = (typeof r.rank_lo === 'number' && typeof r.rank_hi === 'number') ? ' [' + r.rank_lo + '–' + r.rank_hi + ']' : '';
 return '<span class="num">#' + r.rank + rr + '</span>';
}
function renderBoard() {
 readControls();
 var filtered = applyFilters(ROWS), sorted = sortRows(filtered), farmView = state.sort === 'nethour', nFarm = 0;
 if (farmView) {
  var farms = sorted.filter(function (r) { return econOf(r).verdict === 'FARM'; });
  var marg = sorted.filter(function (r) { return econOf(r).verdict === 'MARGINAL'; }).slice(0, 5);
  nFarm = farms.length;
  sorted = farms.concat(marg);
 }
 $('board-head').innerHTML = COLS.map(function (c) {
  var sa = state.sort === c[0] ? ' aria-sort="' + (state.dir < 0 ? 'descending' : 'ascending') + '"' : '';
  return '<th' + sa + '><button type="button" data-sort="' + c[0] + '">' + c[1] + '</button></th>';
 }).join('');
 var body = $('board-body');
 if (!sorted.length) { body.innerHTML = ''; $('board-empty').hidden = false; }
 else {
  $('board-empty').hidden = true;
  body.innerHTML = sorted.map(function (r, ix) {
   var e = econOf(r);
   var sep = farmView && ix === nFarm ? '<tr class="sep-row"><td colspan="9">Closest marginals — just below the $25/h hurdle</td></tr>' : '';
   var w = '';
   if (farmView && e.verdict === 'MARGINAL') {
    var p = [];
    if (e.netPerHour < 25) p.push('under $25/h by $' + (25 - e.netPerHour).toFixed(2) + '/h');
    if (e.netAfter <= 0) p.push('fails T-bill by $' + (-e.netAfter).toFixed(2));
    w = '<br><span style="font-size:11px;color:var(--muted)">' + p.join(' · ') + '</span>';
   }
   return sep + '<tr data-slug="' + esc(r.slug) + '">'
    + '<td>' + rankCell(r) + '</td>'
    + '<td><div class="name"><b>' + esc(r.name) + '</b><span>' + esc(r.slug) + '</span></div></td>'
    + '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>'
    + '<td class="num">' + fmtAge(r.age_days) + '</td>'
    + '<td>' + oddsBar(oddsOf(r)) + '</td>'
    + '<td class="num">' + fmtUsd(ifLof(r)) + '</td>'
    + '<td class="num"><b>' + fmtUsd(r.implied_value_usd) + '</b></td>'
    + '<td><span class="verdict v-' + e.verdict + '">' + e.verdict + '</span></td>'
    + '<td class="num ' + (e.netPerHour >= 0 ? 'pos' : 'neg') + '">' + fmtPerHour(e.netPerHour) + w + '</td></tr>';
  }).join('');
 }
 $('count').textContent = sorted.length + '/' + ROWS.length + ' rows';
 var sumImpl = 0, farmN = 0, nphs = [];
 sorted.forEach(function (r) { sumImpl += r.implied_value_usd || 0; var e = econOf(r); nphs.push(e.netPerHour); if (e.verdict === 'FARM') farmN++; });
 $('agg').innerHTML = 'Implied <b>' + fmtUsd(sumImpl) + '</b> · Median net <b>' + fmtPerHour(median(nphs)) + '</b> · FARM <b>' + farmN + '</b>';
 var hero = $('farm-hero');
 if (hero) {
  if (farmView) {
   hero.hidden = false;
   var vc = { FARM: 0, MARGINAL: 0, SKIP: 0 }, wl = 0, netPay = 0;
   sorted.forEach(function (r) { var e2 = econOf(r); vc[e2.verdict]++; if (r.tvl_usd >= 5e7) wl++; if (e2.verdict === 'FARM') netPay += e2.netAfter; });
   var kpi = function (a, b, c) { return '<div><dt>' + a + '</dt><dd>' + b + '<small>' + c + '</small></dd></div>'; };
   hero.innerHTML = '<dl class="cards">'
    + kpi('Implied in view', fmtUsd(sumImpl), sorted.length + ' rows')
    + kpi('On watchlist', wl + ' of ' + sorted.length, 'TVL ≥ $50M')
    + kpi('Net that pays', '$' + netPay.toFixed(0), 'after carry, FARM rows')
    + kpi('Median net/hour', fmtPerHour(median(nphs)), 'before carry')
    + kpi('FARM · MARGINAL · SKIP', vc.FARM + ' · ' + vc.MARGINAL + ' · ' + vc.SKIP, 'in view')
    + kpi('Median TVL', fmtUsd(median(sorted.map(function (r) { return r.tvl_usd; }))), 'in view')
    + '</dl>'
    + '<div class="sandbox" style="margin-top:10px"><label>Deposit <b>' + (state.dep ? '$' + state.dep.toLocaleString('en-US') : 'standard') + '</b><span><button type="button" class="btn" data-dep="1000">$1k</button> <button type="button" class="btn" data-dep="5000">$5k</button> <button type="button" class="btn" data-dep="25000">$25k</button> <button type="button" class="btn" data-dep="0">Std</button></span></label>'
    + '<label>Drop to users <select id="fs-drop"><option value="0.05">5%</option><option value="0.075">7.5%</option><option value="0.1">10%</option></select></label>'
    + '<label>Weeks <select id="fs-wks"><option value="8">8</option><option value="12">12</option><option value="26">26</option></select></label></div>'
    + '<p style="color:var(--muted);font-size:12px;margin-top:6px">Sandbox re-prices board rows only; detail uses standard deposit.</p>';
   $('fs-drop').value = String(state.drop || 0.075);
   $('fs-wks').value = String(state.wks || 12);
   hero.querySelectorAll('[data-dep]').forEach(function (b) { b.addEventListener('click', function () { state.dep = +b.getAttribute('data-dep'); renderBoard(); }); });
   $('fs-drop').addEventListener('change', function () { state.drop = parseFloat(this.value); renderBoard(); });
   $('fs-wks').addEventListener('change', function () { state.wks = parseInt(this.value, 10); renderBoard(); });
  }
  else hero.hidden = true;
 }
 syncSortSelect();
 renderChips();
}
function syncSortSelect() {
 var sel = $('f-sort');
 if (!sel) return;
 var M = { implied: 'implied', nethour: 'nethour', odds: 'odds', age: 'age', tvl: 'tvl' };
 sel.value = state.sort === 'rank' ? (state.dir > 0 ? 'rank' : 'other') : (M[state.sort] && state.dir < 0 ? M[state.sort] : 'other');
}
function sizeCurveSvg(r) {
 var peers = (DATA.train && Array.isArray(DATA.train.value_peers)) ? DATA.train.value_peers : [];
 var pts = peers.map(function (p) { return { tvl: p[1], mcap: p[5] }; }).filter(function (c) { return c.tvl && c.mcap; });
 var beta = (DATA.ols || {}).beta || [], model = (r.model && typeof r.model === 'object') ? r.model : {};
 if (pts.length < 2 || beta.length !== 2) return '';
 var xs = pts.map(function (c) { return log10(c.tvl); }).concat([log10(r.tvl_usd)]);
 var ys = pts.map(function (c) { return log10(c.mcap); }).concat([log10(ifLof(r))]);
 var x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs), y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
 var px = (x1 - x0) * 0.08 || 0.1, py = (y1 - y0) * 0.08 || 0.1;
 x0 -= px; x1 += px; y0 -= py; y1 += py;
 var W = 560, H = 260, L = 52, R = 14, T = 10, B = 36;
 function X(v) { return L + ((v - x0) / (x1 - x0)) * (W - L - R); }
 function Y(v) { return T + (1 - (v - y0) / (y1 - y0)) * (H - T - B); }
 var inter = beta[0] + (typeof model.category_effect === 'number' ? model.category_effect : 0);
 var s = '<svg viewBox="0 0 ' + W + ' ' + H + '">';
 s += '<line x1="' + X(x0).toFixed(1) + '" y1="' + Y(inter + beta[1] * x0).toFixed(1) + '" x2="' + X(x1).toFixed(1) + '" y2="' + Y(inter + beta[1] * x1).toFixed(1) + '" stroke="#f0b429" stroke-width="2"/>';
 pts.forEach(function (c) { s += '<circle cx="' + X(log10(c.tvl)).toFixed(1) + '" cy="' + Y(log10(c.mcap)).toFixed(1) + '" r="3" fill="#7aa7ff"/>'; });
 var px2 = X(log10(r.tvl_usd)), py2 = Y(log10(ifLof(r)));
 s += '<circle cx="' + px2.toFixed(1) + '" cy="' + py2.toFixed(1) + '" r="7" fill="#f0b429" stroke="#0b0f17" stroke-width="2"/>';
 s += '<text x="' + Math.min(px2 + 10, W - 160).toFixed(1) + '" y="' + Math.max(py2 - 10, 14).toFixed(1) + '" fill="#f0b429" font-size="12" font-weight="700">' + esc(r.name) + '</text>';
 return s + '</svg>';
}
function sensitivityTable(r) {
 var e = econOf(r), gas = e.cost;
 var be = (gas + e.carry) * Math.max(1, r.tvl_usd) / Math.max(1, r.implied_value_usd * e.deposit) * 100;
 var rows = [0.025, 0.075, 0.15].map(function (sh) {
  var net = sh * r.implied_value_usd * e.deposit / Math.max(1, r.tvl_usd) - gas - e.carry;
  return '<tr><td class="num">' + (sh * 100) + '% drop share</td><td class="num ' + (net >= 0 ? 'pos' : 'neg') + '">' + (net < 0 ? '-$' : '+$') + Math.abs(net).toFixed(0) + '</td></tr>';
 }).join('');
 return '<p>Break-even drop share: <b>' + be.toFixed(1) + '%</b>.</p>'
  + '<div class="table-wrap"><table class="sens"><thead><tr><th>Scenario (deposit $' + e.deposit.toLocaleString('en-US') + ')</th><th class="num">Net after carry</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
}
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
  ['Carry', '$' + carry.toFixed(2)],
  ['Net after carry', (netAfter < 0 ? '-$' : '+$') + Math.abs(netAfter).toFixed(2)],
  ['Net / hour', fmtPerHour(nph)],
  ['Verdict', '<span class="verdict v-' + verdict + '">' + verdict + '</span>']
 ].map(function (c) { return '<div><dt>' + c[0] + '</dt><dd>' + c[1] + '</dd></div>'; }).join('');
}
function ladderHtml(r) {
 var b = (DATA.ols || {}).beta || [], m = r.model || {};
 if (b.length !== 2 || typeof m.size_log10 !== 'number') return '';
 var rg = Math.pow(10, m.size_log10), ifl = ifLof(r), od = oddsOf(r), ce = typeof m.category_effect === 'number' ? m.category_effect : 0;
 function bw(v) { var hi = log10(Math.max(r.tvl_usd, 1000001)); return (8 + 92 * (log10(Math.max(v, 1e6)) - 6) / Math.max(0.1, hi - 6)).toFixed(0); }
 function bar(a, v, t) { return '<div class="lr"><span>' + a + '</span><span class="bar"><i style="width:' + bw(v) + '%"></i></span><b>' + t + '</b></div>'; }
 var s = '<h3>How the figure is made</h3><div class="lad">'
  + bar('TVL', r.tvl_usd, fmtUsd(r.tvl_usd))
  + bar('Size curve', rg, '×' + (rg / r.tvl_usd).toFixed(3) + ' · ' + fmtUsd(rg))
  + bar('Category', ifl, '×' + Math.pow(10, ce).toFixed(2) + ' · ' + fmtUsd(ifl))
  + bar('Token odds', r.implied_value_usd, '×' + (od === null ? '—' : od.toFixed(2)) + ' · ' + fmtUsd(r.implied_value_usd))
  + '</div><p style="color:var(--muted);font-size:12px;margin-top:6px">Log scale. R² ' + (typeof m.r2 === 'number' ? m.r2.toFixed(2) : '—') + ' · cat peers ' + (m.peer_category_count || 0) + ' · stage ' + (DATA.odds ? DATA.odds.stage : '?') + ' · AUC ' + (DATA.odds && typeof DATA.odds.auc_oof === 'number' ? DATA.odds.auc_oof.toFixed(3) : '—') + '.</p>';
 var oc = r.odds_components;
 if (oc) {
  var sum = 0;
  s += '<div class="table-wrap"><table class="sens"><tbody>';
  [['Constant', 'constant'], ['Age', 'age'], ['Size', 'size'], ['Growth', 'growth'], ['Category', 'category'], ['Family', 'family']].forEach(function (kv) {
   var v = typeof oc[kv[1]] === 'number' ? oc[kv[1]] : 0;
   sum += v;
   s += '<tr><td>Logit · ' + kv[0] + '</td><td class="num">' + (v >= 0 ? '+' : '') + v.toFixed(2) + '</td><td class="num">' + (sum >= 0 ? '+' : '') + sum.toFixed(2) + '</td></tr>';
  });
  s += '<tr><td>Odds</td><td class="num">logit ' + sum.toFixed(2) + '</td><td class="num">' + (od === null ? '—' : (od * 100).toFixed(1) + '%') + '</td></tr></tbody></table></div>';
 }
 return s;
}
function scenHtml(r) {
 if (!FIT2) return '';
 var ag = r.age_days == null ? 365 : r.age_days, base = r.implied_value_usd;
 function imp(tvl, age, chg) {
  var pred = FIT2.beta[0] + FIT2.beta[1] * log10(Math.max(1, tvl)) + (FIT2.catFx[catOf(r)] !== undefined ? FIT2.catFx[catOf(r)] : FIT2.gm);
  var ifl = Math.max(1, Math.round(Math.min(Math.max(Math.pow(10, pred), Math.max(1, 0.002 * tvl)), 5 * tvl)));
  var pr = { age: age, tvl: tvl, chg: chg, nCh: chainsOf(r).length, fam: famOf(r.slug), slugLen: r.slug.length, cat: catOf(r) };
  var dr = odRow(pr, FIT2.st, FIT2.base, FIT2.rates), z = 0, i;
  for (i = 0; i < dr.length; i++) z += FIT2.ob[i] * dr[i];
  return Math.max(1, Math.round(ifl * sig(z)));
 }
 var sc = [['TVL halves', imp(r.tvl_usd / 2, ag, r.change_7d)], ['TVL doubles', imp(r.tvl_usd * 2, ag, r.change_7d)], ['7-day +20%', imp(r.tvl_usd, ag, (r.change_7d || 0) + 20)], ['7-day −20%', imp(r.tvl_usd, ag, (r.change_7d || 0) - 20)], ['One more year, no token', imp(r.tvl_usd, ag + 365, r.change_7d)]];
 return '<h3>If its record changed</h3><div class="table-wrap"><table class="sens"><tbody>'
  + sc.map(function (s) { return '<tr><td>' + s[0] + '</td><td class="num">' + fmtUsd(s[1]) + '</td><td class="num">×' + (s[1] / base).toFixed(2) + ' vs today</td></tr>'; }).join('')
  + '</tbody></table></div>'
  + '<p style="color:var(--muted);font-size:12px">Growth beta -1.43: higher growth lowers odds.</p>';
}
function renderDetail(slug) {
 state.dep = state.drop = state.wks = 0;
 var r = rowBySlug(slug);
 if (!r) return;
 var conf = typeof r.confidence === 'string' ? r.confidence.toUpperCase() : '';
 var steps = Array.isArray(r.farm_steps) ? r.farm_steps.map(function (s) { return typeof s === 'string' ? s : (s.text || ''); }).filter(function (s) { return s; }) : [];
 var comps = Array.isArray(r.comparables) ? r.comparables.map(function (c) { if (typeof c === 'string') return { name: c, slug: c, tvl: null, mcap: null }; return { name: c.name || c.slug || 'peer', slug: c.slug || '', tvl: typeof c.tvl_usd === 'number' ? c.tvl_usd : null, mcap: typeof c.mcap_usd === 'number' ? c.mcap_usd : null }; }) : [];
 var model = (r.model && typeof r.model === 'object') ? r.model : {}, risks = Array.isArray(r.risk_flags) ? r.risk_flags : [], e = econOf(r), pc = model.peer_category_count || 0;
 var band = typeof r.implied_low_usd === 'number' && typeof r.implied_high_usd === 'number' ? [r.implied_low_usd, r.implied_high_usd] : null, h = '';
 h += '<h2 id="detail-title">' + esc(r.name) + '</h2>';
 h += '<p class="sub">' + esc(catOf(r)) + ' on ' + esc(chainsOf(r).join(', ') || 'an unnamed chain') + ' · slug ' + esc(r.slug) + ' · no token on record</p>';
 h += '<dl class="detail-grid">' + [
  ['TVL', fmtUsd(r.tvl_usd)],
  ['If launches', fmtUsd(ifLof(r))],
  ['Token odds', oddsOf(r) === null ? 'n/a' : (oddsOf(r) * 100).toFixed(2) + '%'],
  ['Implied value', '<span class="big-value">' + fmtUsd(r.implied_value_usd) + '</span>'],
  ['Verdict', '<span class="verdict v-' + e.verdict + '">' + e.verdict + '</span>'],
  ['Net / hour', fmtPerHour(e.netPerHour)],
 ].map(function (c) { return '<div><dt>' + c[0] + '</dt><dd>' + c[1] + '</dd></div>'; }).join('') + '</dl>'
  + '<p style="color:var(--muted);font-size:13px;margin-top:10px">P25–P75 ' + (band ? fmtUsd(band[0]) + ' – ' + fmtUsd(band[1]) : 'n/a') + ' · coverage ' + (conf || '–') + ' (' + pc + ' peer' + (pc === 1 ? '' : 's') + ') · 7-day ' + fmtPct(r.change_7d) + ' · age ' + fmtAge(r.age_days) + ' · deposit $' + e.deposit.toLocaleString('en-US') + '.</p>';
 var farmbox = '<div class="farmbox"><h3>Farm plan — <span class="verdict v-' + e.verdict + '">' + e.verdict + '</span></h3><dl class="detail-grid">'
  + [['Expected drop', '$' + e.gross.toFixed(2)], ['Fees', '$' + e.cost.toFixed(2)], ['Carry', '$' + e.carry.toFixed(2)], ['Net after carry', (e.netAfter < 0 ? '-$' : '+$') + Math.abs(e.netAfter).toFixed(2)], ['Net / hour', fmtPerHour(e.netPerHour)], ['Pays-from ticket', (typeof r.pays_from_ticket_usd === 'number' ? fmtUsd(r.pays_from_ticket_usd) : 'none')], ['Breakeven odds', (typeof r.breakeven_odds === 'number' ? r.breakeven_odds.toFixed(2) : 'n/a')], ['Deposit', '$' + e.deposit.toLocaleString('en-US')]].map(function (c) { return '<div><dt>' + c[0] + '</dt><dd>' + c[1] + '</dd></div>'; }).join('') + '</dl>'
  + '<p style="color:var(--muted);font-size:12px;margin-top:6px">Pays-from = smallest deposit clearing $25/h + carry; breakeven = odds needed to FARM at this deposit (&gt;1: never). Steps use the $' + r.capital_usd + ' minimum capital; verdict uses the standard deposit.</p></div>';
 var left = ladderHtml(r) + scenHtml(r);
 var sc = sizeCurveSvg(r);
 left += '<h3>Size curve</h3>';
 if (sc) {
  left += '<div style="max-width:560px">' + sc + '</div>'
   + '<p style="color:var(--muted);font-size:12px;margin-top:6px">OLS line; dot = ' + esc(r.name) + '.</p>';
 } else left += '<p style="color:var(--muted)">Size curve unavailable.</p>';
 left += '<h3>Sensitivity</h3>' + sensitivityTable(r);
 var ob = (DATA.ols || {}).beta || [];
 left += '<h3>Nearest traded peers</h3>';
 if (comps.length) {
  left += '<div class="table-wrap"><table><thead><tr><th>Peer</th><th class="num">TVL</th><th class="num">Market cap</th><th class="num">Miss</th></tr></thead><tbody>'
   + comps.map(function (c) { var pr = ob.length === 2 && c.tvl ? Math.pow(10, ob[0] + ob[1] * log10(c.tvl)) : null, ms = pr && c.mcap ? Math.max(c.mcap / pr, pr / c.mcap) : null; return '<tr><td><b>' + esc(c.name) + '</b> <span style="color:var(--muted);font-size:12px">' + esc(c.slug) + '</span></td><td class="num">' + fmtUsd(c.tvl) + '</td><td class="num">' + fmtUsd(c.mcap) + '</td><td class="num">' + (ms ? '×' + ms.toFixed(2) : '—') + '</td></tr>'; }).join('') + '</tbody></table></div>';
 } else left += '<p style="color:var(--muted)">No comparables in this dataset.</p>';
 var right = farmbox;
 right += '<h3 id="farm-plan">Farm plan — ' + steps.length + ' steps</h3>';
 if (steps.length) {
  right += '<ol class="steps">' + steps.map(function (s) {
   var at = s.indexOf(' Cost: '), action = at >= 0 ? s.slice(0, at) : s, tail = at >= 0 ? s.slice(at + 1) : '';
   return '<li><b>' + esc(action) + '</b>' + (tail ? '<span class="cost">' + esc(tail) + '</span>' : '') + '</li>';
  }).join('') + '</ol>';
 } else right += '<p style="color:var(--muted)">No farm plan in this dataset.</p>';
 right += '<p style="color:var(--muted);font-size:13px;margin-top:10px">Cadence: weekly; hold ' + (typeof r.hold_days === 'number' ? r.hold_days : (r.age_days == null ? 30 : r.age_days < 180 ? 60 : r.age_days < 365 ? 45 : 30)) + '+ days. Never pay to claim.</p>';
 var dr = (DATA.economics && DATA.economics.exit_trigger_weekly_drop_pct) || -16.98;
 right += '<p style="color:var(--muted);font-size:13px;margin-top:6px">Exit trigger: exit if TVL falls to ' + (typeof r.exit_trigger_tvl_usd === 'number' ? fmtUsd(r.exit_trigger_tvl_usd) : 'n/a') + ' (a ' + dr.toFixed(2) + '% week, 5th percentile of 7-day changes).</p>';
 right += '<h3>What-if sandbox</h3>'
  + '<div class="sandbox"><label>Deposit <b id="sb-dep-v"></b><input type="range" id="sb-dep" min="1000" max="15000" step="500" value="' + e.deposit + '"></label>'
  + '<label>Drop share <b id="sb-drop-v"></b><input type="range" id="sb-drop" min="1" max="15" step="0.5" value="7.5"></label>'
  + '<label>Horizon <b id="sb-wks-v"></b><input type="range" id="sb-wks" min="4" max="26" step="1" value="12"></label></div>'
  + '<dl class="detail-grid" id="sb-out"></dl>';
 h += '<div class="d2"><div>' + left + '</div><div>' + right + '</div></div>';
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
function calibSvg() {
 var cal = DATA.calibration || null;
 if (!cal || !Array.isArray(cal.bins) || !cal.bins.length) return '';
 var W = 560, H = 260, L = 44, R = 14, T = 12, B = 34;
 function X(v) { return L + v * (W - L - R); }
 function Y(v) { return T + (1 - v) * (H - T - B); }
 var s = '<svg viewBox="0 0 ' + W + ' ' + H + '">';
 s += '<line x1="' + X(0) + '" y1="' + Y(0) + '" x2="' + X(1) + '" y2="' + Y(1) + '" stroke="#f0b429" stroke-width="1.5" stroke-dasharray="5,4"/>';
 cal.bins.forEach(function (b) {
  if (typeof b.pred !== 'number' || typeof b.actual !== 'number') return;
  s += '<circle cx="' + X(Math.max(0, Math.min(1, b.pred))).toFixed(1) + '" cy="' + Y(Math.max(0, Math.min(1, b.actual))).toFixed(1) + '" r="' + (3 + Math.min(7, (b.n || 0) / 8)).toFixed(1) + '" fill="#2dd4bf" fill-opacity="0.85"/>';
 });
 s += '<text x="' + (W / 2) + '" y="' + (H - 4) + '" fill="#93a0b8" font-size="11" text-anchor="middle">Predicted odds</text>';
 s += '<text x="12" y="14" fill="#93a0b8" font-size="11">Actual rate</text></svg>';
 return s;
}
function courtsHtml(which) {
 function tbl(title, head, rows) {
  return '<h3>' + title + '</h3><div class="table-wrap"><table class="sens"><thead><tr>' + head.map(function (h) { return '<th' + (h.n ? ' class="num"' : '') + '>' + h.t + '</th>'; }).join('') + '</tr></thead><tbody>'
   + rows + '</tbody></table></div>';
 }
 function bse(c, ix) { if (!c || !Array.isArray(c.beta) || !Array.isArray(c.se) || ix < 0 || ix >= c.beta.length) return '—'; return c.beta[ix].toFixed(2) + ' ± ' + c.se[ix].toFixed(2); }
 if (which === 'value') {
  var vt = (DATA.value && Array.isArray(DATA.value.terms)) ? DATA.value.terms : null;
  if (!vt) return '';
  var cv2 = (DATA.coefficients && DATA.coefficients.value) || null;
  function vix(name) { return (cv2 && Array.isArray(cv2.features)) ? cv2.features.indexOf(name) : -1; }
  var cov = (DATA.value && DATA.value.coverage) || {}, rh = (DATA.validation && DATA.validation.range_honesty) || null;
  return tbl('Value terms — 128 peers', [{ t: 'Term' }, { t: 'LOO miss', n: 1 }, { t: 'WF miss', n: 1 }, { t: 'RMSE', n: 1 }, { t: 'β ± SE', n: 1 }, { t: 'Tag' }],
   vt.map(function (t) { return '<tr><td>' + esc(t.name || '') + '</td><td class="num">×' + (typeof t.miss === 'number' ? t.miss.toFixed(2) : '—') + '</td><td class="num">×' + (typeof t.wf_median_miss === 'number' ? t.wf_median_miss.toFixed(2) : '—') + '</td><td class="num">' + (typeof t.rmse === 'number' ? t.rmse.toFixed(3) : '—') + '</td><td class="num">' + bse(cv2, vix(t.name)) + '</td><td>' + (t.tag === 'kept' ? 'kept — helps' : t.tag === 'dropped' ? 'dropped — no gain' : esc(t.tag || '')) + '</td></tr>'; }).join(''))
  + '<p style="color:var(--muted);font-size:12px">Sequential additions; kept if LOO + a WF protocol improve. β ± SE: OLS SEs, df 126.</p>'
  + tbl('Range honesty', [{ t: 'Band' }, { t: 'Stated', n: 1 }, { t: 'Measured', n: 1 }],
   '<tr><td>P25–P75 band</td><td class="num">50%</td><td class="num">' + Math.round(cov.p25_75 || 0) + '%</td></tr>'
   + '<tr><td>P10–P90 band</td><td class="num">80%</td><td class="num">' + Math.round(cov.p10_90 || 0) + '%</td></tr>'
   + '<tr><td>In own 80% interval (LOO)</td><td class="num">' + (rh ? rh.in_range + ' / ' + rh.n : '—') + '</td><td class="num">' + (rh ? Math.round(rh.pct_in_range) + '%' : '—') + '</td></tr>')
  + '<p style="color:var(--muted);font-size:12px">Bands = OLS LOO residuals.</p>';
 }
 var ot = (DATA.odds && Array.isArray(DATA.odds.terms)) ? DATA.odds.terms : null;
 if (!ot) return '';
 var co = (DATA.coefficients && DATA.coefficients.odds) || null;
 return tbl('Odds terms — 542 peers', [{ t: 'Term' }, { t: 'Brier', n: 1 }, { t: 'AUC', n: 1 }, { t: 'WF Brier', n: 1 }, { t: 'β ± SE', n: 1 }, { t: 'Tag' }],
  ot.map(function (t, ix) { return '<tr><td>' + esc(t.name || '') + '</td><td class="num">' + (typeof t.brier === 'number' ? t.brier.toFixed(3) : '—') + '</td><td class="num">' + (typeof t.auc === 'number' ? t.auc.toFixed(3) : '—') + '</td><td class="num">' + (typeof t.wf_brier === 'number' ? t.wf_brier.toFixed(3) : '—') + '</td><td class="num">' + bse(co, ix) + '</td><td>' + (t.tag === 'kept' ? 'kept — Brier↓ AUC↑' : t.tag === 'rejected' ? 'rejected — no gain' : esc(t.tag || '')) + '</td></tr>'; }).join(''))
  + '<p style="color:var(--muted);font-size:12px">OOF 5-fold by slug hash; WF 0.220 / 0.752; rolling WF 0.218 / 0.719. β ± SE: penalised Hessian (λ=1).</p>';
}
function valueScatter() {
 var peers = (DATA.train && Array.isArray(DATA.train.value_peers)) ? DATA.train.value_peers : [];
 var beta = (DATA.ols || {}).beta || [];
 if (peers.length < 2 || beta.length !== 2) return '';
 var pts = peers.map(function (p) { return { x: log10(p[1]), y: log10(p[5]), nw: p[3] != null && p[3] < 365 }; }).filter(function (c) { return isFinite(c.x) && isFinite(c.y); });
 if (pts.length < 2) return '';
 var xs = pts.map(function (c) { return c.x; }), ys = pts.map(function (c) { return c.y; });
 var x0 = Math.min.apply(null, xs) - 0.5, x1 = Math.max.apply(null, xs) + 0.5, y0 = Math.min.apply(null, ys) - 0.5, y1 = Math.max.apply(null, ys) + 0.5;
 var W = 520, H = 240, L = 46, R = 10, T = 8, B = 30;
 function X(v) { return L + ((v - x0) / (x1 - x0)) * (W - L - R); }
 function Y(v) { return T + (1 - (v - y0) / (y1 - y0)) * (H - T - B); }
 var s = '<h3>Value scatter — 128 traded peers</h3><div style="max-width:520px"><svg viewBox="0 0 ' + W + ' ' + H + '">';
 s += '<line x1="' + X(x0).toFixed(1) + '" y1="' + Y(beta[0] + beta[1] * x0).toFixed(1) + '" x2="' + X(x1).toFixed(1) + '" y2="' + Y(beta[0] + beta[1] * x1).toFixed(1) + '" stroke="#f0b429" stroke-width="2"/>';
 pts.forEach(function (c) { s += '<circle cx="' + X(c.x).toFixed(1) + '" cy="' + Y(c.y).toFixed(1) + '" r="3" fill="' + (c.nw ? '#f07f2e' : '#7aa7ff') + '"/>'; });
 s += '<text x="' + (W / 2) + '" y="' + (H - 4) + '" fill="#93a0b8" font-size="11" text-anchor="middle">TVL (log) vs market cap (log)</text></svg></div>';
 s += '<p style="color:var(--muted);font-size:12px">Blue = peers; orange = listed &lt;1y. Line = OLS.</p>';
 return s;
}
function cohortHtml() {
 var ch = DATA.odds && DATA.odds.cohorts, rows = '';
 if (!Array.isArray(ch) || ch.length !== 4 || typeof ch[0].n !== 'number') return '';
 rows = ch.map(function (c) { return '<tr><td>' + esc(c.label || c.band || '') + '</td><td class="num">' + c.n + '</td><td class="num">' + (typeof c.rate === 'number' ? (typeof c.recorded === 'number' ? c.recorded + ' (' + Math.round(c.rate * 100) + '%)' : Math.round(c.rate * 100) + '%') : '—') + '</td></tr>'; }).join('');
 return '<h3>Token odds by no-token age</h3><div class="table-wrap"><table class="sens"><thead><tr><th>Age band</th><th class="num">Peers</th><th class="num">Recorded %</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
}
function showMethod() {
 var od = DATA.odds || null, ob = '';
 if (od) ob = '<h3>Token odds</h3><p>Logistic odds ('
  + (od.peer_count || '?') + ' peers, base rate ' + (typeof od.base_rate === 'number' ? (od.base_rate * 100).toFixed(0) + '%' : '?')
  + '). OOF (5-fold) AUC ' + (od.auc_oof || '?') + ', Brier ' + (od.brier_oof || '?') + ' (walk-forward ' + (od.brier_wf || '?')
  + '). Shipped stage ' + (od.stage || '?')
  + '; rejected: ' + ((od.terms || []).filter(function (t) { return t.tag === 'rejected'; }).map(function (t) { return t.name; }).join(', ') || 'none') + ', kinship sibling+parent (TEST)'
  + '.</p>';
 var cal = calibSvg();
 $('method-body').innerHTML =
  '<p>Implied = <strong>OLS</strong> (log<sub>10</sub> mcap from log<sub>10</sub> TVL + category effect) × <strong>token odds</strong>. Ridge lost LOO ×3.93 vs ×3.33, WF ×3.51 vs ×2.77, rolling ×3.29 vs ×2.85; OLS adopted.</p>'
  + '<div class="m2"><div>'
  + courtsHtml('value')
  + valueScatter()
  + '</div><div>'
  + ob
  + courtsHtml('odds')
  + (cal ? '<h3>Odds calibration</h3><p style="color:var(--muted);font-size:13px">Decile bins; dashed = perfect.</p><div style="max-width:560px">' + cal + '</div>' : '')
  + cohortHtml()
  + '</div></div>'
  + '<h3>Range and data coverage</h3><p><strong>Grades A–D = data coverage, not value confidence:</strong> '
  + '<strong>A</strong> 12+ peers, effect &lt; 0.35 log<sub>10</sub>; '
  + '<strong>B</strong> 6+ peers, ≤1 missing field; <strong>C</strong> few peers; '
  + '<strong>D</strong> 2+ missing / extreme TVL (&ge;$10B, &lt;$5M). '
  + ((DATA.selection && DATA.selection.early_tier2_category_relaxed) || 22) + ' of 200 rows are tier 2 (category filter only); name filter kept.</p>'
  + '<h3>Farm economics</h3><p>Allocation = 7.5% &times; implied &times; deposit &divide; TVL; deposit 0.02% of TVL (cap $10K, floor $10); gas 18 tx; 2.5-5 h, 12 wks; carry 4%/12 wks. '
  + '<strong>FARM</strong>: net/h &ge; $25 and net clears carry; '
  + '<strong>MARGINAL</strong>: net &gt; 0; else <strong>SKIP</strong>. '
  + 'At $150/$100/$50: ' + (function (c) { return 'SKIP ' + c.SKIP + ' / MARGINAL ' + c.MARGINAL + ' / FARM ' + c.FARM; })(DATA.economics && DATA.economics.min_position_verdict_counts || { SKIP: 174, MARGINAL: 26, FARM: 0 }) + '.</p>'
  + '<h3>Limitations</h3><ul>'
  + '<li>Modest fit: R² 0.26; residual SD ~0.87 log<sub>10</sub>.</li>'
  + '<li>TVL is not value: bridges price below the line.</li></ul>'
  ;
}
function setView(v) {
 state.view = v;
 var board = v === 'board', method = v === 'method', detail = v === 'detail';
 document.querySelector('.hero').hidden = !board;
 $('filters').hidden = !board;
 $('board-panel').hidden = !board;
 $('method-panel').hidden = !method;
 $('detail-panel').hidden = !detail;
 [['tab-board', board || detail], ['tab-method', method]].forEach(function (t) { $(t[0]).setAttribute('aria-pressed', t[1] ? 'true' : 'false'); });
 if (method) showMethod();
 if (board) renderBoard();
}
function setTheme(t) { document.documentElement.setAttribute('data-theme', t); $('btn-theme').textContent = t === 'light' ? 'Dark theme' : 'Light theme'; }
function on(id, ev, fn) { $(id).addEventListener(ev, fn); }
function init() {
 if (!DATA) { $('board-empty').hidden = false; $('board-empty').textContent = 'No RADAR data loaded.'; $('count').textContent = '0 rows'; return; }
 REFIT = runRefit();
 collectOptions();
 renderSummary();
 renderBoard();
 on('f-q', 'input', renderBoard);
 ['f-cat', 'f-chain'].forEach(function (id) { on(id, 'change', renderBoard); });
 on('f-sort', 'change', function () { var v = $('f-sort').value; state.sort = v; state.dir = v === 'rank' ? 1 : -1; renderBoard(); });
 on('board-head', 'click', function (ev) {
  var b = ev.target.closest ? ev.target.closest('[data-sort]') : null;
  if (!b) return;
  var k = b.getAttribute('data-sort');
  if (state.sort === k) state.dir = -state.dir;
  else { state.sort = k; state.dir = (k === 'name' || k === 'verdict') ? 1 : -1; }
  renderBoard();
 });
 on('board-body', 'click', function (ev) {
  var tr = ev.target.closest ? ev.target.closest('tr[data-slug]') : null;
  if (tr) renderDetail(tr.getAttribute('data-slug'));
 });
 on('chips', 'click', function (ev) { var b = ev.target.closest ? ev.target.closest('[data-chip]') : null; if (b) clearFilter(b.getAttribute('data-chip')); });
 on('btn-reset', 'click', resetFilters);
 on('btn-csv', 'click', function () {
  var rows = sortRows(applyFilters(ROWS));
  var csv = 'rank,protocol,tvl_usd,odds,implied_usd,verdict,net_per_hour_usd\n' + rows.map(function (r) { var e = econOf(r); return [r.rank, '"' + r.name.replace(/"/g, '""') + '"', r.tvl_usd, oddsOf(r), r.implied_value_usd, e.verdict, e.netPerHour].join(','); }).join('\n');
  var a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = 'token-radar-board.csv'; a.click();
 });
 [['tab-board', 'board'], ['tab-method', 'method']].forEach(function (t) { on(t[0], 'click', function () { setView(t[1]); }); });
 on('btn-back', 'click', function () { setView('board'); });
 on('btn-theme', 'click', function () { setTheme(document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light'); });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
})();
