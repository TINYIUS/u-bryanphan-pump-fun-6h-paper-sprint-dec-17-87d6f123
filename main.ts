// Pump.fun 6H Paper Sprint (Dec 17) bot — agent-fun/replay/v2.
// Deterministic: decisions use only event timestamps/slots from the stream.
import { createInterface } from "node:readline";

const LAMPORTS = 1e9;
const WINDOW_SEC = 6 * 3600;

type Trade = { t: number; user: string; buy: boolean; sol: number; creator: boolean };
type Coin = {
  mint: string;
  createdAt: number;
  creator: string;
  reserve: number; // real SOL reserve, latest seen
  price: number; // SOL per token (scaled), latest
  firstPrice: number;
  priceHist: { t: number; p: number }[];
  trades: Trade[];
  complete: boolean;
};
type Position = {
  mint: string;
  tokens: bigint;
  cost: number; // SOL spent incl. fees estimate
  entryT: number;
  peak: number; // best mark value / cost ratio seen
  soldHalf: boolean;
  pendingSell: boolean;
};

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const entriesPerMint = new Map<string, number>();
const lastExitAt = new Map<string, number>();
const roundTripped = new Set<string>();
let cash = 10;
let startT = 0;
let nowT = 0;
let peakEquity = 10;
let maxPositions = 5;
let orderBpsCap = 100;
let maxOrders = 16;
let orderSeq = 0;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { mint, createdAt: nowT, creator: "", reserve: 0, price: 0, firstPrice: 0, priceHist: [], trades: [], complete: false };
    coins.set(mint, c);
  }
  return c;
}

function equity(): number {
  let v = cash;
  for (const p of positions.values()) {
    const c = coins.get(p.mint);
    if (c && c.price > 0) v += (Number(p.tokens) / 1e6) * c.price;
  }
  return v;
}

function priceAt(c: Coin, t: number): number {
  let p = 0;
  for (const h of c.priceHist) {
    if (h.t <= t) p = h.p;
    else break;
  }
  return p;
}

function flowStats(c: Coin, windowSec: number) {
  const from = nowT - windowSec;
  const buyers = new Map<string, number>();
  let buySol = 0, sellSol = 0, creatorSell = 0;
  for (const tr of c.trades) {
    if (tr.t < from) continue;
    if (tr.buy) { buySol += tr.sol; buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol); }
    else { sellSol += tr.sol; if (tr.creator) creatorSell += tr.sol; }
  }
  let top = 0;
  for (const v of buyers.values()) top = Math.max(top, v);
  return { distinct: buyers.size, buySol, sellSol, creatorSell, topShare: buySol > 0 ? top / buySol : 1 };
}

type Candidate = { c: Coin; score: number };

function candidates(loose: boolean): Candidate[] {
  const out: Candidate[] = [];
  for (const c of coins.values()) {
    if (c.complete || positions.has(c.mint)) continue;
    if ((entriesPerMint.get(c.mint) ?? 0) >= 2) continue;
    if (nowT - (lastExitAt.get(c.mint) ?? -1e9) < 600) continue;
    const age = nowT - c.createdAt;
    if (age < 15 || age > 25 * 60) continue;
    if (c.reserve < 3 || c.reserve > 65) continue;
    if (c.price <= 0 || c.firstPrice <= 0) continue;
    if (c.price / c.firstPrice > 3.2) continue;
    const f = flowStats(c, 60);
    const minBuyers = loose ? 4 : 6;
    const minFlow = loose ? 0.7 : 1.2;
    if (f.distinct < minBuyers || f.buySol < minFlow) continue;
    if (f.buySol / Math.max(f.sellSol, 0.01) < (loose ? 1.4 : 1.8)) continue;
    if (f.topShare > 0.45) continue;
    if (f.creatorSell > 0.25 * f.buySol) continue;
    const p45 = priceAt(c, nowT - 45);
    const p15 = priceAt(c, nowT - 15);
    if (p45 > 0 && c.price <= p45) continue;
    if (p15 > 0 && c.price < p15 * 0.97) continue;
    const momentum = p45 > 0 ? c.price / p45 - 1 : 0;
    const score = f.distinct * 2 + f.buySol * 3 + (f.buySol / Math.max(f.sellSol, 0.01)) * 2 + momentum * 20;
    out.push({ c, score });
  }
  out.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
  return out;
}

function sellOrder(p: Position, fraction: number, orders: any[]) {
  const c = coins.get(p.mint);
  if (!c || p.tokens <= 0n) return;
  // chunk under the reserve cap: proceeds target <= 0.85% of real reserve
  const markValue = c.price > 0 ? (Number(p.tokens) / 1e6) * c.price : 0;
  let frac = fraction;
  if (markValue > 0 && c.reserve > 0) {
    const capFrac = (0.0085 * c.reserve) / markValue;
    frac = Math.min(frac, Math.max(capFrac, 0.02));
  }
  let amount = BigInt(Math.floor(Number(p.tokens) * frac));
  if (amount <= 0n) amount = p.tokens;
  if (amount > p.tokens) amount = p.tokens;
  orders.push({ client_id: `s${++orderSeq}`, mint: p.mint, side: "sell", token_amount: amount.toString(), max_slippage_bps: 1500 });
  p.pendingSell = true;
}

