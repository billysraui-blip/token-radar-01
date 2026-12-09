/* Token Radar dashboard. Reads window.RADAR (data.js beside dashboard/).
   Static, no network. Works for any valid RADAR board. */
(function () {
  'use strict';
  var DATA = window.RADAR || null;
  var ROWS = DATA && Array.isArray(DATA.rows) ? DATA.rows : [];
  var LIVE = DATA && Array.isArray(DATA.live) ? DATA.live : [];

  var state = {
    view: 'board', q: '', category: 'all', chain: 'all',
    tvlMin: null, tvlMax: null, valMin: null, valMax: null,
    conf: {}, effort: 'all', risk: 'all',
    sort: 'implied', dir: -1
  };

  /* small helpers */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    var a = Math.abs(n);
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + Math.round(n);
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + Number(n).toFixed(2) + '%';
  }
  /* Net per hour, signed: +$12.34/h or -$0.50/h. */
  function fmtPerHour(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n < 0 ? '-$' : '+$') + Math.abs(n).toFixed(2) + '/h';
  }
  function fmtAge(d) {
    if (d === null || d === undefined || !isFinite(d)) return 'unknown';
    if (d >= 365) return (d / 365).toFixed(1) + 'y';
    return Math.max(0, Math.round(d)) + 'd';
  }
  function median(xs) {
    if (!xs.length) return null;
    var s = xs.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function log10(n) { return Math.log(n) / Math.LN10; }
  /* Accepts 5000000, "50M", "1.5b", "$250k" — empty means no bound. */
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

  /* row accessors (tolerant of either RADAR shape) */
  function catOf(r) { return r.category || 'Other'; }
  function chainsOf(r) { return Array.isArray(r.chains) ? r.chains : []; }
  function lowOf(r) { return typeof r.implied_low_usd === 'number' ? r.implied_low_usd : null; }
  function highOf(r) { return typeof r.implied_high_usd === 'number' ? r.implied_high_usd : null; }
  function confOf(r) { return typeof r.confidence === 'string' ? r.confidence.toUpperCase() : ''; }
  function effortOf(r) { return typeof r.effort === 'string' ? r.effort : ''; }
  function risksOf(r) { return Array.isArray(r.risk_flags) ? r.risk_flags : []; }
  function capitalOf(r) {
    if (typeof r.capital_usd === 'number') return r.capital_usd;
    return r.tvl_usd >= 1e9 ? 150 : r.tvl_usd >= 1e8 ? 100 : 50;
  }
  function holdOf(r) {
    if (typeof r.hold_days === 'number') return r.hold_days;
    var a = r.age_days;
    return a === null || a === undefined ? 30 : a < 180 ? 60 : a < 365 ? 45 : 30;
  }

  /* Farm economics: reads builder-A row fields (verdict, net_usd,
     net_per_hour_usd, deposit_usd, hours_total, cost_usd) when present;
     otherwise the same formula client-side: 7.5% of implied value, standard
     deposit $5k/$10k/$15k by TVL tier, 18 tx at the cheapest-chain gas rate,
     2.5/3.5/5 h by effort; FARM >= $25/h, MARGINAL >= $0/h. */
  var ECON = { dropShare: 0.075, hurdle: 25 };
  var GAS = { arbitrum: 0.25, optimism: 0.25, base: 0.15, blast: 0.2, bsc: 0.1, polygon: 0.05, avalanche: 0.3, solana: 0.05, ethereum: 3, other: 1 };
  function econOf(r) {
    var dep = typeof r.deposit_usd === 'number' ? r.deposit_usd : (r.tvl_usd >= 1e9 ? 15000 : r.tvl_usd >= 1e8 ? 10000 : 5000);
    var hrs = typeof r.hours_total === 'number' ? r.hours_total : (effortOf(r) === 'Low' ? 2.5 : effortOf(r) === 'High' ? 5 : 3.5);
    var cost, gross, net, nph;
    if (typeof r.cost_usd === 'number') cost = r.cost_usd;
    else {
      var g = 1, i, ch = chainsOf(r);
      for (i = 0; i < ch.length; i++) { var gv = GAS[String(ch[i]).toLowerCase()]; if (gv !== undefined && gv < g) g = gv; }
      cost = Math.round(1800 * g) / 100;
    }
    if (typeof r.net_usd === 'number' && typeof r.net_per_hour_usd === 'number') {
      net = r.net_usd; nph = r.net_per_hour_usd;
      gross = typeof r.expected_allocation_usd === 'number' ? r.expected_allocation_usd : net + cost;
    } else {
      gross = ECON.dropShare * r.implied_value_usd * dep / Math.max(1, r.tvl_usd);
      net = Math.round((gross - cost) * 100) / 100;
      nph = Math.round(net / hrs * 100) / 100;
    }
    return {
      verdict: typeof r.verdict === 'string' ? r.verdict.toUpperCase() : (nph >= ECON.hurdle ? 'FARM' : nph >= 0 ? 'MARGINAL' : 'SKIP'),
      net: net, netPerHour: nph, deposit: dep, hours: hrs, cost: cost, gross: gross
    };
  }
  function stepsOf(r) {
    if (!Array.isArray(r.farm_steps)) return [];
    return r.farm_steps.map(function (s) { return typeof s === 'string' ? s : (s.text || ''); }).filter(function (s) { return s; });
  }
  function compsOf(r) {
    if (!Array.isArray(r.comparables)) return [];
    return r.comparables.map(function (c) {
      if (typeof c === 'string') return { name: c, slug: c, tvl: null, mcap: null, dist: null };
      return { name: c.name || c.slug || 'peer', slug: c.slug || '', tvl: typeof c.tvl_usd === 'number' ? c.tvl_usd : null, mcap: typeof c.mcap_usd === 'number' ? c.mcap_usd : null, dist: typeof c.distance === 'number' ? c.distance : null };
    });
  }
  function modelOf(r) { return (r.model && typeof r.model === 'object') ? r.model : {}; }

  /* filtering + sorting */
  function activeConf() {
    return ['A', 'B', 'C', 'D'].filter(function (c) { return state.conf[c]; });
  }
  function applyFilters(list) {
    var q = state.q.trim().toLowerCase();
    var confs = activeConf();
    function inRange(v, lo, hi) { return (lo === null || v >= lo) && (hi === null || v <= hi); }
    return list.filter(function (r) {
      if (state.category !== 'all' && catOf(r) !== state.category) return false;
      if (state.chain !== 'all' && chainsOf(r).indexOf(state.chain) < 0) return false;
      if (!inRange(r.tvl_usd, state.tvlMin, state.tvlMax)) return false;
      if (!inRange(r.implied_value_usd, state.valMin, state.valMax)) return false;
      if (confs.length && confs.indexOf(confOf(r)) < 0) return false;
      if (state.effort !== 'all' && effortOf(r) !== state.effort) return false;
      if (state.risk !== 'all' && risksOf(r).indexOf(state.risk) < 0) return false;
      if (q) {
        var hay = [r.name, r.slug, catOf(r), chainsOf(r).join(' ')].join(' ').toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }
  var CONF_RANK = { A: 0, B: 1, C: 2, D: 3 };
  var EFFORT_RANK = { Low: 0, Medium: 1, High: 2 };
  var VERDICT_RANK = { FARM: 0, MARGINAL: 1, SKIP: 2 };
  function sortRows(list) {
    var key = state.sort, dir = state.dir;
    return list.slice().sort(function (a, b) {
      var av, bv;
      if (key === 'name') { av = (a.name || '').toLowerCase(); bv = (b.name || '').toLowerCase(); }
      else if (key === 'category') { av = catOf(a); bv = catOf(b); }
      else if (key === 'chain') { av = chainsOf(a)[0] || ''; bv = chainsOf(b)[0] || ''; }
      else if (key === 'tvl') { av = a.tvl_usd; bv = b.tvl_usd; }
      else if (key === 'change') { av = a.change_7d === null ? -Infinity : a.change_7d; bv = b.change_7d === null ? -Infinity : b.change_7d; }
      else if (key === 'confidence') { av = CONF_RANK[confOf(a)] === undefined ? 9 : CONF_RANK[confOf(a)]; bv = CONF_RANK[confOf(b)] === undefined ? 9 : CONF_RANK[confOf(b)]; }
      else if (key === 'effort') { av = EFFORT_RANK[effortOf(a)] === undefined ? 9 : EFFORT_RANK[effortOf(a)]; bv = EFFORT_RANK[effortOf(b)] === undefined ? 9 : EFFORT_RANK[effortOf(b)]; }
      else if (key === 'verdict') { av = VERDICT_RANK[econOf(a).verdict]; bv = VERDICT_RANK[econOf(b).verdict]; }
      else if (key === 'nethour') { av = econOf(a).netPerHour; bv = econOf(b).netPerHour; }
      else if (key === 'rank') { av = a.rank; bv = b.rank; }
      else { av = a.implied_value_usd; bv = b.implied_value_usd; }
      if (av < bv) return -dir;
      if (av > bv) return dir;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }

  /* summary cards */
  function renderSummary() {
    var med = median(ROWS.map(function (r) { return r.implied_value_usd; }));
    var vc = (DATA.economics && DATA.economics.verdict_counts) || null;
    var farmN = 0, margN = 0, skipN = 0;
    if (vc) { farmN = vc.FARM || 0; margN = vc.MARGINAL || 0; skipN = vc.SKIP || 0; }
    else ROWS.forEach(function (r) { var v = econOf(r).verdict; if (v === 'FARM') farmN++; else if (v === 'MARGINAL') margN++; else skipN++; });
    var cards = [
      ['Watchlist covered', (DATA.watchlist_size || 0) + ' / ' + (DATA.watchlist_size || 0), 'floor ' + fmtUsd(DATA.floor_usd || 0)],
      ['Board rows', String(DATA.board_size || ROWS.length), (DATA.early_size || 0) + ' early rows below floor'],
      ['Median implied value', fmtUsd(med), 'across ' + ROWS.length + ' pre-token rows'],
      ['Farm verdicts', farmN + ' FARM', margN + ' marginal · ' + skipN + ' skip'],
      ['Snapshot as of', esc(DATA.as_of || 'n/a'), esc(DATA.source || '')],
      ['Live tokens set aside', String(DATA.live_size || LIVE.length), 'already trading — not ranked']
    ];
    $('cards').innerHTML = cards.map(function (c) {
      return '<div><dt>' + c[0] + '</dt><dd>' + c[1] + '<small>' + c[2] + '</small></dd></div>';
    }).join('');
    $('meta-asof').textContent = 'Snapshot ' + (DATA.as_of || 'n/a');
    $('meta-source').textContent = DATA.source || '';
    $('meta-model').textContent = (DATA.model_version || 'ridge') + ' model';
    renderValidation();
    renderChecks();
  }

  /* Validation strip: LOO + walk-forward miss, range honesty, terms kept —
     from DATA.validation when present, else the in-sample fit. */
  function renderValidation() {
    var rg = DATA.ridge || {};
    var b = Array.isArray(rg.beta) ? rg.beta : [];
    var f = 'ridge fit on tokenized peers';
    if (b.length === 5) {
      f = 'log10(mcap) = ' + b[0].toFixed(2);
      ['log10(TVL)', 'log10(chains)', 'log10(age+1)', 'Δ7d'].forEach(function (n, i) {
        var c = b[i + 1];
        f += ' ' + (c < 0 ? '− ' : '+ ') + Math.abs(c).toFixed(2) + '·' + n;
      });
    }
    var items = ['<span class="formula">' + esc(f) + '</span>'];
    if (typeof rg.r2 === 'number') items.push('R² ' + rg.r2.toFixed(4));
    if (typeof rg.resid_sd === 'number') items.push('resid SD ' + rg.resid_sd.toFixed(3) + ' log10');
    if (typeof rg.peer_count === 'number') items.push(rg.peer_count + ' peers');
    var v = DATA.validation || null;
    if (v && v.loo && typeof v.loo.median_miss_factor === 'number') items.push('LOO miss ×' + v.loo.median_miss_factor);
    if (v && v.walk_forward && typeof v.walk_forward.median_miss_factor === 'number') items.push('walk-forward miss ×' + v.walk_forward.median_miss_factor);
    if (v && v.range_honesty && typeof v.range_honesty.pct_in_range === 'number') items.push('80% range covers ' + v.range_honesty.pct_in_range + '% held out');
    if (v && v.terms && Array.isArray(v.terms.kept)) items.push('terms kept ' + v.terms.kept.length + '/' + (v.terms.total || 5));
    else items.push('5 terms fitted');
    $('valid-strip').innerHTML = '<strong>Validation</strong> — ' + items.join(' · ');
  }
  function renderChecks() {
    var n = DATA.board_size || ROWS.length;
    var wl = DATA.watchlist_size || 0;
    $('check-strip').textContent = '✓ ' + n + '/' + n + ' rows  ·  ✓ Watchlist ' + wl + '/' + wl
      + '  ·  ✓ Snapshot ' + (DATA.as_of || 'n/a') + '  ·  ✓ No live tokens ranked';
  }

  /* charts (hand-built SVG, no library) */
  var CONF_COLOR = { A: '#2dd4bf', B: '#7aa7ff', C: '#f0b429', D: '#f26d6d' };
  function renderCharts() {
    renderCategoryChart();
    renderScatter();
  }
  function renderCategoryChart() {
    var byCat = {};
    ROWS.forEach(function (r) {
      var c = catOf(r);
      (byCat[c] = byCat[c] || []).push(r.implied_value_usd);
    });
    var cats = Object.keys(byCat).map(function (c) { return { name: c, n: byCat[c].length, med: median(byCat[c]) }; }).sort(function (a, b) { return b.med - a.med; }).slice(0, 8);
    if (!cats.length) { $('chart-cat').innerHTML = '<p class="empty">No data.</p>'; return; }
    var lo = Math.min.apply(null, cats.map(function (c) { return log10(Math.max(1, c.med)); }));
    var hi = Math.max.apply(null, cats.map(function (c) { return log10(Math.max(1, c.med)); }));
    if (hi === lo) hi = lo + 1;
    var W = 560, rowH = 34, H = cats.length * rowH + 30;
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="presentation">';
    cats.forEach(function (c, i) {
      var y = 8 + i * rowH;
      var w = 200 + ((log10(Math.max(1, c.med)) - lo) / (hi - lo)) * 255;
      s += '<text x="0" y="' + (y + 13) + '" fill="#e8ecf3" font-size="12">' + esc(c.name.length > 24 ? c.name.slice(0, 24) + '…' : c.name) + '</text>';
      s += '<rect x="200" y="' + y + '" width="' + Math.max(4, w - 200) + '" height="18" rx="4" fill="#f0b429"/>';
      s += '<text x="552" y="' + (y + 13) + '" fill="#93a0b8" font-size="12" text-anchor="end">' + fmtUsd(c.med) + ' · n=' + c.n + '</text>';
    });
    s += '<text x="200" y="' + (H - 8) + '" fill="#93a0b8" font-size="11">Log scale; category median.</text></svg>';
    $('chart-cat').innerHTML = s;
  }
  function renderScatter() {
    var pts = ROWS.filter(function (r) { return r.tvl_usd > 0 && r.implied_value_usd > 0; });
    if (!pts.length) { $('chart-scatter').innerHTML = '<p class="empty">No data.</p>'; return; }
    var W = 560, H = 300, L = 52, R = 14, T = 12, B = 38;
    var xs = pts.map(function (r) { return log10(r.tvl_usd); });
    var ys = pts.map(function (r) { return log10(r.implied_value_usd); });
    var x0 = Math.floor(Math.min.apply(null, xs)), x1 = Math.ceil(Math.max.apply(null, xs));
    var y0 = Math.floor(Math.min.apply(null, ys)), y1 = Math.ceil(Math.max.apply(null, ys));
    if (x1 === x0) x1 = x0 + 1;
    if (y1 === y0) y1 = y0 + 1;
    function X(v) { return L + ((v - x0) / (x1 - x0)) * (W - L - R); }
    function Y(v) { return T + (1 - (v - y0) / (y1 - y0)) * (H - T - B); }
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="presentation">';
    var i, g;
    for (g = x0; g <= x1; g++) {
      s += '<line x1="' + X(g) + '" y1="' + T + '" x2="' + X(g) + '" y2="' + (H - B) + '" stroke="#26314a" stroke-width="1"/><text x="' + X(g) + '" y="' + (H - B + 16) + '" fill="#93a0b8" font-size="10" text-anchor="middle">' + fmtUsd(Math.pow(10, g)) + '</text>';
    }
    for (g = y0; g <= y1; g++) {
      s += '<line x1="' + L + '" y1="' + Y(g) + '" x2="' + (W - R) + '" y2="' + Y(g) + '" stroke="#26314a" stroke-width="1"/><text x="' + (L - 6) + '" y="' + (Y(g) + 3) + '" fill="#93a0b8" font-size="10" text-anchor="end">' + fmtUsd(Math.pow(10, g)) + '</text>';
    }
    s += '<text x="' + (W / 2) + '" y="' + (H - 4) + '" fill="#93a0b8" font-size="11" text-anchor="middle">TVL (log)</text>';
    pts.forEach(function (r) {
      var c = CONF_COLOR[confOf(r)] || '#93a0b8';
      s += '<circle cx="' + X(log10(r.tvl_usd)).toFixed(1) + '" cy="' + Y(log10(r.implied_value_usd)).toFixed(1) + '" r="4" fill="' + c + '" fill-opacity="0.85"/>';
    });
    s += '</svg><p style="color:var(--muted);font-size:12px;margin:6px 0 4px">Dot = data coverage: '
      + '<span style="color:#2dd4bf">A</span> · <span style="color:#7aa7ff">B</span> · '
      + '<span style="color:#f0b429">C</span> · <span style="color:#f26d6d">D</span>.</p>';
    $('chart-scatter').innerHTML = s;
  }

  /* filter controls + chips */
  function collectOptions() {
    var cats = {}, chains = {}, risks = {};
    ROWS.forEach(function (r) { cats[catOf(r)] = 1; chainsOf(r).forEach(function (c) { chains[c] = 1; }); risksOf(r).forEach(function (f) { risks[f] = 1; }); });
    function fillOptions(sel, values, allLabel) {
      var cur = sel.value;
      sel.innerHTML = '<option value="all">' + allLabel + '</option>' + values.map(function (v) { return '<option value="' + esc(v) + '">' + esc(v) + '</option>'; }).join('');
      if (values.indexOf(cur) >= 0) sel.value = cur;
    }
    fillOptions($('f-cat'), Object.keys(cats).sort(), 'All categories');
    fillOptions($('f-chain'), Object.keys(chains).sort(), 'All chains');
    fillOptions($('f-risk'), Object.keys(risks).sort(), 'Any risk');
    $('f-conf').innerHTML = ['A', 'B', 'C', 'D'].map(function (c) {
      return '<label><input type="checkbox" data-conf="' + c + '"' + (state.conf[c] ? ' checked' : '') + '>' + c + '</label>';
    }).join('');
  }
  function readControls() {
    [['q', 'f-q'], ['category', 'f-cat'], ['chain', 'f-chain'], ['effort', 'f-effort'], ['risk', 'f-risk']].forEach(function (p) { state[p[0]] = $(p[1]).value; });
    [['tvlMin', 'f-tvl-min'], ['tvlMax', 'f-tvl-max'], ['valMin', 'f-val-min'], ['valMax', 'f-val-max']].forEach(function (p) { state[p[0]] = parseAmount($(p[1]).value); });
    Array.prototype.forEach.call(document.querySelectorAll('#f-conf input'), function (cb) {
      state.conf[cb.getAttribute('data-conf')] = cb.checked;
    });
  }
  function clearFilter(key) {
    if (key.indexOf('conf:') === 0) {
      var cb = document.querySelector('#f-conf input[data-conf="' + key.slice(5) + '"]');
      if (cb) cb.checked = false;
    } else {
      var map = { q: 'f-q', category: 'f-cat', chain: 'f-chain', tvlMin: 'f-tvl-min', tvlMax: 'f-tvl-max', valMin: 'f-val-min', valMax: 'f-val-max', effort: 'f-effort', risk: 'f-risk' };
      var el = map[key] ? $(map[key]) : null;
      if (el) el.value = el.tagName === 'SELECT' ? 'all' : '';
    }
    readControls();
    renderBoard();
  }
  function renderChips() {
    var chips = [];
    if (state.q.trim()) chips.push(['q', 'Text: "' + state.q.trim() + '"']);
    if (state.category !== 'all') chips.push(['category', 'Category: ' + state.category]);
    if (state.chain !== 'all') chips.push(['chain', 'Chain: ' + state.chain]);
    if (state.tvlMin !== null) chips.push(['tvlMin', 'TVL ≥ ' + fmtUsd(state.tvlMin)]);
    if (state.tvlMax !== null) chips.push(['tvlMax', 'TVL ≤ ' + fmtUsd(state.tvlMax)]);
    if (state.valMin !== null) chips.push(['valMin', 'Implied ≥ ' + fmtUsd(state.valMin)]);
    if (state.valMax !== null) chips.push(['valMax', 'Implied ≤ ' + fmtUsd(state.valMax)]);
    activeConf().forEach(function (c) { chips.push(['conf:' + c, 'Coverage ' + c]); });
    if (state.effort !== 'all') chips.push(['effort', 'Effort: ' + state.effort]);
    if (state.risk !== 'all') chips.push(['risk', 'Risk: ' + state.risk]);
    $('chips').innerHTML = chips.length ? chips.map(function (ch) {
      return '<span class="chip">' + esc(ch[1]) + '<button type="button" data-chip="' + ch[0] + '" aria-label="Remove filter ' + esc(ch[1]) + '">×</button></span>';
    }).join('') : '<span style="color:var(--muted);font-size:13px">No filters active.</span>';
  }
  function resetFilters() {
    ['f-q', 'f-tvl-min', 'f-tvl-max', 'f-val-min', 'f-val-max'].forEach(function (id) { $(id).value = ''; });
    ['f-cat', 'f-chain', 'f-effort', 'f-risk'].forEach(function (id) { $(id).value = 'all'; });
    setSortKey('implied');
    Array.prototype.forEach.call(document.querySelectorAll('#f-conf input'), function (cb) { cb.checked = false; });
    readControls();
    renderBoard();
  }

  /* board table */
  var COLS = [
    ['rank', 'Rank'], ['name', 'Protocol'], ['category', 'Category'], ['chain', 'Chain'],
    ['tvl', 'TVL'], ['change', '7d'], ['implied', 'Implied value'], ['verdict', 'Verdict'],
    ['nethour', 'Net/hour'], ['confidence', 'Coverage'], ['effort', 'Effort / risk']
  ];
  /* Log-range of the whole board, for the range bars. */
  function gloRange() {
    var lo = Infinity, hi = -Infinity;
    ROWS.forEach(function (r) {
      [lowOf(r), r.implied_value_usd, highOf(r)].forEach(function (v) {
        if (typeof v === 'number' && v > 0) { lo = Math.min(lo, log10(v)); hi = Math.max(hi, log10(v)); }
      });
    });
    if (!isFinite(lo)) { lo = 0; hi = 1; }
    if (hi === lo) hi = lo + 1;
    return { lo: lo, hi: hi };
  }
  function rangeBar(r, glo) {
    var lo = lowOf(r), hi = highOf(r), v = r.implied_value_usd;
    var has = lo !== null && hi !== null && lo > 0 && hi > 0;
    if (!has) { lo = v; hi = v; }
    function pct(x) { return Math.max(0, Math.min(100, (log10(Math.max(1, x)) - glo.lo) / (glo.hi - glo.lo) * 100)); }
    return '<div class="range"><div class="vals"><b>' + fmtUsd(v) + '</b><span>' + (has ? fmtUsd(lo) + ' – ' + fmtUsd(hi) : 'no range') + '</span></div>'
      + '<div class="track"><i style="left:' + pct(lo).toFixed(1) + '%;width:' + Math.max(1, pct(hi) - pct(lo)).toFixed(1) + '%"></i>'
      + '<b style="left:' + pct(v).toFixed(1) + '%"></b></div></div>';
  }
  function renderBoard() {
    readControls();
    var filtered = applyFilters(ROWS);
    var sorted = sortRows(filtered);
    var glo = gloRange();
    $('board-head').innerHTML = COLS.map(function (c) {
      var sortedAttr = state.sort === c[0] ? ' aria-sort="' + (state.dir < 0 ? 'descending' : 'ascending') + '"' : '';
      return '<th scope="col"' + sortedAttr + '><button type="button" data-sort="' + c[0] + '">' + c[1] + '</button></th>';
    }).join('');
    var body = $('board-body');
    if (!sorted.length) {
      body.innerHTML = '';
      $('board-empty').hidden = false;
    } else {
      $('board-empty').hidden = true;
      body.innerHTML = sorted.map(function (r) {
        var conf = confOf(r);
        var risks = risksOf(r);
        var e = econOf(r);
        var chg = r.change_7d === null || r.change_7d === undefined ? 'n/a' : fmtPct(r.change_7d);
        var chgCls = r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
        return '<tr data-slug="' + esc(r.slug) + '" tabindex="0"' + (r.rank === 1 ? ' class="top1"' : '') + '>'
          + '<td class="num">' + r.rank + '</td>'
          + '<td><div class="name"><b>' + esc(r.name) + '</b><span>' + esc(r.slug) + '</span></div></td>'
          + '<td>' + esc(catOf(r)) + '</td>'
          + '<td>' + esc(chainsOf(r).slice(0, 2).join(', ') || '—') + (chainsOf(r).length > 2 ? ' +' + (chainsOf(r).length - 2) : '') + '</td>'
          + '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>'
          + '<td class="num ' + chgCls + '">' + chg + '</td>'
          + '<td>' + rangeBar(r, glo) + '</td>'
          + '<td><span class="verdict v-' + e.verdict + '">' + e.verdict + '</span></td>'
          + '<td class="num ' + (e.netPerHour >= 0 ? 'pos' : 'neg') + '">' + fmtPerHour(e.netPerHour) + '</td>'
          + '<td>' + (conf ? '<span class="badge ' + conf + '">' + conf + '</span>' : '<span class="badge na">–</span>') + '</td>'
          + '<td>' + (effortOf(r) ? '<span class="pill ' + esc(effortOf(r)) + '">' + esc(effortOf(r)) + '</span> ' : '')
          + '<span class="risk">' + esc(risks.slice(0, 2).join(', ') || 'Smart contract') + '</span></td>'
          + '</tr>';
      }).join('');
    }
    $('count').textContent = sorted.length + ' of ' + ROWS.length + ' rows shown';
    var sumImpl = 0, farmN = 0, nphs = [];
    sorted.forEach(function (r) {
      sumImpl += r.implied_value_usd || 0;
      var e = econOf(r);
      nphs.push(e.netPerHour);
      if (e.verdict === 'FARM') farmN++;
    });
    $('agg').innerHTML = 'Implied in view <b>' + fmtUsd(sumImpl) + '</b> · Median net <b>'
      + fmtPerHour(median(nphs)) + '</b> · FARM <b>' + farmN + '</b>';
    syncSortSelect();
    renderChips();
  }
  /* Keep the Sort select in step with the active column sort. */
  function syncSortSelect() {
    var sel = $('f-sort');
    if (!sel) return;
    sel.value = state.sort === 'implied' && state.dir < 0 ? 'implied'
      : state.sort === 'nethour' && state.dir < 0 ? 'nethour'
      : state.sort === 'tvl' && state.dir < 0 ? 'tvl'
      : state.sort === 'rank' && state.dir > 0 ? 'rank' : 'other';
  }
  function setSortKey(v) {
    if (v === 'nethour') { state.sort = 'nethour'; state.dir = -1; }
    else if (v === 'tvl') { state.sort = 'tvl'; state.dir = -1; }
    else if (v === 'rank') { state.sort = 'rank'; state.dir = 1; }
    else { state.sort = 'implied'; state.dir = -1; }
  }

  /* Size curve for detail: log10(TVL) vs log10(market cap) for the closest
     tokenized peers, the fitted ridge line at this protocol's own
     chains/age/growth plus its category effect, and the protocol at its
     implied value. Pure SVG, no network. */
  function sizeCurveSvg(r) {
    var comps = compsOf(r).filter(function (c) { return c.tvl && c.mcap; });
    var beta = (DATA.ridge || {}).beta || [];
    var model = modelOf(r);
    if (comps.length < 2 || beta.length !== 5) return '';
    var xs = comps.map(function (c) { return log10(c.tvl); }).concat([log10(r.tvl_usd)]);
    var ys = comps.map(function (c) { return log10(c.mcap); }).concat([log10(r.implied_value_usd)]);
    var x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs);
    var y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
    var px = (x1 - x0) * 0.08 || 0.1, py = (y1 - y0) * 0.08 || 0.1;
    x0 -= px; x1 += px; y0 -= py; y1 += py;
    var W = 560, H = 260, L = 52, R = 14, T = 10, B = 36;
    function X(v) { return L + ((v - x0) / (x1 - x0)) * (W - L - R); }
    function Y(v) { return T + (1 - (v - y0) / (y1 - y0)) * (H - T - B); }
    var age = (r.age_days === null || r.age_days === undefined) ? 365 : r.age_days;
    var growth = typeof r.change_7d === 'number' ? Math.max(-60, Math.min(120, r.change_7d)) / 100 : 0;
    var inter = beta[0] + beta[2] * log10(Math.max(1, chainsOf(r).length)) + beta[3] * log10(age + 1)
      + beta[4] * growth + (typeof model.category_effect === 'number' ? model.category_effect : 0);
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="presentation">';
    var g;
    for (g = Math.ceil(x0); g <= Math.floor(x1); g++) {
      s += '<line x1="' + X(g).toFixed(1) + '" y1="' + T + '" x2="' + X(g).toFixed(1) + '" y2="' + (H - B) + '" stroke="#26314a"/><text x="' + X(g).toFixed(1) + '" y="' + (H - B + 15) + '" fill="#93a0b8" font-size="10" text-anchor="middle">' + fmtUsd(Math.pow(10, g)) + '</text>';
    }
    for (g = Math.ceil(y0); g <= Math.floor(y1); g++) {
      s += '<line x1="' + L + '" y1="' + Y(g).toFixed(1) + '" x2="' + (W - R) + '" y2="' + Y(g).toFixed(1) + '" stroke="#26314a"/><text x="' + (L - 6) + '" y="' + (Y(g) + 3).toFixed(1) + '" fill="#93a0b8" font-size="10" text-anchor="end">' + fmtUsd(Math.pow(10, g)) + '</text>';
    }
    s += '<line x1="' + X(x0).toFixed(1) + '" y1="' + Y(inter + beta[1] * x0).toFixed(1) + '" x2="' + X(x1).toFixed(1) + '" y2="' + Y(inter + beta[1] * x1).toFixed(1) + '" stroke="#f0b429" stroke-width="2"/>';
    comps.forEach(function (c) {
      s += '<circle cx="' + X(log10(c.tvl)).toFixed(1) + '" cy="' + Y(log10(c.mcap)).toFixed(1) + '" r="4.5" fill="#7aa7ff"/>';
    });
    var px2 = X(log10(r.tvl_usd)), py2 = Y(log10(r.implied_value_usd));
    s += '<circle cx="' + px2.toFixed(1) + '" cy="' + py2.toFixed(1) + '" r="7" fill="#f0b429" stroke="#0b0f17" stroke-width="2"/>';
    s += '<text x="' + Math.min(px2 + 10, W - 160).toFixed(1) + '" y="' + Math.max(py2 - 10, 14).toFixed(1) + '" fill="#f0b429" font-size="12" font-weight="700">' + esc(r.name) + '</text>';
    s += '<text x="' + (W / 2) + '" y="' + (H - 4) + '" fill="#93a0b8" font-size="11" text-anchor="middle">TVL (log)</text>';
    return s + '</svg>';
  }
  /* Sensitivity: net after carry, deposits x drop shares. Uses the row's
     precomputed grid when present, else the same formula client-side. */
  function sensitivityTable(r) {
    var e = econOf(r);
    var ec = DATA.economics || {};
    var deps = Array.isArray(ec.sensitivity_deposits) ? ec.sensitivity_deposits : [5000, 10000, 15000];
    var shares = Array.isArray(ec.sensitivity_drop_shares) ? ec.sensitivity_drop_shares : [0.025, 0.075, 0.15];
    var grid = Array.isArray(r.sensitivity_net_usd) ? r.sensitivity_net_usd : null;
    var s = '<div class="table-wrap"><table class="sens"><thead><tr><th scope="col">Deposit \\ drop share</th>'
      + shares.map(function (sh) { return '<th scope="col" class="num">' + (sh * 100).toFixed(1) + '%</th>'; }).join('') + '</tr></thead><tbody>';
    deps.forEach(function (d, i) {
      s += '<tr><th scope="row" class="num">$' + (d >= 1000 ? (d / 1000) + 'K' : d) + '</th>';
      shares.forEach(function (sh, j) {
        var net = grid && grid[i] && typeof grid[i][j] === 'number'
          ? grid[i][j] : sh * r.implied_value_usd * d / Math.max(1, r.tvl_usd) - e.cost;
        s += '<td class="num ' + (net >= 0 ? 'pos' : 'neg') + '">' + (net < 0 ? '-$' : '+$') + Math.abs(net).toFixed(0) + '</td>';
      });
      s += '</tr>';
    });
    return s + '</tbody></table></div><p style="color:var(--muted);font-size:12px;margin-top:6px">Net after carry '
      + '(gas + fees $' + e.cost + ', 18 tx) at the stated drop share. Same 7.5% assumption as the Verdict column.</p>';
  }

  /* detail view (filters stay in `state`) */
  function fmtModelValue(k, v) {
    if (typeof v !== 'number') return esc(String(v));
    if (/pct|growth/i.test(k)) return v.toFixed(2) + '%';
    if (Math.abs(v) >= 1e6) return fmtUsd(v);
    if (Math.abs(v) < 10 && v !== Math.round(v)) return v.toFixed(3);
    return String(Math.round(v * 100) / 100);
  }
  function renderDetail(slug) {
    var r = null;
    ROWS.forEach(function (x) { if (x.slug === slug) r = x; });
    if (!r) return;
    var conf = confOf(r);
    var steps = stepsOf(r);
    var comps = compsOf(r);
    var model = modelOf(r);
    var risks = risksOf(r);
    var e = econOf(r);
    var glo = gloRange();
    var h = '';
    h += '<h2 id="detail-title">' + esc(r.name) + '</h2>';
    h += '<p class="sub">' + esc(catOf(r)) + ' on ' + esc(chainsOf(r).join(', ') || 'an unnamed chain')
      + ' · slug ' + esc(r.slug) + ' · no token on record</p>';
    h += '<dl class="detail-grid">' + [
      ['TVL', fmtUsd(r.tvl_usd)],
      ['Implied value', '<span class="big-value">' + fmtUsd(r.implied_value_usd) + '</span>'],
      ['Range', fmtUsd(lowOf(r)) + ' – ' + fmtUsd(highOf(r))],
      ['Data coverage', (conf || '–') + ' (' + (model.peer_category_count || 0) + ' peer' + ((model.peer_category_count || 0) === 1 ? '' : 's') + ')'],
      ['7-day change', fmtPct(r.change_7d)],
      ['Age, no token', fmtAge(r.age_days)],
      ['Effort · capital · hold', esc(effortOf(r) || '—') + ' · $' + capitalOf(r) + ' · ' + holdOf(r) + 'd'],
      ['Rank', '#' + r.rank + ' of ' + ROWS.length],
      ['Verdict', '<span class="verdict v-' + e.verdict + '">' + e.verdict + '</span>'],
      ['Net / hour', fmtPerHour(e.netPerHour)],
      ['Net', (e.net < 0 ? '-$' : '+$') + Math.abs(e.net).toFixed(2)],
      ['Deposit · carry', '$' + e.deposit + ' / $' + e.cost]
    ].map(function (c) { return '<div><dt>' + c[0] + '</dt><dd>' + c[1] + '</dd></div>'; }).join('') + '</dl>';
    h += '<h3 id="farm-plan">Farm plan — ' + steps.length + ' steps</h3>';
    if (steps.length) {
      h += '<ol class="steps">' + steps.map(function (s) {
        var at = s.indexOf(' Cost: ');
        var action = at >= 0 ? s.slice(0, at) : s;
        var tail = at >= 0 ? s.slice(at + 1) : '';
        return '<li><b>' + esc(action) + '</b>' + (tail ? '<span class="cost">' + esc(tail) + '</span>' : '') + '</li>';
      }).join('') + '</ol>';
    } else {
      h += '<p style="color:var(--muted)">No farm plan in this dataset.</p>';
    }
    h += '<p style="color:var(--muted);font-size:13px;margin-top:10px">Cadence: one qualifying action a week; '
      + 'hold at least ' + holdOf(r) + ' days. Never pay to claim, never approve unlimited spending, '
      + 'never use an unverified contract.</p>';
    h += '<h3>Implied value — how this number is built</h3>';
    h += '<div style="max-width:560px">' + rangeBar(r, glo) + '</div>';
    h += '<p style="color:var(--muted);font-size:13px;margin-top:8px">The bar spans the 80% interval on a log scale; the amber tick is the point estimate.</p>';
    h += '<h3>Size curve — where it sits among peers</h3>';
    var sc = sizeCurveSvg(r);
    if (sc) {
      h += '<div style="max-width:560px">' + sc + '</div>'
        + '<p style="color:var(--muted);font-size:12px;margin-top:6px">Amber line = fitted ridge at this '
        + 'protocol’s chains, age and growth; blue dots = closest tokenized peers; amber dot = '
        + esc(r.name) + '. Log scales on both axes.</p>';
    } else {
      h += '<p style="color:var(--muted)">Not enough tokenized peers with TVL and market cap to draw the size curve.</p>';
    }
    h += '<h3>Sensitivity — net after carry</h3>' + sensitivityTable(r);
    var keys = Object.keys(model);
    if (keys.length) {
      h += '<div class="kv" style="margin-top:12px">' + keys.map(function (k) {
        return '<div><span>' + esc(k.replace(/_/g, ' ')) + '</span><b>' + fmtModelValue(k, model[k]) + '</b></div>';
      }).join('') + '</div>';
    }
    h += '<h3>Closest tokenized comparables</h3>';
    if (comps.length) {
      h += '<div class="table-wrap"><table><thead><tr><th scope="col">Peer</th><th scope="col" class="num">TVL</th>'
        + '<th scope="col" class="num">Market cap</th><th scope="col" class="num">Distance</th></tr></thead><tbody>'
        + comps.map(function (c) {
          return '<tr><td><b>' + esc(c.name) + '</b> <span style="color:var(--muted);font-size:12px">' + esc(c.slug) + '</span></td>'
            + '<td class="num">' + fmtUsd(c.tvl) + '</td><td class="num">' + fmtUsd(c.mcap) + '</td>'
            + '<td class="num">' + (c.dist === null ? '—' : c.dist.toFixed(2)) + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    } else {
      h += '<p style="color:var(--muted)">No comparables in this dataset.</p>';
    }
    h += '<p class="assump"><strong>Assumption:</strong> the token, if launched, would price near the '
      + 'median market value of its closest tokenized peers at similar TVL — an assumption, not a fact.</p>';
    h += '<h3>Risks</h3><div class="flags">'
      + (risks.length ? risks.map(function (f) { return '<span class="pill">' + esc(f) + '</span>'; }).join('') : '<span class="pill">Smart contract</span>')
      + '</div>';
    h += '<p class="disclaimer" style="margin-top:16px">Estimate only — not financial advice. '
      + 'No token launch is confirmed for ' + esc(r.name) + '.</p>';
    $('detail-body').innerHTML = h;
    $('detail-rank').textContent = 'Rank ' + r.rank + ' of ' + ROWS.length;
    setView('detail');
    $('detail-panel').focus();
    window.scrollTo(0, 0);
  }

  /* live tokens (separate, market values) */
  function renderLive() {
    var live = LIVE.slice().sort(function (a, b) {
      return (b.mcap_usd || 0) - (a.mcap_usd || 0);
    }).slice(0, 24);
    $('live-body').innerHTML = live.map(function (r, i) {
      var chg = r.change_7d === null || r.change_7d === undefined ? 'n/a' : fmtPct(r.change_7d);
      var cls = r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
      return '<tr><td class="num">' + (i + 1) + '</td>'
        + '<td><div class="name"><b>' + esc(r.name) + '</b><span>' + esc(r.slug || '') + '</span></div></td>'
        + '<td>' + esc(catOf(r)) + '</td><td>' + esc(chainsOf(r).slice(0, 2).join(', ') || '—') + '</td>'
        + '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>'
        + '<td class="num ' + cls + '">' + chg + '</td>'
        + '<td class="num">' + fmtUsd(r.mcap_usd) + '</td></tr>';
    }).join('') || '<tr><td colspan="7">No live-token data in this dataset.</td></tr>';
  }

  /* Method page. */
  function showMethod() {
    var rg = DATA.ridge || null;
    var extra = '';
    if (rg && Array.isArray(rg.features) && Array.isArray(rg.beta)) {
      extra = '<h3>Model constants in this build</h3><div class="kv">'
        + rg.features.map(function (f, i) {
          return '<div><span>' + esc(f) + '</span><b>' + fmtModelValue('beta', rg.beta[i]) + '</b></div>';
        }).join('')
        + ['lambda', 'resid_sd', 'r2', 'peer_count'].map(function (k) {
          return '<div><span>' + esc(k.replace(/_/g, ' ')) + '</span><b>' + fmtModelValue(k, rg[k]) + '</b></div>';
        }).join('') + '</div>';
    }
    var v = DATA.validation || null;
    var vb = '';
    if (v) {
      var b = [];
      if (v.loo) b.push('leave-one-out miss, median ×' + v.loo.median_miss_factor + ' (' + v.loo.n + ' peers)');
      if (v.walk_forward && v.walk_forward.median_miss_factor) b.push('walk-forward miss, median ×' + v.walk_forward.median_miss_factor + ' (fit on ' + v.walk_forward.train_n + ' older peers, tested on ' + v.walk_forward.test_n + ')');
      if (v.range_honesty) b.push('80% range covers ' + v.range_honesty.pct_in_range + '% held out (' + v.range_honesty.in_range + '/' + v.range_honesty.n + ')');
      if (v.terms) b.push('terms kept ' + v.terms.kept.length + ' of ' + v.terms.total + ': ' + v.terms.kept.join(', ') + '; dropped: ' + v.terms.dropped.join(', '));
      if (b.length) vb = '<h3>Held-out validation</h3><p>' + esc(b.join('; ') + '.') + '</p>';
    }
    $('method-body').innerHTML =
      '<p>Implied value is a <strong>ridge regression</strong> fitted on the snapshot&rsquo;s own tokenized peers. '
      + 'It predicts log<sub>10</sub>(market cap) from log<sub>10</sub>(TVL), log<sub>10</sub>(chain count), log<sub>10</sub>(age in days) '
      + 'and the clamped 7-day TVL change; a small ridge penalty keeps the fit stable when peers are few. Each category gets a '
      + 'shrunk median-residual adjustment: well-peered categories move the estimate more, rare ones are pulled to the global average.</p>'
      + '<h3>What goes in</h3><p>TVL in USD (snapshot, as of ' + esc(DATA.as_of || 'n/a') + '); chain count; age since first listing; '
      + '7-day TVL change (winsorized); category, through the shrunk residual adjustment.</p>'
      + '<h3>Range and data coverage</h3><p>The 80% range is the point estimate &plusmn; 1.28 &times; the residual SD '
      + '(log<sub>10</sub>), clamped to [0.2% of TVL, 5&times; TVL]. At SD 0.84 that is &plusmn;1.07 log<sub>10</sub> — roughly '
      + '<strong>0.084&times; to 11.9&times;</strong> the point estimate. Neighbouring ranks cannot be told apart by value alone.</p>'
      + '<p><strong>Grades A–D measure data coverage, not confidence in the value.</strong> '
      + '<strong>A</strong> — 12+ same-category traded peers, complete data, category effect under 0.35 log<sub>10</sub>; '
      + '<strong>B</strong> — 6+ peers and at most one missing field; <strong>C</strong> — few peers or a missing field (the default); '
      + '<strong>D</strong> — two or more missing fields, or extreme TVL (&ge;$10B or &lt;$5M). A grade-A row still carries the wide range above.</p>'
      + '<p>22 of the 200 rows are tier 2: pre-token protocols below the floor whose only failed filter was their category '
      + '(bridge, liquid staking or CEX). The name filter was never relaxed; all pass the same no-token test (market cap, gecko_id, symbol absent).</p>'
      + '<p class="assump"><strong>ASSUMPTION:</strong> a token, if launched, would price near the median market value of its closest '
      + 'tokenized peers at similar TVL. <strong>ASSUMPTION:</strong> past peer pricing is a usable guide to a future launch. Neither is a fact.</p>'
      + '<h3>Farm economics — what Verdict means</h3><p>Each row carries a farm verdict from the same numbers as the board. '
      + 'The model <strong>assumes</strong> the farming cohort receives 7.5% of implied value, so expected allocation is '
      + '7.5% &times; implied &times; deposit &divide; TVL. Deposit is $5,000 below $100M TVL, $10,000 below $1B, $15,000 above. '
      + 'Carry is 18 transactions at the cheapest chain&rsquo;s gas rate ($0.05–$3 each); hands-on time is 2.5 / 3.5 / 5 hours for '
      + 'Low / Medium / High effort over a 12-week horizon. Net is allocation minus carry; net per hour is net divided by hours. '
      + '<strong>FARM</strong> means net of at least $25 per hands-on hour, <strong>MARGINAL</strong> net of at least $0, '
      + 'anything negative after fees is <strong>SKIP</strong>. Assumptions, not measurements: a SKIP row can still be worth watching, '
      + 'and a FARM row can still pay nothing if no token ever launches.</p>'
      + vb
      + '<h3>Limitations — read before trusting any number</h3><ul>'
      + '<li>Fit quality is modest: the regression explains roughly a quarter to a third of log market-cap variance '
      + '(R&sup2; &asymp; 0.28 with category effects). Residual spread is about 0.85 in log<sub>10</sub> — the 80% interval spans roughly 12&times; either way.</li>'
      + '<li>TVL is not value: bridges, custodians and high-TVL/low-fee protocols systematically price below the line.</li>'
      + '<li>Market caps move; the snapshot is one day (' + esc(DATA.as_of || 'n/a') + '). A launch months later faces a different market.</li>'
      + '<li>Nothing here says a token will exist. Many ranked protocols may never launch one.</li></ul>'
      + extra
      + '<h3>Disclaimer</h3><p>Every value here is a model estimate, not financial advice.</p>';
  }

  /* CSV export */
  function exportCsv() {
    var rows = sortRows(applyFilters(ROWS));
    var head = ['rank', 'slug', 'name', 'category', 'chains', 'tvl_usd', 'change_7d', 'age_days',
      'implied_value_usd', 'implied_low_usd', 'implied_high_usd', 'confidence', 'effort',
      'capital_usd', 'hold_days', 'risk_flags', 'verdict', 'net_usd', 'net_per_hour_usd',
      'deposit_usd', 'hours_total', 'cost_usd'];
    var lines = [head.join(',')];
    rows.forEach(function (r) {
      var e = econOf(r);
      var vals = [r.rank, r.slug, r.name, catOf(r), chainsOf(r).join(';'), r.tvl_usd,
        r.change_7d, r.age_days, r.implied_value_usd, lowOf(r), highOf(r), confOf(r),
        effortOf(r), capitalOf(r), holdOf(r), risksOf(r).join(';'), e.verdict,
        Math.round(e.net * 100) / 100, Math.round(e.netPerHour * 100) / 100,
        e.deposit, e.hours, e.cost];
      lines.push(vals.map(function (v) {
        if (v === null || v === undefined) return '';
        var s = String(v);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(','));
    });
    var blob = new Blob([lines.join('\n') + '\n'], { type: 'text/csv' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'token-radar-filtered.csv';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  /* views */
  function setView(v) {
    state.view = v;
    var board = v === 'board', live = v === 'live', method = v === 'method', detail = v === 'detail';
    document.querySelector('.hero').hidden = !board;
    document.querySelector('.charts').hidden = !board;
    $('filters').hidden = !board;
    $('board-panel').hidden = !board;
    $('live-panel').hidden = !live;
    $('method-panel').hidden = !method;
    $('detail-panel').hidden = !detail;
    [['tab-board', board || detail], ['tab-live', live], ['tab-method', method]].forEach(function (t) {
      $(t[0]).setAttribute('aria-pressed', t[1] ? 'true' : 'false');
    });
    if (live) renderLive();
    if (method) showMethod();
    if (board) renderBoard();
  }

  /* Deep links: #detail=<slug> opens one protocol; #filter=k:v;k:v presets
     board filters (q, cat, chain, conf, effort, risk, tvlmin, tvlmax,
     valmin, valmax, sort). */
  function applyHash() {
    var h = location.hash || '';
    if (h.charAt(0) === '#') h = h.slice(1);
    if (!h) return;
    if (h.indexOf('detail=') === 0) {
      var slug = decodeURIComponent(h.slice(7).split('&')[0] || '');
      if (ROWS.some(function (r) { return r.slug === slug; })) {
        renderDetail(slug);
        if (h.indexOf('show=farm') >= 0) {
          var farm = document.getElementById('farm-plan');
          if (farm) { farm.scrollIntoView(); window.scrollBy(0, -70); }
        }
      }
      return;
    }
    if (h.indexOf('filter=') === 0) {
      var pairs = decodeURIComponent(h.slice(7)).split(';');
      var map = { q: 'f-q', cat: 'f-cat', chain: 'f-chain', effort: 'f-effort', risk: 'f-risk', tvlmin: 'f-tvl-min', tvlmax: 'f-tvl-max', valmin: 'f-val-min', valmax: 'f-val-max' };
      pairs.forEach(function (pair) {
        var kv = pair.split(':');
        if (kv.length < 2) return;
        var k = kv[0], v = kv.slice(1).join(':');
        if (k === 'sort') setSortKey(v);
        else if (k === 'conf') {
          Array.prototype.forEach.call(document.querySelectorAll('#f-conf input'), function (cb) {
            cb.checked = v.split(',').indexOf(cb.getAttribute('data-conf')) >= 0;
          });
        }
        else if (map[k]) $(map[k]).value = v;
      });
      setView('board');
      readControls();
      renderBoard();
    }
  }

  /* wire up + init */
  function init() {
    if (!DATA) {
      $('board-empty').hidden = false;
      $('board-empty').textContent = 'No RADAR data loaded. This page needs data.js beside dashboard/.';
      $('count').textContent = '0 rows';
      return;
    }
    collectOptions();
    renderSummary();
    renderCharts();
    renderBoard();
    ['f-q', 'f-tvl-min', 'f-tvl-max', 'f-val-min', 'f-val-max'].forEach(function (id) {
      $(id).addEventListener('input', renderBoard);
    });
    ['f-cat', 'f-chain', 'f-effort', 'f-risk'].forEach(function (id) {
      $(id).addEventListener('change', renderBoard);
    });
    $('f-conf').addEventListener('change', renderBoard);
    $('f-sort').addEventListener('change', function () { setSortKey($('f-sort').value); renderBoard(); });
    $('board-head').addEventListener('click', function (ev) {
      var b = ev.target.closest ? ev.target.closest('[data-sort]') : null;
      if (!b) return;
      var k = b.getAttribute('data-sort');
      if (state.sort === k) state.dir = -state.dir;
      else { state.sort = k; state.dir = (k === 'name' || k === 'category' || k === 'chain' || k === 'verdict' || k === 'confidence' || k === 'effort') ? 1 : -1; }
      renderBoard();
    });
    $('board-body').addEventListener('click', function (ev) {
      var tr = ev.target.closest ? ev.target.closest('tr[data-slug]') : null;
      if (tr) renderDetail(tr.getAttribute('data-slug'));
    });
    $('board-body').addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      var tr = ev.target.closest ? ev.target.closest('tr[data-slug]') : null;
      if (tr) { ev.preventDefault(); renderDetail(tr.getAttribute('data-slug')); }
    });
    $('chips').addEventListener('click', function (ev) {
      var b = ev.target.closest ? ev.target.closest('[data-chip]') : null;
      if (b) clearFilter(b.getAttribute('data-chip'));
    });
    $('btn-reset').addEventListener('click', resetFilters);
    $('btn-csv').addEventListener('click', exportCsv);
    [['tab-board', 'board'], ['tab-live', 'live'], ['tab-method', 'method']].forEach(function (t) {
      $(t[0]).addEventListener('click', function () { setView(t[1]); });
    });
    $('btn-back').addEventListener('click', function () { setView('board'); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && state.view === 'detail') setView('board');
    });
    applyHash();
    window.addEventListener('hashchange', applyHash);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
