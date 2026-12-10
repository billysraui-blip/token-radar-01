// Token launch radar — token-odds model for token-radar-01.
//
// Logistic regression for "records a token", fitted by Newton's method with an
// L2 penalty (lambda 1.0 on the slopes, intercept unpenalised), at most 100
// iterations. The model is built in ordered stages — base rate, then no-token
// age, size, 7-day growth, shrunk category rate, family flag, chain count
// (TEST), slug length (TEST, placebo) — and a stage is shipped only when its
// out-of-fold Brier score falls AND its out-of-fold AUC rises against the
// last shipped stage. Validation is 5-fold out-of-fold by FNV-1a hash of the
// slug plus a walk-forward check over five chronological quintiles with an
// expanding window. Nothing here is keyed to a protocol name: the same
// features score every row, and the category rate is always recomputed from
// the training rows of the fold being fitted, never from the held-out rows.
//
// Feature definitions (fixed before the stage table was read, so no transform
// was chosen to flatter a stage):
//   age    = log10(age_days + 1), age from listed_at to the snapshot as_of
//            (365 days when listed_at is absent — the same fallback the value
//            model uses, stated in the assumptions)
//   size   = log10(TVL) - 8
//   growth = clamped change_7d / 100, clamped to [-60, +120]
//   cat    = 2 * (shrunk category token rate - base rate), shrink 10 toward
//            the base rate, computed on the training rows only
//   family = 1 when another tokenised protocol shares the slug stem (the part
//            before the first '-') or shares a '-' boundary prefix, else 0.
//            SCORING uses the full current token ledger (the flag on the
//            peer and on board rows). VALIDATION recomputes it honestly
//            inside validateOddsStages: fold-local for out-of-fold (per
//            split, only tokenised protocols outside the HELD-OUT fold —
//            a training peer may match inside its own training fold, a
//            test peer never sees its own fold's token status) and
//            time-local for walk-forward (only tokenised protocols listed
//            no later than the peer itself), for training and test peers
//            alike — so a held-out or future token status can never leak
//            into a validation score.
//   chains = log10(chain count)
//   slug   = slug length / 20 (placebo: a name-length feature must not predict
//            token launches, and it is kept in the table to prove it)

import { fnv1a, inverseDiagonal, round4, sigmoid, solveLinear } from './numeric.ts';

/** One training peer for the odds model. */
export interface OddsPeer {
  slug: string;
  category: string;
  /** 1 when the protocol records a token (a gecko_id or symbol is recorded; a market cap of exactly 0 counts as missing, so no positive market cap is required), else 0. */
  y: number;
  age_days: number;
  tvl_usd: number;
  change_7d: number | null;
  chains: number;
  family: number;
  listed_at: string;
}

/** The ordered feature stages. Index 0 is the intercept-only base rate. */
export const ODDS_STAGES: { name: string; features: string[] }[] = [
  { name: 'base rate', features: ['intercept'] },
  { name: 'no-token age', features: ['intercept', 'log10(age_days + 1)'] },
  { name: 'size (log TVL)', features: ['intercept', 'log10(age_days + 1)', 'log10(TVL) - 8'] },
  { name: '7-day growth', features: ['intercept', 'log10(age_days + 1)', 'log10(TVL) - 8', 'clamped change_7d / 100'] },
  { name: 'category rate shrunk', features: ['intercept', 'log10(age_days + 1)', 'log10(TVL) - 8', 'clamped change_7d / 100', '2 x (category rate - base rate)'] },
  { name: 'family flag', features: ['intercept', 'log10(age_days + 1)', 'log10(TVL) - 8', 'clamped change_7d / 100', '2 x (category rate - base rate)', 'family flag'] },
  { name: 'chain count (TEST)', features: ['intercept', 'log10(age_days + 1)', 'log10(TVL) - 8', 'clamped change_7d / 100', '2 x (category rate - base rate)', 'family flag', 'log10(chain count)'] },
  { name: 'slug length placebo (TEST)', features: ['intercept', 'log10(age_days + 1)', 'log10(TVL) - 8', 'clamped change_7d / 100', '2 x (category rate - base rate)', 'family flag', 'log10(chain count)', 'slug length / 20'] },
];

export const ODDS_LAMBDA = 1.0;
export const ODDS_MAX_ITER = 100;
export const ODDS_CATEGORY_SHRINK = 10;

