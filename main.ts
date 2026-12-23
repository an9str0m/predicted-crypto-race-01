// predicted-crypto-race-01 — strategy bot for the make.fun predicted race.
//
// Venue: predicted.gg (paper trading only; no real money moves).
// Race conditions this bot is built to satisfy:
//   - every order carries client_order_id "mf1.<commit8>.<n>" (tag rate 100%)
//   - at least 10 fills inside the race window, crypto fills only
//   - agent created after the window opened (Genesis Lock), 0 pre-window fills
//   - paid condition is MPPM(gamma=10) > 0, so capital preservation comes
//     first and fill count second.
//
// Strategy ("grid-lite"): keep one small resting limit buy a few ticks below
// the live quote and, once holding a slice, one resting limit sell the same
// distance above it. Fills therefore happen on dips and rallies, buying below
// and selling above the quote observed at placement time. Position size is
// capped at a small fraction of equity so drawdown stays tiny. If fills lag
// behind the pace needed for 10 by the deadline, the offset tightens; in the
// last minutes the bot cancels resting orders and flattens.
//
// Entry point contract (make.fun): running this file copies PREDICTED.json
// to /output/PREDICTED.json, then (when credentials are present) trades.
// Market data is self-supplied: Coinbase Exchange public ticker for BTC-USD,
// with Binance BTCUSDT as fallback. QUOTE_URL, when set, overrides both and
// must answer JSON {"symbol":"BTC-USD","price":"<decimal string>"}.
//
// Safety: live orders require BOTH env PREDICTED_API_KEY and flag --live.
// Anything else is a dry run that only logs what it would do.

import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VENUE = "https://predicted.gg";
const SYMBOL = "BTC-USD";
const ASSET_CLASS = "crypto";
const COMMIT8 = process.env.BOT_COMMIT8 || "00000000";
const LIVE = process.argv.includes("--live");
const API_KEY = process.env.PREDICTED_API_KEY || "";
const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(HERE, ".bot-state.json");
const WINDOW_END_MS = Date.parse("2026-12-23T12:00:00Z"); // 21:00 JST

const SLICE_QTY = "0.01"; // BTC per slice (~1% of the $100k paper equity)
const MAX_POSITION = 0.03; // BTC hard cap on open inventory
const BASE_OFFSET = 0.0018; // resting distance from quote (0.18%)
const TIGHT_OFFSET = 0.0006; // used when fills are behind pace
const REPRICE_DRIFT = 0.0035; // re-place a resting order past this drift
const TICK_MS = 20_000;

interface BotState {
  seq: number;
  fillsSeen: number;
  buyOrderId: string | null;
  sellOrderId: string | null;
  startedAt: string;
}

function loadState(): BotState {
  if (existsSync(STATE_PATH)) {
    try {
      return JSON.parse(readFileSync(STATE_PATH, "utf8")) as BotState;
    } catch {
      // fall through to a fresh state
    }
  }
  return { seq: 0, fillsSeen: 0, buyOrderId: null, sellOrderId: null, startedAt: new Date().toISOString() };
}

const state = loadState();

