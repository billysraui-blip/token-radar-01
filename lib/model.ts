// Token launch radar — valuation model for token-radar-01.
//
// Reads one sealed DefiLlama snapshot, fits a ridge regression of log10(market cap)
// on the protocols that already trade, and scores every pre-token protocol with an
// implied launch value, a range, a confidence grade and its nearest traded peers.
// Nothing here is keyed to a protocol name: the same functions score every row,
// and every number in the output can be traced back to the snapshot's own figures.
//
// Model, in one paragraph: peers are the protocols with a positive market cap.
// Features are [1, log10(TVL), log10(chain count), log10(age in days + 1),
// clamped 7-day TVL change / 100]. Ridge (lambda 1.0 on the slopes, the intercept
// unpenalised) is solved closed-form by Gaussian elimination, so the fit is exact
// and deterministic. A category effect — the median ridge residual of the category's
// peers, shrunk by n / (n + 8) toward the global median residual — is added to the
// ridge prediction. Implied value is 10 to that prediction, clamped to a safety
// band of [max(1, 0.002 x TVL), 5 x TVL]. The 80% range is +/-1.28 x the residual
// standard deviation in log10. Confidence grades A-D follow peer count per category
// and data completeness. All values are ESTIMATES of this model, under the
// assumptions written in the dashboard's "How it's valued" page and in data.js.

import { farmPlan } from './farm.ts';
import type { FarmOutcome } from './farm.ts';

/** One protocol entry of the sealed snapshot. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** Why rows were left out while parsing, counted, never thrown. */
export interface SnapshotAudit {
  duplicates: number;
  invalid_tvl: number;
  invalid_rows: number;
  watchlist_missing: number;
}

/** The whole snapshot document, as the model scores it. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
  audit: SnapshotAudit;
}

/** The ridge fit's constants, as the dashboard states them. */
export interface ModelConstants {
  lambda: number;
  shrinkage_prior: number;
  range_z: number;
  clamp_low_mult: number;
  clamp_high_mult: number;
  growth_floor: number;
  growth_cap: number;
  unknown_age_days: number;
}

export const MODEL: ModelConstants = {
  lambda: 1.0,
  shrinkage_prior: 8,
  range_z: 1.28,
  clamp_low_mult: 0.002,
  clamp_high_mult: 5,
  growth_floor: -60,
  growth_cap: 120,
  unknown_age_days: 365,
};

export const MODEL_VERSION = 'radar-ridge-1';

/** How many pre-token protocols below the watchlist floor the early radar carries. */
export const EARLY_ROWS = 160;

/** How many live-token protocols the Live token view carries, by market cap. */
export const LIVE_ROWS = 24;

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