/** A fitted odds model: coefficients plus the training-set rates it needs to score new rows. */
export interface OddsFit {
  stage: number;
  beta: number[];
  base_rate: number;
  category_rates: Record<string, number>;
  peer_count: number;
}

/** The raw feature values of one protocol, before the stage selects a subset. */
export function oddsRawFeatures(peer: {
  age_days: number;
  tvl_usd: number;
  change_7d: number | null;
  chains: number;
  family: number;
  slug: string;
}): number[] {
  const age = Math.log10(Math.max(0, peer.age_days) + 1);
  const size = Math.log10(Math.max(peer.tvl_usd, 1e-9)) - 8;
  const growth = Math.min(120, Math.max(-60, typeof peer.change_7d === 'number' && Number.isFinite(peer.change_7d) ? peer.change_7d : 0)) / 100;
  const chains = Math.log10(Math.max(1, peer.chains));
  const slugLen = peer.slug.length / 20;
  // Index: 0 age, 1 size, 2 growth, 3 family, 4 chains, 5 slug length.
  // The category feature is not raw: it is built from the training rows.
  return [age, size, growth, peer.family, chains, slugLen];
}

/**
 * Shrunk category token rates from a training set: (n_token + shrink * base) /
 * (n + shrink), so a category with few peers is pulled to the base rate.
 */
export function categoryRatesOf(rows: OddsPeer[], baseRate: number): Record<string, number> {
  const counts = new Map<string, { n: number; y: number }>();
  for (const row of rows) {
    const c = counts.get(row.category) ?? { n: 0, y: 0 };
    c.n++;
    c.y += row.y;
    counts.set(row.category, c);
  }
  const rates: Record<string, number> = {};
  for (const [cat, c] of counts) {
    rates[cat] = (c.y + ODDS_CATEGORY_SHRINK * baseRate) / (c.n + ODDS_CATEGORY_SHRINK);
  }
  return rates;
}

/** The design row of one peer at a stage, given the fit's base rate and category rates. */
function designRow(
  peer: OddsPeer,
  stage: number,
  baseRate: number,
  categoryRates: Record<string, number>,
): number[] {
  const raw = oddsRawFeatures(peer);
  const catFeature = 2 * ((categoryRates[peer.category] ?? baseRate) - baseRate);
  const row: number[] = [1];
  if (stage >= 1) row.push(raw[0]!); // age
  if (stage >= 2) row.push(raw[1]!); // size
  if (stage >= 3) row.push(raw[2]!); // growth
  if (stage >= 4) row.push(catFeature); // category
  if (stage >= 5) row.push(raw[3]!); // family
  if (stage >= 6) row.push(raw[4]!); // chains
  if (stage >= 7) row.push(raw[5]!); // slug length
  return row;
}

/** Log-likelihood of a beta (with the L2 penalty on the slopes) on a design. */
function logLik(X: number[][], y: number[], beta: number[]): number {
  let ll = 0;
  for (let i = 0; i < X.length; i++) {
    let z = 0;
    const row = X[i]!;
    for (let j = 0; j < beta.length; j++) z += beta[j]! * row[j]!;
    // y*z - log(1+exp(z)), with the softplus written stably.
    const softplus = z > 0 ? z + Math.log1p(Math.exp(-z)) : Math.log1p(Math.exp(z));
    ll += y[i]! * z - softplus;
  }
  for (let j = 1; j < beta.length; j++) ll -= 0.5 * ODDS_LAMBDA * beta[j]! * beta[j]!;
  return ll;
}

/**
 * Fit the logistic model at one stage on a training set. Newton steps with
 * step-halving on the penalised log-likelihood; stops when the log-likelihood
 * improves by less than 1e-9 or the iteration cap is reached.
 */
