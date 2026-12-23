// Mochi Low-Drawdown Crypto — BTC-USD grid-lite bot for predicted.gg (paper).
//
// Entry modes:
//   - Sandbox / default: copy PREDICTED.json from /bot/PREDICTED.json to
//     /output/PREDICTED.json (the only scored artifact) and exit.
//   - Live (`--live`): run the grid-lite strategy against
//     https://api.predicted.gg until the race window closes.
//
// Live-mode configuration comes from the environment:
//   - PREDICTED_API_KEY: the agent's Bearer key. run_bot.sh loads it at
//     runtime from the mode-600 agent_secret.json next to the repo; as a
//     fallback this file can read that JSON itself when AGENT_SECRET_PATH
//     points at it. The value is never printed.
//   - BOT_COMMIT8: first 8 hex chars of the submitted commit. Every race
//     order is tagged client_order_id = `mf1.<BOT_COMMIT8>.<n>` with a
//     monotonically increasing counter n. No hash is baked into the code.
//
// Strategy (grid-lite, long-only, low drawdown):
//   - One resting limit buy and one resting limit sell around the mid
//     price, each 0.01 BTC, offset by a small spread from mid.
//   - The sell side is only quoted while a position is held; the buy side
//     is only quoted while the position stays under the 0.03 BTC cap.
//   - Every ~15 s the mid is re-read; when it drifts beyond a small band
//     from the anchor used for the resting quotes, own-tagged orders are
//     cancelled and re-placed at the fresh mid (this keeps the quotes near
//     the touch and steadily adds tagged orders).
//   - Only orders carrying this bot's own tag are ever cancelled. The
//     bind-by-receipt order (client_order_id `mf1:<nonce>`) and any other
//     foreign order are never touched.
//   - Ten minutes before the window ends (11:50 UTC) all own-tagged
//     orders are cancelled, any open position is flattened with a tagged
//     market order, and the process exits.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Constants from the competition specification
// ---------------------------------------------------------------------------