function finiteNum(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clampNum(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

function log10(value: number): number {
  return Math.log10(Math.max(value, 1e-9));
}

function round4(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Whole days from `listedAt` to `asOf`; null when either date is absent or unparseable. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The five regression features of one protocol (intercept first). */
export function featuresOf(p: SnapshotProtocol, asOf: string): number[] {
  const age = ageDays(asOf, p.listed_at) ?? MODEL.unknown_age_days;
  const growth = clampNum(finiteNum(p.change_7d, 0), MODEL.growth_floor, MODEL.growth_cap) / 100;
  return [1, log10(p.tvl_usd), log10(Math.max(1, p.chains.length)), log10(age + 1), growth];
}

/** Solve A x = b for a small square matrix by Gaussian elimination with partial pivoting. */
export function solveLinear(aIn: number[][], bIn: number[]): number[] {
  const n = bIn.length;
  const a = aIn.map((row) => [...row]);
  const b = [...bIn];
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(a[r]![col]!) > Math.abs(a[pivot]![col]!)) pivot = r;
    }
    if (Math.abs(a[pivot]![col]!) < 1e-12) a[pivot]![col] = 1e-12;
    if (pivot !== col) {
      const tmpRow = a[col]!;
      a[col] = a[pivot]!;
      a[pivot] = tmpRow;
      const tmpB = b[col]!;
      b[col] = b[pivot]!;
      b[pivot] = tmpB;
    }
    for (let r = col + 1; r < n; r++) {
      const factor = a[r]![col]! / a[col]![col]!;
      for (let c = col; c < n; c++) a[r]![c]! -= factor * a[col]![c]!;
      b[r]! -= factor * b[col]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = b[r]!;
    for (let c = r + 1; c < n; c++) sum -= a[r]![c]! * x[c]!;
    x[r] = sum / a[r]![r]!;
  }
  return x;
}

/** One traded peer, kept with its features for the fit and for comparables. */
export interface Peer {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  mcap_usd: number;
  x: number[];
  y: number;
}

/** The fitted model: ridge coefficients, category effects, fit quality, peer table. */
export interface RidgeFit {
  beta: number[];
  categoryEffect: Map<string, number>;
  categoryPeers: Map<string, number>;
  globalMedianResidual: number;
  residSd: number;
  r2: number;
  peerCount: number;
  featureMean: number[];
  featureSd: number[];
  peers: Peer[];
}

/**
 * Fit the ridge model on the snapshot's traded protocols (positive market cap and
 * positive TVL). Falls back gracefully when peers are scarce: with fewer than ten
 * peers the coefficients stay at a neutral prior (intercept only, log-TVL slope
 * 0.5) and the category effects are zero, so scoring still proceeds.
 */
export function fitRidge(snapshot: Snapshot): RidgeFit {
  const peers: Peer[] = [];
  for (const p of snapshot.protocols) {
    if (p.mcap_usd === null || p.mcap_usd <= 0) continue;
    if (!(p.tvl_usd > 0) || !Number.isFinite(p.tvl_usd)) continue;
    peers.push({
      slug: p.slug,
      name: p.name,
      category: p.category,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      x: featuresOf(p, snapshot.as_of),
      y: log10(p.mcap_usd),
    });
  }
  const dim = 5;
  const featureMean = new Array<number>(dim).fill(0);
  const featureSd = new Array<number>(dim).fill(1);
  for (let j = 1; j < dim; j++) {
    const vals = peers.map((peer) => peer.x[j]!);
    const mean = vals.length > 0 ? vals.reduce((s, v) => s + v, 0) / vals.length : 0;
    const variance = vals.length > 0 ? vals.reduce((s, v) => s + (v - mean) * (v - mean), 0) / vals.length : 1;
    featureMean[j] = mean;
    featureSd[j] = Math.sqrt(variance) > 1e-9 ? Math.sqrt(variance) : 1;
  }

  let beta: number[] = [0, 0.5, 0, 0, 0];
  if (peers.length >= 10) {
    const xtx: number[][] = Array.from({ length: dim }, () => new Array<number>(dim).fill(0));
    const xty: number[] = new Array<number>(dim).fill(0);
    for (const peer of peers) {
      for (let i = 0; i < dim; i++) {
        xty[i]! += peer.x[i]! * peer.y;
        for (let j = 0; j < dim; j++) xtx[i]![j]! += peer.x[i]! * peer.x[j]!;
      }
    }
    for (let i = 1; i < dim; i++) xtx[i]![i]! += MODEL.lambda;
    beta = solveLinear(xtx, xty);
  }

  // Category effect: median ridge residual per category, shrunk toward the global
  // median residual by n / (n + 8). Rare categories are pulled to the global value.
  const ridgeResiduals = peers.map((peer) => {
    let pred = 0;
    for (let i = 0; i < dim; i++) pred += beta[i]! * peer.x[i]!;
    return { peer, residual: peer.y - pred };
  });
  const globalMedianResidual = median(ridgeResiduals.map((r) => r.residual));
  const byCategory = new Map<string, number[]>();
  for (const r of ridgeResiduals) {
    const key = r.peer.category ?? 'Uncategorized';
    const list = byCategory.get(key) ?? [];
    list.push(r.residual);
    byCategory.set(key, list);
  }
  const categoryEffect = new Map<string, number>();
  const categoryPeers = new Map<string, number>();
  for (const [key, list] of byCategory) {
    const shrink = list.length / (list.length + MODEL.shrinkage_prior);
    categoryEffect.set(key, globalMedianResidual + shrink * (median(list) - globalMedianResidual));
    categoryPeers.set(key, list.length);
  }

  // Final residuals, after the category effect, set the range and the R-squared.
  let ssRes = 0;
  let ssTot = 0;
  const yMean = peers.length > 0 ? peers.reduce((s, peer) => s + peer.y, 0) / peers.length : 0;
  const finalResiduals: number[] = [];
  for (const peer of peers) {
    let pred = 0;
    for (let i = 0; i < dim; i++) pred += beta[i]! * peer.x[i]!;
    pred += categoryEffect.get(peer.category ?? 'Uncategorized') ?? globalMedianResidual;
    const resid = peer.y - pred;
    finalResiduals.push(resid);
    ssRes += resid * resid;
    ssTot += (peer.y - yMean) * (peer.y - yMean);
  }
  const residSd = finalResiduals.length > 0
    ? Math.sqrt(finalResiduals.reduce((s, r) => s + r * r, 0) / finalResiduals.length)
    : 1;
  const r2 = ssTot > 0 ? Math.max(0, 1 - ssRes / ssTot) : 0;

  return {
    beta,
    categoryEffect,
    categoryPeers,
    globalMedianResidual,
    residSd,
    r2,
    peerCount: peers.length,
    featureMean,
    featureSd,
    peers,
  };
}

/** One nearest traded peer, for the detail view. */
export interface Comparable {
  slug: string;
  name: string;
  tvl_usd: number;
  mcap_usd: number;
  distance: number;
}

/** The valuation of one protocol under the fitted model. */
export interface Valuation {
  implied_value_usd: number;
  implied_low_usd: number;
  implied_high_usd: number;
  pred_log10: number;
  ridge_log10: number;
  category_effect: number;
  growth_pct: number;
  age_days: number | null;
  confidence: 'A' | 'B' | 'C' | 'D';
  comparables: Comparable[];
}

/**
 * Confidence grade. A needs many same-category peers, complete data and a small
 * category effect; B needs a solid peer count; C is the default for thin peer
 * coverage or a missing field; D is for double-missing data or an extreme TVL
 * outside the traded peer range.
 */
export function confidenceOf(
  p: SnapshotProtocol,
  fit: RidgeFit,
  catEffect: number,
  age: number | null,
): 'A' | 'B' | 'C' | 'D' {
  const catPeers = fit.categoryPeers.get(p.category ?? 'Uncategorized') ?? 0;
  const missingChange = p.change_7d === null;
  const missingAge = age === null;
  const missingCount = (missingChange ? 1 : 0) + (missingAge ? 1 : 0) + (p.chains.length === 0 ? 1 : 0);
  const extremeTvl = p.tvl_usd >= 10_000_000_000 || p.tvl_usd < 5_000_000;
  if (missingCount >= 2 || extremeTvl) return 'D';
  // Thresholds are set to the peer data, not to round numbers: the largest
  // same-category peer count in this snapshot is 15 (Lending), so a 30-peer
  // bar for A would make A unreachable by construction. A needs a well-peered
  // category (12+), complete data and a small category effect; B needs 6+.
  if (catPeers >= 12 && missingCount === 0 && Math.abs(catEffect) < 0.35) return 'A';
  if (catPeers >= 6 && missingCount <= 1) return 'B';
  return 'C';
}

/** The 3-5 traded peers nearest in standardised feature space. */
export function nearestPeers(p: SnapshotProtocol, fit: RidgeFit, asOf: string): Comparable[] {
  const x = featuresOf(p, asOf);
  const scored = fit.peers
    .filter((peer) => peer.slug !== p.slug)
    .map((peer) => {
      let distSq = 0;
      for (let j = 1; j < 5; j++) {
        const a = (x[j]! - fit.featureMean[j]!) / fit.featureSd[j]!;
        const b = (peer.x[j]! - fit.featureMean[j]!) / fit.featureSd[j]!;
        distSq += (a - b) * (a - b);
      }
      return { peer, distance: Math.sqrt(distSq) };
    })
    .sort((a, b) => a.distance - b.distance || (a.peer.slug < b.peer.slug ? -1 : a.peer.slug > b.peer.slug ? 1 : 0));
  return scored.slice(0, 5).map((s) => ({
    slug: s.peer.slug,
    name: s.peer.name,
    tvl_usd: s.peer.tvl_usd,
    mcap_usd: s.peer.mcap_usd,
    distance: round4(s.distance),
  }));
}

/** Score one protocol: ridge prediction plus category effect, clamped, with range. */
export function valueProtocol(p: SnapshotProtocol, fit: RidgeFit, asOf: string): Valuation {
  const x = featuresOf(p, asOf);
  let ridge = 0;
  for (let i = 0; i < 5; i++) ridge += fit.beta[i]! * x[i]!;
  const key = p.category ?? 'Uncategorized';
  const catEffect = fit.categoryEffect.get(key) ?? fit.globalMedianResidual;
  const pred = ridge + catEffect;
  const low = Math.max(1, Math.round(Math.pow(10, pred - MODEL.range_z * fit.residSd)));
  const high = Math.round(Math.pow(10, pred + MODEL.range_z * fit.residSd));
  const raw = Math.pow(10, pred);
  const floor = Math.max(1, MODEL.clamp_low_mult * p.tvl_usd);
  const ceiling = MODEL.clamp_high_mult * p.tvl_usd;
  const implied = Math.max(1, Math.round(clampNum(raw, floor, ceiling)));
  const clampedLow = Math.max(1, Math.min(low, implied));
  const clampedHigh = Math.max(implied, Math.min(high, Math.round(ceiling)));
  const age = ageDays(asOf, p.listed_at);
  const growthPct = clampNum(finiteNum(p.change_7d, 0), MODEL.growth_floor, MODEL.growth_cap);
  return {
    implied_value_usd: implied,
    implied_low_usd: clampedLow,
    implied_high_usd: clampedHigh,
    pred_log10: round4(pred),
    ridge_log10: round4(ridge),
    category_effect: round4(catEffect),
    growth_pct: growthPct,
    age_days: age,
    confidence: confidenceOf(p, fit, catEffect, age),
    comparables: nearestPeers(p, fit, asOf),
  };
}

// ---------------------------------------------------------------- selection

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCLUDED_CATEGORIES = new Set(['CEX', 'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

/** The extra early-row filters from the design: not an exchange product, not a
 *  wrapped/staked/bridged product, not a versioned pool, not an exchange name. */
export function earlyExclusionReason(p: SnapshotProtocol): string | null {
  if (!isPreToken(p)) return 'has-token';
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return 'category';
  if (VERSIONED_NAME.test(p.name)) return 'versioned-name';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped-word';
  const lower = p.name.toLowerCase();
  if (EXCHANGE_PREFIXES.some((e) => lower.startsWith(e.toLowerCase()))) return 'exchange-prefix';
  return null;
}

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  implied_value_usd: number;
  implied_low_usd: number;
  implied_high_usd: number;
  confidence: 'A' | 'B' | 'C' | 'D';
  comparables: Comparable[];
  model: {
    pred_log10: number;
    ridge_log10: number;
    category_effect: number;
    growth_pct: number;
    peer_category_count: number;
    resid_sd: number;
    r2: number;
  };
  farm_steps: string[];
  effort: string;
  risk_flags: string[];
  capital_usd: number;
  hold_days: number;
  cadence: string;
  signals_monitored: string[];
  dont_do: string;
}

/** A live-token protocol: it already trades, so the board shows the market's own value. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** Counts that explain how the 200 board rows were chosen, for data.js. */
export interface SelectionSummary {
  watchlist_total: number;
  watchlist_in_board: number;
  early_total: number;
  early_tier1_eligible: number;
  early_tier2_category_relaxed: number;
  early_candidates_below_floor: number;
  early_excluded_category: number;
  early_excluded_name: number;
  early_excluded_has_token: number;
  live_total: number;
}

/** Everything the dashboard needs: the board, the live set, and the model. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  ridge: {
    lambda: number;
    beta: number[];
    resid_sd: number;
    r2: number;
    peer_count: number;
    features: string[];
  };
  assumptions: string[];
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  selection: SelectionSummary;
  confidence_counts: { A: number; B: number; C: number; D: number };
  rows: BoardRow[];
  live: LiveRow[];
}

export const ASSUMPTIONS: string[] = [
  'ASSUMPTION: a protocol that launches a token is valued at the median market multiple of its category peers, as fitted by ridge regression on traded protocols in this snapshot.',
  'ASSUMPTION: implied value is an estimate from TVL, chain count, age and 7-day TVL change only; it is not a prediction that a token will launch, or when.',
  'ASSUMPTION: protocols with no listed_at date are scored as if 365 days old; protocols with no change_7d are scored as if 0% change.',
  'ASSUMPTION: the 80% range is +/-1.28 x the residual standard deviation of the fit (log10), so most traded peers fall outside a narrow band; the range is wide on purpose.',
  'ASSUMPTION: farm plans describe on-chain actions that may qualify for a future distribution; no points program is claimed, because the snapshot carries no such field.',
  'ASSUMPTION: the early board is the top pre-token protocols below the $50M floor by TVL. 138 pass every filter; 22 further rows are pre-token below-floor protocols whose only exclusion was their category (bridge / liquid staking / CEX), counted separately as tier 2 — the versioned / wrapped / staked name filter is never relaxed.',
  'ASSUMPTION: confidence A needs 12+ same-category traded peers, complete data and a small category effect; B needs 6+ peers. The largest category peer count in this snapshot is 15, so a higher bar would make A unreachable.',
  'ASSUMPTION: confidence grades A-D measure data coverage (same-category peer count and field completeness), not confidence in the value itself. The 80% range is about 0.084x to 11.9x the point estimate, so neighbouring ranks are not statistically distinguishable by value alone.',
  'ASSUMPTION: a market cap of exactly 0 in the snapshot is treated as missing (no token recorded); the no-token test is mcap, gecko_id and symbol all absent after that normalisation.',
  'All values are model estimates, not financial advice and not a promise of any distribution.',
];

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX' && (p.mcap_usd ?? 0) > 0)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/** Build the 200-row board: all 40 watchlist slugs plus the top 160 early rows. */
export function buildBoard(snapshot: Snapshot, fit: RidgeFit): { board: BoardRow[]; selection: SelectionSummary } {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const watchlistInBoard = chosen.size;

  let earlyCandidates = 0;
  let excludedCategory = 0;
  let excludedName = 0;
  let excludedHasToken = 0;
  const earlyPool: SnapshotProtocol[] = [];
  for (const p of snapshot.protocols) {
    if (chosen.has(p.slug)) continue;
    if (p.tvl_usd >= snapshot.floor_usd) continue;
    earlyCandidates++;
    const reason = earlyExclusionReason(p);
    if (reason === 'has-token') {
      excludedHasToken++;
      continue;
    }
    if (reason === 'category') {
      excludedCategory++;
      continue;
    }
    if (reason !== null) {
      excludedName++;
      continue;
    }
    earlyPool.push(p);
  }
  earlyPool.sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const early = earlyPool.slice(0, EARLY_ROWS);
  // Tier 2 fill: the fully eligible early pool holds only 138 protocols on this
  // snapshot (210 pre-token below the floor minus 58 category and 14 name
  // exclusions), so a 200-row board needs 22 more. The fill takes the highest-TVL
  // pre-token protocols below the floor that were excluded by category alone —
  // the name filter (versioned / wrapped / staked / exchange-prefixed) is never
  // relaxed, because such a name marks a derivative product, while a standalone
  // bridge or liquid-staking protocol with no token recorded can still plausibly
  // launch one. The count is reported in the selection summary, never hidden.
  let earlyTier2 = 0;
  if (early.length < EARLY_ROWS) {
    const tier2Pool: SnapshotProtocol[] = [];
    for (const p of snapshot.protocols) {
      if (chosen.has(p.slug) || early.some((e) => e.slug === p.slug)) continue;
      if (p.tvl_usd >= snapshot.floor_usd) continue;
      if (!isPreToken(p)) continue;
      if (p.category === null || !EXCLUDED_CATEGORIES.has(p.category)) continue;
      if (VERSIONED_NAME.test(p.name) || WRAPPED_WORD.test(p.name)) continue;
      const lower = p.name.toLowerCase();
      if (EXCHANGE_PREFIXES.some((e) => lower.startsWith(e.toLowerCase()))) continue;
      tier2Pool.push(p);
    }
    tier2Pool.sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    const fill = tier2Pool.slice(0, EARLY_ROWS - early.length);
    earlyTier2 = fill.length;
    for (const p of fill) early.push(p);
  }
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => {
    const v = valueProtocol(p, fit, snapshot.as_of);
    const farm: FarmOutcome = farmPlan(p, v.age_days);
    return { p, v, farm };
  });
  scored.sort((a, b) => b.v.implied_value_usd - a.v.implied_value_usd || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));

  const board: BoardRow[] = scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    age_days: s.v.age_days,
    implied_value_usd: s.v.implied_value_usd,
    implied_low_usd: s.v.implied_low_usd,
    implied_high_usd: s.v.implied_high_usd,
    confidence: s.v.confidence,
    comparables: s.v.comparables,
    model: {
      pred_log10: s.v.pred_log10,
      ridge_log10: s.v.ridge_log10,
      category_effect: s.v.category_effect,
      growth_pct: s.v.growth_pct,
      peer_category_count: fit.categoryPeers.get(s.p.category ?? 'Uncategorized') ?? 0,
      resid_sd: round4(fit.residSd),
      r2: round4(fit.r2),
    },
    farm_steps: s.farm.steps,
    effort: s.farm.effort,
    risk_flags: s.farm.risk_flags,
    capital_usd: s.farm.capital_usd,
    hold_days: s.farm.hold_days,
    cadence: s.farm.cadence,
    signals_monitored: s.farm.signals_monitored,
    dont_do: s.farm.dont_do,
  }));

  const selection: SelectionSummary = {
    watchlist_total: snapshot.watchlist.length,
    watchlist_in_board: watchlistInBoard,
    early_total: early.length,
    early_tier1_eligible: early.length - earlyTier2,
    early_tier2_category_relaxed: earlyTier2,
    early_candidates_below_floor: earlyCandidates,
    early_excluded_category: excludedCategory,
    early_excluded_name: excludedName,
    early_excluded_has_token: excludedHasToken,
    live_total: liveRows(snapshot).length,
  };
  return { board, selection };
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData; fit: RidgeFit } {
  const fit = fitRidge(snapshot);
  const { board, selection } = buildBoard(snapshot, fit);
  const live = liveRows(snapshot);
  const confidenceCounts = { A: 0, B: 0, C: 0, D: 0 };
  for (const row of board) confidenceCounts[row.confidence]++;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    ridge: {
      lambda: MODEL.lambda,
      beta: fit.beta.map(round4),
      resid_sd: round4(fit.residSd),
      r2: round4(fit.r2),
      peer_count: fit.peerCount,
      features: ['intercept', 'log10(TVL)', 'log10(chain count)', 'log10(age_days + 1)', 'clamped change_7d / 100'],
    },
    assumptions: ASSUMPTIONS,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: selection.early_total,
    live_size: live.length,
    selection,
    confidence_counts: confidenceCounts,
    rows: board,
    live,
  };
  return { board, radar, fit };
}

