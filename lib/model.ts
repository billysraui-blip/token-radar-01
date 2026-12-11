// Token launch radar — valuation model for token-radar-01.
//
// Reads one sealed DefiLlama snapshot, fits an ordinary least squares
// regression of log10(market cap) on log10(TVL) for the protocols that
// already trade, and scores every pre-token protocol with an implied launch
// value, a range, a confidence grade and its nearest traded peers. Nothing
// here is keyed to a protocol name: the same functions score every row, and
// every number in the output can be traced back to the snapshot's own figures.
//
// Model, in one paragraph: peers are the protocols with a positive market
// cap. The size curve is log10(mcap) = intercept + slope x log10(TVL),
// fitted by OLS (exact, closed-form, deterministic) — ONE curve for every
// row, with no category adjustment at all: the category effect was tested
// in the evidence court and lost on every protocol (see validateValueModel),
// so the shipped model is the bare TVL-only curve. The fit uses the 90
// clean priced peers (see valuePeersFromSnapshot). The 5-feature ridge is
// fitted and compared on the same leave-one-out / walk-forward protocols
// and rejected — see the value summary in data.js. TVL-only validation on
// the 90 peers: LOO x3.6191, single-split walk-forward x2.1446, rolling
// 5-cut x2.0288. Implied value is 10 to that prediction,
// clamped to a safety band of [max(1, 0.002 x TVL), 5 x TVL]. The range is
// EMPIRICAL: P25-P75 and P10-P90 of the leave-one-out residuals, with
// measured coverage. A separate logistic odds model (lib/odds.ts) estimates
// the probability a protocol records a token; implied value is the EXPECTED
// value, value-if-launches x odds. Bootstrap rank ranges come from seeded
// refits of both models. All values are ESTIMATES of this model, under the
// assumptions written in the dashboard's "How it's valued" page and in data.js.

import { ECONOMICS, capitalFor, cheapestChain, farmEconomics, farmEconomicsAtDeposit, farmPlan } from './farm.ts';
import type { FarmEconomics, FarmOutcome } from './farm.ts';
import { fnv1aHex, inverseDiagonal, median, mulberry32, quantileSorted, round2, round4, solveLinear } from './numeric.ts';
import { fitLogistic, logisticSes, ODDS_STAGES, oddsRawFeatures, predictOdds, validateOddsStages } from './odds.ts';
import type { OddsFit, OddsPeer, OddsValidation } from './odds.ts';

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

export const MODEL_VERSION = 'radar-ols-1';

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