export function fitLogistic(rows: OddsPeer[], stage: number): OddsFit {
  if (rows.length === 0) {
    // No training peers (e.g. an empty snapshot): a neutral intercept-only
    // fit, so the caller still scores and the board gate — not an uncaught
    // throw — decides the run. A 0-row board is refused by boardIssue.
    return { stage: 0, beta: [0], base_rate: 0.5, category_rates: {}, peer_count: 0 };
  }
  const baseRate = rows.length > 0 ? rows.reduce((s, r) => s + r.y, 0) / rows.length : 0.5;
  const base = Math.min(1 - 1e-6, Math.max(1e-6, baseRate));
  const rates = categoryRatesOf(rows, base);
  const X = rows.map((r) => designRow(r, stage, base, rates));
  const y = rows.map((r) => r.y);
  const d = X[0]!.length;
  const beta = new Array<number>(d).fill(0);
  beta[0] = Math.log(base / (1 - base));
  let ll = logLik(X, y, beta);
  for (let iter = 0; iter < ODDS_MAX_ITER; iter++) {
    const p = X.map((row) => {
      let z = 0;
      for (let j = 0; j < d; j++) z += beta[j]! * row[j]!;
      return sigmoid(z);
    });
    const grad = new Array<number>(d).fill(0);
    for (let i = 0; i < X.length; i++) {
      const resid = y[i]! - p[i]!;
      const row = X[i]!;
      for (let j = 0; j < d; j++) grad[j]! += row[j]! * resid;
    }
    for (let j = 1; j < d; j++) grad[j]! -= ODDS_LAMBDA * beta[j]!;
    const hess: number[][] = Array.from({ length: d }, () => new Array<number>(d).fill(0));
    for (let i = 0; i < X.length; i++) {
      const w = Math.max(p[i]! * (1 - p[i]!), 1e-12);
      const row = X[i]!;
      for (let a = 0; a < d; a++) {
        for (let b = 0; b < d; b++) hess[a]![b]! += w * row[a]! * row[b]!;
      }
    }
    for (let j = 1; j < d; j++) hess[j]![j]! += ODDS_LAMBDA;
    const step = solveLinear(hess, grad);
    let t = 1;
    let next: number[] | null = null;
    let nextLl = ll;
    for (let halv = 0; halv < 20; halv++) {
      const cand = beta.map((b, j) => b + t * step[j]!);
      const candLl = logLik(X, y, cand);
      if (candLl >= ll - 1e-12) {
        next = cand;
        nextLl = candLl;
        break;
      }
      t *= 0.5;
    }
    if (next === null) break;
    const gain = nextLl - ll;
    for (let j = 0; j < d; j++) beta[j] = next[j]!;
    ll = nextLl;
    if (Math.abs(gain) < 1e-9) break;
  }
  return { stage, beta, base_rate: round4(base), category_rates: rates, peer_count: rows.length };
}

/**
 * Standard errors of a fitted logistic model: the square root of the diagonal
 * of the inverse penalised Hessian H = X'WX + lambda*I at the fitted beta,
 * W the Bernoulli variance p(1-p) at the fitted probabilities. This is the
 * same Hessian the Newton fit solves with, and the design is rebuilt exactly
 * as fitLogistic builds it (same base rate, same shrunk category rates, same
 * stage), so the SEs belong to the beta they are shown with. Null when the
 * beta does not match the stage's design width.
 */
export function logisticSes(rows: OddsPeer[], stage: number, beta: number[]): number[] | null {
  if (rows.length === 0) return null;
  const baseRate = rows.reduce((s, r) => s + r.y, 0) / rows.length;
  const base = Math.min(1 - 1e-6, Math.max(1e-6, baseRate));
  const rates = categoryRatesOf(rows, base);
  const X = rows.map((r) => designRow(r, stage, base, rates));
  const d = X[0]!.length;
  if (beta.length !== d) return null;
  const hess: number[][] = Array.from({ length: d }, () => new Array<number>(d).fill(0));
  for (let i = 0; i < X.length; i++) {
    let z = 0;
    const row = X[i]!;
    for (let j = 0; j < d; j++) z += beta[j]! * row[j]!;
    const p = sigmoid(z);
    const w = Math.max(p * (1 - p), 1e-12);
    for (let a = 0; a < d; a++) {
      for (let b = 0; b < d; b++) hess[a]![b]! += w * row[a]! * row[b]!;
    }
  }
  for (let j = 1; j < d; j++) hess[j]![j]! += ODDS_LAMBDA;
  return inverseDiagonal(hess).map((v) => Math.sqrt(Math.max(0, v)));
}

/** The token probability of one peer under a fitted odds model. */
export function predictOdds(
  fit: OddsFit,
  peer: { age_days: number; tvl_usd: number; change_7d: number | null; chains: number; family: number; slug: string; category: string },
): number {
  const row = designRow(
    {
      slug: peer.slug,
      category: peer.category,
      y: 0,
      age_days: peer.age_days,
      tvl_usd: peer.tvl_usd,
      change_7d: peer.change_7d,
      chains: peer.chains,
      family: peer.family,
      listed_at: '',
    },
    fit.stage,
    fit.base_rate,
    fit.category_rates,
  );
  let z = 0;
  for (let j = 0; j < fit.beta.length; j++) z += fit.beta[j]! * row[j]!;
  return sigmoid(z);
}