function decide(): any[] {
  const orders: any[] = [];
  const elapsed = startT > 0 ? nowT - startT : 0;
  const remaining = WINDOW_SEC - elapsed;
  const eq = equity();
  peakEquity = Math.max(peakEquity, eq);
  const drawdown = peakEquity > 0 ? 1 - eq / peakEquity : 0;

  // exits first
  for (const p of [...positions.values()]) {
    const c = coins.get(p.mint);
    if (!c || c.price <= 0 || p.cost <= 0) continue;
    const value = (Number(p.tokens) / 1e6) * c.price;
    const ratio = value / p.cost;
    p.peak = Math.max(p.peak, ratio);
    const held = nowT - p.entryT;
    let sellFrac = 0;
    if (remaining <= 240) sellFrac = 1;
    else if (ratio <= 0.84) sellFrac = 1; // -16% hard stop
    else if (ratio >= 2.6) sellFrac = 1; // +160%
    else if (p.peak >= 1.35 && ratio <= p.peak * 0.74) sellFrac = 1; // trailing giveback 26%
    else if (!p.soldHalf && ratio >= 1.55) { sellFrac = 0.5; p.soldHalf = true; }
    else if (held >= 25 * 60) sellFrac = 1;
    else if (held >= 12 * 60 && ratio < 1.05) sellFrac = 1;
    if (sellFrac > 0 && !p.pendingSell && orders.length < maxOrders) sellOrder(p, sellFrac, orders);
  }

  // entries
  if (remaining > 20 * 60 && drawdown < 0.42) {
    const loose = remaining < 90 * 60 && roundTripped.size < 20;
    let buys = 0;
    for (const { c, score } of candidates(loose)) {
      if (buys >= 2 || orders.length >= maxOrders) break;
      if (positions.size + buys >= maxPositions) break;
      let ticket = score >= 40 ? 0.25 : score >= 28 ? 0.18 : 0.12;
      if (drawdown >= 0.25) ticket /= 2;
      ticket = Math.min(ticket, 0.0085 * c.reserve, cash * 0.5);
      if (ticket < 0.02) continue;
      orders.push({ client_id: `b${++orderSeq}`, mint: c.mint, side: "buy", quote_lamports: String(Math.floor(ticket * LAMPORTS)), max_slippage_bps: 1500 });
      entriesPerMint.set(c.mint, (entriesPerMint.get(c.mint) ?? 0) + 1);
      buys++;
    }
  }
  return orders;
}

function onEvent(ev: any) {
  const t = typeof ev.timestamp === "number" ? ev.timestamp : nowT;
  if (startT === 0) startT = t;
  nowT = Math.max(nowT, t);
  const mint = ev.mint;
  if (!mint) return;
  const c = coin(mint);
  if (ev.type === "create") {
    c.createdAt = t;
    c.creator = ev.creator ?? "";
  } else if (ev.type === "complete") {
    c.complete = true;
  } else if (ev.type === "trade") {
    const sol = Number(ev.sol_amount ?? 0) / LAMPORTS;
    const reserve = Number(ev.real_sol_reserves ?? 0) / LAMPORTS;
    if (reserve > 0) c.reserve = reserve;
    const tokenRes = Number(ev.real_token_reserves ?? 0);
    if (reserve > 0 && tokenRes > 0) {
      c.price = reserve / (tokenRes / 1e6);
      if (c.firstPrice === 0) c.firstPrice = c.price;
      c.priceHist.push({ t, p: c.price });
      if (c.priceHist.length > 400) c.priceHist.splice(0, c.priceHist.length - 400);
    }
    c.trades.push({ t, user: ev.user ?? "", buy: !!ev.is_buy, sol, creator: ev.user === c.creator });
    if (c.trades.length > 600) c.trades.splice(0, c.trades.length - 600);
  }
}

function onFill(f: any) {
  const mint = f.mint;
  if (!mint) return;
  const sol = Number(f.sol_amount ?? f.quote_lamports ?? 0) / LAMPORTS;
  const tokens = BigInt(f.token_amount ?? "0");
  if (f.side === "buy") {
    cash -= sol;
    const prev = positions.get(mint);
    if (prev) { prev.tokens += tokens; prev.cost += sol; }
    else positions.set(mint, { mint, tokens, cost: sol, entryT: nowT, peak: 1, soldHalf: false, pendingSell: false });
  } else if (f.side === "sell") {
    cash += sol;
    const p = positions.get(mint);
    if (p) {
      p.tokens -= tokens;
      p.pendingSell = false;
      if (p.tokens <= 0n) {
        positions.delete(mint);
        lastExitAt.set(mint, nowT);
        if (p.cost >= 0.01) roundTripped.add(mint);
      }
    }
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "hello") {
    cash = Number(msg.capital?.lamports ?? 10 * LAMPORTS) / LAMPORTS;
    peakEquity = cash;
    maxPositions = msg.caps?.max_open_positions ?? 5;
    orderBpsCap = msg.caps?.max_order_bps_of_real_reserve ?? 100;
    maxOrders = msg.caps?.max_orders_per_batch ?? 16;
  } else if (msg.type === "batch") {
    for (const ev of msg.events ?? []) onEvent(ev);
    for (const m of msg.marks ?? []) {
      const c = coin(m.mint);
      const reserve = Number(m.real_sol_reserves ?? 0) / LAMPORTS;
      if (reserve > 0) c.reserve = reserve;
      const tokenRes = Number(m.real_token_reserves ?? 0);
      if (reserve > 0 && tokenRes > 0) {
        c.price = reserve / (tokenRes / 1e6);
        if (c.firstPrice === 0) c.firstPrice = c.price;
      }
    }
    for (const f of msg.fills ?? []) onFill(f);
    if (msg.account?.cash_lamports !== undefined) cash = Number(msg.account.cash_lamports) / LAMPORTS;
    const orders = decide();
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
