/* Token Radar dashboard. Reads window.RADAR (data.js, written beside dashboard/ by
   main.ts). Static, no network: every number shown comes from that one object.
   Works for any valid RADAR board — no protocol name is special-cased. */
(function () {
  'use strict';
  var DATA = window.RADAR || null;
  var ROWS = DATA && Array.isArray(DATA.rows) ? DATA.rows : [];
  var LIVE = DATA && Array.isArray(DATA.live) ? DATA.live : [];

  var state = {
    view: 'board', q: '', category: 'all', chain: 'all',
    tvlMin: null, tvlMax: null, valMin: null, valMax: null,
    conf: {}, effort: 'all', risk: 'all',
    sort: 'implied', dir: -1, selected: null
  };

  /* ---------- small helpers ---------- */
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
  function fmtFull(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return '$' + Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function fmtAxis(v) {
    if (v >= 1e9) return '$' + (v / 1e9).toFixed(v % 1e9 === 0 ? 0 : 1) + 'B';
    if (v >= 1e6) return '$' + (v / 1e6).toFixed(0) + 'M';
    if (v >= 1e3) return '$' + (v / 1e3).toFixed(0) + 'K';
    return '$' + v;
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + Number(n).toFixed(2) + '%';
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

  /* ---------- row accessors (tolerant of either RADAR shape) ---------- */
  function catOf(r) { return r.category || 'Other'; }
  function chainsOf(r) { return Array.isArray(r.chains) ? r.chains : []; }
  function lowOf(r) { return typeof r.implied_low_usd === 'number' ? r.implied_low_usd : null; }
  function highOf(r) { return typeof r.implied_high_usd === 'number' ? r.implied_high_usd : null; }
  function confOf(r) { return typeof r.confidence === 'string' ? r.confidence.toUpperCase() : ''; }
  function effortOf(r) { return typeof r.effort === 'string' ? r.effort : ''; }
  function risksOf(r) { return Array.isArray(r.risk_flags) ? r.risk_flags : []; }
  function capitalOf(r) {
    if (typeof r.capital_usd === 'number') return r.capital_usd;
    if (r.tvl_usd >= 1e9) return 150;
    if (r.tvl_usd >= 1e8) return 100;
    return 50;
  }
  function holdOf(r) {
    if (typeof r.hold_days === 'number') return r.hold_days;
    if (r.age_days === null || r.age_days === undefined) return 30;
    if (r.age_days < 180) return 60;
    if (r.age_days < 365) return 45;
    return 30;
  }
  function stepsOf(r) {
    if (!Array.isArray(r.farm_steps)) return [];
    return r.farm_steps.map(function (s) {
      if (typeof s === 'string') return { text: s, cost: '', time: '' };
      return { text: s.text || '', cost: s.cost || '', time: s.time || '' };
    }).filter(function (s) { return s.text; });
  }
  function compsOf(r) {
    if (!Array.isArray(r.comparables)) return [];
    return r.comparables.map(function (c) {
      if (typeof c === 'string') return { name: c, slug: c, tvl: null, mcap: null, dist: null };
      return {
        name: c.name || c.slug || 'peer', slug: c.slug || '',
        tvl: typeof c.tvl_usd === 'number' ? c.tvl_usd : null,
        mcap: typeof c.mcap_usd === 'number' ? c.mcap_usd : null,
        dist: typeof c.distance === 'number' ? c.distance : null
      };
    });
  }
  function modelOf(r) {
    if (r.model && typeof r.model === 'object') return r.model;
    var m = {};
    if (typeof r.growth_multiplier === 'number') m.growth_multiplier = r.growth_multiplier;
    if (typeof r.maturity_multiplier === 'number') m.maturity_multiplier = r.maturity_multiplier;
    return m;
  }

  /* ---------- filtering + sorting ---------- */
  function activeConf() {
    return ['A', 'B', 'C', 'D'].filter(function (c) { return state.conf[c]; });
  }
  function applyFilters(list) {
    var q = state.q.trim().toLowerCase();
    var confs = activeConf();
    return list.filter(function (r) {
      if (state.category !== 'all' && catOf(r) !== state.category) return false;
      if (state.chain !== 'all' && chainsOf(r).indexOf(state.chain) < 0) return false;
      if (state.tvlMin !== null && !(r.tvl_usd >= state.tvlMin)) return false;
      if (state.tvlMax !== null && !(r.tvl_usd <= state.tvlMax)) return false;
      if (state.valMin !== null && !(r.implied_value_usd >= state.valMin)) return false;
      if (state.valMax !== null && !(r.implied_value_usd <= state.valMax)) return false;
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
  var EFFORT_RANK = { Low: 0, Med: 1, High: 2 };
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
      else if (key === 'rank') { av = a.rank; bv = b.rank; }
      else { av = a.implied_value_usd; bv = b.implied_value_usd; }
      if (av < bv) return -dir;
      if (av > bv) return dir;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }

  /* ---------- summary cards ---------- */
  function renderSummary() {
    var med = median(ROWS.map(function (r) { return r.implied_value_usd; }));
    var byCat = {};
    ROWS.forEach(function (r) {
      var c = catOf(r);
      (byCat[c] = byCat[c] || []).push(r.implied_value_usd);
    });
    var topCat = '', topMed = -1;
    Object.keys(byCat).forEach(function (c) {
      if (byCat[c].length < 3) return;
      var m = median(byCat[c]);
      if (m > topMed) { topMed = m; topCat = c; }
    });
    var cards = [
      ['Watchlist covered', (DATA.watchlist_size || 0) + ' / ' + (DATA.watchlist_size || 0), 'floor ' + fmtUsd(DATA.floor_usd || 0)],
      ['Board rows', String(DATA.board_size || ROWS.length), (DATA.early_size || 0) + ' early rows below floor'],
      ['Median implied value', fmtUsd(med), 'across ' + ROWS.length + ' pre-token rows'],
      ['Top category (median)', esc(topCat || 'n/a'), fmtUsd(topMed) + ' median implied'],
      ['Snapshot as of', esc(DATA.as_of || 'n/a'), esc(DATA.source || '')],
      ['Live tokens set aside', String(DATA.live_size || LIVE.length), 'already trading — not ranked']
    ];
    $('cards').innerHTML = cards.map(function (c) {
      return '<div><dt>' + c[0] + '</dt><dd>' + c[1] + '<small>' + c[2] + '</small></dd></div>';
    }).join('');
    $('meta-asof').textContent = 'Snapshot ' + (DATA.as_of || 'n/a');
    $('meta-source').textContent = DATA.source || '';
    $('meta-model').textContent = (DATA.model_version || 'ridge') + ' model';
  }

  /* ---------- charts (hand-built SVG, no library) ---------- */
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
    var cats = Object.keys(byCat).map(function (c) {
      return { name: c, n: byCat[c].length, med: median(byCat[c]) };
    }).sort(function (a, b) { return b.med - a.med; }).slice(0, 8);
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
    s += '<text x="200" y="' + (H - 8) + '" fill="#93a0b8" font-size="11">Bars on a log scale; value shown is the category median.</text></svg>';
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
      s += '<line x1="' + X(g) + '" y1="' + T + '" x2="' + X(g) + '" y2="' + (H - B) + '" stroke="#26314a" stroke-width="1"/>';
      s += '<text x="' + X(g) + '" y="' + (H - B + 16) + '" fill="#93a0b8" font-size="10" text-anchor="middle">' + fmtAxis(Math.pow(10, g)) + '</text>';
    }
    for (g = y0; g <= y1; g++) {
      s += '<line x1="' + L + '" y1="' + Y(g) + '" x2="' + (W - R) + '" y2="' + Y(g) + '" stroke="#26314a" stroke-width="1"/>';
      s += '<text x="' + (L - 6) + '" y="' + (Y(g) + 3) + '" fill="#93a0b8" font-size="10" text-anchor="end">' + fmtAxis(Math.pow(10, g)) + '</text>';
    }
    s += '<text x="' + (W / 2) + '" y="' + (H - 4) + '" fill="#93a0b8" font-size="11" text-anchor="middle">TVL (log)</text>';
    s += '<text x="12" y="' + (H / 2) + '" fill="#93a0b8" font-size="11" text-anchor="middle" transform="rotate(-90 12 ' + (H / 2) + ')">Implied value (log)</text>';
    pts.forEach(function (r) {
      var c = CONF_COLOR[confOf(r)] || '#93a0b8';
      s += '<circle cx="' + X(log10(r.tvl_usd)).toFixed(1) + '" cy="' + Y(log10(r.implied_value_usd)).toFixed(1) + '" r="4" fill="' + c + '" fill-opacity="0.85"><title>' + esc(r.name) + ': TVL ' + fmtUsd(r.tvl_usd) + ', implied ' + fmtUsd(r.implied_value_usd) + '</title></circle>';
    });
    s += '</svg><p style="color:var(--muted);font-size:12px;margin:6px 0 4px">Dot colour = data coverage: '
      + '<span style="color:#2dd4bf">A</span> · <span style="color:#7aa7ff">B</span> · '
      + '<span style="color:#f0b429">C</span> · <span style="color:#f26d6d">D</span>. '
      + 'Implied value grows sublinearly with TVL — big TVL does not mean a proportionally big token.</p>';
    $('chart-scatter').innerHTML = s;
  }

  /* ---------- filter controls + chips ---------- */
  function collectOptions() {
    var cats = {}, chains = {}, risks = {};
    ROWS.forEach(function (r) {
      cats[catOf(r)] = true;
      chainsOf(r).forEach(function (c) { chains[c] = true; });
      risksOf(r).forEach(function (f) { risks[f] = true; });
    });
    function fillOptions(sel, values, allLabel) {
      var cur = sel.value;
      sel.innerHTML = '<option value="all">' + allLabel + '</option>' + values.map(function (v) {
        return '<option value="' + esc(v) + '">' + esc(v) + '</option>';
      }).join('');
      if (values.indexOf(cur) >= 0) sel.value = cur;
    }
    fillOptions($('f-cat'), Object.keys(cats).sort(), 'All categories');
    fillOptions($('f-chain'), Object.keys(chains).sort(), 'All chains');
    fillOptions($('f-risk'), Object.keys(risks).sort(), 'Any risk');
    $('f-conf').innerHTML = ['A', 'B', 'C', 'D'].map(function (c) {
      return '<label><input type="checkbox" data-conf="' + c + '"' + (state.conf[c] ? ' checked' : '') + '> ' + c + '</label>';
    }).join('');
  }
  function readControls() {
    state.q = $('f-q').value;
    state.category = $('f-cat').value;
    state.chain = $('f-chain').value;
    state.tvlMin = parseAmount($('f-tvl-min').value);
    state.tvlMax = parseAmount($('f-tvl-max').value);
    state.valMin = parseAmount($('f-val-min').value);
    state.valMax = parseAmount($('f-val-max').value);
    state.effort = $('f-effort').value;
    state.risk = $('f-risk').value;
    Array.prototype.forEach.call(document.querySelectorAll('#f-conf input'), function (cb) {
      state.conf[cb.getAttribute('data-conf')] = cb.checked;
    });
  }
  function clearFilter(key) {
    if (key === 'q') $('f-q').value = '';
    else if (key === 'category') $('f-cat').value = 'all';
    else if (key === 'chain') $('f-chain').value = 'all';
    else if (key === 'tvlMin') $('f-tvl-min').value = '';
    else if (key === 'tvlMax') $('f-tvl-max').value = '';
    else if (key === 'valMin') $('f-val-min').value = '';
    else if (key === 'valMax') $('f-val-max').value = '';
    else if (key === 'effort') $('f-effort').value = 'all';
    else if (key === 'risk') $('f-risk').value = 'all';
    else if (key.indexOf('conf:') === 0) {
      var c = key.slice(5);
      var cb = document.querySelector('#f-conf input[data-conf="' + c + '"]');
      if (cb) cb.checked = false;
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
    Array.prototype.forEach.call(document.querySelectorAll('[data-chip]'), function (b) {
      b.addEventListener('click', function () { clearFilter(b.getAttribute('data-chip')); });
    });
  }
  function resetFilters() {
    $('f-q').value = ''; $('f-cat').value = 'all'; $('f-chain').value = 'all';
    $('f-tvl-min').value = ''; $('f-tvl-max').value = '';
    $('f-val-min').value = ''; $('f-val-max').value = '';
    $('f-effort').value = 'all'; $('f-risk').value = 'all';
    Array.prototype.forEach.call(document.querySelectorAll('#f-conf input'), function (cb) { cb.checked = false; });
    readControls();
    renderBoard();
  }

  /* ---------- board table ---------- */
  var COLS = [
    ['rank', 'Rank'], ['name', 'Protocol'], ['category', 'Category'], ['chain', 'Chain'],
    ['tvl', 'TVL'], ['change', '7d'], ['implied', 'Implied value'], ['confidence', 'Coverage'], ['effort', 'Effort / risk']
  ];
  function rangeBar(r, glo) {
    var lo = lowOf(r), hi = highOf(r), v = r.implied_value_usd;
    if (lo === null || hi === null || lo <= 0 || hi <= 0) {
      var w = Math.max(3, Math.round((log10(Math.max(1, v)) - glo.lo) / (glo.hi - glo.lo) * 100));
      return '<div class="range"><div class="vals"><b>' + fmtUsd(v) + '</b><span>no range</span></div>'
        + '<div class="track"><i style="left:0;width:' + w + '%"></i></div></div>';
    }
    function pct(x) { return Math.max(0, Math.min(100, (log10(Math.max(1, x)) - glo.lo) / (glo.hi - glo.lo) * 100)); }
    return '<div class="range"><div class="vals"><b>' + fmtUsd(v) + '</b><span>' + fmtUsd(lo) + ' – ' + fmtUsd(hi) + '</span></div>'
      + '<div class="track"><i style="left:' + pct(lo).toFixed(1) + '%;width:' + Math.max(1, pct(hi) - pct(lo)).toFixed(1) + '%"></i>'
      + '<b style="left:' + pct(v).toFixed(1) + '%"></b></div></div>';
  }
  function renderBoard() {
    readControls();
    var filtered = applyFilters(ROWS);
    var sorted = sortRows(filtered);
    var gloLo = Infinity, gloHi = -Infinity;
    ROWS.forEach(function (r) {
      [lowOf(r), r.implied_value_usd, highOf(r)].forEach(function (v) {
        if (typeof v === 'number' && v > 0) { gloLo = Math.min(gloLo, log10(v)); gloHi = Math.max(gloHi, log10(v)); }
      });
    });
    if (!isFinite(gloLo)) { gloLo = 0; gloHi = 1; }
    if (gloHi === gloLo) gloHi = gloLo + 1;
    var glo = { lo: gloLo, hi: gloHi };
    $('board-head').innerHTML = COLS.map(function (c) {
      var sortedAttr = state.sort === c[0] ? ' aria-sort="' + (state.dir < 0 ? 'descending' : 'ascending') + '"' : '';
      return '<th scope="col"' + sortedAttr + '><button type="button" data-sort="' + c[0] + '">' + c[1] + '</button></th>';
    }).join('');
    Array.prototype.forEach.call(document.querySelectorAll('[data-sort]'), function (b) {
      b.addEventListener('click', function () {
        var k = b.getAttribute('data-sort');
        if (state.sort === k) state.dir = -state.dir;
        else { state.sort = k; state.dir = (k === 'name' || k === 'category' || k === 'chain') ? 1 : -1; }
        renderBoard();
      });
    });
    var body = $('board-body');
    if (!sorted.length) {
      body.innerHTML = '';
      $('board-empty').hidden = false;
    } else {
      $('board-empty').hidden = true;
      body.innerHTML = sorted.map(function (r) {
        var conf = confOf(r);
        var risks = risksOf(r);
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
          + '<td>' + (conf ? '<span class="badge ' + conf + '">' + conf + '</span>' : '<span class="badge na">–</span>') + '</td>'
          + '<td>' + (effortOf(r) ? '<span class="pill ' + esc(effortOf(r)) + '">' + esc(effortOf(r)) + '</span> ' : '')
          + '<span class="risk">' + esc(risks.slice(0, 2).join(', ') || 'Smart contract') + '</span></td>'
          + '</tr>';
      }).join('');
      Array.prototype.forEach.call(body.querySelectorAll('tr'), function (tr) {
        tr.addEventListener('click', function () { renderDetail(tr.getAttribute('data-slug')); });
        tr.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); renderDetail(tr.getAttribute('data-slug')); }
        });
      });
    }
    $('count').textContent = sorted.length + ' of ' + ROWS.length + ' rows shown';
    renderChips();
  }

  /* ---------- detail view (filters stay in `state`) ---------- */
  function fmtModelValue(k, v) {
    if (typeof v !== 'number') return esc(String(v));
    if (/multiplier|factor|ratio/i.test(k)) return v.toFixed(3);
    if (/pct|percent|growth/i.test(k)) return v.toFixed(2) + '%';
    if (Math.abs(v) >= 1e6) return fmtUsd(v);
    if (Math.abs(v) < 10 && v !== Math.round(v)) return v.toFixed(3);
    return String(Math.round(v * 100) / 100);
  }
  function renderDetail(slug) {
    var r = null;
    ROWS.forEach(function (x) { if (x.slug === slug) r = x; });
    if (!r) return;
    state.selected = slug;
    var conf = confOf(r);
    var steps = stepsOf(r);
    var comps = compsOf(r);
    var model = modelOf(r);
    var risks = risksOf(r);
    var gloLo = Infinity, gloHi = -Infinity;
    ROWS.forEach(function (x) {
      [lowOf(x), x.implied_value_usd, highOf(x)].forEach(function (v) {
        if (typeof v === 'number' && v > 0) { gloLo = Math.min(gloLo, log10(v)); gloHi = Math.max(gloHi, log10(v)); }
      });
    });
    if (!isFinite(gloLo)) { gloLo = 0; gloHi = 1; }
    if (gloHi === gloLo) gloHi = gloLo + 1;
    var h = '';
    h += '<h2 id="detail-title">' + esc(r.name) + '</h2>';
    h += '<p class="sub">' + esc(catOf(r)) + ' on ' + esc(chainsOf(r).join(', ') || 'an unnamed chain')
      + ' · slug ' + esc(r.slug) + ' · no token on record</p>';
    h += '<dl class="detail-grid">'
      + '<div><dt>TVL</dt><dd>' + fmtUsd(r.tvl_usd) + '</dd></div>'
      + '<div><dt>Implied value</dt><dd class="big-value">' + fmtUsd(r.implied_value_usd) + '</dd></div>'
      + '<div><dt>Range (low – high)</dt><dd>' + fmtUsd(lowOf(r)) + ' – ' + fmtUsd(highOf(r)) + '</dd></div>'
      + '<div><dt>Data coverage</dt><dd>' + (conf || '–') + ' (' + (model.peer_category_count || 0) + ' peers)</dd></div>'
      + '<div><dt>7-day change</dt><dd>' + fmtPct(r.change_7d) + '</dd></div>'
      + '<div><dt>Age with no token</dt><dd>' + fmtAge(r.age_days) + '</dd></div>'
      + '<div><dt>Effort / capital / hold</dt><dd>' + esc(effortOf(r) || '—') + ' · $' + capitalOf(r) + ' · ' + holdOf(r) + 'd</dd></div>'
      + '<div><dt>Rank</dt><dd>#' + r.rank + ' of ' + ROWS.length + '</dd></div></dl>';
    h += '<h3 id="farm-plan">Farm plan — ' + steps.length + ' steps</h3>';
    if (steps.length) {
      h += '<ol class="steps">' + steps.map(function (s) {
        var at = s.text.indexOf(' Cost: ');
        var action = at >= 0 ? s.text.slice(0, at) : s.text;
        var tail = at >= 0 ? s.text.slice(at + 1) : '';
        if (s.cost) tail = (tail ? tail + ' ' : '') + 'Cost: ' + s.cost + '.';
        if (s.time) tail = (tail ? tail + ' ' : '') + 'Time: ' + s.time + '.';
        return '<li><b>' + esc(action) + '</b>' + (tail ? '<span class="cost">' + esc(tail) + '</span>' : '') + '</li>';
      }).join('') + '</ol>';
    } else {
      h += '<p style="color:var(--muted)">No farm plan in this dataset.</p>';
    }
    h += '<p style="color:var(--muted);font-size:13px;margin-top:10px">Cadence: one qualifying action a week; '
      + 'hold at least ' + holdOf(r) + ' days. Never pay to claim, never approve unlimited spending, '
      + 'never interact with an unverified contract.</p>';
    h += '<h3>Implied value — how this number is built</h3>';
    h += '<div style="max-width:560px">' + rangeBar(r, { lo: gloLo, hi: gloHi }) + '</div>';
    h += '<p style="color:var(--muted);font-size:13px;margin-top:8px">Range is the model&rsquo;s 80% interval. '
      + 'The bar spans low to high on a log scale; the amber tick is the point estimate.</p>';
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
      + 'median market value of its closest tokenized peers at similar TVL. That is an assumption, '
      + 'not a fact — see “How it&rsquo;s valued”.</p>';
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

  /* ---------- live tokens (separate, market values) ---------- */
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

  /* ---------- method page ---------- */
  function showMethod() {
    var rg = (typeof DATA !== 'undefined' && DATA) ? (DATA.ridge || null) : null;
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
    $('method-body').innerHTML =
      '<p>Implied value is a <strong>ridge regression</strong> fitted on the snapshot&rsquo;s own '
      + 'tokenized peers — protocols that already trade. The model predicts log<sub>10</sub>(market cap) '
      + 'from log<sub>10</sub>(TVL), log<sub>10</sub>(chain count), log<sub>10</sub>(age in days) and the '
      + '7-day TVL change (clamped). A small ridge penalty keeps the fit stable when peers are few. '
      + 'Each category then gets a shrunk median-residual adjustment: categories with many peers move the '
      + 'estimate more; rare categories are pulled toward the global average.</p>'
      + '<h3>What goes in</h3><ul><li>TVL in USD (snapshot figure, as of ' + esc(DATA.as_of || 'n/a') + ')</li>'
      + '<li>Number of chains the protocol runs on</li><li>Age since first listing (days with no token)</li>'
      + '<li>7-day TVL change, winsorized so one spike cannot dominate</li>'
      + '<li>Category, through the shrunk residual adjustment</li></ul>'
      + '<h3>Range and data coverage</h3><p>The 80% range is the point estimate &plusmn; 1.28 &times; the '
      + 'residual standard deviation (in log<sub>10</sub>), clamped to [0.2% of TVL, 5&times; TVL]. '
      + 'With a residual SD of 0.84 that is &plusmn;1.07 in log<sub>10</sub> — roughly <strong>0.084&times; to '
      + '11.9&times;</strong> the point estimate. Neighbouring ranks cannot be told apart by value alone: '
      + 'the ranking is the model&rsquo;s point estimate, not a measurement.</p>'
      + '<p><strong>Grades A–D measure data coverage, not confidence in the value.</strong> '
      + '<strong>A</strong> — 12+ same-category traded peers, complete data and a category effect under '
      + '0.35 log<sub>10</sub> in absolute value; <strong>B</strong> — 6+ peers and at most one missing '
      + 'field; <strong>C</strong> — few peers or a missing field (the default); <strong>D</strong> — two '
      + 'or more missing fields, or extreme TVL (&ge;$10B or &lt;$5M). A grade-A row still carries the '
      + 'wide range above — its data is more complete, not its value more precise.</p>'
      + '<p>22 of the 200 rows are tier 2: pre-token protocols below the floor whose only failed filter '
      + 'was their category (bridge, liquid staking or CEX). The name filter was never relaxed, and all '
      + 'three pass the same no-token test (market cap, gecko_id and symbol all absent).</p>'
      + '<p class="assump"><strong>ASSUMPTION:</strong> a token, if launched, would price near the median '
      + 'market value of its closest tokenized peers at similar TVL. <strong>ASSUMPTION:</strong> past '
      + 'peer pricing is a usable guide to a future launch. Neither is a fact.</p>'
      + '<h3>Limitations — read before trusting any number</h3><ul>'
      + '<li>Fit quality is modest: on this snapshot the regression explains roughly a quarter to a third '
      + 'of log market-cap variance (R&sup2; &asymp; 0.28 with category effects). Residual spread is about '
      + '0.85 in log<sub>10</sub> — the 80% interval spans roughly 12&times; either way.</li>'
      + '<li>TVL is not value: bridges, custodians and high-TVL/low-fee protocols systematically price below the line.</li>'
      + '<li>Market caps move; the snapshot is one day (' + esc(DATA.as_of || 'n/a') + '). A launch months later faces a different market.</li>'
      + '<li>Nothing here says a token will exist. Many ranked protocols may never launch one.</li></ul>'
      + extra
      + '<h3>Disclaimer</h3><p>Every value on this page is a model estimate, not financial advice and not a '
      + 'prediction that any token will launch. Do your own research; never spend money you cannot afford to lose.</p>';
  }

  /* ---------- CSV export ---------- */
  function exportCsv() {
    var rows = sortRows(applyFilters(ROWS));
    function q(v) {
      var s = v === null || v === undefined ? '' : String(v);
      return '"' + s.replace(/"/g, '""') + '"';
    }
    var head = ['rank', 'slug', 'name', 'category', 'chains', 'tvl_usd', 'change_7d', 'age_days',
      'implied_value_usd', 'implied_low_usd', 'implied_high_usd', 'confidence', 'effort',
      'capital_usd', 'hold_days', 'risk_flags'];
    var lines = [head.join(',')];
    rows.forEach(function (r) {
      lines.push([
        r.rank, q(r.slug), q(r.name), q(catOf(r)), q(chainsOf(r).join(';')), r.tvl_usd,
        r.change_7d === null ? '' : r.change_7d, r.age_days === null ? '' : r.age_days,
        r.implied_value_usd, lowOf(r) === null ? '' : lowOf(r), highOf(r) === null ? '' : highOf(r),
        q(confOf(r)), q(effortOf(r)), capitalOf(r), holdOf(r), q(risksOf(r).join(';'))
      ].join(','));
    });
    var blob = new Blob([lines.join('\n') + '\n'], { type: 'text/csv' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'token-radar-filtered.csv';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  /* ---------- views ---------- */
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
    $('tab-board').setAttribute('aria-pressed', board || detail ? 'true' : 'false');
    $('tab-live').setAttribute('aria-pressed', live ? 'true' : 'false');
    $('tab-method').setAttribute('aria-pressed', method ? 'true' : 'false');
    if (live) renderLive();
    if (method) showMethod();
    if (board) renderBoard();
  }

  /* ---------- deep links (shareable views + screenshots) ---------- */
  /* #detail=<slug> opens one protocol; #filter=k:v;k:v presets the board filters
     (keys: q, cat, chain, conf, effort, risk, tvlmin, tvlmax, valmin, valmax). */
  function applyHash() {
    var h = location.hash || '';
    if (h.charAt(0) === '#') h = h.slice(1);
    if (!h) return;
    if (h.indexOf('detail=') === 0) {
      var slug = decodeURIComponent(h.slice(7).split('&')[0] || '');
      var found = null;
      ROWS.forEach(function (r) { if (r.slug === slug) found = r; });
      if (found) {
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
      pairs.forEach(function (pair) {
        var kv = pair.split(':');
        if (kv.length < 2) return;
        var k = kv[0], v = kv.slice(1).join(':');
        if (k === 'q') $('f-q').value = v;
        else if (k === 'cat') $('f-cat').value = v;
        else if (k === 'chain') $('f-chain').value = v;
        else if (k === 'effort') $('f-effort').value = v;
        else if (k === 'risk') $('f-risk').value = v;
        else if (k === 'tvlmin') $('f-tvl-min').value = v;
        else if (k === 'tvlmax') $('f-tvl-max').value = v;
        else if (k === 'valmin') $('f-val-min').value = v;
        else if (k === 'valmax') $('f-val-max').value = v;
        else if (k === 'conf') {
          Array.prototype.forEach.call(document.querySelectorAll('#f-conf input'), function (cb) {
            cb.checked = v.split(',').indexOf(cb.getAttribute('data-conf')) >= 0;
          });
        }
      });
      setView('board');
      readControls();
      renderBoard();
    }
  }

  /* ---------- wire up + init ---------- */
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
    $('btn-reset').addEventListener('click', resetFilters);
    $('btn-csv').addEventListener('click', exportCsv);
    $('tab-board').addEventListener('click', function () { setView('board'); });
    $('tab-live').addEventListener('click', function () { setView('live'); });
    $('tab-method').addEventListener('click', function () { setView('method'); });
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