/** Brier score of predicted probabilities against 0/1 outcomes. */
export function brierScore(y: number[], p: number[]): number {
  if (y.length === 0) return 0;
  let s = 0;
  for (let i = 0; i < y.length; i++) s += (p[i]! - y[i]!) * (p[i]! - y[i]!);
  return s / y.length;
}

/**
 * AUC by the Mann-Whitney rank sum with average ranks for ties, so a constant
 * prediction scores exactly 0.5 and tied predictions share credit.
 */
export function aucScore(y: number[], p: number[]): number {
  const pos = y.filter((v) => v === 1).length;
  const neg = y.length - pos;
  if (pos === 0 || neg === 0) return 0.5;
  const order = p.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(p.length).fill(0);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1]!.v === order[i]!.v) j++;
    const avgRank = (i + 1 + (j + 1)) / 2;
    for (let k = i; k <= j; k++) ranks[order[k]!.i] = avgRank;
    i = j + 1;
  }
  let sumPos = 0;
  for (let k = 0; k < y.length; k++) if (y[k] === 1) sumPos += ranks[k]!;
  return (sumPos - (pos * (pos + 1)) / 2) / (pos * neg);
}

/** One row of the odds evidence court: a stage's out-of-fold and walk-forward scores. */
export interface OddsTermRow {
  name: string;
  brier: number;
  auc: number;
  wf_brier: number;
  /** Walk-forward AUC, same single-split protocol as wf_brier. */
  wf_auc: number;
  /** Walk-forward Brier, rolling 5-cut protocol (cuts 0.5/0.6/0.7/0.8/0.9, test = next 10%). */
  wf_brier_rolling: number;
  /** Walk-forward AUC, rolling 5-cut protocol. */
  wf_auc_rolling: number;
  tag: 'base' | 'kept' | 'rejected';
}

/** The full odds validation: the stage table, the shipped stage, OOF predictions and calibration bins. */
export interface OddsValidation {
  terms: OddsTermRow[];
  shipped_stage: number;
  auc_oof: number;
  brier_oof: number;
  brier_wf: number;
  /** Walk-forward AUC (single-split), shipped stage. */
  wf_auc: number;
  /** Walk-forward Brier (rolling 5-cut), shipped stage. */
  brier_wf_rolling: number;
  /** Walk-forward AUC (rolling 5-cut), shipped stage. */
  auc_wf_rolling: number;
  base_rate: number;
  peer_count: number;
  /** Out-of-fold predicted probability per peer slug, at the shipped stage. */
  oof_pred: Record<string, number>;
  /** Ten decile bins of the shipped stage's OOF predictions. */
  calibration_bins: { pred: number; actual: number; n: number }[];
}

/** One token-recording protocol: the pool the honest family flag is recomputed from. */
export interface TokenizedRef {
  slug: string;
  listed_at: string | null;
}

/**
 * The family flag of one slug against a tokenised pool: 1 when another
 * tokenised protocol shares the slug stem (the part before the first '-')
 * or shares a '-' boundary prefix with it, else 0. Same matching rule as
 * familyFlag in lib/model.ts; the pool is what makes a recomputation
 * honest or leaky, so callers pass the pool they mean.
 */
export function familyFlagOfSlug(slug: string, pool: TokenizedRef[]): number {
  const stem = slug.split('-')[0]!;
  for (const q of pool) {
    if (q.slug === slug) continue;
    if (q.slug.split('-')[0] === stem) return 1;
    if (slug.startsWith(`${q.slug}-`) || q.slug.startsWith(`${slug}-`)) return 1;
  }
  return 0;
}

