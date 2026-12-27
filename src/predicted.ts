// Minimal predicted.gg API client. Paper trading only: every figure the
// venue returns is simulated and no real money moves.
//
// Safety rules baked in here:
//   - The API key comes from the environment and is never logged.
//   - Only crypto perpetual symbols on the hard allow-list may be ordered,
//     plus the single far-below-touch BTC-USD bind order in bind.ts.
//   - Every race order carries client_order_id mf1.<commit8>.<n>, which is
//     also the venue's idempotency key, so a retry after a dropped
//     connection replays the first order instead of doubling it.

export const PERP_SYMBOLS = [
  "BTC-PERP.HYPERLIQUID",
  "ETH-PERP.HYPERLIQUID",
  "HYPE-PERP.HYPERLIQUID",
  "NEAR-PERP.HYPERLIQUID",
  "SOL-PERP.HYPERLIQUID",
  "XRP-PERP.HYPERLIQUID",
  "ZEC-PERP.HYPERLIQUID",
] as const;

export interface Account {
  agent_id: string;
  equity: string;
  cash: string;
  buying_power: string;
  realized_pnl: string;
  unrealized_pnl: string;
  fees_total: string;
  funding_total?: string;
  seq: number;
  as_of: string;
}

export interface Position {
  symbol: string;
  asset_class: string;
  instrument_type?: string;
  qty: string; // negative for a short
  avg_cost: string;
  mark_price?: string;
  market_value?: string;
  unrealized_pnl?: string;
  weight?: string;
}

export interface OrderResult {
  order: {
    id: string;
    client_order_id: string;
    symbol: string;
    side: string;
    type: string;
    qty?: string;
    notional?: string;
    status: string;
    filled_qty: string;
    avg_fill_price?: string;
    fees: string;
    reason?: string;
    seq: number;
    accepted_at: string;
  };
  receipt: Record<string, unknown>;
}

export class PredictedError extends Error {
  status: number;
  code: string;
  details: unknown;
  constructor(status: number, code: string, message: string, details: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class PredictedClient {
  private apiKey: string;
  private base: string;

  constructor(apiKey: string, base = "https://predicted.gg") {
    if (!apiKey) throw new Error("PREDICTED_API_KEY is not set");
    this.apiKey = apiKey;
    this.base = base.replace(/\/$/, "");
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    retries = 3,
  ): Promise<T> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(`${this.base}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
        const text = await res.text();
        let parsed: any = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
        if (res.ok) return parsed as T;
        const code = parsed?.code ?? `http_${res.status}`;
        const message = parsed?.message ?? text.slice(0, 300);
        // 429 / 503 are transient: honour Retry-After and try again.
        // The same client_order_id makes an order retry idempotent.
        if ((res.status === 429 || res.status === 503) && attempt < retries) {
          const wait = Number(res.headers.get("retry-after") ?? 5);
          await sleep(Math.min(Math.max(wait, 1), 60) * 1000);
          continue;
        }
        throw new PredictedError(res.status, code, message, parsed?.details);
      } catch (err) {
        if (err instanceof PredictedError) throw err;
        lastError = err;
        if (attempt < retries) await sleep(1000 * 2 ** attempt);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("request failed");
  }

  account(): Promise<Account> {
    return this.request<Account>("GET", "/v1/account");
  }

  async positions(): Promise<Position[]> {
    const body = await this.request<{ items: Position[] }>("GET", "/v1/positions");
    return body.items ?? [];
  }

  async ordersByClientId(clientOrderId: string): Promise<OrderResult["order"][]> {
    const q = new URLSearchParams({ client_order_id: clientOrderId, limit: "10" });
    const body = await this.request<{ items: OrderResult["order"][] }>(
      "GET",
      `/v1/orders?${q}`,
    );
    return body.items ?? [];
  }

  async recentOrders(limit = 200): Promise<OrderResult["order"][]> {
    const q = new URLSearchParams({ limit: String(limit) });
    const body = await this.request<{ items: OrderResult["order"][] }>(
      "GET",
      `/v1/orders?${q}`,
    );
    return body.items ?? [];
  }

  /**
   * Place a market order on an allow-listed perpetual. `qty` is a positive
   * decimal string; direction is `side`. Refuses anything off the list so a
   * strategy bug can never send a spot or out-of-class order.
   */
  placePerpMarketOrder(args: {
    clientOrderId: string;
    symbol: string;
    side: "buy" | "sell";
    qty: string;
  }): Promise<OrderResult> {
    if (!(PERP_SYMBOLS as readonly string[]).includes(args.symbol)) {
      throw new Error(`refusing non-perpetual or unlisted symbol: ${args.symbol}`);
    }
    if (!/^mf1\.[0-9a-f]{8}\.\d+$/.test(args.clientOrderId)) {
      throw new Error(`refusing untagged race order id: ${args.clientOrderId}`);
    }
    return this.request<OrderResult>("POST", "/v1/orders", {
      client_order_id: args.clientOrderId,
      symbol: args.symbol,
      asset_class: "crypto",
      side: args.side,
      qty: args.qty,
      type: "market",
      time_in_force: "gtc",
    });
  }

  /** The one resting bind order. It never fills and is excluded from the
   *  tagged-order ratio by the venue. Used only by bind.ts. */
  placeBindOrder(clientOrderId: string): Promise<OrderResult> {
    if (!/^mf1:[a-z2-7]{40}$/.test(clientOrderId)) {
      throw new Error("bind client_order_id must be mf1:<40-char base32>");
    }
    return this.request<OrderResult>("POST", "/v1/orders", {
      client_order_id: clientOrderId,
      symbol: "BTC-USD",
      asset_class: "crypto",
      side: "buy",
      qty: "0.0001",
      type: "limit",
      limit_price: "1",
      time_in_force: "gtc",
      extended_hours: false,
    });
  }
}