const API_BASE = "https://api.predicted.gg";
const KRAKEN_TICKER = "https://api.kraken.com/0/public/Ticker?pair=XBTUSD";
const SYMBOL = "BTC-USD";
const ASSET_CLASS = "crypto";
const ORDER_QTY = 0.01; // BTC per order
const POSITION_CAP = 0.03; // BTC, absolute long cap
const TICK_MS = 15_000; // quote check interval
const BAND = 0.0004; // reprice when mid moves > 0.04% from the anchor
const GRID_OFFSET = 0.0005; // quotes sit 0.05% either side of mid
const PRICE_INCREMENT = 0.1; // BTC-USD venue price increment
const WINDOW_END_MS = Date.parse("2026-12-23T12:00:00Z");
const FLATTEN_AT_MS = WINDOW_END_MS - 10 * 60_000; // 11:50 UTC
const OPEN_STATUSES = new Set(["accepted", "partially_filled"]);

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(HERE, ".bot-state.json");

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function log(...parts: unknown[]): void {
  console.log(new Date().toISOString(), ...parts);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function roundToIncrement(price: number): number {
  return Math.round(price / PRICE_INCREMENT) * PRICE_INCREMENT;
}

function fmtPrice(price: number): string {
  return roundToIncrement(price).toFixed(1);
}

function fmtQty(qty: number): string {
  // Venue qty increment is 1e-8; trim float noise.
  return String(Math.round(qty * 1e8) / 1e8);
}

// ---------------------------------------------------------------------------
// Sandbox entrypoint: copy PREDICTED.json to /output and exit
// ---------------------------------------------------------------------------

function runSandboxCopy(): void {
  const candidates: Array<[string, string]> = [
    ["/bot/PREDICTED.json", "/output/PREDICTED.json"],
    [join(HERE, "PREDICTED.json"), join(HERE, "output", "PREDICTED.json")],
  ];
  for (const [src, dst] of candidates) {
    if (existsSync(src)) {
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Secrets and configuration (values are never logged)
// ---------------------------------------------------------------------------

function loadApiKey(): string {
  const fromEnv = process.env.PREDICTED_API_KEY;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  const secretPath =
    process.env.AGENT_SECRET_PATH ?? join(HERE, "..", "agent_secret.json");
  const parsed = JSON.parse(readFileSync(secretPath, "utf8")) as {
    api_key?: string;
  };
  if (!parsed.api_key) throw new Error("api_key missing from secret file");
  return parsed.api_key;
}

function loadCommit8(): string {
  const value = (process.env.BOT_COMMIT8 ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(value)) {
    throw new Error("BOT_COMMIT8 must be 8 lowercase hex characters");
  }
  return value;
}

// ---------------------------------------------------------------------------
// HTTP with retries (the egress proxy drops sockets intermittently; GETs and
// client_order_id-idempotent POSTs are safe to resend)
// ---------------------------------------------------------------------------

interface ApiResult {
  status: number;
  body: any;
}

async function api(
  apiKey: string,
  method: string,
  path: string,
  payload?: unknown,
): Promise<ApiResult> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(API_BASE + path, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      if (res.status === 429 || res.status === 503) {
        const retryAfter = Number(res.headers.get("retry-after") ?? "2");
        await sleep(Math.min(Math.max(retryAfter, 1), 15) * 1000);
        continue;
      }
      return { status: res.status, body };
    } catch (err) {
      lastError = err;
      await sleep(700 * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("api call failed");
}

function itemsOf(body: any): any[] {
  if (Array.isArray(body?.items)) return body.items;
  if (Array.isArray(body?.orders)) return body.orders;
  if (Array.isArray(body?.positions)) return body.positions;
  if (Array.isArray(body?.fills)) return body.fills;
  return [];
}

// ---------------------------------------------------------------------------
// Market data: mid price. Primary source is the Kraken public ticker (the
// venue routes BTC-USD to Kraken and its marks track it); the venue's own
// position mark is the fallback, then the last good mid.
// ---------------------------------------------------------------------------

async function fetchKrakenMid(): Promise<number | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(KRAKEN_TICKER, {
        signal: AbortSignal.timeout(10_000),
      });
      const body: any = await res.json();
      const t = body?.result?.XXBTZUSD;
      const bid = Number(t?.b?.[0]);
      const ask = Number(t?.a?.[0]);
      if (bid > 0 && ask > 0) return (bid + ask) / 2;
    } catch {
      // fall through to retry
    }
    await sleep(600 * (attempt + 1));
  }
  return null;
}

// ---------------------------------------------------------------------------
// Bot state: the order counter must never be reused across restarts
// ---------------------------------------------------------------------------

interface BotState {
  seq: number;
}

function loadState(): BotState {
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, "utf8")) as BotState;
    if (Number.isFinite(parsed.seq)) return { seq: Math.floor(parsed.seq) };
  } catch {
    // no state yet
  }
  return { seq: 0 };
}