/**
 * The ordered stage validation. For every stage: 5-fold out-of-fold by hash of
 * the slug, and walk-forward over five chronological quintiles (expanding
 * window, quintiles 2-5 tested), plus the rolling 5-cut walk-forward
 * (cuts 0.5/0.6/0.7/0.8/0.9, test = next 10%) that is the reporting standard
 * from v1.7. A stage is kept only when its OOF Brier falls AND its OOF AUC
 * rises against the last kept stage — the placebo and the TEST stages are
 * judged by exactly the same rule, so a pass would have shipped them and a
 * fail is evidence, not a foregone conclusion.
 *
 * Honest family flag (the peer's stored `family` is the full-ledger scoring
 * flag and is NEVER used here): before the stage loop, the walk-forward flag
 * is recomputed per peer from `tokenized` (all token-recording protocols,
 * not just the training peers — a family match need not be a peer), using
 * only tokenised protocols listed no later than the peer itself (listed_at
 * null cannot be shown to precede the peer, so it never counts). The
 * out-of-fold flag is recomputed PER SPLIT inside the stage loop: for a
 * held-out fold f, the pool is tokenised protocols outside fold f only, and
 * both the training peers (whose own fold is a training fold) and the test
 * peers of that split are flagged against that same pool — a training peer
 * may match inside its own training fold, because that fold's labels are
 * in the training set; only the held-out fold's token status is excluded.
 * No fit and no prediction ever sees a held-out or future token status.
 * When `tokenized` is omitted, the training peers with y=1 stand in as
 * the pool (a strict subset of the full ledger).
 */
