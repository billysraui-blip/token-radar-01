// Token launch radar — farm plans for token-radar-01.
//
// One playbook per protocol category, parameterised by the protocol's own record:
// its cheapest chain, its TVL tier, and its age. Every step carries what it costs
// and how long it takes, in the form "action… Cost: … Time: …". No step claims a
// points program: the snapshot carries no such field, so none is promised. The
// plans describe on-chain actions that may qualify for a future distribution;
// nothing here is financial advice and nothing promises a token or a payout.

import type { SnapshotProtocol } from './model.ts';

/** What one farm plan returns, for the board row and data.js. */
export interface FarmOutcome {
  steps: string[];
  effort: 'Low' | 'Medium' | 'High';
  risk_flags: string[];
  capital_usd: number;
  hold_days: number;
  cadence: string;
  signals_monitored: string[];
  dont_do: string;
}

/** Cheapest chain first: the order a farmer should prefer when a protocol runs on several chains. */
export const CHEAP_CHAIN_ORDER: string[] = [
  'Arbitrum',
  'Optimism',
  'Base',
  'Blast',
  'BSC',
  'Polygon',
  'Avalanche',
  'Solana',
  'Ethereum',
];

const CHAIN_ALIASES: Record<string, string> = {
  'binance smart chain': 'BSC',
  'bnb chain': 'BSC',
  'bnb smart chain': 'BSC',
  'matic': 'Polygon',
};

/** The cheapest chain a protocol runs on, by the preference order above. */
export function cheapestChain(chains: string[]): string {
  const normalised = chains.map((c) => {
    const lower = c.trim().toLowerCase();
    return CHAIN_ALIASES[lower] ?? c.trim();
  });
  for (const preferred of CHEAP_CHAIN_ORDER) {
    const hit = normalised.find((c) => c.toLowerCase() === preferred.toLowerCase());
    if (hit !== undefined) return hit;
  }
  return normalised[0] ?? 'Ethereum';
}