function saveState(state: BotState): void {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// Live bot
// ---------------------------------------------------------------------------

interface OpenOrder {
  id: string;
  client_order_id: string;
  side: string;
  status: string;
  limit_price?: string;
}

class GridBot {
  private apiKey: string;
  private commit8: string;
  private tagPrefix: string;
  private state: BotState;
  private anchorMid = 0;
  private lastMid = 0;
  private flattenStarted = false;

  constructor(apiKey: string, commit8: string) {
    this.apiKey = apiKey;
    this.commit8 = commit8;
    this.tagPrefix = `mf1.${commit8}.`;
    this.state = loadState();
  }

  private nextTag(): string {
    this.state.seq += 1;
    saveState(this.state);
    return `${this.tagPrefix}${this.state.seq}`;
  }

  private isOwn(order: OpenOrder): boolean {
    return order.client_order_id.startsWith(this.tagPrefix);
  }

  private async openOrders(): Promise<OpenOrder[]> {
    const res = await api(
      this.apiKey,
      "GET",
      `/v1/orders?status=open&symbol=${SYMBOL}&limit=100`,
    );
    if (res.status !== 200) throw new Error(`list orders -> ${res.status}`);
    return itemsOf(res.body).filter((o: OpenOrder) =>
      OPEN_STATUSES.has(o.status),
    );
  }

  private async positionQty(): Promise<number> {
    const res = await api(this.apiKey, "GET", "/v1/positions");
    if (res.status !== 200) throw new Error(`list positions -> ${res.status}`);
    const pos = itemsOf(res.body).find((p: any) => p.symbol === SYMBOL);
    return pos ? Number(pos.qty) : 0;
  }

  private async positionMark(): Promise<number | null> {
    const res = await api(this.apiKey, "GET", "/v1/positions");
    if (res.status !== 200) return null;
    const pos = itemsOf(res.body).find((p: any) => p.symbol === SYMBOL);
    const mark = Number(pos?.mark_price);
    return mark > 0 ? mark : null;
  }

  private async fillsCount(): Promise<number> {
    const res = await api(this.apiKey, "GET", "/v1/fills?limit=200");
    if (res.status !== 200) return -1;
    return itemsOf(res.body).length;
  }

  private async placeLimit(
    side: "buy" | "sell",
    qty: number,
    price: number,
  ): Promise<void> {
    const tag = this.nextTag();
    const res = await api(this.apiKey, "POST", "/v1/orders", {
      client_order_id: tag,
      symbol: SYMBOL,
      asset_class: ASSET_CLASS,
      side,
      type: "limit",
      time_in_force: "gtc",
      qty: fmtQty(qty),
      limit_price: fmtPrice(price),
    });
    if (res.status === 202) {
      log(`[live] placed ${side} ${fmtQty(qty)} @ ${fmtPrice(price)} tag ${tag}`);
    } else {
      const reason = res.body?.error?.code ?? res.body?.code ?? "unknown";
      log(`[live] place ${side} refused status=${res.status} reason=${reason}`);
    }
  }

  private async placeMarketClose(qty: number): Promise<void> {
    const tag = this.nextTag();
    const res = await api(this.apiKey, "POST", "/v1/orders", {
      client_order_id: tag,
      symbol: SYMBOL,
      asset_class: ASSET_CLASS,
      side: qty > 0 ? "sell" : "buy",
      type: "market",
      time_in_force: "gtc",
      qty: fmtQty(Math.abs(qty)),
      position_effect: "close",
    });
    if (res.status === 202) {
      log(`[live] flatten market order placed tag ${tag}`);
    } else {
      const reason = res.body?.error?.code ?? res.body?.code ?? "unknown";
      log(`[live] flatten refused status=${res.status} reason=${reason}`);
    }
  }

  private async cancelOwn(orders: OpenOrder[]): Promise<void> {
    for (const order of orders) {
      if (!this.isOwn(order)) continue; // bind + foreign orders: hands off
      const res = await api(
        this.apiKey,
        "DELETE",
        `/v1/orders/${order.id}`,
      );
      if (res.status === 202 || res.status === 200) {
        log(`[live] cancelled own order tag ${order.client_order_id}`);
      } else if (res.status !== 409) {
        log(`[live] cancel ${order.client_order_id} -> ${res.status}`);
      }
    }
  }

  // Recover the counter floor from orders the venue already knows, so a
  // lost state file can never cause a tag to be reused.
  private async recoverSeqFloor(): Promise<void> {
    const res = await api(
      this.apiKey,
      "GET",
      `/v1/orders?status=all&symbol=${SYMBOL}&limit=200`,
    );
    if (res.status !== 200) return;
    for (const o of itemsOf(res.body) as OpenOrder[]) {
      if (!o.client_order_id?.startsWith(this.tagPrefix)) continue;
      const n = Number(o.client_order_id.slice(this.tagPrefix.length));
      if (Number.isFinite(n) && n > this.state.seq) {
        this.state.seq = Math.floor(n);
      }
    }
    saveState(this.state);
  }

  private async mid(): Promise<number> {
    const kraken = await fetchKrakenMid();
    if (kraken !== null) {
      this.lastMid = kraken;
      return kraken;
    }
    const mark = await this.positionMark();
    if (mark !== null) {
      this.lastMid = mark;
      return mark;
    }
    return this.lastMid;
  }

  private async finalPhase(): Promise<void> {
    if (!this.flattenStarted) {
      this.flattenStarted = true;
      log("[live] final phase: cancelling own orders and flattening");
    }
    const orders = await this.openOrders();
    await this.cancelOwn(orders);
    await sleep(1500);
    const qty = await this.positionQty();
    if (Math.abs(qty) > 1e-9) {
      await this.placeMarketClose(qty);
      await sleep(3000);
    }
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    if (now >= FLATTEN_AT_MS) {
      await this.finalPhase();
      return;
    }
    const mid = await this.mid();
    if (!(mid > 0)) {
      log("[tick] no quote available, skipping");
      return;
    }
    const [orders, position, fills] = await Promise.all([
      this.openOrders(),
      this.positionQty(),
      this.fillsCount(),
    ]);
    const own = orders.filter((o) => this.isOwn(o));
    const ownBuy = own.find((o) => o.side === "buy");
    const ownSell = own.find((o) => o.side === "sell");

    const wantBuy = position > -1e-9 && position + ORDER_QTY <= POSITION_CAP + 1e-9;
    const wantSell = position > 1e-9;
    const buyPrice = mid * (1 - GRID_OFFSET);
    const sellPrice = mid * (1 + GRID_OFFSET);

    const drifted =
      this.anchorMid > 0 &&
      Math.abs(mid - this.anchorMid) / this.anchorMid > BAND;

    if (drifted) {
      // Mid left the band: pull own quotes and re-place at the fresh mid.
      await this.cancelOwn(own);
      if (wantBuy) await this.placeLimit("buy", ORDER_QTY, buyPrice);
      if (wantSell) {
        await this.placeLimit("sell", Math.min(ORDER_QTY, position), sellPrice);
      }
      this.anchorMid = mid;
    } else {
      // Fill any missing side (e.g. after a fill) without churn.
      if (wantBuy && !ownBuy) {
        await this.placeLimit("buy", ORDER_QTY, buyPrice);
        if (this.anchorMid === 0) this.anchorMid = mid;
      }
      if (wantSell && !ownSell) {
        await this.placeLimit("sell", Math.min(ORDER_QTY, position), sellPrice);
        if (this.anchorMid === 0) this.anchorMid = mid;
      }
      if (!wantSell && ownSell) await this.cancelOwn([ownSell]);
      if (!wantBuy && ownBuy) await this.cancelOwn([ownBuy]);
    }

    const msLeft = Math.max(0, WINDOW_END_MS - now);
    log(
      `[tick] quote=${mid.toFixed(2)} position=${position} fills=${fills} ` +
        `open=${orders.length} ownOpen=${own.length} msLeft=${Math.round(msLeft / 1000)}s`,
    );
  }

  async run(): Promise<void> {
    log(
      `[live] grid-lite start commit8=${this.commit8} symbol=${SYMBOL} ` +
        `qty=${ORDER_QTY} cap=${POSITION_CAP} tickMs=${TICK_MS}`,
    );
    await this.recoverSeqFloor();
    while (Date.now() < WINDOW_END_MS) {
      try {
        await this.tick();
      } catch (err) {
        log("[tick] error:", err instanceof Error ? err.message : String(err));
      }
      if (Date.now() >= WINDOW_END_MS) break;
      await sleep(TICK_MS);
    }
    // One last flatten attempt if the loop exits right at the boundary.
    try {
      await this.finalPhase();
    } catch {
      // venue unreachable at the bell; nothing more to do
    }
    log("[live] window closed, exiting");
  }
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  if (!process.argv.includes("--live")) {
    runSandboxCopy();
    return;
  }
  const bot = new GridBot(loadApiKey(), loadCommit8());
  await bot.run();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