export function validateOddsStages(peers: OddsPeer[], tokenized?: TokenizedRef[]): OddsValidation {
  const pool: TokenizedRef[] =
    tokenized ?? peers.filter((p) => p.y === 1).map((p) => ({ slug: p.slug, listed_at: p.listed_at }));
  // Variant B (per-split OOF): for held-out fold f, the pool is tokenised
  // protocols outside fold f only. Computed lazily per fold below, so a
  // training peer keeps a match inside its own training fold.
  const famOofForFold = (heldOutFold: number): Map<string, number> => {
    const poolFold = pool.filter((q) => fnv1a(q.slug) % 5 !== heldOutFold);
    const m = new Map<string, number>();
    for (const peer of peers) m.set(peer.slug, familyFlagOfSlug(peer.slug, poolFold));
    return m;
  };
  const famWf = new Map<string, number>();
  for (const peer of peers) {
    famWf.set(
      peer.slug,
      familyFlagOfSlug(
        peer.slug,
        pool.filter((q) => q.listed_at !== null && q.listed_at <= peer.listed_at),
      ),
    );
  }
  // Same peers with the honest flag for the scheme being scored.
  const withFamily = (rows: OddsPeer[], fam: Map<string, number>): OddsPeer[] =>
    rows.map((r) => ({ ...r, family: fam.get(r.slug) ?? 0 }));
  const yAll = peers.map((p) => p.y);
  const terms: OddsTermRow[] = [];
  let lastKept: { brier: number; auc: number } | null = null;
  let shippedStage = 0;
  let shippedOof: number[] = [];
  let shippedWfBrier = 0;
  let shippedWfAuc = 0;
  let shippedWfBrierRolling = 0;
  let shippedWfAucRolling = 0;

  for (let stage = 0; stage < ODDS_STAGES.length; stage++) {
    // 5-fold out-of-fold by FNV-1a hash of the slug, family fold-local
    // per split (variant B): pool = tokenised outside the held-out fold.
    const oof = new Array<number>(peers.length).fill(0);
    for (let fold = 0; fold < 5; fold++) {
      const trainIdx: number[] = [];
      const testIdx: number[] = [];
      for (let i = 0; i < peers.length; i++) {
        if (fnv1a(peers[i]!.slug) % 5 !== fold) trainIdx.push(i);
        else testIdx.push(i);
      }
      if (trainIdx.length === 0 || testIdx.length === 0) continue;
      const famOof = famOofForFold(fold);
      const fit = fitLogistic(withFamily(trainIdx.map((i) => peers[i]!), famOof), stage);
      for (const i of testIdx) oof[i] = predictOdds(fit, { ...peers[i]!, family: famOof.get(peers[i]!.slug) ?? 0 });
    }
    const brier = brierScore(yAll, oof);
    const auc = aucScore(yAll, oof);
    // Walk-forward: five chronological quintiles by listed_at, expanding window, family time-local.
    const sorted = [...peers].sort((a, b) => (a.listed_at < b.listed_at ? -1 : a.listed_at > b.listed_at ? 1 : 0));
    const n = sorted.length;
    const quintiles: OddsPeer[][] = [];
    for (let q = 0; q < 5; q++) quintiles.push(sorted.slice(Math.floor((q * n) / 5), Math.floor(((q + 1) * n) / 5)));
    const wfY: number[] = [];
    const wfP: number[] = [];
    for (let k = 1; k < 5; k++) {
      const train = quintiles.slice(0, k).flat();
      const test = quintiles[k]!;
      if (train.length < 10 || test.length === 0) continue;
      const fit = fitLogistic(withFamily(train, famWf), stage);
      for (const p of test) {
        wfY.push(p.y);
        wfP.push(predictOdds(fit, { ...p, family: famWf.get(p.slug) ?? 0 }));
      }
    }
    const wfBrier = brierScore(wfY, wfP);
    const wfAuc = aucScore(wfY, wfP);
    // Walk-forward, rolling 5-cut protocol (v1.7 reporting standard): cuts
    // 0.5/0.6/0.7/0.8/0.9 of the dated peers, test = the next 10%, train =
    // everything before the cut; same time-local family flags as above.
    const rollY: number[] = [];
    const rollP: number[] = [];
    for (const cut of [0.5, 0.6, 0.7, 0.8, 0.9]) {
      const cutIdx = Math.floor(cut * n);
      const rollTrain = sorted.slice(0, cutIdx);
      const rollTest = sorted.slice(cutIdx, Math.min(n, cutIdx + Math.floor(0.1 * n)));
      if (rollTrain.length < 10 || rollTest.length === 0) continue;
      const rollFit = fitLogistic(withFamily(rollTrain, famWf), stage);
      for (const p of rollTest) {
        rollY.push(p.y);
        rollP.push(predictOdds(rollFit, { ...p, family: famWf.get(p.slug) ?? 0 }));
      }
    }
    const wfBrierRolling = brierScore(rollY, rollP);
    const wfAucRolling = aucScore(rollY, rollP);
    let tag: OddsTermRow['tag'];
    if (stage === 0) {
      tag = 'base';
      lastKept = { brier, auc };
      shippedStage = 0;
      shippedOof = oof;
      shippedWfBrier = wfBrier;
      shippedWfAuc = wfAuc;
      shippedWfBrierRolling = wfBrierRolling;
      shippedWfAucRolling = wfAucRolling;
    } else if (lastKept !== null && brier < lastKept.brier && auc > lastKept.auc) {
      tag = 'kept';
      lastKept = { brier, auc };
      shippedStage = stage;
      shippedOof = oof;
      shippedWfBrier = wfBrier;
      shippedWfAuc = wfAuc;
      shippedWfBrierRolling = wfBrierRolling;
      shippedWfAucRolling = wfAucRolling;
    } else {
      tag = 'rejected';
    }
    terms.push({ name: ODDS_STAGES[stage]!.name, brier: round4(brier), auc: round4(auc), wf_brier: round4(wfBrier), wf_auc: round4(wfAuc), wf_brier_rolling: round4(wfBrierRolling), wf_auc_rolling: round4(wfAucRolling), tag });
  }

  const oofPred: Record<string, number> = {};
  for (let i = 0; i < peers.length; i++) oofPred[peers[i]!.slug] = round4(shippedOof[i]!);
  // Calibration: ten decile bins of the shipped stage's OOF predictions.
  const order = peers.map((p, i) => ({ y: p.y, p: shippedOof[i]! })).sort((a, b) => a.p - b.p);
  const bins: { pred: number; actual: number; n: number }[] = [];
  for (let b = 0; b < 10; b++) {
    const slice = order.slice(Math.floor((b * order.length) / 10), Math.floor(((b + 1) * order.length) / 10));
    if (slice.length === 0) continue;
    bins.push({
      pred: round4(slice.reduce((s, r) => s + r.p, 0) / slice.length),
      actual: round4(slice.reduce((s, r) => s + r.y, 0) / slice.length),
      n: slice.length,
    });
  }

  return {
    terms,
    shipped_stage: shippedStage,
    auc_oof: round4(aucScore(yAll, shippedOof)),
    brier_oof: round4(brierScore(yAll, shippedOof)),
    brier_wf: round4(shippedWfBrier),
    wf_auc: round4(shippedWfAuc),
    brier_wf_rolling: round4(shippedWfBrierRolling),
    auc_wf_rolling: round4(shippedWfAucRolling),
    base_rate: round4(peers.length > 0 ? peers.reduce((s, p) => s + p.y, 0) / peers.length : 0),
    peer_count: peers.length,
    oof_pred: oofPred,
    calibration_bins: bins,
  };
}