/** Capital for one farm position, by the protocol's TVL tier. */
export function capitalFor(tvlUsd: number): number {
  if (tvlUsd >= 1_000_000_000) return 150;
  if (tvlUsd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold, by the protocol's age: younger protocols get a longer window. */
export function holdDaysFor(ageDays: number | null): number {
  if (ageDays === null) return 45;
  if (ageDays < 180) return 60;
  if (ageDays < 365) return 45;
  return 30;
}

/** A step template's placeholders: {name}, {chain}, {capital}, {hold}. */
type StepTemplate = string;

interface Playbook {
  effort: 'Low' | 'Medium' | 'High';
  risk_flags: string[];
  cadence: string;
  signals_monitored: string[];
  dont_do: string;
  steps: StepTemplate[];
}

const DONT_COMMON = 'Never approve an unlimited token allowance, never interact with an unverified contract, and never pay anyone to claim on your behalf.';

function fill(template: string, name: string, chain: string, capital: number, hold: number): string {
  let s = template
    .replaceAll('{name}', name)
    .replaceAll('{chain}', chain)
    .replaceAll('{capital}', String(capital))
    .replaceAll('{hold}', String(hold));
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.trim().length < 20) s = `${s} Keep the position open and check the protocol's own page before you withdraw.`;
  return s;
}

/** The playbook key for a category string. */
export function playbookKey(category: string | null): string {
  const c = (category ?? '').toLowerCase();
  if (c.includes('dex')) return 'dexs';
  if (c.includes('lend')) return 'lending';
  if (c.includes('cdp') || c.includes('collateral')) return 'cdp';
  if (c.includes('deriv') || c.includes('perp') || c.includes('option') || c.includes('leveraged')) return 'derivatives';
  if (c.includes('yield')) return 'yield';
  if (c.includes('rwa')) return 'rwa';
  if (c.includes('risk') || c.includes('curator') || c.includes('allocator')) return 'curators';
  if (c.includes('basis')) return 'basis';
  if (c.includes('restak')) return 'restaking';
  if (c.includes('stable') || c.includes('dual-token')) return 'stablecoin';
  if (c.includes('bridge')) return 'bridge';
  if (c.includes('chain') || c.includes('infra')) return 'infra';
  return 'other';
}

const PLAYBOOKS: Record<string, Playbook> = {
  dexs: {
    effort: 'Medium',
    risk_flags: ['Impermanent loss', 'Smart contract risk', 'Sybil filter risk'],
    cadence: 'One swap or liquidity action a week, on the same wallet, for the full hold.',
    signals_monitored: ['Pool TVL and volume trend', 'Fee earnings on the position', 'New pools or incentive gauges'],
    dont_do: `${DONT_COMMON} Do not chase a pool whose price moved sharply in the last day.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet funded only with what you plan to farm, and check the pool list on its own page. Cost: under $2 of gas to arrive. Time: 10 minutes.',
      'Add ${capital} of liquidity to the highest-volume pair on {name}, split evenly across the two tokens, and keep the receipt token. Cost: ${capital} of capital plus about $3 of gas. Time: 15 minutes.',
      'Swap a small amount through the same pool once a week, alternating direction, so the wallet shows trader activity as well as liquidity. Cost: about $1 of gas per swap. Time: 5 minutes a week.',
      'Hold the liquidity position for at least {hold} days and collect fees instead of exiting early, so the activity spans more than one snapshot. Cost: the ${capital} stays in the pool. Time: {hold} days.',
      'Before withdrawing, check {name} own rewards page for any distribution and claim only from the link it publishes. Cost: no fee to check, and never pay to claim. Time: 10 minutes.',
      'Log the wallet, the pool, the dates and every transaction hash, then remove liquidity in one transaction when the hold ends. Cost: about $2 of gas to exit. Time: 10 minutes.',
    ],
  },
  lending: {
    effort: 'Medium',
    risk_flags: ['Liquidation risk', 'Smart contract risk', 'Interest rate risk'],
    cadence: 'One supply or borrow action a week, keeping the health factor above 2 at all times.',
    signals_monitored: ['Supply and borrow rates', 'Health factor of the position', 'New markets or collateral types'],
    dont_do: `${DONT_COMMON} Never borrow close to the liquidation threshold.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet and read its market list and liquidation rules on its own page first. Cost: under $2 of gas to arrive. Time: 15 minutes.',
      'Supply ${capital} of USDC to {name} on {chain} and leave it supplied; this is the base position the plan builds on. Cost: ${capital} of capital plus about $3 of gas. Time: 10 minutes.',
      'Borrow a small amount, no more than a third of the supplied value, against the deposit, and swap it back to USDC on {chain}. Cost: about $3 of gas plus borrow interest. Time: 15 minutes.',
      'Repay part of the borrow and re-supply once a week so the wallet shows repeated use without ever nearing liquidation. Cost: about $2 of gas a week. Time: 10 minutes a week.',
      'Hold the supply position for at least {hold} days and keep the health factor above 2 through any price move. Cost: the ${capital} stays supplied. Time: {hold} days.',
      'Repay the borrow in full, withdraw the supply, and check {name} own page for any distribution before closing the wallet log. Cost: about $4 of gas to unwind. Time: 15 minutes.',
    ],
  },
  cdp: {
    effort: 'Medium',
    risk_flags: ['Liquidation risk', 'Smart contract risk', 'Peg risk'],
    cadence: 'One mint, repay or top-up action a week, keeping the collateral ratio above 200%.',
    signals_monitored: ['Collateral ratio', 'Peg of the minted asset', 'Stability fee changes'],
    dont_do: `${DONT_COMMON} Never mint to the maximum the vault allows.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet and read the vault rules, collateral ratio and stability fee on its own page. Cost: under $2 of gas to arrive. Time: 15 minutes.',
      'Lock ${capital} of collateral in a {name} vault on {chain} and mint stablecoins worth at most half the collateral value. Cost: ${capital} of collateral plus about $4 of gas. Time: 15 minutes.',
      'Use the minted stablecoins in a low-risk place on {chain}, such as supplying them to a lending market, rather than selling them outright. Cost: about $2 of gas. Time: 10 minutes.',
      'Top up collateral or repay debt once a week so the ratio stays above 200% even if the collateral price falls. Cost: about $2 of gas a week. Time: 10 minutes a week.',
      'Hold the vault open for at least {hold} days so the position is counted across more than one snapshot. Cost: the ${capital} stays locked. Time: {hold} days.',
      'Repay the minted debt, unlock the collateral, and check {name} own page for any distribution before you close the position. Cost: about $4 of gas to unwind. Time: 15 minutes.',
    ],
  },
  derivatives: {
    effort: 'High',
    risk_flags: ['Liquidation risk', 'Funding rate risk', 'Smart contract risk'],
    cadence: 'One small hedged trade a week; never leave a leveraged position open unattended.',
    signals_monitored: ['Funding rates', 'Open interest and volume', 'Margin balance and liquidation price'],
    dont_do: `${DONT_COMMON} Never use leverage above 2x for a farm position.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet and read its margin rules, fees and liquidation price display before depositing anything. Cost: under $2 of gas to arrive. Time: 15 minutes.',
      'Deposit ${capital} of USDC as margin on {name} and open one small hedged position at 2x leverage or less. Cost: ${capital} of margin plus about $4 of gas. Time: 15 minutes.',
      'Close the position the same week and open a fresh small one the next week, so the wallet shows repeated trading without a long leveraged exposure. Cost: about $3 of gas per round trip. Time: 10 minutes a week.',
      'Keep the margin balance above the maintenance level at all times and set a stop so a fast move cannot liquidate the farm wallet. Cost: the ${capital} stays as margin. Time: {hold} days of activity.',
      'Track funding rates each week and skip the week when the rate is strongly against your side, rather than paying to hold a position. Cost: nothing to wait. Time: 5 minutes a week.',
      'Close every open position, withdraw the margin, and check {name} own page for any distribution before ending the run. Cost: about $3 of gas to withdraw. Time: 10 minutes.',
    ],
  },
  yield: {
    effort: 'Medium',
    risk_flags: ['Smart contract risk', 'Impermanent loss', 'Strategy risk'],
    cadence: 'One deposit or harvest a week; compound the yield back into the same vault.',
    signals_monitored: ['Vault APY and TVL trend', 'Strategy changes or migrations', 'Harvest value vs gas cost'],
    dont_do: `${DONT_COMMON} Do not move into a new strategy the week it launches.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet and read the vault strategy, its underlying protocols and its fee on its own page. Cost: under $2 of gas to arrive. Time: 10 minutes.',
      'Deposit ${capital} into the largest {name} vault on {chain} and keep the vault shares in the farm wallet. Cost: ${capital} of capital plus about $3 of gas. Time: 10 minutes.',
      'Harvest the yield once a week and deposit it back into the same vault so the balance compounds instead of sitting idle. Cost: about $2 of gas per harvest. Time: 5 minutes a week.',
      'Hold the vault shares for at least {hold} days and do not hop between vaults, since a single long position reads cleaner than many short ones. Cost: the ${capital} stays in the vault. Time: {hold} days.',
      'Check the vault APY weekly and move only if the strategy itself changes, not because a newer vault shows a higher headline rate. Cost: about $3 of gas to move. Time: 5 minutes a week.',
      'Withdraw the vault shares, check {name} own page for any distribution, and log the wallet, dates and every transaction. Cost: about $3 of gas to exit. Time: 10 minutes.',
    ],
  },
  rwa: {
    effort: 'Low',
    risk_flags: ['Custodian risk', 'Geo/KYC risk', 'Smart contract risk'],
    cadence: 'One mint or top-up a month; holding is the activity, not trading.',
    signals_monitored: ['Yield rate and payout schedule', 'Custodian attestations', 'Redemption terms and delays'],
    dont_do: `${DONT_COMMON} Never buy a tokenised asset from an unofficial seller.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet and read the asset terms, the custodian, the yield source and any access rules on its own page. Cost: under $2 of gas to arrive. Time: 15 minutes.',
      'Mint ${capital} of the yield-bearing asset through {name} on {chain} and hold it in the farm wallet. Cost: ${capital} of capital plus about $4 of gas. Time: 15 minutes.',
      'Leave the position untouched for at least {hold} days so the holding period, not trading, is what the record shows. Cost: the ${capital} stays in the asset. Time: {hold} days.',
      'Check the yield payout and the custodian attestation once a month and note both in the farm log. Cost: nothing to check. Time: 5 minutes a month.',
      'Top up the position once with a small amount mid-way if the terms allow it, to show continued use of the same wallet. Cost: the top-up amount plus about $3 of gas. Time: 10 minutes.',
      'Redeem through {name} own page only, check for any distribution there, and log the wallet, dates and redemption receipt. Cost: about $4 of gas to redeem. Time: 15 minutes.',
    ],
  },
  curators: {
    effort: 'Low',
    risk_flags: ['Smart contract risk', 'Curator risk', 'Vault strategy risk'],
    cadence: 'One deposit a week into the same vault; review the curator allocation monthly.',
    signals_monitored: ['Vault TVL and curator allocations', 'Underlying market rates', 'Vault share price trend'],
    dont_do: `${DONT_COMMON} Do not split the farm across many small vaults at once.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet and read which curator runs each vault and what markets it allocates to, on its own page. Cost: under $2 of gas to arrive. Time: 15 minutes.',
      'Deposit ${capital} into one {name} vault on {chain} run by a curator with a long public record, and keep the vault shares. Cost: ${capital} of capital plus about $3 of gas. Time: 10 minutes.',
      'Add a small top-up to the same vault once a week so the wallet shows steady use of one position. Cost: the top-up amount plus about $2 of gas a week. Time: 5 minutes a week.',
      'Hold the vault shares for at least {hold} days and review the curator allocation once a month rather than reacting to daily rate moves. Cost: the ${capital} stays in the vault. Time: {hold} days.',
      'Compare the vault share price against the underlying markets weekly and note any sharp divergence in the farm log. Cost: nothing to check. Time: 5 minutes a week.',
      'Withdraw the vault shares, check {name} own page for any distribution, and log the wallet, dates and every transaction. Cost: about $3 of gas to exit. Time: 10 minutes.',
    ],
  },
  basis: {
    effort: 'High',
    risk_flags: ['Funding rate risk', 'Smart contract risk', 'Exchange counterparty risk'],
    cadence: 'Review funding weekly; enter only when the basis is positive and exit when it flips.',
    signals_monitored: ['Funding rates on the hedged venue', 'Basis spread', 'Counterparty and custody terms'],
    dont_do: `${DONT_COMMON} Never hold an unhedged directional leg.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet and read how its basis position is built and hedged, on its own page, before depositing. Cost: under $2 of gas to arrive. Time: 20 minutes.',
      'Deposit ${capital} into {name} on {chain} only while the funding basis is positive, and keep the position fully hedged. Cost: ${capital} of capital plus about $4 of gas. Time: 15 minutes.',
      'Check the funding rate and the basis spread every week and exit promptly if the spread turns negative for two weeks running. Cost: about $3 of gas to exit. Time: 5 minutes a week.',
      'Hold the position for at least {hold} days of positive-basis weeks, skipping weeks when the trade pays nothing. Cost: the ${capital} stays in the position. Time: {hold} days.',
      'Keep the hedge and the spot leg on the same wallet and log both sides, so the position is auditable as one trade. Cost: nothing to log. Time: 5 minutes a week.',
      'Withdraw through {name} own page, check for any distribution there, and close the farm log with the dates and both legs. Cost: about $3 of gas to withdraw. Time: 10 minutes.',
    ],
  },
  restaking: {
    effort: 'Low',
    risk_flags: ['Slashing risk', 'Smart contract risk', 'Liquidity risk'],
    cadence: 'One stake or top-up a month; restaking rewards patience, not frequent moves.',
    signals_monitored: ['Restaking yield and operator set', 'Slashing events', 'Withdrawal queue length'],
    dont_do: `${DONT_COMMON} Never restake through an operator with no public record.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet and read which operators it delegates to and what can be slashed, on its own page. Cost: under $2 of gas to arrive. Time: 15 minutes.',
      'Stake ${capital} of the chain staking asset through {name} on {chain} and keep the receipt token in the farm wallet. Cost: ${capital} of capital plus about $3 of gas. Time: 10 minutes.',
      'Leave the stake untouched for at least {hold} days so the position ages in one place. Cost: the ${capital} stays staked. Time: {hold} days.',
      'Check the operator set and any slashing notice once a month and note it in the farm log. Cost: nothing to check. Time: 5 minutes a month.',
      'Top up the stake once mid-way with a small amount if the queue is short, to show continued use of the same wallet. Cost: the top-up amount plus about $2 of gas. Time: 10 minutes.',
      'Start the withdrawal through {name} own page, wait out the queue, and check for any distribution before closing the log. Cost: about $3 of gas to unstake. Time: 15 minutes plus the queue.',
    ],
  },
  stablecoin: {
    effort: 'Low',
    risk_flags: ['Peg risk', 'Smart contract risk', 'Custodian risk'],
    cadence: 'One mint, hold or redeem action a week; keep the balance in the farm wallet.',
    signals_monitored: ['Peg vs $1', 'Reserve attestations', 'Mint and redeem fees'],
    dont_do: `${DONT_COMMON} Never buy the stable asset far above its peg.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet and read the mint and redeem terms, the peg mechanism and the reserves, on its own page. Cost: under $2 of gas to arrive. Time: 15 minutes.',
      'Mint or deposit ${capital} of the stable asset through {name} on {chain} and hold the balance in the farm wallet. Cost: ${capital} of capital plus about $3 of gas. Time: 10 minutes.',
      'Use the stable balance for one small on-chain payment or supply action a week on {chain} so the wallet shows use, not just a parked balance. Cost: about $1 of gas a week. Time: 5 minutes a week.',
      'Hold the position for at least {hold} days and watch the peg weekly; redeem early only if the peg breaks by more than a cent. Cost: the ${capital} stays in the asset. Time: {hold} days.',
      'Check the reserve attestation once a month and note the date and result in the farm log. Cost: nothing to check. Time: 5 minutes a month.',
      'Redeem through {name} own page, check for any distribution there, and log the wallet, dates and redemption receipt. Cost: about $3 of gas to redeem. Time: 10 minutes.',
    ],
  },
  bridge: {
    effort: 'Medium',
    risk_flags: ['Bridge risk', 'Smart contract risk', 'Finality risk'],
    cadence: 'One bridge transfer a week, alternating direction, with the funds used on arrival.',
    signals_monitored: ['Bridge TVL and transfer volume', 'Finality time on the route', 'New supported chains'],
    dont_do: `${DONT_COMMON} Never bridge the whole farm balance in one transaction.`,
    steps: [
      'Open {name} with a fresh wallet and read the supported routes, fees and finality time on its own page before bridging anything. Cost: under $2 of gas to arrive. Time: 10 minutes.',
      'Bridge ${capital} of USDC to {chain} through {name} and use the bridged funds in an app on arrival, rather than bridging straight back. Cost: ${capital} plus the bridge fee and about $3 of gas. Time: 15 minutes.',
      'Bridge a smaller amount back the following week so the wallet shows two-way use of the route. Cost: the bridge fee plus about $3 of gas. Time: 10 minutes a week.',
      'Repeat one transfer a week for at least {hold} days, varying the amount slightly each time. Cost: the bridge fee each week. Time: {hold} days.',
      'Check the finality time of each transfer and note any delay longer than an hour in the farm log. Cost: nothing to check. Time: 5 minutes a week.',
      'Finish with the funds on {chain}, check {name} own page for any distribution, and log every route, date and transaction. Cost: the last bridge fee. Time: 10 minutes.',
    ],
  },
  infra: {
    effort: 'Low',
    risk_flags: ['Smart contract risk', 'Bridge risk', 'Network risk'],
    cadence: 'One interaction a week with the protocol app on its own chain.',
    signals_monitored: ['Network activity and upgrades', 'New apps building on it', 'Fee levels on the chain'],
    dont_do: `${DONT_COMMON} Do not interact with unaudited contracts deployed on the chain.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet and read what the protocol does and which app to use first, on its own page. Cost: under $2 of gas to arrive. Time: 10 minutes.',
      'Deposit ${capital} of USDC into {name} on {chain} and keep the position open as the base farm activity. Cost: ${capital} of capital plus about $3 of gas. Time: 10 minutes.',
      'Use the protocol app once a week, such as a swap, a vote or a claim, so the wallet shows repeated interaction. Cost: about $1 of gas a week. Time: 5 minutes a week.',
      'Hold the position for at least {hold} days so the activity spans more than one snapshot. Cost: the ${capital} stays in the position. Time: {hold} days.',
      'Follow the protocol upgrade notes monthly and note any migration the app itself announces. Cost: nothing to check. Time: 5 minutes a month.',
      'Withdraw through {name} own page, check for any distribution there, and log the wallet, dates and every transaction. Cost: about $3 of gas to exit. Time: 10 minutes.',
    ],
  },
  other: {
    effort: 'Medium',
    risk_flags: ['Smart contract risk', 'Sybil filter risk'],
    cadence: 'One genuine use of the app a week, on the same wallet, for the full hold.',
    signals_monitored: ['Protocol TVL trend', 'New features or markets', 'Community and docs updates'],
    dont_do: `${DONT_COMMON} Do not automate the interactions with a script.`,
    steps: [
      'Open {name} on {chain} with a fresh wallet and read what the protocol does and which action its own docs suggest first. Cost: under $2 of gas to arrive. Time: 10 minutes.',
      'Deposit ${capital} of USDC into {name} on {chain} and keep the position open as the base farm activity. Cost: ${capital} of capital plus about $3 of gas. Time: 15 minutes.',
      'Use the app once a week in the way it is meant to be used, such as a swap, a deposit or a vote, and vary the action. Cost: about $2 of gas a week. Time: 10 minutes a week.',
      'Hold the position for at least {hold} days so the activity spans more than one snapshot. Cost: the ${capital} stays in the position. Time: {hold} days.',
      'Check the protocol own page weekly for new features and try each one once with a small amount. Cost: about $2 of gas per try. Time: 10 minutes a week.',
      'Withdraw through {name} own page, check for any distribution there, and log the wallet, dates and every transaction. Cost: about $3 of gas to exit. Time: 10 minutes.',
    ],
  },
};

/** A protocol's farm plan: the playbook of its category, filled with its own data. */
export function farmPlan(p: SnapshotProtocol, ageDays: number | null): FarmOutcome {
  const chain = cheapestChain(p.chains);
  const capital = capitalFor(p.tvl_usd);
  const hold = holdDaysFor(ageDays);
  const playbook = PLAYBOOKS[playbookKey(p.category)] ?? PLAYBOOKS.other!;
  return {
    steps: playbook.steps.map((step) => fill(step, p.name, chain, capital, hold)),
    effort: playbook.effort,
    risk_flags: playbook.risk_flags,
    capital_usd: capital,
    hold_days: hold,
    cadence: playbook.cadence,
    signals_monitored: playbook.signals_monitored,
    dont_do: playbook.dont_do,
  };
}

// ---------------------------------------------------------------- economics
//
// Farm verdicts, v1.2 (deposit rule revised v1.7). The farm plan's $50 / $100 / $150 is the MINIMUM test
// position that establishes activity. The verdict is judged on a disclosed
// PROPORTIONAL position (v1.7): 0.02% of the protocol's TVL, capped at $10,000
// and floored at $10 — a pro-rata share of the pool being farmed, so a small
// protocol is farmed with a small ticket and a large protocol never asks for
// more than $10,000. It replaces the v1.2 tiered $15,000 / $10,000 / $5,000
// standard position: measured on this snapshot the verdict moves from
// FARM 14 / MARGINAL 145 / SKIP 41 to FARM 9 / MARGINAL 141 / SKIP 50
// (top 10 unchanged at 1 / 8 / 1) — the verdict stays discriminative, it does
// not explode or collapse, and 38 of 200 rows change verdict, each for the
// stated pro-rata reason. The sensitivity grid carries the other-deposit
// outcomes too, so the reader can see exactly where the verdict flips.
//
// Formula (all parameters disclosed, none fitted):
//   expected_allocation_usd = DROP_SHARE x implied_value_usd x deposit_usd / tvl_usd
// The snapshot has no farmer count and no distribution rule, so the farmer's
// share of the early-user pool is modelled as their deposit share of TVL — an
// ASSUMPTION, stated as one wherever the number appears. If a launch rewards
// wallets flat, or by activity rather than deposit share, the allocation is
// wrong in either direction; the grid shows how far the answer moves.
//   cost_usd  = TX_COUNT x gas per transaction on the protocol's cheapest chain
//   net_usd   = expected_allocation_usd - cost_usd
//   net_per_hour_usd = net_usd / hours_total
//   carry_usd = deposit_usd x 4% (T-bill) x 12/52 — the deposit's opportunity
//   cost over the horizon, v1.3. net_after_carry_usd = net_usd - carry_usd.
// The deposit itself is capital, not a cost: the principal is assumed returned.
// Impermanent loss, slippage, price moves and any opportunity cost of the
// deposit beyond the carry above are EXCLUDED and stated as excluded.
// Verdict: FARM when net per hour is at least the hurdle wage AND net clears
// the carry, MARGINAL when net is positive but either test fails; SKIP when net is not
// positive. The implied value fed in here is the EXPECTED value (value-if-launches x token odds), so the
// allocation — and the verdict — already discount for the chance of no token.
//
// Two derived figures, v1.7, both solved from the same formula, not assumed:
//   pays_from_ticket_usd = the smallest deposit (USD) that clears BOTH the
//   $25/h hurdle and the carry test. It is null when no deposit can clear
//   both: that happens exactly when the allocation per $1 of deposit is at or
//   below the carry rate, so the carry test can never pass however large the
//   ticket. The ticket is a solved break-even, not a recommendation.
//   breakeven_odds = the token odds at which the row's value-if-launches
//   would just reach the FARM bar (the larger of the hurdle-implied and the
//   carry-implied value, divided by value-if-launches). Above 1 it means the
//   row cannot FARM at any odds, even if the token were certain.

/** Every economic parameter the verdict uses, in one place. */
export const ECONOMICS = {
  /** Assumed share of the implied value that goes to early users. */
  drop_share: 0.075,
  /** Verdict horizon: the allocation is expected within this many weeks. */
  horizon_weeks: 12,
  /** Hurdle wage: net per hour at or above this is worth farming. */
  hurdle_wage_usd_per_hour: 25,
  /** Annual opportunity cost of the deposit (T-bill rate), charged over the horizon. */
  carry_annual_rate: 0.04,
  /** Transactions counted over the horizon: 6 plan steps + 1 weekly action. */
  tx_count: 18,
  /** Hands-on hours over the horizon, by plan effort (setup + weekly actions + exit). */
  hours_by_effort: { Low: 2.5, Medium: 3.5, High: 5.0 } as Record<string, number>,
  /** Proportional position (v1.7): this share of the protocol's TVL, within the cap and floor. */
  deposit_rate: 0.0002,
  /** Largest verdict position, whatever the TVL. */
  deposit_cap_usd: 10_000,
  /** Smallest verdict position, whatever the TVL. */
  deposit_floor_usd: 10,
  /** Sensitivity grid axes: deposits (USD) x drop shares. */
  sensitivity_deposits: [5_000, 10_000, 15_000],
  sensitivity_drop_shares: [0.025, 0.075, 0.15],
  /** Disclosed gas estimate per transaction, by chain (USD). */
  gas_usd_per_tx: {
    arbitrum: 0.25,
    optimism: 0.25,
    base: 0.15,
    blast: 0.2,
    bsc: 0.1,
    polygon: 0.05,
    avalanche: 0.3,
    solana: 0.05,
    ethereum: 3.0,
    other: 1.0,
  } as Record<string, number>,
} as const;

/** The verdict position for a protocol: 0.02% of its TVL, capped at $10,000 and floored at $10. */
export function proportionalDepositFor(tvlUsd: number): number {
  return Math.min(ECONOMICS.deposit_cap_usd, Math.max(ECONOMICS.deposit_floor_usd, ECONOMICS.deposit_rate * tvlUsd));
}

/** Disclosed gas estimate per transaction on a chain (USD). */
export function gasUsdPerTx(chain: string): number {
  const key = chain.trim().toLowerCase();
  const alias: Record<string, string> = {
    'binance smart chain': 'bsc',
    'bnb chain': 'bsc',
    'bnb smart chain': 'bsc',
    matic: 'polygon',
  };
  const table = ECONOMICS.gas_usd_per_tx;
  return table[alias[key] ?? key] ?? table.other!;
}

/** Hands-on hours over the verdict horizon, by plan effort. */
export function hoursForEffort(effort: 'Low' | 'Medium' | 'High'): number {
  return ECONOMICS.hours_by_effort[effort] ?? 3.5;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** The farm economics of one board row. */
export interface FarmEconomics {
  verdict: 'FARM' | 'MARGINAL' | 'SKIP';
  net_usd: number;
  net_per_hour_usd: number;
  deposit_usd: number;
  hours_total: number;
  cost_usd: number;
  expected_allocation_usd: number;
  /** Opportunity cost of the deposit over the horizon: deposit x 4% x 12/52. */
  carry_usd: number;
  /** Net after that opportunity cost: net_usd - carry_usd. */
  net_after_carry_usd: number;
  /** Net USD at [deposit rows] x [drop-share columns]; axes in ECONOMICS. */
  sensitivity_net_usd: number[][];
  /** Smallest deposit clearing both the $25/h hurdle and the carry test; null when no deposit can. */
  pays_from_ticket_usd: number | null;
  /** Token odds at which value-if-launches would just reach the FARM bar; null when value-if-launches is unknown. */
  breakeven_odds: number | null;
}

/**
 * Score one row's farm economics at a given deposit. `impliedValueUsd` is the
 * row's model-implied value (expected value: value-if-launches x token odds),
 * `chain` its cheapest chain, `effort` its plan effort, `tvlUsd` its TVL.
 * `impliedIfLaunchesUsd`, when given, is the value-if-launches the expected
 * value was built from; it is needed only for breakeven_odds, which divides
 * by it. Pure and deterministic: the same inputs always give the same verdict.
 * Verdict: FARM only when net per hour clears the hurdle wage AND net clears
 * the carry (the deposit could have earned the T-bill rate instead);
 * MARGINAL when net is positive but either test fails; SKIP when net is not
 * positive. The carry test is what makes FARM selective: at the $10,000 cap
 * the carry alone is $92.31, so a row must clear that as well as $25/hour.
 */
export function farmEconomicsAtDeposit(
  impliedValueUsd: number,
  tvlUsd: number,
  chain: string,
  effort: 'Low' | 'Medium' | 'High',
  deposit: number,
  impliedIfLaunchesUsd?: number,
): FarmEconomics {
  const cost = round2(ECONOMICS.tx_count * gasUsdPerTx(chain));
  const hours = hoursForEffort(effort);
  const allocation = (ECONOMICS.drop_share * impliedValueUsd * deposit) / Math.max(1, tvlUsd);
  const net = round2(allocation - cost);
  const netPerHour = round2(net / hours);
  const carry = round2((deposit * ECONOMICS.carry_annual_rate * ECONOMICS.horizon_weeks) / 52);
  const verdict: FarmEconomics['verdict'] =
    netPerHour >= ECONOMICS.hurdle_wage_usd_per_hour && net > carry
      ? 'FARM'
      : net > 0
        ? 'MARGINAL'
        : 'SKIP';
  const sensitivityNetUsd = ECONOMICS.sensitivity_deposits.map((d) =>
    ECONOMICS.sensitivity_drop_shares.map((share) =>
      round2((share * impliedValueUsd * d) / Math.max(1, tvlUsd) - cost),
    ),
  );
  // Pays-from ticket: the smallest deposit clearing BOTH tests, solved from
  // net = a * deposit - cost with a = allocation per $1 of deposit.
  const carryRate = (ECONOMICS.carry_annual_rate * ECONOMICS.horizon_weeks) / 52;
  const allocPerDollar = (ECONOMICS.drop_share * impliedValueUsd) / Math.max(1, tvlUsd);
  let paysFrom: number | null = null;
  if (allocPerDollar > 0) {
    const depHour = (ECONOMICS.hurdle_wage_usd_per_hour * hours + cost) / allocPerDollar;
    const depCarry = allocPerDollar > carryRate ? cost / (allocPerDollar - carryRate) : Infinity;
    const solved = Math.max(depHour, depCarry);
    paysFrom = Number.isFinite(solved) ? round2(solved) : null;
  }
  // Breakeven odds at this row's deposit: the implied value that just reaches
  // the FARM bar, over value-if-launches. Above 1 the row cannot FARM at any odds.
  let breakeven: number | null = null;
  if (impliedIfLaunchesUsd !== undefined && impliedIfLaunchesUsd > 0 && deposit > 0) {
    const implHour = ((ECONOMICS.hurdle_wage_usd_per_hour * hours + cost) * Math.max(1, tvlUsd)) / (ECONOMICS.drop_share * deposit);
    const implCarry = ((cost + deposit * carryRate) * Math.max(1, tvlUsd)) / (ECONOMICS.drop_share * deposit);
    breakeven = Math.round((Math.max(implHour, implCarry) / impliedIfLaunchesUsd) * 1e4) / 1e4;
  }
  return {
    verdict,
    net_usd: net,
    net_per_hour_usd: netPerHour,
    deposit_usd: deposit,
    hours_total: hours,
    cost_usd: cost,
    expected_allocation_usd: round2(allocation),
    carry_usd: carry,
    net_after_carry_usd: round2(net - carry),
    sensitivity_net_usd: sensitivityNetUsd,
    pays_from_ticket_usd: paysFrom,
    breakeven_odds: breakeven,
  };
}

/**
 * Score one row's farm economics at the proportional position for its TVL.
 */
export function farmEconomics(
  impliedValueUsd: number,
  tvlUsd: number,
  chain: string,
  effort: 'Low' | 'Medium' | 'High',
  impliedIfLaunchesUsd?: number,
): FarmEconomics {
  return farmEconomicsAtDeposit(impliedValueUsd, tvlUsd, chain, effort, proportionalDepositFor(tvlUsd), impliedIfLaunchesUsd);
}
