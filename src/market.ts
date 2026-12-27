// Market data: predicted.gg serves no quotes, so the bot brings its own.
// Primary source is OKX public swap data (hourly candles, funding, ticker)
// for the same seven underlyings. If a fetch fails, the caller holds the
// current book and retries next cycle — stale signals never trade.

import type { CoinInput } from "./strategy.ts";

const OKX = "https://www.okx.com";

async function okxGet(path: string): Promise<any[]> {
  const res = await fetch(`${OKX}${path}`, {
    headers: { "User-Agent": "steady-carry-perps/1.0" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`OKX ${path} -> HTTP ${res.status}`);
  const body: any = await res.json();
  if (body.code !== "0" || !Array.isArray(body.data)) {
    throw new Error(`OKX ${path} -> code ${body.code} ${body.msg ?? ""}`);
  }
  return body.data;
}

/** Hourly closes, oldest first. Pages backwards until `hours` are held. */
export async function hourlyCloses(coin: string, hours = 200): Promise<number[]> {
  const inst = `${coin}-USDT-SWAP`;
  const byTime = new Map<number, number>();
  let after: string | null = null;
  while (byTime.size < hours) {
    const q = new URLSearchParams({ instId: inst, bar: "1H", limit: "100" });
    if (after) q.set("after", after);
    const rows = await okxGet(`/api/v5/market/history-candles?${q}`);
    if (rows.length === 0) break;
    for (const row of rows) byTime.set(Number(row[0]), Number(row[4]));
    after = String(rows[rows.length - 1][0]);
  }
  const sorted = [...byTime.entries()].sort((a, b) => a[0] - b[0]);
  const closes = sorted.slice(-hours).map(([, close]) => close);
  if (closes.length < 169) {
    throw new Error(`${coin}: only ${closes.length} hourly closes available`);
  }
  // A gap or a bad print would poison every signal; refuse to trade on it.
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i][0] - sorted[i - 1][0] > 2 * 3600_000) {
      throw new Error(`${coin}: hourly candle gap detected`);
    }
  }
  if (closes.some((c) => !(c > 0))) throw new Error(`${coin}: non-positive close`);
  return closes;
}

export async function funding8h(coin: string): Promise<number> {
  const rows = await okxGet(
    `/api/v5/public/funding-rate?instId=${coin}-USDT-SWAP`,
  );
  const rate = Number(rows[0]?.fundingRate);
  if (!Number.isFinite(rate)) throw new Error(`${coin}: bad funding rate`);
  return rate;
}

export async function lastPrice(coin: string): Promise<number> {
  const rows = await okxGet(`/api/v5/market/ticker?instId=${coin}-USDT-SWAP`);
  const last = Number(rows[0]?.last);
  if (!(last > 0)) throw new Error(`${coin}: bad ticker`);
  return last;
}

export interface MarketSnapshot {
  inputs: CoinInput[];
  prices: Map<string, number>;
  fetchedAt: string;
}

export async function fetchMarket(coins: string[]): Promise<MarketSnapshot> {
  const inputs: CoinInput[] = [];
  const prices = new Map<string, number>();
  for (const coin of coins) {
    const [closes, funding, price] = await Promise.all([
      hourlyCloses(coin),
      funding8h(coin),
      lastPrice(coin),
    ]);
    inputs.push({ coin, closes, funding8h: funding });
    prices.set(coin, price);
  }
  return { inputs, prices, fetchedAt: new Date().toISOString() };
}
