// Steady Carry Perps — pure strategy math.
//
// Objective: the race is scored by annualized MPPM at gamma = 10 over eight
// UTC calendar-day splits, and only a score above the cash par floor (0)
// can take a paid place. Gamma 10 punishes a bad day far more than it
// rewards a symmetric good day, so the book is built to be small, roughly
// dollar-neutral, diversified across every liquid perpetual the venue
// lists, and to lock in a day once it is comfortably positive or cut it
// once it is meaningfully negative.
//
// Signals (all cross-sectional, all volatility-scaled):
//   1. 24h relative reversal — fade yesterday's relative winners/losers.
//   2. Pairs fade — fade a coin's log ratio to BTC versus its 7-day mean.
//   3. Mean reversion to the 7-day moving average.
//   4. 72h relative momentum — a smaller trend tilt so the book does not
//      fight a persistent move all week.
//   5. Funding carry — prefer to be short where longs pay funding and long
//      where shorts pay, all else equal.
// Weights are demeaned (dollar-neutral), scaled to a fixed gross exposure,
// capped per name, and only partially adjusted each day to keep turnover
// (and therefore fees) low.

export interface CoinInput {
  coin: string;
  /** Hourly closes, oldest first, at least 169 points. */
  closes: number[];
  /** Current funding rate per 8 hours as a fraction (0.0001 = 1bp). */
  funding8h: number;
}

export interface StrategyConfig {
  grossExposure: number; // target sum of |weight|, as a share of equity
  perNameCap: number; // max |weight| for one coin
  partialAdjustment: number; // fraction of the gap to target traded per day
  dayStop: number; // flatten and halt for the UTC day at this day return
  dayLock: number; // flatten and halt for the UTC day at this day return
  weekScaleDownAt: number; // cumulative return that halves gross exposure
}

export const DEFAULT_CONFIG: StrategyConfig = {
  grossExposure: 0.3,
  perNameCap: 0.13,
  partialAdjustment: 0.5,
  dayStop: -0.0035,
  dayLock: 0.0045,
  weekScaleDownAt: -0.008,
};

export const COINS = ["BTC", "ETH", "HYPE", "NEAR", "SOL", "XRP", "ZEC"];

export function symbolFor(coin: string): string {
  return `${coin}-PERP.HYPERLIQUID`;
}

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function stdev(xs: number[]): number {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}

function zscores(xs: number[]): number[] {
  const sd = stdev(xs);
  if (sd === 0) return xs.map(() => 0);
  const m = mean(xs);
  return xs.map((x) => (x - m) / sd);
}

function periodReturn(closes: number[], hours: number): number {
  const n = closes.length;
  return closes[n - 1] / closes[n - 1 - hours] - 1;
}

/** Daily volatility estimate from the last 72 hourly log returns. */
export function dailyVol(closes: number[]): number {
  const n = closes.length;
  const rets: number[] = [];
  for (let i = n - 72; i < n; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  return Math.max(stdev(rets) * Math.sqrt(24), 0.01);
}

export interface SignalBreakdown {
  coin: string;
  reversal24: number;
  pairsFade: number;
  meanReversion: number;
  momentum72: number;
  carry: number;
  score: number;
  dailyVol: number;
  targetWeight: number;
}

/**
 * Target weights (share of equity, signed) for each coin.
 * `grossScale` lets the risk layer shrink the whole book (for example
 * after a poor cumulative week) without changing the signal mix.
 */
export function targetWeights(
  inputs: CoinInput[],
  config: StrategyConfig = DEFAULT_CONFIG,
  grossScale = 1,
): SignalBreakdown[] {
  const btc = inputs.find((i) => i.coin === "BTC");
  if (!btc) throw new Error("BTC input is required as the pairs anchor");
  for (const input of inputs) {
    if (input.closes.length < 169) {
      throw new Error(`${input.coin}: need at least 169 hourly closes`);
    }
  }

  const reversal = zscores(
    inputs.map(
      (i) =>
        -(periodReturn(i.closes, 24) - periodReturn(btc.closes, 24)) /
        dailyVol(i.closes),
    ),
  );
  const pairs = zscores(
    inputs.map((i) => {
      const n = i.closes.length;
      const ratio: number[] = [];
      for (let k = n - 168; k < n; k++) {
        ratio.push(Math.log(i.closes[k] / btc.closes[k]));
      }
      const sd = stdev(ratio) || 1;
      return -(ratio[ratio.length - 1] - mean(ratio)) / sd;
    }),
  );
  const momentum = zscores(
    inputs.map(
      (i) =>
        (periodReturn(i.closes, 72) - periodReturn(btc.closes, 72)) /
        dailyVol(i.closes),
    ),
  );
  // Funding is quoted per 8h; annualize only for a comparable z-score.
  const carry = zscores(inputs.map((i) => -i.funding8h * 3 * 365));

  const rows = inputs.map((input, k) => {
    const closes = input.closes;
    const ma168 = mean(closes.slice(-168));
    const meanReversion = -Math.tanh((closes[closes.length - 1] / ma168 - 1) / 0.04);
    const score =
      0.45 * reversal[k] +
      0.25 * pairs[k] +
      0.4 * meanReversion +
      0.2 * momentum[k] +
      0.3 * carry[k];
    return {
      coin: input.coin,
      reversal24: reversal[k],
      pairsFade: pairs[k],
      meanReversion,
      momentum72: momentum[k],
      carry: carry[k],
      score,
      dailyVol: dailyVol(closes),
      targetWeight: 0,
    };
  });

  // Volatility-scale, demean for dollar neutrality, then scale to gross.
  const raw = rows.map((r) => Math.tanh(r.score / 1.5) / Math.max(r.dailyVol, 0.015));
  const rawMean = mean(raw);
  const demeaned = raw.map((x) => x - rawMean);
  const gross = demeaned.reduce((a, x) => a + Math.abs(x), 0) || 1;
  rows.forEach((row, k) => {
    const w = (demeaned[k] / gross) * config.grossExposure * grossScale;
    row.targetWeight = Math.max(-config.perNameCap, Math.min(config.perNameCap, w));
  });
  return rows;
}

/**
 * Orders to send now: move `partialAdjustment` of the way from the current
 * weights to the targets, skipping dust. Returns signed weight deltas.
 */
export function rebalanceDeltas(
  current: Map<string, number>,
  targets: SignalBreakdown[],
  config: StrategyConfig = DEFAULT_CONFIG,
  minDelta = 0.004,
): Map<string, number> {
  const deltas = new Map<string, number>();
  for (const t of targets) {
    const now = current.get(t.coin) ?? 0;
    const delta = config.partialAdjustment * (t.targetWeight - now);
    if (Math.abs(delta) >= minDelta) deltas.set(t.coin, delta);
  }
  return deltas;
}

/** Annualized MPPM at the given gamma over daily split returns. */
export function mppm(dailyReturns: number[], gamma = 10, rfDaily = 0): number {
  if (dailyReturns.length === 0) return 0;
  const terms = dailyReturns.map((r) => ((1 + r) / (1 + rfDaily)) ** (1 - gamma));
  return (365 / (1 - gamma)) * Math.log(mean(terms));
}