/** One traded peer, kept with its features for the fit and for comparables. */
export interface Peer {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  mcap_usd: number;
  listed_at: string | null;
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
 * Finish a fit from a coefficient vector and a ready-made category effect:
 * feature standardisation (for the nearest-peer distance), residual SD and
 * R² after the category effect. Shared by the ridge and OLS fits, so
 * both are scored identically; only the coefficient vector and the
 * category-effect recipe differ between them.
 */
function finishFitWithEffects(
  peers: Peer[],
  beta: number[],
  categoryEffect: Map<string, number>,
  categoryPeers: Map<string, number>,
  globalMedianResidual: number,
): RidgeFit {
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

/**
 * Finish a fit from a coefficient vector: feature standardisation (for the
 * nearest-peer distance), the shrunk category effect, residual SD and R².
 * Shared by the ridge and the OLS fit, so both are scored identically.
 */
function finishFit(peers: Peer[], beta: number[]): RidgeFit {
  const dim = 5;
  // Category effect: median residual per category, shrunk toward the global
  // median residual by n / (n + 8). Rare categories are pulled to the global value.
  const residuals = peers.map((peer) => {
    let pred = 0;
    for (let i = 0; i < dim; i++) pred += beta[i]! * peer.x[i]!;
    return { peer, residual: peer.y - pred };
  });
  const globalMedianResidual = median(residuals.map((r) => r.residual));
  const byCategory = new Map<string, number[]>();
  for (const r of residuals) {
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
  return finishFitWithEffects(peers, beta, categoryEffect, categoryPeers, globalMedianResidual);
}

// ---------------------------------------------------------------- OLS value
//
// The shipped value model from v1.12b (TVL-only): ordinary least squares on
// log10(market cap) against log10(TVL) — intercept + one slope, nothing
// else — fitted on 90 clean priced peers (the 128 priced peers minus the
// seven categories in VALUE_EXCLUDED_CATEGORIES). The category effect
// (median winsorised residual per category, shrink-40 toward the global
// median) was the v1.12 A2 recipe; it was re-tested head-to-head against
// this bare curve on the pre-set protocols and LOST on all three (LOO
// x3.6682 vs x3.6191, WF x2.2858 vs x2.1446, rolling x2.2481 vs x2.0288),
// so v1.12b ships the bare curve and the effect is kept only as a court
// row, tagged dropped. The 5-feature ridge wins LOO on the same 90 peers
// but fails the rolling gate (x3.04 > x2.60); the TVL-only OLS passes all
// three v1.12 gates, so the ridge stays only as the reported rejected
// alternative — see the value summary in data.js. All in log10 units:
// intercept 3.8257, slope 0.4142, slope SE 0.1280 (exact OLS, df 88),
// R² 0.1063, resid SD 0.8718, multiple @ TVL $100M x0.1378.
//
// The A2s variant (category effect with a super-category prior) was also
// re-tested in the v1.12 model report and lost on the pre-set rule
// (rolling x2.2885 vs x2.2481), so it is archived there, not implemented
// here. Caveat, printed on the dashboard too: this win is on the locked
// median-miss metric — RMSE loses to A2 on WF (0.9339 vs 0.9293) and
// rolling (0.9516 vs 0.9334), the rolling win is pooled-median only
// (1 of 5 cuts won), and the best LOO overall is A2s (x3.2479).

/** Winsorisation of OLS residuals: +/-2 ln points, expressed in log10 units. */
const OLS_WINSOR_LOG10 = 2 / Math.LN10;
/** Shrinkage prior of the OLS category effect (toward the global median). */
const OLS_CATEGORY_SHRINK = 40;

/**
 * Fit the OLS value model on a peer list. `cols` is the feature subset used
 * (always including the intercept, column 0); the shipped model uses [0, 1]
 * — intercept + log10(TVL) — and NO category effect (`useCategory` false).
 * Extra columns are only for the evidence court, which tests whether
 * chains, age or growth earn their keep on top of the shipped model, and
 * `useCategory` true is only for the court row that tests the category
 * effect itself (the dropped A2 recipe). The returned beta is length five,
 * with zero in any column not fitted, so the same prediction code scores
 * every fit. Falls back gracefully when peers are scarce, with the same
 * neutral prior as the ridge (intercept only, log-TVL slope 0.5).
 */
export function fitOlsFromPeers(peers: Peer[], cols: number[] = [0, 1], useCategory: boolean = false): RidgeFit {
  const betaFull: number[] = [0, 0, 0, 0, 0];
  if (peers.length >= 10) {
    const k = cols.length;
    const xtx: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
    const xty: number[] = new Array<number>(k).fill(0);
    for (const peer of peers) {
      for (let a = 0; a < k; a++) {
        const i = cols[a]!;
        xty[a]! += peer.x[i]! * peer.y;
        for (let b = 0; b < k; b++) xtx[a]![b]! += peer.x[i]! * peer.x[cols[b]!]!;
      }
    }
    const betaSub = solveLinear(xtx, xty);
    for (let a = 0; a < k; a++) betaFull[cols[a]!] = betaSub[a]!;
  } else {
    betaFull[1] = 0.5;
  }
  // Category effect from the winsorised residuals of this fit.
  const residuals = peers.map((peer) => {
    let pred = 0;
    for (let i = 0; i < 5; i++) pred += betaFull[i]! * peer.x[i]!;
    return { peer, residual: Math.min(OLS_WINSOR_LOG10, Math.max(-OLS_WINSOR_LOG10, peer.y - pred)) };
  });
  const globalMedianResidual = median(residuals.map((r) => r.residual));
  const byCategory = new Map<string, number[]>();
  for (const r of residuals) {
    const key = r.peer.category ?? 'Uncategorized';
    const list = byCategory.get(key) ?? [];
    list.push(r.residual);
    byCategory.set(key, list);
  }
  const categoryPeers = new Map<string, number>();
  for (const [key, list] of byCategory) categoryPeers.set(key, list.length);
  // TVL-only (v1.12b): no category effect is fitted for the shipped
  // model — the effect shrinks toward the GLOBAL median residual when a
  // court row asks for it (useCategory true), and a category with no peers
  // in the 90-peer fit has no entry here, so predictLog10 falls back to
  // the same global median for it. The shipped fit passes
  // globalMedianResidual 0 with an empty effect map, so every row is
  // scored on the bare size curve.
  const categoryEffect = new Map<string, number>();
  if (useCategory) {
    for (const [key, list] of byCategory) {
      const shrink = list.length / (list.length + OLS_CATEGORY_SHRINK);
      categoryEffect.set(key, globalMedianResidual + shrink * (median(list) - globalMedianResidual));
    }
  }
  return finishFitWithEffects(peers, betaFull, categoryEffect, categoryPeers, useCategory ? globalMedianResidual : 0);
}

/**
 * Standard errors of the OLS coefficients: the square root of the diagonal
 * of (X'X)^-1 times sigma^2, sigma^2 = RSS / (n - k) from the OLS residuals
 * over the fitted columns only. These are exact textbook OLS standard
 * errors (the same formula was only an approximation for the ridge). Returns one SE per fitted column, in `cols` order; null
 * when too few peers remain for the fit.
 */
export function olsSes(peers: Peer[], beta: number[], cols: number[] = [0, 1]): number[] | null {
  const n = peers.length;
  const k = cols.length;
  if (n <= k || beta.length !== 5) return null;
  const xtx: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  let rss = 0;
  for (const peer of peers) {
    let pred = 0;
    for (let i = 0; i < 5; i++) pred += beta[i]! * peer.x[i]!;
    const resid = peer.y - pred;
    rss += resid * resid;
    for (let a = 0; a < k; a++) {
      for (let b = 0; b < k; b++) xtx[a]![b]! += peer.x[cols[a]!]! * peer.x[cols[b]!]!;
    }
  }
  const sigma2 = rss / (n - k);
  return inverseDiagonal(xtx).map((d) => Math.sqrt(Math.max(0, d) * sigma2));
}

/** The ridge coefficient vector on a peer list (closed-form solve). */
function ridgeBeta(peers: Peer[], cols: number[] = [0, 1, 2, 3, 4]): number[] {
  const betaFull: number[] = [0, 0, 0, 0, 0];
  if (peers.length >= 10) {
    const k = cols.length;
    const xtx: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
    const xty: number[] = new Array<number>(k).fill(0);
    for (const peer of peers) {
      for (let a = 0; a < k; a++) {
        const i = cols[a]!;
        xty[a]! += peer.x[i]! * peer.y;
        for (let b = 0; b < k; b++) xtx[a]![b]! += peer.x[i]! * peer.x[cols[b]!]!;
      }
    }
    for (let a = 1; a < k; a++) xtx[a]![a]! += MODEL.lambda;
    const betaSub = solveLinear(xtx, xty);
    for (let a = 0; a < k; a++) betaFull[cols[a]!] = betaSub[a]!;
  } else {
    // Scarce peers: the neutral prior (intercept only, log-TVL slope 0.5).
    betaFull[1] = 0.5;
  }
  return betaFull;
}

/**
 * Fit the ridge model on a peer list. `cols` is the feature subset used
 * (always including the intercept, column 0); the full model uses all five.
 * The returned beta is length five, with zero in any column not fitted, so the
 * same prediction code scores every fit. Falls back gracefully when peers are
 * scarce: with fewer than ten peers the coefficients stay at a neutral prior
 * (intercept only, log-TVL slope 0.5) and the category effects are zero, so
 * scoring still proceeds.
 */
export function fitRidgeFromPeers(peers: Peer[], cols: number[] = [0, 1, 2, 3, 4]): RidgeFit {
  return finishFit(peers, ridgeBeta(peers, cols));
}

/**
 * The traded protocols of the snapshot (positive market cap and positive
 * TVL) as value-model peers, EXCLUDING the seven categories the TVL-only
 * fit drops (v1.12): CEX, Bridge, Canonical Bridge, Cross Chain Bridge,
 * Liquid Staking, Liquid Restaking and Restaked BTC — 38 of the 128 priced
 * peers, leaving 90 clean peers. The fit itself is chosen in
 * validateValueModel; this only collects the peer list. Board rows from the
 * dropped categories are still scored, on the same bare size curve as
 * every other row — there is no category adjustment at all — and that is
 * disclosed on the dashboard.
 */
export const VALUE_EXCLUDED_CATEGORIES = new Set([
  'CEX',
  'Bridge',
  'Canonical Bridge',
  'Cross Chain Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
]);

export function valuePeersFromSnapshot(snapshot: Snapshot): Peer[] {
  const peers: Peer[] = [];
  for (const p of snapshot.protocols) {
    if (p.mcap_usd === null || p.mcap_usd <= 0) continue;
    if (!(p.tvl_usd > 0) || !Number.isFinite(p.tvl_usd)) continue;
    if (p.category !== null && VALUE_EXCLUDED_CATEGORIES.has(p.category)) continue;
    peers.push({
      slug: p.slug,
      name: p.name,
      category: p.category,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      listed_at: p.listed_at,
      x: featuresOf(p, snapshot.as_of),
      y: log10(p.mcap_usd),
    });
  }
  return peers;
}

/** The model's log10 prediction for one feature vector under a fit. */
export function predictLog10(x: number[], category: string | null, fit: RidgeFit): number {
  let pred = 0;
  for (let i = 0; i < 5; i++) pred += fit.beta[i]! * x[i]!;
  pred += fit.categoryEffect.get(category ?? 'Uncategorized') ?? fit.globalMedianResidual;
  return pred;
}

// ---------------------------------------------------------------- validation
//
// Honest out-of-sample checks, computed from the snapshot's own 90 clean
// traded peers — nothing here is assumed or hand-written:
//   (a) leave-one-out: refit the model (coefficients — and, for a court
//       row under test, its category effects) on the other 89 peers and
//       predict the held-out one; miss factor is
//       10^|log10 error|, so x2 means the prediction was half or double.
//   (b) walk-forward, two protocols: a single split at the median listed_at
//       (fit on the older half, test on the newer half), and the rolling
//       5-cut protocol (cuts 0.5/0.6/0.7/0.8/0.9 of the dated peers, test =
//       the next 10%, train = everything before the cut) — the rolling
//       protocol is the reporting standard from v1.7. Peers with no listed_at
//       are excluded from both checks and counted.
//   (c) range honesty: for each peer, does its actual market cap fall inside
//       its own leave-one-out prediction +/- 1.28 x that refit's residual SD
//       (the model's 80% interval)? A calibrated 80% interval lands near 80%.
//   (d) evidence court: each candidate addition to the shipped TVL-only
//       OLS model (chains, age, growth — and the category effect itself)
//       is fitted as an extra OLS regressor / effect and scored by the same
//       LOO + walk-forward protocols; an addition is kept only when it
//       improves the LOO median miss AND at least one of the two
//       walk-forward protocols against the shipped model. The bare size
//       curve is the shipped model, so it is the baseline every other row
//       is judged against. The model itself is NOT changed by this
//       diagnostic: it only reports which terms earn their keep.
//   (e) OLS vs ridge: the 5-feature ridge is run through the same LOO and
//       walk-forward protocols as the rejected alternative. On these 90
//       peers the ridge wins LOO but fails the rolling gate; the TVL-only
//       OLS passes all three v1.12 gates and ships — the comparison is
//       reported, not hidden, so the choice can be checked.
//   (f) empirical range: the board's range is not the theory-normal +/-1.28
//       sigma interval but the quantiles of the chosen model's own LOO
//       residuals (P10/P25/P75/P90 in log10), with the measured share of peers
//       whose actual value falls inside P25-P75 and inside P10-P90.

/** One validation number set for the fitted model. */
export interface ModelValidation {
  loo: {
    n: number;
    median_miss_factor: number;
    mean_abs_log10_error: number;
    median_abs_log10_error: number;
  };
  walk_forward: {
    train_n: number;
    test_n: number;
    excluded_no_date: number;
    split_date: string | null;
    median_miss_factor: number | null;
    mean_abs_log10_error: number | null;
  };
  /** Rolling 5-cut walk-forward (v1.7 reporting standard): one row per cut plus the pooled miss over all five test windows. */
  walk_forward_rolling: {
    cuts: { cut: number; train_n: number; test_n: number; median_miss_factor: number }[];
    pooled_median_miss_factor: number | null;
    pooled_rmse: number | null;
    pooled_n: number;
  };
  range_honesty: {
    n: number;
    in_range: number;
    pct_in_range: number;
    z: number;
  };
  terms: {
    kept: string[];
    dropped: string[];
    total: number;
    method: string;
  };
}

/** One row of the value evidence court: a candidate term's scores as an addition to the shipped OLS model. */
export interface ValueTermRow {
  name: string;
  miss: number;
  rmse: number;
  /** LOO median miss of the model with this term added (for the shipped row: the shipped model's own miss). */
  wf_median_miss: number | null;
  /** Rolling 5-cut pooled median miss of the model with this term added. */
  wf_rolling_median_miss: number | null;
  tag: 'kept' | 'dropped';
}

/** The value-model summary for data.js: the chosen model, its honest scores, its empirical range and the ridge comparison. */
export interface ValueSummary {
  model: 'ols' | 'ridge';
  beta: number[];
  r2: number;
  resid_sd: number;
  peer_count: number;
  loo_median_miss: number;
  loo_rmse: number;
  wf_median_miss: number | null;
  wf_rmse: number | null;
  wf_rolling_median_miss: number | null;
  wf_rolling_rmse: number | null;
  range: { p10: number; p25: number; p75: number; p90: number };
  coverage: { p25_75: number; p10_90: number };
  terms: ValueTermRow[];
  /** The rejected 5-feature ridge on the same three protocols. */
  ridge: { loo_median_miss: number; loo_rmse: number; wf_median_miss: number | null; wf_rmse: number | null; wf_rolling_median_miss: number | null; wf_rolling_rmse: number | null };
}

/** Everything validateValueModel returns: the legacy validation, the summary, the chosen fit and its range quantiles. */
export interface ValueValidationResult {
  validation: ModelValidation;
  summary: ValueSummary;
  quantiles: { p10: number; p25: number; p75: number; p90: number };
  fit: RidgeFit;
  fitFn: (peers: Peer[], cols?: number[]) => RidgeFit;
}

/** Median miss factor and mean absolute log10 error of a leave-one-out loop. */
function looStats(
  peers: Peer[],
  cols: number[],
  fitFn: (peers: Peer[], cols?: number[]) => RidgeFit,
): { errors: number[]; residSds: number[] } {
  const errors: number[] = [];
  const residSds: number[] = [];
  for (let i = 0; i < peers.length; i++) {
    const held = peers[i]!;
    const rest = peers.filter((_, j) => j !== i);
    const fit = fitFn(rest, cols);
    errors.push(held.y - predictLog10(held.x, held.category, fit));
    residSds.push(fit.residSd);
  }
  return { errors, residSds };
}

function missFactor(absLogErr: number): number {
  return Math.pow(10, absLogErr);
}

function rmseOf(errors: number[]): number {
  if (errors.length === 0) return 0;
  return Math.sqrt(errors.reduce((s, e) => s + e * e, 0) / errors.length);
}

/** Walk-forward: dated peers split at the median listed_at, older half trains, newer half tests. */
function walkForwardStats(
  peers: Peer[],
  fitFn: (peers: Peer[], cols?: number[]) => RidgeFit,
): {
  train_n: number;
  test_n: number;
  excluded_no_date: number;
  split_date: string | null;
  median_miss_factor: number | null;
  mean_abs_log10_error: number | null;
  rmse: number | null;
} {
  const dated = peers.filter(
    (peer) => peer.listed_at !== null && /^\d{4}-\d{2}-\d{2}/.test(peer.listed_at),
  );
  const sorted = [...dated].sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : 0));
  const half = Math.floor(sorted.length / 2);
  const train = sorted.slice(0, half);
  const test = sorted.slice(half);
  const base = {
    train_n: train.length,
    test_n: test.length,
    excluded_no_date: peers.length - dated.length,
    split_date: train.length > 0 ? train[train.length - 1]!.listed_at : null,
    median_miss_factor: null as number | null,
    mean_abs_log10_error: null as number | null,
    rmse: null as number | null,
  };
  if (train.length >= 10 && test.length >= 1) {
    const trainFit = fitFn(train);
    const testAbs = test.map((peer) => Math.abs(peer.y - predictLog10(peer.x, peer.category, trainFit)));
    const testErrs = test.map((peer) => peer.y - predictLog10(peer.x, peer.category, trainFit));
    return {
      ...base,
      median_miss_factor: round4(missFactor(median(testAbs))),
      mean_abs_log10_error: round4(testAbs.reduce((s, v) => s + v, 0) / testAbs.length),
      rmse: round4(rmseOf(testErrs)),
    };
  }
  return base;
}

/**
 * Walk-forward, rolling 5-cut protocol (v1.7 reporting standard): dated peers
 * sorted by listed_at; at each cut 0.5/0.6/0.7/0.8/0.9, fit on everything
 * before the cut and test on the next 10%. Returns the per-cut median miss
 * and the pooled miss/RMSE over all five test windows.
 */
function walkForwardRollingStats(
  peers: Peer[],
  fitFn: (peers: Peer[], cols?: number[]) => RidgeFit,
  cols: number[] = [0, 1, 2, 3, 4],
): {
  cuts: { cut: number; train_n: number; test_n: number; median_miss_factor: number }[];
  pooled_median_miss_factor: number | null;
  pooled_rmse: number | null;
  pooled_n: number;
} {
  const dated = peers.filter(
    (peer) => peer.listed_at !== null && /^\d{4}-\d{2}-\d{2}/.test(peer.listed_at),
  );
  const sorted = [...dated].sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : 0));
  const n = sorted.length;
  const cuts: { cut: number; train_n: number; test_n: number; median_miss_factor: number }[] = [];
  const pooled: number[] = [];
  for (const cut of [0.5, 0.6, 0.7, 0.8, 0.9]) {
    const cutIdx = Math.floor(cut * n);
    const train = sorted.slice(0, cutIdx);
    const test = sorted.slice(cutIdx, Math.min(n, cutIdx + Math.floor(0.1 * n)));
    if (train.length < 10 || test.length === 0) continue;
    const trainFit = fitFn(train, cols);
    const errs = test.map((peer) => peer.y - predictLog10(peer.x, peer.category, trainFit));
    cuts.push({
      cut,
      train_n: train.length,
      test_n: test.length,
      median_miss_factor: round4(missFactor(median(errs.map((e) => Math.abs(e))))),
    });
    pooled.push(...errs);
  }
  return {
    cuts,
    pooled_median_miss_factor: pooled.length > 0 ? round4(missFactor(median(pooled.map((e) => Math.abs(e))))) : null,
    pooled_rmse: pooled.length > 0 ? round4(rmseOf(pooled)) : null,
    pooled_n: pooled.length,
  };
}