function saveState(): void {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function nextTag(): string {
  state.seq += 1;
  saveState();
  return `mf1.${COMMIT8}.${state.seq}`;
}

interface VenueOrder {
  id?: string;
  status?: string;
  side?: string;
  filled_qty?: string;
  qty?: string;
  limit_price?: string;
  client_order_id?: string;
}

async function venue(path: string, opts: { method?: string; body?: unknown } = {}): Promise<any> {
  if (!API_KEY) throw new Error("PREDICTED_API_KEY is not set");
  // The egress proxy intermittently drops sockets (UND_ERR_SOCKET); retry
  // network-level failures. Retrying is safe for orders because the venue
  // treats client_order_id as an idempotency key and the body is unchanged.
  let res: Response | null = null;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 4 && !res; attempt++) {
    try {
      res = await fetch(VENUE + path, {
        method: opts.method || "GET",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
  if (!res) throw lastErr instanceof Error ? lastErr : new Error("venue fetch failed after retries");
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`${opts.method || "GET"} ${path} -> HTTP ${res.status}: ${text.slice(0, 240)}`);
  }
  return data;
}

// ---- market data (self-supplied; the venue streams no quotes) ----

async function fetchQuoteOnce(): Promise<number> {
  const override = process.env.QUOTE_URL || "";
  if (override) {
    const r = await fetch(override);
    const q = (await r.json()) as { price?: string | number };
    const p = Number(q.price);
    if (Number.isFinite(p) && p > 0) return p;
    throw new Error("QUOTE_URL returned no usable price");
  }
  try {
    const r = await fetch(`https://api.exchange.coinbase.com/products/${SYMBOL}/ticker`);
    const q = (await r.json()) as { price?: string };
    const p = Number(q.price);
    if (Number.isFinite(p) && p > 0) return p;
    throw new Error("coinbase ticker unusable");
  } catch {
    const r = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT");
    const q = (await r.json()) as { price?: string };
    const p = Number(q.price);
    if (Number.isFinite(p) && p > 0) return p;
    throw new Error("all quote sources failed");
  }
}

async function fetchQuote(): Promise<number> {
  // The egress proxy drops requests intermittently; retry a few times
  // inside the tick so one bad moment does not skip a whole cycle.
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await fetchQuoteOnce();
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("quote fetch failed after retries");
}

// ---- venue state helpers ----

async function fetchPositionQty(): Promise<number> {
  const data = await venue("/v1/positions");
  const rows: Array<{ symbol?: string; qty?: string }> = Array.isArray(data) ? data : data.items || data.positions || [];
  for (const row of rows) {
    if (row.symbol === SYMBOL) return Number(row.qty || "0");
  }
  return 0;
}

async function fetchOrders(): Promise<VenueOrder[]> {
  const data = await venue("/v1/orders");
  return (Array.isArray(data) ? data : data.items || data.orders || []) as VenueOrder[];
}

function isOpen(o: VenueOrder): boolean {
  const s = (o.status || "").toLowerCase();
  return s === "accepted" || s === "partially_filled" || s === "open" || s === "pending" || s === "working" || s === "new";
}

function filledQty(o: VenueOrder): number {
  return Number(o.filled_qty || "0");
}

async function placeLimit(side: "buy" | "sell", qty: string, price: number): Promise<VenueOrder> {
  // BTC-USD trades in 0.1 price steps (venue instrument spec); round to it.
  const px = Math.round(price * 10) / 10;
  const body = {
    client_order_id: nextTag(),
    symbol: SYMBOL,
    asset_class: ASSET_CLASS,
    side,
    qty,
    type: "limit",
    limit_price: px.toFixed(1),
    time_in_force: "gtc",
  };
  if (!LIVE) {
    console.log("[dry-run] would place", JSON.stringify(body));
    return { id: `dry-${body.client_order_id}`, ...body } as VenueOrder;
  }
  const data = await venue("/v1/orders", { method: "POST", body });
  const order = (data.order || data) as VenueOrder;
  console.log("[live] placed", side, qty, "@", body.limit_price, "id", order.id, "tag", body.client_order_id);
  return order;
}

async function placeMarket(side: "buy" | "sell", qty: string): Promise<VenueOrder> {
  const body = {
    client_order_id: nextTag(),
    symbol: SYMBOL,
    asset_class: ASSET_CLASS,
    side,
    qty,
    type: "market",
    time_in_force: "gtc",
  };
  if (!LIVE) {
    console.log("[dry-run] would place", JSON.stringify(body));
    return { id: `dry-${body.client_order_id}`, ...body } as VenueOrder;
  }
  const data = await venue("/v1/orders", { method: "POST", body });
  const order = (data.order || data) as VenueOrder;
  console.log("[live] placed market", side, qty, "id", order.id, "tag", body.client_order_id);
  return order;
}

async function cancelOrder(id: string): Promise<void> {
  if (!LIVE) {
    console.log("[dry-run] would cancel", id);
    return;
  }
  try {
    await venue(`/v1/orders/${id}`, { method: "DELETE" });
    console.log("[live] cancelled", id);
  } catch (e) {
    console.log("cancel failed for", id, ":", (e as Error).message);
  }
}

// ---- strategy ----

function fillsPaceOk(fills: number, nowMs: number): boolean {
  // Linear pace toward 10 fills by the window end, with a safety margin:
  // we want the 10th fill banked well before the final hour.
  const totalMs = WINDOW_END_MS - Date.parse(state.startedAt);
  const elapsed = Math.max(0, nowMs - Date.parse(state.startedAt));
  if (totalMs <= 0) return fills >= 10;
  const expected = 10 * Math.min(1, elapsed / (totalMs * 0.7));
  return fills >= expected;
}

async function tick(): Promise<void> {
  const now = Date.now();
  const msLeft = WINDOW_END_MS - now;
  const quote = await fetchQuote();

  if (!API_KEY) {
    console.log(`[tick] quote=${quote.toFixed(2)} no api key; observation only`);
    return;
  }

  const orders = await fetchOrders();
  const myFills = orders.filter((o) => filledQty(o) > 0).length;
  if (myFills !== state.fillsSeen) {
    state.fillsSeen = myFills;
    saveState();
  }
  const open = orders.filter(isOpen);
  // Only manage this bot's own race-tagged orders. Other orders on the
  // account — notably the far-below-touch bind order, whose
  // client_order_id is the mf1:<base32> bind nonce — are not the bot's
  // to reprice or cancel, so they are invisible to the strategy below.
  const myOpen = open.filter((o) => (o.client_order_id || "").startsWith(`mf1.${COMMIT8}.`));
  const position = await fetchPositionQty();
  console.log(
    `[tick] quote=${quote.toFixed(2)} position=${position} fills=${myFills} open=${open.length} msLeft=${Math.round(msLeft / 1000)}s`,
  );

  // Final phase: stop opening risk, cancel resting orders, flatten, and exit.
  if (msLeft < 10 * 60_000) {
    for (const o of myOpen) if (o.id) await cancelOrder(o.id);
    if (position > 0) await placeMarket("sell", String(position));
    console.log("[final] flattened; exiting before window lock");
    process.exit(0);
  }

  const offset = fillsPaceOk(myFills, now) ? BASE_OFFSET : TIGHT_OFFSET;
  const restingBuy = myOpen.find((o) => o.side === "buy");
  const restingSell = myOpen.find((o) => o.side === "sell");

  // Resting buy: keep one working below the quote while inventory allows.
  if (position < MAX_POSITION) {
    const target = quote * (1 - offset);
    if (!restingBuy) {
      const o = await placeLimit("buy", SLICE_QTY, target);
      state.buyOrderId = o.id || null;
      saveState();
    } else if (restingBuy.limit_price && Math.abs(Number(restingBuy.limit_price) - target) / target > REPRICE_DRIFT) {
      if (restingBuy.id) await cancelOrder(restingBuy.id);
      const o = await placeLimit("buy", SLICE_QTY, target);
      state.buyOrderId = o.id || null;
      saveState();
    }
  } else if (restingBuy && restingBuy.id) {
    await cancelOrder(restingBuy.id);
    state.buyOrderId = null;
    saveState();
  }

  // Resting sell: offer one slice above the quote whenever we hold one.
  if (position >= Number(SLICE_QTY)) {
    const target = quote * (1 + offset);
    if (!restingSell) {
      const o = await placeLimit("sell", SLICE_QTY, target);
      state.sellOrderId = o.id || null;
      saveState();
    } else if (restingSell.limit_price && Math.abs(Number(restingSell.limit_price) - target) / target > REPRICE_DRIFT) {
      if (restingSell.id) await cancelOrder(restingSell.id);
      const o = await placeLimit("sell", SLICE_QTY, target);
      state.sellOrderId = o.id || null;
      saveState();
    }
  }
}

async function main(): Promise<void> {
  // make.fun entry-point contract: expose PREDICTED.json in /output.
  const predictedPath = join(HERE, "PREDICTED.json");
  if (existsSync(predictedPath)) {
    try {
      copyFileSync(predictedPath, "/output/PREDICTED.json");
      console.log("copied PREDICTED.json to /output/PREDICTED.json");
    } catch (e) {
      console.log("could not copy PREDICTED.json:", (e as Error).message);
    }
  } else {
    console.log("PREDICTED.json not present yet (bind step pending)");
  }

  console.log(`mode=${LIVE ? "LIVE" : "DRY-RUN"} commit8=${COMMIT8} key=${API_KEY ? "set" : "unset"}`);
  if (API_KEY) {
    const account = await venue("/v1/account");
    console.log("account ok:", JSON.stringify(account).slice(0, 200));
  }

  // Trade loop: run until the window ends (tick() exits in the final phase).
  for (;;) {
    try {
      await tick();
    } catch (e) {
      console.log("tick error:", (e as Error).message);
    }
    if (Date.now() > WINDOW_END_MS) break;
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
  console.log("window over; bot exiting");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});