/**
 * The snapshot out of a file's text. Field-level corruption is tolerated: a null
 * entry, a duplicate slug, an invalid TVL or a bad date is skipped or defaulted
 * and counted in `audit`, never a crash. Only a file that is not JSON at all, or
 * not a JSON object, is refused with a SnapshotError.
 */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SnapshotError('snapshot.json is not a JSON object');
  }
  const o = raw as Record<string, unknown>;
  const asOf = typeof o.as_of === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.as_of) ? o.as_of : '2026-11-14';
  const source = typeof o.source === 'string' ? o.source : 'unknown';
  const floor = typeof o.floor_usd === 'number' && Number.isFinite(o.floor_usd) && o.floor_usd > 0
    ? Math.floor(o.floor_usd)
    : 50_000_000;
  const audit: SnapshotAudit = { duplicates: 0, invalid_tvl: 0, invalid_rows: 0, watchlist_missing: 0 };
  const seen = new Set<string>();
  const protocols: SnapshotProtocol[] = [];
  const rawList = Array.isArray(o.protocols) ? o.protocols : [];
  for (const v of rawList) {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      audit.invalid_rows++;
      continue;
    }
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || p.slug.trim() === '' || /\s/.test(p.slug)) {
      audit.invalid_rows++;
      continue;
    }
    if (seen.has(p.slug)) {
      audit.duplicates++;
      continue;
    }
    const tvl = p.tvl_usd;
    if (typeof tvl !== 'number' || !Number.isFinite(tvl) || tvl <= 0 || tvl > 1e15) {
      audit.invalid_tvl++;
      continue;
    }
    seen.add(p.slug);
    const mcap = typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) && p.mcap_usd > 0 ? p.mcap_usd : null;
    const gecko = typeof p.gecko_id === 'string' && p.gecko_id !== '' && p.gecko_id !== '-' ? p.gecko_id : null;
    const symbol = typeof p.symbol === 'string' && p.symbol !== '' && p.symbol !== '-' ? p.symbol : null;
    protocols.push({
      slug: p.slug,
      name: typeof p.name === 'string' && p.name.trim() !== '' ? p.name : p.slug,
      category: typeof p.category === 'string' && p.category !== '' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: Math.floor(tvl),
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: mcap,
      listed_at: typeof p.listed_at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(p.listed_at) ? p.listed_at.slice(0, 10) : null,
      gecko_id: gecko,
      symbol,
    });
  }
  const watchlist: string[] = [];
  if (Array.isArray(o.watchlist)) {
    for (const s of o.watchlist) {
      if (typeof s !== 'string' || s === '') continue;
      if (!watchlist.includes(s)) watchlist.push(s);
    }
  }
  audit.watchlist_missing = watchlist.filter((s) => !seen.has(s)).length;
  return { as_of: asOf, source, floor_usd: floor, protocols, watchlist, audit };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `the board holds ${board.length} rows, outside 100..4000`;
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) {
    if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  }
  for (let i = 1; i < board.length; i++) {
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 1e14) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
    if (r.implied_low_usd < 1 || r.implied_high_usd < r.implied_value_usd) return `${r.slug} has an inconsistent value range`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      if (s.trim().length < 20 || s.trim().length > 600) return `${r.slug} has a farm step of ${s.trim().length} characters`;
    }
  }
  return null;
}

/** The dashboard's whole dataset as one classic script: window.RADAR, no fetch. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