/** The honest validation of the value model, including the ridge comparison and the empirical range. */
export function validateValueModel(peers: Peer[]): ValueValidationResult {
  // Shipped model: TVL-only OLS 2-param, no category effect. The ridge is
  // the rejected alternative, scored on the same three protocols. The
  // fitFn wrapper pins useCategory false so every shipped refit (LOO,
  // walk-forward, rolling, bootstrap) scores the bare size curve.
  const olsFitFn = (train: Peer[], cols?: number[]): RidgeFit => fitOlsFromPeers(train, cols ?? [0, 1], false);
  const olsLoo = looStats(peers, [0, 1], olsFitFn);
  const ridgeLoo = looStats(peers, [0, 1, 2, 3, 4], fitRidgeFromPeers);
  const olsWf = walkForwardStats(peers, olsFitFn);
  const ridgeWf = walkForwardStats(peers, fitRidgeFromPeers);
  const olsWfRolling = walkForwardRollingStats(peers, olsFitFn, [0, 1]);
  const ridgeWfRolling = walkForwardRollingStats(peers, fitRidgeFromPeers, [0, 1, 2, 3, 4]);

  const olsMiss = missFactor(median(olsLoo.errors.map((e) => Math.abs(e))));
  const ridgeMiss = missFactor(median(ridgeLoo.errors.map((e) => Math.abs(e))));
  const olsRmse = rmseOf(olsLoo.errors);
  const ridgeRmse = rmseOf(ridgeLoo.errors);
  const fitFn = olsFitFn;
  const fit = fitFn(peers);
  const loo = olsLoo;
  const wf = olsWf;

  const absErrs = loo.errors.map((e) => Math.abs(e)).sort((a, b) => a - b);
  const meanAbs = absErrs.length > 0 ? absErrs.reduce((s, v) => s + v, 0) / absErrs.length : 0;
  const medianAbs = median(absErrs);
  const medianMiss = missFactor(medianAbs);

  // (c) Range honesty, on the same LOO predictions: each peer against its own
  // refit's 80% interval.
  let inRange = 0;
  for (let i = 0; i < peers.length; i++) {
    if (Math.abs(loo.errors[i]!) <= MODEL.range_z * loo.residSds[i]!) inRange++;
  }

  // (f) Empirical range: quantiles of the chosen model's own LOO residuals,
  // with measured coverage in each band.
  const sortedErrs = [...loo.errors].sort((a, b) => a - b);
  const quantiles = {
    p10: round4(quantileSorted(sortedErrs, 0.1)),
    p25: round4(quantileSorted(sortedErrs, 0.25)),
    p75: round4(quantileSorted(sortedErrs, 0.75)),
    p90: round4(quantileSorted(sortedErrs, 0.9)),
  };
  const in2575 = loo.errors.filter((e) => e >= quantiles.p25 && e <= quantiles.p75).length;
  const in1090 = loo.errors.filter((e) => e >= quantiles.p10 && e <= quantiles.p90).length;
  const coverage = {
    p25_75: peers.length > 0 ? round4((100 * in2575) / peers.length) : 0,
    p10_90: peers.length > 0 ? round4((100 * in1090) / peers.length) : 0,
  };

  // (d) Evidence court, re-baselined on the shipped TVL-only model: the
  // bare size curve IS the shipped model (row 1, kept); the category
  // effect (row 2, the dropped A2 recipe) and each candidate addition are
  // scored against it. Additions are fitted WITHOUT a category effect, so
  // their tags answer "does this help the bare curve?", not "does this
  // help A2?". An addition is kept only when it improves the LOO median
  // miss AND at least one walk-forward protocol against the shipped model.
  const court = (
    name: string,
    cols: number[],
    useCategory: boolean,
  ): { row: ValueTermRow; looMiss: number; wfMiss: number | null; wfRollingMiss: number | null } => {
    const fn = (train: Peer[], c?: number[]): RidgeFit => fitOlsFromPeers(train, c ?? cols, useCategory);
    const looStatsFor = looStats(peers, cols, fn);
    const looMiss = missFactor(median(looStatsFor.errors.map((e) => Math.abs(e))));
    const wfFor = walkForwardStats(peers, fn);
    const wfRollingFor = walkForwardRollingStats(peers, fn, cols);
    return {
      row: {
        name,
        miss: round4(looMiss),
        rmse: round4(rmseOf(looStatsFor.errors)),
        wf_median_miss: wfFor.median_miss_factor,
        wf_rolling_median_miss: wfRollingFor.pooled_median_miss_factor,
        tag: 'dropped',
      },
      looMiss,
      wfMiss: wfFor.median_miss_factor,
      wfRollingMiss: wfRollingFor.pooled_median_miss_factor,
    };
  };
  const sizeOnly = court('log10(TVL)', [0, 1], false);
  const shipped = court('category effect', [0, 1], true);
  const plusChains = court('log10(chain count)', [0, 1, 2], false);
  const plusAge = court('log10(age_days + 1)', [0, 1, 3], false);
  const plusGrowth = court('clamped change_7d / 100', [0, 1, 4], false);
  // Each court row carries its own model's scores: the shipped bare size
  // curve, the category effect tested against it, and each candidate
  // addition on top of the bare curve. Tags follow the keep rule in the
  // method string, judged against the shipped model (sizeOnly).
  sizeOnly.row.tag = 'kept';
  const catKeeps =
    shipped.looMiss < sizeOnly.looMiss &&
    (shipped.wfMiss !== null && sizeOnly.wfMiss !== null && shipped.wfMiss < sizeOnly.wfMiss ||
      shipped.wfRollingMiss !== null && sizeOnly.wfRollingMiss !== null && shipped.wfRollingMiss < sizeOnly.wfRollingMiss);
  shipped.row.tag = catKeeps ? 'kept' : 'dropped';
  const keepsAddition = (c: { looMiss: number; wfMiss: number | null; wfRollingMiss: number | null }): boolean =>
    c.looMiss < sizeOnly.looMiss &&
    ((c.wfMiss !== null && sizeOnly.wfMiss !== null && c.wfMiss < sizeOnly.wfMiss) ||
      (c.wfRollingMiss !== null && sizeOnly.wfRollingMiss !== null && c.wfRollingMiss < sizeOnly.wfRollingMiss));
  plusChains.row.tag = keepsAddition(plusChains) ? 'kept' : 'dropped';
  plusAge.row.tag = keepsAddition(plusAge) ? 'kept' : 'dropped';
  plusGrowth.row.tag = keepsAddition(plusGrowth) ? 'kept' : 'dropped';
  const termRows: ValueTermRow[] = [sizeOnly.row, shipped.row, plusChains.row, plusAge.row, plusGrowth.row];
  const kept = termRows.filter((t) => t.tag === 'kept').map((t) => t.name);
  const dropped = termRows.filter((t) => t.tag === 'dropped').map((t) => t.name);

  const validation: ModelValidation = {
    loo: {
      n: peers.length,
      median_miss_factor: round4(medianMiss),
      mean_abs_log10_error: round4(meanAbs),
      median_abs_log10_error: round4(medianAbs),
    },
    walk_forward: {
      train_n: wf.train_n,
      test_n: wf.test_n,
      excluded_no_date: wf.excluded_no_date,
      split_date: wf.split_date,
      median_miss_factor: wf.median_miss_factor,
      mean_abs_log10_error: wf.mean_abs_log10_error,
    },
    walk_forward_rolling: {
      cuts: olsWfRolling.cuts,
      pooled_median_miss_factor: olsWfRolling.pooled_median_miss_factor,
      pooled_rmse: olsWfRolling.pooled_rmse,
      pooled_n: olsWfRolling.pooled_n,
    },
    range_honesty: {
      n: peers.length,
      in_range: inRange,
      pct_in_range: peers.length > 0 ? round4((100 * inRange) / peers.length) : 0,
      z: MODEL.range_z,
    },
    terms: {
      kept,
      dropped,
      total: kept.length + dropped.length,
      method: 'Evidence court on the shipped TVL-only OLS model: the bare size curve is the shipped model and the baseline; an addition (chains, age, growth) or the category effect is kept only when it improves the leave-one-out median miss AND at least one of the two walk-forward protocols against that baseline. The model is not changed by this check.',
    },
  };

  const summary: ValueSummary = {
    model: 'ols',
    beta: fit.beta.map(round4),
    r2: round4(fit.r2),
    resid_sd: round4(fit.residSd),
    peer_count: fit.peerCount,
    loo_median_miss: round4(medianMiss),
    loo_rmse: round4(rmseOf(loo.errors)),
    wf_median_miss: wf.median_miss_factor,
    wf_rmse: wf.rmse,
    wf_rolling_median_miss: olsWfRolling.pooled_median_miss_factor,
    wf_rolling_rmse: olsWfRolling.pooled_rmse,
    range: quantiles,
    coverage,
    terms: termRows,
    ridge: {
      loo_median_miss: round4(ridgeMiss),
      loo_rmse: round4(ridgeRmse),
      wf_median_miss: ridgeWf.median_miss_factor,
      wf_rmse: ridgeWf.rmse,
      wf_rolling_median_miss: ridgeWfRolling.pooled_median_miss_factor,
      wf_rolling_rmse: ridgeWfRolling.pooled_rmse,
    },
  };

  return { validation, summary, quantiles, fit, fitFn };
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
  implied_p10_usd: number;
  implied_p90_usd: number;
  pred_log10: number;
  /** The OLS size-curve log prediction. The shipped model has no category
   *  effect, so this equals pred_log10; the field is kept so the board
   *  schema stays stable. */
  size_log10: number;
  /** Category effect: always 0 under the shipped TVL-only model (no
   *  category adjustment). Kept in the schema so old readers still parse. */
  category_effect: number;
  growth_pct: number;
  age_days: number | null;
  confidence: 'A' | 'B' | 'C' | 'D';
  comparables: Comparable[];
}

/**
 * Confidence grade. A needs many same-category peers and complete data; B
 * needs a solid peer count; C is the default for thin peer coverage or a
 * missing field; D is for double-missing data or an extreme TVL outside
 * the traded peer range. The category-effect bar from earlier versions is
 * gone: the shipped model has no category effect, so `catEffect` is
 * always 0 and the check passes by construction.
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

/**
 * Score one protocol: the TVL-only model prediction, clamped, with an
 * EMPIRICAL range from the leave-one-out residual quantiles (P25-P75 for the
 * low/high band, P10-P90 for the wide band). When no quantiles are supplied
 * the theory-normal +/-1.28 sigma band is used instead, so the function still
 * scores in isolation.
 */
export function valueProtocol(
  p: SnapshotProtocol,
  fit: RidgeFit,
  asOf: string,
  rangeQuantiles: { p10: number; p25: number; p75: number; p90: number } | null = null,
): Valuation {
  const x = featuresOf(p, asOf);
  let size = 0;
  for (let i = 0; i < 5; i++) size += fit.beta[i]! * x[i]!;
  const key = p.category ?? 'Uncategorized';
  const catEffect = fit.categoryEffect.get(key) ?? fit.globalMedianResidual;
  const pred = predictLog10(x, p.category, fit);
  const rq = rangeQuantiles ?? {
    p10: -1.645 * fit.residSd,
    p25: -MODEL.range_z * fit.residSd,
    p75: MODEL.range_z * fit.residSd,
    p90: 1.645 * fit.residSd,
  };
  const raw = Math.pow(10, pred);
  const floor = Math.max(1, MODEL.clamp_low_mult * p.tvl_usd);
  const ceiling = MODEL.clamp_high_mult * p.tvl_usd;
  const implied = Math.max(1, Math.round(clampNum(raw, floor, ceiling)));
  const band = (q: number): number => {
    const v = Math.max(1, Math.round(Math.pow(10, pred + q)));
    return clampNum(v, floor, Math.round(ceiling));
  };
  const low = Math.max(1, Math.min(band(rq.p25), implied));
  const high = Math.max(implied, band(rq.p75));
  const p10 = Math.max(1, Math.min(band(rq.p10), implied));
  const p90 = Math.max(implied, band(rq.p90));
  const age = ageDays(asOf, p.listed_at);
  const growthPct = clampNum(finiteNum(p.change_7d, 0), MODEL.growth_floor, MODEL.growth_cap);
  return {
    implied_value_usd: implied,
    implied_low_usd: low,
    implied_high_usd: high,
    implied_p10_usd: p10,
    implied_p90_usd: p90,
    pred_log10: round4(pred),
    size_log10: round4(size),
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

/** The name filter of the early board, on its own: no versioned, wrapped/staked or exchange-prefixed name. */
export function passesNameFilter(p: SnapshotProtocol): boolean {
  if (VERSIONED_NAME.test(p.name)) return false;
  if (WRAPPED_WORD.test(p.name)) return false;
  const lower = p.name.toLowerCase();
  if (EXCHANGE_PREFIXES.some((e) => lower.startsWith(e.toLowerCase()))) return false;
  return true;
}

/** Whether a protocol could be ranked on the board: on the watchlist, or a pre-token protocol below the floor that passes the name filter (the category filter is relaxed for tier 2, so it is not part of rankability). */
export function isBoardCandidate(p: SnapshotProtocol, snapshot: Snapshot): boolean {
  if (snapshot.watchlist.includes(p.slug)) return true;
  return p.tvl_usd < snapshot.floor_usd && isPreToken(p) && passesNameFilter(p);
}

/**
 * The family flag: 1 when another protocol that records a token (same
 * definition as the odds training set: not pre-token, i.e. a gecko_id or a
 * symbol is recorded) shares this protocol's slug stem (the part before the
 * first '-') or shares a '-' boundary prefix with it, else 0. The flag is
 * computed from the full token-recording set excluding the protocol itself,
 * as a static SCORING feature — the same feature the shipped model scores
 * board rows with. Validation does NOT use this flag: validateOddsStages
 * recomputes it fold-locally (out-of-fold) and time-locally (walk-forward)
 * from the token ledger, so a validation score can never see a held-out or
 * future token status (see lib/odds.ts).
 */
export function familyFlag(p: SnapshotProtocol, tokenized: SnapshotProtocol[]): number {
  const stem = p.slug.split('-')[0]!;
  for (const q of tokenized) {
    if (q.slug === p.slug) continue;
    if (q.slug.split('-')[0] === stem) return 1;
    if (p.slug.startsWith(`${q.slug}-`) || q.slug.startsWith(`${p.slug}-`)) return 1;
  }
  return 0;
}

/**
 * The odds training peers: protocols that could be ranked, or that already
 * record a token, AND that have a listing date (age is the model's first
 * feature, so an undated protocol cannot train it). Target 1 = records a
 * token, where "records a token" means NOT pre-token: a gecko_id or a symbol
 * is recorded (a market cap of exactly 0 is already normalised to missing
 * by parseSnapshot, so no positive market cap is required). The family flag
 * uses the same token definition, so the training set and the flag agree.
 */
export function oddsPeersFromSnapshot(snapshot: Snapshot): OddsPeer[] {
  const tokenized = snapshot.protocols.filter((p) => !isPreToken(p));
  const peers: OddsPeer[] = [];
  for (const p of snapshot.protocols) {
    const hasToken = !isPreToken(p);
    if (!isBoardCandidate(p, snapshot) && !hasToken) continue;
    if (p.listed_at === null) continue;
    const age = ageDays(snapshot.as_of, p.listed_at);
    if (age === null) continue;
    peers.push({
      slug: p.slug,
      category: p.category ?? 'Uncategorized',
      y: hasToken ? 1 : 0,
      age_days: age,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      chains: p.chains.length,
      family: familyFlag(p, tokenized),
      listed_at: p.listed_at,
    });
  }
  peers.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return peers;
}

// ---------------------------------------------------------------- bootstrap
//
// Rank ranges from seeded refits of BOTH models: each round resamples the
// value peers and the odds peers with replacement (mulberry32, one fixed seed
// for the whole run, so the ranges are deterministic), refits both models,
// re-scores every board candidate and records its rank. The reported range
// per row is [P10, P90] of its ranks across the rounds. No clock, no
// Math.random: the seed alone decides the stream.

/** Bootstrap rounds: 1000 — the whole run stays ~1 s locally, far inside the 120 s wall, so the fuller P10–P90 range is free. */
export const BOOTSTRAP_ROUNDS = 1000;
/** Fixed bootstrap seed (the build date, 2026-12-09). */
export const BOOTSTRAP_SEED = 20261209;

/** The expected (implied) value of one candidate under a pair of refits, without comparables. */
function bootstrapImplied(
  p: SnapshotProtocol,
  family: number,
  valueFit: RidgeFit,
  oddsFit: OddsFit,
  asOf: string,
): number {
  const x = featuresOf(p, asOf);
  const pred = predictLog10(x, p.category, valueFit);
  const raw = Math.pow(10, pred);
  const floor = Math.max(1, MODEL.clamp_low_mult * p.tvl_usd);
  const ceiling = MODEL.clamp_high_mult * p.tvl_usd;
  const ifl = Math.max(1, Math.round(clampNum(raw, floor, ceiling)));
  const age = ageDays(asOf, p.listed_at) ?? MODEL.unknown_age_days;
  const odds = predictOdds(oddsFit, {
    age_days: age,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    chains: p.chains.length,
    family,
    slug: p.slug,
    category: p.category ?? 'Uncategorized',
  });
  return Math.max(1, Math.round(ifl * odds));
}

/**
 * Bootstrap rank ranges for the board candidates. `candidates` are the chosen
 * protocols with their static family flags; `valuePeers` and `oddsPeers` are
 * the training sets that get resampled each round.
 */
export function bootstrapRankRanges(
  candidates: { p: SnapshotProtocol; family: number }[],
  valuePeers: Peer[],
  oddsPeers: OddsPeer[],
  shippedStage: number,
  valueFitFn: (peers: Peer[], cols?: number[]) => RidgeFit,
  asOf: string,
): Map<string, { lo: number; hi: number }> {
  const rng = mulberry32(BOOTSTRAP_SEED);
  const ranksBySlug = new Map<string, number[]>();
  for (const c of candidates) ranksBySlug.set(c.p.slug, []);
  for (let round = 0; round < BOOTSTRAP_ROUNDS; round++) {
    const resampledValue: Peer[] = [];
    for (let i = 0; i < valuePeers.length; i++) resampledValue.push(valuePeers[Math.floor(rng() * valuePeers.length)]!);
    const resampledOdds: OddsPeer[] = [];
    for (let i = 0; i < oddsPeers.length; i++) resampledOdds.push(oddsPeers[Math.floor(rng() * oddsPeers.length)]!);
    const valueFit = valueFitFn(resampledValue);
    const oddsFit = fitLogistic(resampledOdds, shippedStage);
    const scored = candidates
      .map((c) => ({ slug: c.p.slug, implied: bootstrapImplied(c.p, c.family, valueFit, oddsFit, asOf) }))
      .sort((a, b) => b.implied - a.implied || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    for (let i = 0; i < scored.length; i++) ranksBySlug.get(scored[i]!.slug)!.push(i + 1);
  }
  const ranges = new Map<string, { lo: number; hi: number }>();
  for (const [slug, ranks] of ranksBySlug) {
    const sorted = [...ranks].sort((a, b) => a - b);
    const lo = Math.max(1, Math.round(quantileSorted(sorted, 0.1)));
    const hi = Math.min(candidates.length, Math.round(quantileSorted(sorted, 0.9)));
    ranges.set(slug, { lo: Math.min(lo, hi), hi: Math.max(lo, hi) });
  }
  return ranges;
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
    /** OLS size-curve log prediction (equals pred_log10: the shipped model has no category effect). */
    size_log10: number;
    /** Always 0 under the shipped TVL-only model. */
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
  /** Farm verdict, v1.2: disclosed economics, see lib/farm.ts ECONOMICS. */
  verdict: 'FARM' | 'MARGINAL' | 'SKIP';
  net_usd: number;
  net_per_hour_usd: number;
  deposit_usd: number;
  hours_total: number;
  cost_usd: number;
  expected_allocation_usd: number;
  /** Net USD at ECONOMICS.sensitivity_deposits rows x sensitivity_drop_shares columns. */
  sensitivity_net_usd: number[][];
  /** Token odds from the logistic model (v1.3). */
  odds: number;
  /** The shipped odds stage's logit, split into its fitted components (v1.7): constant + age + size + growth + category + family, in logit units. Sums (before rounding) to logit(odds). */
  odds_components: { constant: number; age: number; size: number; growth: number; category: number; family: number };
  /** TVL at the exit trigger (v1.7): current TVL scaled by the 5th percentile of one-week TVL change across the snapshot; null when no protocol records a change. Drop below this and the position exits. */
  exit_trigger_tvl_usd: number | null;
  /** Smallest ticket that clears the $25/h hurdle and the carry test (v1.7); null when the allocation per $1 never exceeds the carry rate. */
  pays_from_ticket_usd: number | null;
  /** Odds the farm needs to break even on the verdict's bar (v1.7). */
  breakeven_odds: number | null;
  /** Value if it launches, before multiplying by the odds (v1.3). */
  implied_if_launches_usd: number;
  /** Wide empirical range: P10 / P90 of the leave-one-out residuals (v1.3). */
  implied_p10_usd: number;
  implied_p90_usd: number;
  /** Bootstrap rank range [P10, P90] over seeded refits of both models (v1.3). */
  rank_lo: number;
  rank_hi: number;
  /** Opportunity cost of the deposit over the horizon (v1.3). */
  carry_usd: number;
  /** Net after that opportunity cost (v1.3). */
  net_after_carry_usd: number;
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

/** One row of the 758-protocol ledger: every protocol accounted for, ranked or set aside with its reason. */
export interface LedgerRow {
  slug: string;
  name: string;
  category: string | null;
  tvl: number;
  token: boolean;
  verdict: string;
  reason: string;
}

/** Everything the dashboard needs: the board, the live set, and the model. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  /** OLS size curve (v1.7): intercept + slope on log10(TVL). TVL-only — no category effect is applied anywhere in the prediction. */
  ols: {
    beta: number[];
    resid_sd: number;
    r2: number;
    peer_count: number;
    features: string[];
    /** Fitted market multiple (mcap / TVL) at TVL $100M. */
    multiple_at_100m: number;
  };
  validation: ModelValidation;
  /** Value-model summary (v1.3): chosen model, honest scores, empirical range, ridge comparison, term court. */
  value: ValueSummary;
  /** Odds-model summary (v1.3): stage table, OOF/WF scores, shipped stage. */
  odds: {
    model: string;
    stage: number;
    beta: number[];
    features: string[];
    auc_oof: number;
    brier_oof: number;
    brier_wf: number;
    wf_auc: number;
    /** Rolling 5-cut walk-forward Brier and AUC (v1.7 reporting standard). */
    brier_wf_rolling: number;
    auc_wf_rolling: number;
    base_rate: number;
    peer_count: number;
    terms: { name: string; brier: number; auc: number; wf_brier: number; tag: string }[];
    /** Age cohorts of the odds peers (v1.7): n, recorded, rate per band. */
    cohorts: { band: string; n: number; recorded: number; rate: number }[];
  };
  /** Fitted coefficients with standard errors (v1.6): the derivation printed
   * on the board. A new top-level key on purpose: board.json lists its own
   * fields, so this never changes the board. Value SEs are the exact OLS
   * standard errors ((X'X)^-1 sigma^2, sigma^2 from OLS residuals, df 88);
   * odds SEs are the inverse penalised Hessian at the fitted beta. */
  coefficients: {
    value: { beta: number[]; se: number[]; features: string[]; method: string; df: number };
    odds: { beta: number[]; se: number[]; features: string[]; method: string; stage: number };
  };
  /** Odds calibration (v1.3): ten decile bins of the shipped stage's OOF predictions. */
  calibration: { bins: { pred: number; actual: number; n: number }[] };
  /** All 758 protocols (v1.3). */
  ledger: LedgerRow[];
  /** Training data for the browser refit (v1.3): numeric peer arrays + category list. */
  train: {
    value_peers: (string | number | null)[][];
    odds_peers: (string | number | null)[][];
    cats: string[];
  };
  /** Integrity (v1.3): the board's total implied value and its FNV-1a checksum. */
  integrity: {
    total_implied: number;
    checksum: string;
    board_rows: number;
    watchlist_covered: number;
    ledger_total: number;
  };
  economics: {
    formula: string;
    drop_share: number;
    horizon_weeks: number;
    hurdle_wage_usd_per_hour: number;
    tx_count: number;
    hours_by_effort: Record<string, number>;
    /** Proportional deposit rule (v1.7): 0.02% of TVL, cap $10K, floor $10. */
    deposit_rate: number;
    deposit_cap_usd: number;
    deposit_floor_usd: number;
    sensitivity_deposits: number[];
    sensitivity_drop_shares: number[];
    gas_usd_per_tx: Record<string, number>;
    verdict_counts: { FARM: number; MARGINAL: number; SKIP: number };
    verdict_top10: { FARM: number; MARGINAL: number; SKIP: number };
    carry_annual_rate: number;
    /** Opportunity cost of the largest allowed deposit over the horizon. */
    carry_at_cap_usd: number;
    min_position_verdict_counts: { FARM: number; MARGINAL: number; SKIP: number };
    /** 5th percentile of the one-week TVL changes of all protocols with a recorded change_7d (v1.7). */
    exit_trigger_weekly_drop_pct: number;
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
  'ASSUMPTION: a protocol that launches a token is valued at the median market multiple of its category peers, as fitted by ordinary least squares of log10(market cap) on log10(TVL) on traded protocols in this snapshot — one size curve, no category adjustment.',
  'ASSUMPTION: implied value is an estimate from TVL only, on a single size curve with no category adjustment; it is not a prediction that a token will launch, or when.',
  'ASSUMPTION: protocols with no listed_at date are scored as if 365 days old; protocols with no change_7d are scored as if 0% change.',
  'ASSUMPTION: the range is EMPIRICAL, not theory-normal: low/high are P25-P75 and the wide band P10-P90 of the chosen model\'s own leave-one-out residuals (log10), so the band is whatever the held-out errors actually were; the measured coverage of each band is reported in data.js, not assumed.',
  'ASSUMPTION: implied value is the EXPECTED value: value-if-launches (the regression estimate, as if a token launched at the fitted market multiple) multiplied by the token odds (the logistic probability this protocol records a token). A high value-if-launches with low odds ranks below a smaller launch with high odds.',
  'ASSUMPTION: token odds come from a logistic model fitted on protocols that could be ranked or already record a token and have a listing date; "records a token" means a gecko_id or symbol is recorded (a market cap of exactly 0 counts as missing, so no positive market cap is required); the family flag uses the same definition. Age is the first feature, so undated protocols cannot train it and are scored at 365 days when they have no listed_at, the same fallback as the value model.',
  'ASSUMPTION: farm plans describe on-chain actions that may qualify for a future distribution; no points program is claimed, because the snapshot carries no such field.',
  'ASSUMPTION: the early board is the top pre-token protocols below the $50M floor by TVL. 138 pass every filter; 22 further rows are pre-token below-floor protocols whose only exclusion was their category (bridge / liquid staking / CEX), counted separately as tier 2 — the versioned / wrapped / staked name filter is never relaxed.',
  'ASSUMPTION: confidence A needs 12+ same-category traded peers and complete data (the category effect is zero — the shipped model has no category adjustment — so no effect-size bar applies); B needs 6+ peers. The largest category peer count in this snapshot is 15, so a higher bar would make A unreachable.',
  'ASSUMPTION: confidence grades A-D measure data coverage (same-category peer count and field completeness), not confidence in the value itself. The 80% range is about 0.077x to 10.2x the point estimate, so neighbouring ranks are not statistically distinguishable by value alone.',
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
export function buildBoard(
  snapshot: Snapshot,
  fit: RidgeFit,
  oddsFit: OddsFit,
  oddsPeers: OddsPeer[],
  rangeQuantiles: { p10: number; p25: number; p75: number; p90: number },
  valueFitFn: (peers: Peer[], cols?: number[]) => RidgeFit,
): { board: BoardRow[]; selection: SelectionSummary } {
  // Family flags use the same "records a token" definition as the odds
  // training set (not pre-token), so board scoring and training agree.
  const tokenized = snapshot.protocols.filter((p) => !isPreToken(p));
  // Exit trigger (v1.7): the 5th percentile of the one-week TVL changes of
  // all protocols with a recorded change_7d in this snapshot. A board row's
  // exit-trigger TVL is its own TVL scaled by that percentile.
  const recordedChanges = snapshot.protocols
    .filter((p) => p.change_7d !== null)
    .map((p) => p.change_7d!)
    .sort((a, b) => a - b);
  const exitTriggerPct = recordedChanges.length > 0 ? quantileSorted(recordedChanges, 0.05) : null;
  const exitTriggerFactor = exitTriggerPct !== null ? 1 + exitTriggerPct / 100 : null;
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
    const v = valueProtocol(p, fit, snapshot.as_of, rangeQuantiles);
    const family = familyFlag(p, tokenized);
    const odds = predictOdds(oddsFit, {
      age_days: v.age_days ?? MODEL.unknown_age_days,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      chains: p.chains.length,
      family,
      slug: p.slug,
      category: p.category ?? 'Uncategorized',
    });
    const impliedIfLaunches = v.implied_value_usd;
    const implied = Math.max(1, Math.round(impliedIfLaunches * odds));
    const farm: FarmOutcome = farmPlan(p, v.age_days);
    const econ: FarmEconomics = farmEconomics(
      implied,
      p.tvl_usd,
      cheapestChain(p.chains),
      farm.effort,
      impliedIfLaunches,
    );
    // Odds components (v1.7): the shipped stage's logit split into its
    // fitted parts, in logit units. The design row mirrors lib/odds.ts:
    // [age, size, growth, family] raw features plus the category term
    // 2 x (category rate - base rate), stage 5 in that order.
    const raw = oddsRawFeatures({
      age_days: v.age_days ?? MODEL.unknown_age_days,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      chains: p.chains.length,
      family,
      slug: p.slug,
    });
    const catFeature =
      2 * ((oddsFit.category_rates[p.category ?? 'Uncategorized'] ?? oddsFit.base_rate) - oddsFit.base_rate);
    const b = oddsFit.beta;
    const oddsComponents = {
      constant: round4(b[0] ?? 0),
      age: round4((b[1] ?? 0) * raw[0]!),
      size: round4((b[2] ?? 0) * raw[1]!),
      growth: round4((b[3] ?? 0) * raw[2]!),
      category: round4((b[4] ?? 0) * catFeature),
      family: round4((b[5] ?? 0) * raw[3]!),
    };
    const exitTriggerTvl = exitTriggerFactor !== null ? Math.max(1, Math.round(p.tvl_usd * exitTriggerFactor)) : null;
    return { p, v, family, odds, impliedIfLaunches, implied, farm, econ, oddsComponents, exitTriggerTvl };
  });
  scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));

  // Bootstrap rank ranges over seeded refits of both models, on the same
  // candidates the board was scored from.
  const candidates = [...chosen.values()].map((p) => ({ p, family: familyFlag(p, tokenized) }));
  const rankRanges = bootstrapRankRanges(candidates, fit.peers, oddsPeers, oddsFit.stage, valueFitFn, snapshot.as_of);

  const board: BoardRow[] = scored.map((s, i) => {
    const range = rankRanges.get(s.p.slug) ?? { lo: i + 1, hi: i + 1 };
    // The value model's bands are around value-if-launches; the board's
    // implied value is the expected value (if-launches x odds), so the bands
    // are scaled by the same odds to stay around the row's own number.
    const scaledBand = (v: number): number => Math.max(1, Math.round(v * s.odds));
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      age_days: s.v.age_days,
      implied_value_usd: s.implied,
      implied_low_usd: Math.min(scaledBand(s.v.implied_low_usd), s.implied),
      implied_high_usd: Math.max(scaledBand(s.v.implied_high_usd), s.implied),
      confidence: s.v.confidence,
      comparables: s.v.comparables,
      model: {
        pred_log10: s.v.pred_log10,
        size_log10: s.v.size_log10,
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
      verdict: s.econ.verdict,
      net_usd: s.econ.net_usd,
      net_per_hour_usd: s.econ.net_per_hour_usd,
      deposit_usd: s.econ.deposit_usd,
      hours_total: s.econ.hours_total,
      cost_usd: s.econ.cost_usd,
      expected_allocation_usd: s.econ.expected_allocation_usd,
      sensitivity_net_usd: s.econ.sensitivity_net_usd,
      odds: round4(s.odds),
      odds_components: s.oddsComponents,
      exit_trigger_tvl_usd: s.exitTriggerTvl,
      pays_from_ticket_usd: s.econ.pays_from_ticket_usd,
      breakeven_odds: s.econ.breakeven_odds,
      implied_if_launches_usd: s.impliedIfLaunches,
      implied_p10_usd: Math.min(scaledBand(s.v.implied_p10_usd), s.implied),
      implied_p90_usd: Math.max(scaledBand(s.v.implied_p90_usd), s.implied),
      rank_lo: range.lo,
      rank_hi: range.hi,
      carry_usd: s.econ.carry_usd,
      net_after_carry_usd: s.econ.net_after_carry_usd,
    };
  });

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

/** The validation numbers as assumption strings, so the dashboard's method page states them. */
export function validationAssumptions(
  v: ModelValidation,
  value: ValueSummary,
  odds: OddsValidation,
  bootstrapRounds: number,
): string[] {
  const wf = v.walk_forward;
  const wfText = wf.median_miss_factor === null
    ? `walk-forward could not run (train ${wf.train_n}, test ${wf.test_n})`
    : `walk-forward (fit on the ${wf.train_n} older dated peers, split ${wf.split_date}, tested on the ${wf.test_n} newer) median miss x${wf.median_miss_factor}, mean log error ${wf.mean_abs_log10_error}`;
  const shippedOdds = odds.terms[odds.shipped_stage]!;
  const rejectedOdds = odds.terms.filter((t) => t.tag === 'rejected').map((t) => t.name).join(', ');
  return [
    `VALIDATION, computed from the snapshot's ${v.loo.n} traded peers — not assumed: leave-one-out ${value.model} refit (coefficients refit per peer) median miss x${v.loo.median_miss_factor}, mean absolute log10 error ${v.loo.mean_abs_log10_error}; ${wfText} (${wf.excluded_no_date} peers have no listed_at and are excluded from walk-forward); 80% range honesty ${v.range_honesty.in_range} of ${v.range_honesty.n} peers (${v.range_honesty.pct_in_range}%) fall inside their own leave-one-out 80% interval (a calibrated 80% interval lands near 80%).`,
    `VALIDATION, features kept ${v.terms.kept.length} of ${v.terms.total} (diagnostic only): ${v.terms.kept.join(', ') || 'none'}${v.terms.dropped.length > 0 ? `; dropped by the evidence court (adding them to the shipped OLS model did not improve the leave-one-out median miss AND a walk-forward protocol): ${v.terms.dropped.join(', ')}` : ''}. ${v.terms.method}`,
    `VALIDATION, OLS vs ridge on the same leave-one-out / walk-forward protocol: OLS median miss x${value.loo_median_miss} (RMSE ${value.loo_rmse}), ridge x${value.ridge.loo_median_miss} (RMSE ${value.ridge.loo_rmse}); walk-forward OLS x${value.wf_median_miss ?? 'n/a'}, ridge x${value.ridge.wf_median_miss ?? 'n/a'}; rolling 5-cut walk-forward OLS x${value.wf_rolling_median_miss ?? 'n/a'}, ridge x${value.ridge.wf_rolling_median_miss ?? 'n/a'}. The shipped value model is ${value.model} (TVL-only, no category effect): it passes all three v1.12 gates (LOO ≤ x3.70, walk-forward ≤ x2.60, rolling ≤ x2.60) — the ridge wins LOO but fails the rolling gate, so the comparison is reported, not hidden. Caveat: this win is on median miss; RMSE loses to the dropped A2 recipe on walk-forward (${value.wf_rmse} vs 0.9293) and rolling (${value.wf_rolling_rmse} vs 0.9334), the rolling win is pooled-median only (1 of 5 cuts won), and the best LOO overall is the A2s variant (x3.2479).`,
    `VALIDATION, empirical range from the ${value.model}'s own leave-one-out residuals (log10): P10 ${value.range.p10}, P25 ${value.range.p25}, P75 ${value.range.p75}, P90 ${value.range.p90}. Measured coverage: ${value.coverage.p25_75}% of peers fall inside P25-P75 (nominal 50%), ${value.coverage.p10_90}% inside P10-P90 (nominal 80%).`,
    `VALIDATION, token odds (logistic, ${odds.peer_count} peers, base rate ${odds.base_rate}): shipped stage ${odds.shipped_stage} (${shippedOdds.name}), out-of-fold AUC ${odds.auc_oof}, Brier ${odds.brier_oof} (base-rate Brier ${round4(odds.base_rate * (1 - odds.base_rate))}), walk-forward Brier ${odds.brier_wf} (AUC ${odds.wf_auc}), rolling 5-cut walk-forward Brier ${odds.brier_wf_rolling} (AUC ${odds.auc_wf_rolling}). A stage shipped only when its out-of-fold Brier fell AND its AUC rose against the last shipped stage; rejected: ${rejectedOdds || 'none'}. Rank ranges are P10-P90 over ${bootstrapRounds} seeded refits of both models (seed ${BOOTSTRAP_SEED}).`,
  ];
}

/** The economics parameters as assumption strings, built from the same constants the code uses. */
export function economicsAssumptions(minPosition?: { FARM: number; MARGINAL: number; SKIP: number }): string[] {
  const e = ECONOMICS;
  const gas = Object.entries(e.gas_usd_per_tx)
    .map(([chain, usd]) => `${chain} $${usd}`)
    .join(', ');
  const carryAt = (deposit: number): string =>
    `$${round2((deposit * e.carry_annual_rate * e.horizon_weeks) / 52).toFixed(2)}`;
  return [
    `ASSUMPTION: farm verdicts use a PROPORTIONAL position, not a fixed standard: the deposit is 0.02% of the protocol's TVL, capped at $10,000 and floored at $10 — a larger protocol gets a larger deposit in proportion to its size, so the allocation (deposit share of TVL) is the same 0.02% on every row. The farm plan's $150 / $100 / $50 minimum test position is NOT the verdict position.${minPosition !== undefined ? ` At the minimum position the verdict would read SKIP ${minPosition.SKIP} / MARGINAL ${minPosition.MARGINAL} / FARM ${minPosition.FARM}; the sensitivity grid shows the small-deposit outcome too.` : ''}`,
    `ASSUMPTION: expected allocation = ${(e.drop_share * 100).toFixed(1)}% (drop share, assumed — the snapshot has no distribution rule) x implied value x deposit / TVL. The farmer's share of the early-user pool is modelled as their deposit share of TVL: an ASSUMPTION, not a measured quantity. If a launch rewards wallets flat, or by activity rather than deposit share, the allocation is wrong in either direction. The implied value here is the EXPECTED value (value-if-launches x token odds), so the allocation already discounts for the chance of no token.`,
    `ASSUMPTION: costs are gas only: ${e.tx_count} transactions over the ${e.horizon_weeks}-week horizon (6 plan steps + 1 weekly action) at a disclosed per-transaction gas estimate for the protocol's cheapest chain (${gas}). The deposit is capital, not a cost, and the principal is assumed returned; impermanent loss, slippage, price moves and any opportunity cost of the deposit beyond the carry below are EXCLUDED.`,
    `ASSUMPTION: carry is the deposit's opportunity cost at a ${(e.carry_annual_rate * 100).toFixed(0)}% annual (T-bill) rate over the ${e.horizon_weeks}-week horizon, computed per row from that row's proportional deposit: ${carryAt(e.deposit_floor_usd)} at the $10 floor, ${carryAt(e.deposit_cap_usd)} at the $10,000 cap. Net after carry = net - carry.`,
    `ASSUMPTION: hours are hands-on time over the ${e.horizon_weeks}-week horizon by plan effort — Low ${e.hours_by_effort.Low} h, Medium ${e.hours_by_effort.Medium} h, High ${e.hours_by_effort.High} h (setup + one weekly action + exit); passive holding time is not counted. Net = expected allocation - gas cost. Verdict: FARM when net per hour is at least the $${e.hurdle_wage_usd_per_hour}/h hurdle wage AND net clears the carry, MARGINAL when net is positive, SKIP below $0.`,
    'ASSUMPTION: the sensitivity grid on each row is net USD at deposits $5,000 / $10,000 / $15,000 (rows) x drop shares 2.5% / 7.5% / 15% (columns), same gas cost as the verdict; it shows where the verdict flips if the position or the drop share differs.',
    `ASSUMPTION: pays-from ticket (per row) is the smallest deposit that clears BOTH the $${e.hurdle_wage_usd_per_hour}/h hurdle and the carry test; it is null when the allocation per $1 of deposit never exceeds the carry rate, so no ticket size ever pays. Breakeven odds (per row) is the token odds the farm needs to break even on the verdict's bar — the odds at which the expected value (value-if-launches x odds) just covers the hurdle-plus-carry cost; below that odds the row can never FARM at any deposit.`,
    `ASSUMPTION: the exit trigger (per row) is the protocol's TVL scaled by the 5th percentile of the one-week TVL changes of all protocols with a recorded change_7d in this snapshot — a one-week drop worse than 95% of the snapshot's protocols. It is a volatility percentile, not a prediction that such a drop will happen.`,
  ];
}

/**
 * The 758-protocol ledger: every protocol in the snapshot, ranked or set aside
 * with its reason. Board rows carry their farm verdict; everything else is
 * set aside: already trading (has a token), above the floor without being on
 * the watchlist, excluded from the early pool by category or name, or a
 * pre-token protocol below the floor that passed the filters but fell below
 * the top-160 early cut by TVL.
 */
export function buildLedger(snapshot: Snapshot, board: BoardRow[]): LedgerRow[] {
  const boardBySlug = new Map(board.map((r) => [r.slug, r]));
  const rows: LedgerRow[] = [];
  for (const p of snapshot.protocols) {
    const row = boardBySlug.get(p.slug);
    if (row !== undefined) {
      rows.push({ slug: p.slug, name: p.name, category: p.category, tvl: p.tvl_usd, token: false, verdict: row.verdict, reason: 'ranked' });
      continue;
    }
    let reason: string;
    if (!isPreToken(p)) reason = 'has-token';
    else if (p.tvl_usd >= snapshot.floor_usd) reason = 'above-floor';
    else {
      const exclusion = earlyExclusionReason(p);
      if (exclusion === 'category') reason = 'category';
      else if (exclusion === 'versioned-name') reason = 'versioned-name';
      else if (exclusion === 'wrapped-word') reason = 'wrapped-word';
      else if (exclusion === 'exchange-prefix') reason = 'exchange-prefix';
      else reason = 'early-below-cut';
    }
    rows.push({ slug: p.slug, name: p.name, category: p.category, tvl: p.tvl_usd, token: !isPreToken(p), verdict: 'set-aside', reason });
  }
  rows.sort((a, b) => b.tvl - a.tvl || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return rows;
}

/**
 * Training data for the browser refit, as compact numeric arrays so the
 * dashboard can refit both models from data.js alone.
 *   value_peers rows: [slug, tvl_usd, chain count, age_days|null, change_7d|null, mcap_usd, category index]
 *   odds_peers rows: [slug, age_days, tvl_usd, change_7d|null, chain count, family flag, slug length, category index, y]
 *   cats: the category list the indices point into, sorted alphabetically
 *   ('Uncategorized' stands for a null category). Age null means 365 days and
 *   change null means 0%, the same fallbacks the server fit uses.
 */
export function buildTrainData(
  valuePeers: Peer[],
  oddsPeers: OddsPeer[],
  asOf: string,
): { value_peers: (string | number | null)[][]; odds_peers: (string | number | null)[][]; cats: string[] } {
  const catSet = new Set<string>();
  for (const p of valuePeers) catSet.add(p.category ?? 'Uncategorized');
  for (const p of oddsPeers) catSet.add(p.category);
  const cats = [...catSet].sort();
  const catIdx = new Map(cats.map((c, i) => [c, i]));
  // Peer.x holds the fitted features: x[2] is log10(chain count) and x[4] is
  // the clamped change_7d / 100, so the raw columns are recovered by inverting
  // them; the browser refit re-applies the same clamp, so nothing is lost.
  const valueRows: (string | number | null)[][] = valuePeers.map((p) => [
    p.slug,
    p.tvl_usd,
    Math.max(1, Math.round(Math.pow(10, p.x[2]!))),
    ageDays(asOf, p.listed_at),
    round2(p.x[4]! * 100),
    p.mcap_usd,
    catIdx.get(p.category ?? 'Uncategorized') ?? 0,
  ]);
  const oddsRows: (string | number | null)[][] = oddsPeers.map((p) => [
    p.slug,
    p.age_days,
    p.tvl_usd,
    p.change_7d,
    p.chains,
    p.family,
    p.slug.length,
    catIdx.get(p.category) ?? 0,
    p.y,
  ]);
  return { value_peers: valueRows, odds_peers: oddsRows, cats };
}

/**
 * The board integrity checksum. Canonical string: one `rank:slug:implied`
 * segment per row in rank order, joined by ';'. FNV-1a 32-bit, 8 lowercase
 * hex digits. The dashboard recomputes this from board.json and compares it
 * with data.js, so a table that drifted from the program's board cannot pass
 * as the program's board.
 */
export function boardChecksum(board: BoardRow[]): string {
  const canonical = board.map((r) => `${r.rank}:${r.slug}:${r.implied_value_usd}`).join(';');
  return fnv1aHex(canonical);
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot): {
  board: BoardRow[];
  radar: RadarData;
  fit: RidgeFit;
  validation: ModelValidation;
  value: ValueSummary;
  oddsValidation: OddsValidation;
  oddsFit: OddsFit;
} {
  const valuePeers = valuePeersFromSnapshot(snapshot);
  const valueResult = validateValueModel(valuePeers);
  const fit = valueResult.fit;
  const validation = valueResult.validation;
  const oddsPeers = oddsPeersFromSnapshot(snapshot);
  // Honest validation: the family flag is recomputed fold-locally and
  // time-locally from the full token ledger inside validateOddsStages.
  const oddsValidation = validateOddsStages(
    oddsPeers,
    snapshot.protocols.filter((p) => !isPreToken(p)).map((p) => ({ slug: p.slug, listed_at: p.listed_at })),
  );
  const oddsFit = fitLogistic(oddsPeers, oddsValidation.shipped_stage);
  // Coefficient standard errors for the board (v1.6): computed from the same
  // peer sets the fits were built on, so the numbers on screen are the fits'.
  // The value SEs are exact OLS standard errors (df 88).
  const olsSe = olsSes(valuePeers, fit.beta, [0, 1]);
  const oddsSe = logisticSes(oddsPeers, oddsValidation.shipped_stage, oddsFit.beta);
  const { board, selection } = buildBoard(snapshot, fit, oddsFit, oddsPeers, valueResult.quantiles, valueResult.fitFn);
  const live = liveRows(snapshot);
  // Odds age cohorts (v1.7): the 542 odds peers by age band — n, recorded,
  // rate. Age bands: 0–1y, 1–2y, 2–3y, 3y+.
  const cohortBands = [
    { band: '0–1y', lo: 0, hi: 365 },
    { band: '1–2y', lo: 365, hi: 730 },
    { band: '2–3y', lo: 730, hi: 1095 },
    { band: '3y+', lo: 1095, hi: Infinity },
  ];
  const cohorts = cohortBands.map(({ band, lo, hi }) => {
    const inBand = oddsPeers.filter((p) => p.age_days >= lo && p.age_days < hi);
    const recorded = inBand.filter((p) => p.y === 1).length;
    return { band, n: inBand.length, recorded, rate: inBand.length > 0 ? round4(recorded / inBand.length) : 0 };
  });
  // Exit-trigger percentile (v1.7): the same 5th percentile of one-week TVL
  // change buildBoard uses for the per-row exit-trigger TVL.
  const exitTriggerPct = (() => {
    const recorded = snapshot.protocols
      .filter((p) => p.change_7d !== null)
      .map((p) => p.change_7d!)
      .sort((a, b) => a - b);
    return recorded.length > 0 ? round4(quantileSorted(recorded, 0.05)) : 0;
  })();
  const confidenceCounts = { A: 0, B: 0, C: 0, D: 0 };
  for (const row of board) confidenceCounts[row.confidence]++;
  const verdictCounts = { FARM: 0, MARGINAL: 0, SKIP: 0 };
  const verdictTop10 = { FARM: 0, MARGINAL: 0, SKIP: 0 };
  for (const row of board) {
    verdictCounts[row.verdict]++;
    if (row.rank <= 10) verdictTop10[row.verdict]++;
  }
  // Verdicts at the farm plan's minimum position, counted from the same rows,
  // so the assumption text states a computed number, not a remembered one.
  const minPositionCounts = { FARM: 0, MARGINAL: 0, SKIP: 0 };
  for (const row of board) {
    const min = farmEconomicsAtDeposit(
      row.implied_value_usd,
      row.tvl_usd,
      cheapestChain(row.chains),
      row.effort as 'Low' | 'Medium' | 'High',
      capitalFor(row.tvl_usd),
    );
    minPositionCounts[min.verdict]++;
  }
  const ledger = buildLedger(snapshot, board);
  const train = buildTrainData(valuePeers, oddsPeers, snapshot.as_of);
  const totalImplied = board.reduce((s, r) => s + r.implied_value_usd, 0);
  const carryAtCap = round2((ECONOMICS.deposit_cap_usd * ECONOMICS.carry_annual_rate * ECONOMICS.horizon_weeks) / 52);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    ols: {
      beta: [round4(fit.beta[0]!), round4(fit.beta[1]!)],
      resid_sd: round4(fit.residSd),
      r2: round4(fit.r2),
      peer_count: fit.peerCount,
      features: ['intercept', 'log10(TVL)'],
      multiple_at_100m: round4(Math.pow(10, fit.beta[0]! + fit.beta[1]! * 8) / 1e8),
    },
    validation,
    value: valueResult.summary,
    odds: {
      model: 'logistic',
      stage: oddsValidation.shipped_stage,
      beta: oddsFit.beta.map(round4),
      features: [...ODDS_STAGES[oddsValidation.shipped_stage]!.features],
      auc_oof: oddsValidation.auc_oof,
      brier_oof: oddsValidation.brier_oof,
      brier_wf: oddsValidation.brier_wf,
      wf_auc: oddsValidation.wf_auc,
      brier_wf_rolling: oddsValidation.brier_wf_rolling,
      auc_wf_rolling: oddsValidation.auc_wf_rolling,
      base_rate: oddsValidation.base_rate,
      peer_count: oddsValidation.peer_count,
      terms: oddsValidation.terms,
      cohorts,
    },
    calibration: { bins: oddsValidation.calibration_bins },
    coefficients: {
      value: {
        beta: [round4(fit.beta[0]!), round4(fit.beta[1]!)],
        se: (olsSe ?? []).map(round4),
        features: ['intercept', 'log10(TVL)'],
        method: 'OLS standard errors: SE = sqrt(diag((X\'X)^-1) * sigma^2), sigma^2 from OLS residuals (exact for OLS)',
        df: valuePeers.length - 2,
      },
      odds: {
        beta: oddsFit.beta.map(round4),
        se: (oddsSe ?? []).map(round4),
        features: [...ODDS_STAGES[oddsValidation.shipped_stage]!.features],
        method: 'SE = sqrt(diag(inv(X\'WX + lambda I))), lambda = 1, intercept unpenalised, at the fitted beta (penalised Hessian)',
        stage: oddsValidation.shipped_stage,
      },
    },
    ledger,
    train,
    integrity: {
      total_implied: totalImplied,
      checksum: boardChecksum(board),
      board_rows: board.length,
      watchlist_covered: selection.watchlist_in_board,
      ledger_total: ledger.length,
    },
    economics: {
      formula: 'expected_allocation = drop_share x implied_value x deposit / TVL; net = expected_allocation - gas_cost; net_per_hour = net / hours_total; carry = deposit x 4% x 12/52; net_after_carry = net - carry',
      drop_share: ECONOMICS.drop_share,
      horizon_weeks: ECONOMICS.horizon_weeks,
      hurdle_wage_usd_per_hour: ECONOMICS.hurdle_wage_usd_per_hour,
      tx_count: ECONOMICS.tx_count,
      hours_by_effort: { ...ECONOMICS.hours_by_effort },
      deposit_rate: ECONOMICS.deposit_rate,
      deposit_cap_usd: ECONOMICS.deposit_cap_usd,
      deposit_floor_usd: ECONOMICS.deposit_floor_usd,
      sensitivity_deposits: [...ECONOMICS.sensitivity_deposits],
      sensitivity_drop_shares: [...ECONOMICS.sensitivity_drop_shares],
      gas_usd_per_tx: { ...ECONOMICS.gas_usd_per_tx },
      verdict_counts: verdictCounts,
      verdict_top10: verdictTop10,
      carry_annual_rate: ECONOMICS.carry_annual_rate,
      carry_at_cap_usd: carryAtCap,
      min_position_verdict_counts: minPositionCounts,
      exit_trigger_weekly_drop_pct: exitTriggerPct,
    },
    assumptions: [
      ...ASSUMPTIONS,
      ...validationAssumptions(validation, valueResult.summary, oddsValidation, BOOTSTRAP_ROUNDS),
      ...economicsAssumptions(minPositionCounts),
    ],
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: selection.early_total,
    live_size: live.length,
    selection,
    confidence_counts: confidenceCounts,
    rows: board,
    live,
  };
  return { board, radar, fit, validation, value: valueResult.summary, oddsValidation, oddsFit };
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
    if (r.verdict !== 'FARM' && r.verdict !== 'MARGINAL' && r.verdict !== 'SKIP') return `${r.slug} has verdict ${String(r.verdict)}`;
    for (const n of [r.net_usd, r.net_per_hour_usd, r.deposit_usd, r.hours_total, r.cost_usd, r.expected_allocation_usd]) {
      if (typeof n !== 'number' || !Number.isFinite(n)) return `${r.slug} has a non-finite economics number`;
    }
    if (r.deposit_usd <= 0 || r.hours_total <= 0 || r.cost_usd < 0) return `${r.slug} has an impossible economics figure`;
    if (typeof r.odds !== 'number' || !Number.isFinite(r.odds) || r.odds < 0 || r.odds > 1) return `${r.slug} has odds ${String(r.odds)}`;
    // Odds components (v1.7): finite, and their sum must recover the stored
    // odds through the sigmoid, within the 4-decimal rounding slack.
    const comp = r.odds_components;
    const compSum = comp.constant + comp.age + comp.size + comp.growth + comp.category + comp.family;
    if (![comp.constant, comp.age, comp.size, comp.growth, comp.category, comp.family].every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return `${r.slug} has a non-finite odds component`;
    }
    if (Math.abs(1 / (1 + Math.exp(-compSum)) - r.odds) > 0.001) {
      return `${r.slug} odds components sum to logit ${compSum.toFixed(4)} but stored odds is ${r.odds}`;
    }
    if (r.exit_trigger_tvl_usd !== null && (!Number.isSafeInteger(r.exit_trigger_tvl_usd) || r.exit_trigger_tvl_usd <= 0)) {
      return `${r.slug} has exit trigger TVL ${String(r.exit_trigger_tvl_usd)}`;
    }
    if (r.pays_from_ticket_usd !== null && (!Number.isFinite(r.pays_from_ticket_usd) || r.pays_from_ticket_usd < 0)) {
      return `${r.slug} has pays-from ticket ${String(r.pays_from_ticket_usd)}`;
    }
    if (r.breakeven_odds !== null && (!Number.isFinite(r.breakeven_odds) || r.breakeven_odds < 0)) {
      return `${r.slug} has breakeven odds ${String(r.breakeven_odds)}`;
    }
    if (!Number.isSafeInteger(r.implied_if_launches_usd) || r.implied_if_launches_usd < r.implied_value_usd) {
      return `${r.slug} has value-if-launches ${r.implied_if_launches_usd} below its implied value ${r.implied_value_usd}`;
    }
    // The stored odds are rounded to 4 decimals, so the check allows the
    // rounding slack (0.01% of value-if-launches, at least $2).
    if (Math.abs(r.implied_value_usd - r.implied_if_launches_usd * r.odds) > Math.max(2, 0.0001 * r.implied_if_launches_usd)) {
      return `${r.slug} implied value is not value-if-launches x odds`;
    }
    if (!Number.isInteger(r.rank_lo) || !Number.isInteger(r.rank_hi) || r.rank_lo < 1 || r.rank_hi < r.rank_lo || r.rank_hi > board.length) {
      return `${r.slug} has bootstrap rank range ${r.rank_lo}-${r.rank_hi}`;
    }
    if (typeof r.carry_usd !== 'number' || !Number.isFinite(r.carry_usd) || r.carry_usd < 0) return `${r.slug} has carry ${String(r.carry_usd)}`;
    if (typeof r.net_after_carry_usd !== 'number' || !Number.isFinite(r.net_after_carry_usd)) return `${r.slug} has a non-finite net after carry`;
    if (r.implied_p10_usd < 1 || r.implied_p90_usd < r.implied_value_usd || r.implied_p10_usd > r.implied_value_usd) {
      return `${r.slug} has an inconsistent empirical range`;
    }
    if (!Array.isArray(r.sensitivity_net_usd) || r.sensitivity_net_usd.length !== 3
      || r.sensitivity_net_usd.some((row) => !Array.isArray(row) || row.length !== 3
        || row.some((v) => typeof v !== 'number' || !Number.isFinite(v)))) {
      return `${r.slug} has a malformed sensitivity grid`;
    }
  }
  return null;
}

/** The dashboard's whole dataset as one classic script: window.RADAR, no fetch. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
