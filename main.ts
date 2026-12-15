// Pump.fun 6H Paper Sprint (Dec 15) — deterministic paper-trading bot.
// Self-contained agent-fun/replay/v2 client: no imports, no network, no clock,
// no randomness. It speaks JSON lines on stdin/stdout exactly as the harness
// expects and decides purely from the events it has been shown.
//
// Strategy in one paragraph: only buy curves that have already proven some
// life — a real SOL reserve of several SOL, dozens of trades, a few minutes
// of age — while recent order flow is still buy-dominated across many
// distinct buyers and price momentum is positive but not parabolic. Stake is
// small (roughly 0.08-0.18 SOL, always inside the 1%-of-reserve order cap).
// Exits are mechanical: take-profit, a trailing stop once in profit, a hard
// stop, a flow-reversal exit, and a maximum holding time. One round trip per
// mint, at most five positions, and a portfolio loss budget that stops new
// risk once equity falls far enough (qualifying micro-trades excepted, so the
// 20-coin guardrail is still met).

const SOL = 1_000_000_000;

// ---- tunable parameters (see README) --------------------------------------
const P = {
  minRealSol: 10, // curve must already hold this much real SOL
  maxRealSol: 72, // ...but not be about to complete/migrate
  minTrades: 150,
  minAgeSlots: 2250, // ~15 minutes at 0.4s slots
  flowWindowSlots: 1500, // ~10 minutes of order flow
  minFlowTrades: 12,
  minBuyers: 12,
  minBuyShare: 0.62, // buy volume / total volume in the flow window
  minFlowBuySol: 1.5,
  maxWhaleShare: 0.55, // largest single buy / window buy volume
  momMin: 0.02, // price change over the flow window: at least +2%
  momMax: 0.25, // ...and at most +25% (not chasing a vertical move)
  momLongMax: 1.2, // price change over ~30 min at most +120%
  minFromPeak: 0.65, // price still at least 65% of its all-time peak
  baseStakeSol: 0.12,
  minStakeSol: 0.03,
  maxStakeSol: 0.18,
  takeProfit: 0.22, // estimated net value / cost - 1
  trailArm: 0.10, // trailing stop arms after +10%
  trailDrop: 0.07, // exit if value falls 7% below its peak ratio
  hardStop: -0.13,
  maxHoldSlots: 6750, // ~45 minutes
  lossBudgetSol: 0.45, // stop new risk below capital - this (once qualified)
  buySlippageBps: 600,
  sellSlippageBps: 900,
};

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}
interface PriceRec {
  slot: number;
  price: number;
}
interface Coin {
  mint: string;
  createdSlot: number;
  firstSlot: number;
  trades: number;
  complete: boolean;
  vQuote: number; // virtual quote reserves, lamports (float; ratios only)
  vToken: number; // virtual token reserves
  realQuote: number; // real quote reserves, lamports
  peakPrice: number;
  recent: TradeRec[];
  prices: PriceRec[];
}
interface PosMeta {
  entrySlot: number;
  peakRatio: number;
  sold: boolean;
}
interface Order {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const posMeta = new Map<string, PosMeta>();
const pending = new Map<string, { side: string; mint: string }>();
const everBought = new Set<string>();
const roundTripped = new Set<string>();
const buySpend = new Map<string, number>();

let capital = 10 * SOL;
let cash = capital;
let maxOpen = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let txFee = 105_000;
let firstTs = 0;
let nowTs = 0;
let orderSeq = 0;
let realizedPnl = 0; // lamports, from our own fills (sell proceeds - buy spend)

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: -1, firstSlot: slot, trades: 0, complete: false,
      vQuote: 0, vToken: 0, realQuote: 0, peakPrice: 0, recent: [], prices: [],
    };
    coins.set(mint, c);
  }
  return c;
}
function price(c: Coin): number {
  return c.vToken > 0 ? c.vQuote / c.vToken : 0;
}
function notePrice(c: Coin, slot: number): void {
  const p = price(c);
  if (p <= 0) return;
  if (p > c.peakPrice) c.peakPrice = p;
  const last = c.prices[c.prices.length - 1];
  if (!last || slot - last.slot >= 25) c.prices.push({ slot, price: p });
  while (c.prices.length > 2 && slot - c.prices[0].slot > 12000) c.prices.shift();
}
function priceAgo(c: Coin, slot: number, back: number): number {
  const target = slot - back;
  let best = 0;
  for (const r of c.prices) {
    if (r.slot <= target) best = r.price;
    else break;
  }
  return best;
}
// Estimated net SOL (lamports) from selling `tokens` into the curve now:
// constant-product gross, less ~1.25% curve fees and one tx fee.
function estSellValue(c: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || c.vToken <= 0) return 0;
  const gross = (c.vQuote * t) / (c.vToken + t);
  return gross * 0.9875 - txFee;
}
function equity(): number {
  let eq = cash;
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (c) eq += Math.max(0, estSellValue(c, pos.tokens));
  }
  return eq;
}
function pendingMints(side: string): Set<string> {
  const s = new Set<string>();
  for (const p of pending.values()) if (p.side === side) s.add(p.mint);
  return s;
}

interface Flow {
  trades: number; buys: number; buySol: number; sellSol: number;
  buyers: number; whaleShare: number;
}
function flow(c: Coin, slot: number, window: number): Flow {
  let trades = 0, buys = 0, buySol = 0, sellSol = 0, biggest = 0;
  const buyers = new Set<string>();
  for (const r of c.recent) {
    if (slot - r.slot > window) continue;
    trades++;
    if (r.buy) {
      buys++; buySol += r.sol; buyers.add(r.user);
      if (r.sol > biggest) biggest = r.sol;
    } else sellSol += r.sol;
  }
  return {
    trades, buys, buySol, sellSol, buyers: buyers.size,
    whaleShare: buySol > 0 ? biggest / buySol : 1,
  };
}

// Score a coin for entry; -1 means "do not buy". `relax` widens the gates when
// the 20-coin guardrail is behind schedule.
function entryScore(c: Coin, slot: number, relax: number): number {
  const realSol = c.realQuote / SOL;
  if (c.complete || realSol < P.minRealSol - relax * 1.5 || realSol > P.maxRealSol) return -1;
  if (c.trades < P.minTrades - relax * 30) return -1;
  const born = c.createdSlot >= 0 ? c.createdSlot : c.firstSlot;
  if (slot - born < P.minAgeSlots - relax * 350) return -1;
  const p = price(c);
  if (p <= 0 || c.peakPrice <= 0 || p / c.peakPrice < P.minFromPeak) return -1;
  const f = flow(c, slot, P.flowWindowSlots);
  if (f.trades < P.minFlowTrades - relax * 5) return -1;
  if (f.buyers < P.minBuyers - relax * 3) return -1;
  if (f.buySol < P.minFlowBuySol * (1 - relax * 0.4)) return -1;
  const total = f.buySol + f.sellSol;
  const buyShare = total > 0 ? f.buySol / total : 0;
  if (buyShare < P.minBuyShare - relax * 0.06) return -1;
  if (f.whaleShare > P.maxWhaleShare + relax * 0.15) return -1;
  const pAgo = priceAgo(c, slot, P.flowWindowSlots);
  if (pAgo <= 0) return -1;
  const mom = p / pAgo - 1;
  if (mom < P.momMin - relax * 0.04 || mom > P.momMax + relax * 0.2) return -1;
  const pLong = priceAgo(c, slot, 4500);
  if (pLong > 0 && p / pLong - 1 > P.momLongMax) return -1;
  // Prefer strong buy share, healthy (not vertical) momentum, deeper curves.
  const momScore = Math.min(mom, 0.25) / 0.25;
  const depthScore = Math.min(realSol, 40) / 40;
  return buyShare * 2 + momScore + depthScore * 0.5 + Math.min(f.buyers, 30) / 60;
}

function decide(slot: number): Order[] {
  const orders: Order[] = [];
  const sellPending = pendingMints('sell');
  const buyPending = pendingMints('buy');

  // ---- exits first -------------------------------------------------------
  for (const [mint, pos] of positions) {
    if (sellPending.has(mint)) continue;
    const c = coins.get(mint);
    const meta = posMeta.get(mint);
    if (!c || !meta || c.complete) continue;
    const ratio = Number(pos.cost) > 0 ? estSellValue(c, pos.tokens) / Number(pos.cost) : 1;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const held = slot - meta.entrySlot;
    let exit = false;
    if (ratio - 1 >= P.takeProfit) exit = true;
    else if (ratio - 1 <= P.hardStop) exit = true;
    else if (meta.peakRatio - 1 >= P.trailArm && ratio <= meta.peakRatio * (1 - P.trailDrop)) exit = true;
    else if (held >= P.maxHoldSlots) exit = true;
    else if (held >= 750) {
      // Flow reversal: sellers clearly in control over the last ~5 minutes
      // while we are not in meaningful profit.
      const f = flow(c, slot, 750);
      const tot = f.buySol + f.sellSol;
      if (tot > 0.5 && f.sellSol / tot >= 0.68 && ratio < 1.04) exit = true;
    }
    if (exit && orders.length < maxOrdersPerBatch) {
      const id = `o${++orderSeq}`;
      orders.push({
        side: 'sell', client_id: id, mint,
        token_amount: pos.tokens.toString(), max_slippage_bps: P.sellSlippageBps,
      });
      pending.set(id, { side: 'sell', mint });
      sellPending.add(mint);
    }
  }

  // ---- entries -----------------------------------------------------------
  const committed = new Set<string>([...positions.keys(), ...buyPending]);
  let slotsFree = maxOpen - committed.size;
  if (slotsFree <= 0 || orders.length >= maxOrdersPerBatch) return orders;

  const elapsedH = firstTs > 0 ? (nowTs - firstTs) / 3600 : 0;
  const distinctDone = roundTripped.size + committed.size;
  // Guardrail pacing: if distinct coins lag the clock, widen the gates.
  let relax = 0;
  if (elapsedH > 1.5 && distinctDone < 10) relax = 1;
  if (elapsedH > 3 && distinctDone < 18) relax = 2;
  if (elapsedH > 4.5 && distinctDone < 22) relax = 3;

  const eq = equity();
  const overLossBudget = eq < capital - P.lossBudgetSol * SOL;
  if (overLossBudget && roundTripped.size >= 22) return orders;

  let freeCash = cash;
  for (const p of pending.values()) freeCash -= txFee;
  // (Pending buy amounts are already reserved by the harness account view in
  // practice; keep a cash buffer so we never over-commit.)
  freeCash -= buyPending.size * P.maxStakeSol * SOL;

  const candidates: { c: Coin; score: number }[] = [];
  for (const c of coins.values()) {
    if (everBought.has(c.mint) || committed.has(c.mint)) continue;
    if (slot - (c.recent[c.recent.length - 1]?.slot ?? -1e9) > 50) continue; // must be active now
    const s = entryScore(c, slot, relax);
    if (s >= 0) candidates.push({ c, score: s });
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

  for (const { c, score } of candidates) {
    if (slotsFree <= 0 || orders.length >= maxOrdersPerBatch) break;
    const cap = Math.floor((c.realQuote * maxOrderBps) / 10000);
    let stake = P.baseStakeSol * (0.75 + Math.min(score, 3.5) / 7);
    if (overLossBudget) stake = P.minStakeSol; // qualifying micro-trade only
    stake = Math.min(stake, P.maxStakeSol);
    let lamports = Math.floor(Math.min(stake * SOL, cap * 0.95));
    if (lamports < P.minStakeSol * SOL) continue;
    if (lamports + txFee > freeCash) continue;
    const id = `o${++orderSeq}`;
    orders.push({
      side: 'buy', client_id: id, mint: c.mint,
      quote_lamports: String(lamports), max_slippage_bps: P.buySlippageBps,
    });
    pending.set(id, { side: 'buy', mint: c.mint });
    everBought.add(c.mint);
    freeCash -= lamports + txFee;
    slotsFree--;
  }
  return orders;
}

// ---- wire loop -------------------------------------------------------------
function handle(msg: any): string | null {
  if (msg.type === 'hello') {
    capital = Number(BigInt(msg.capital.lamports));
    cash = capital;
    maxOpen = msg.caps.max_open_positions;
    maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
    maxOrdersPerBatch = msg.caps.max_orders_per_batch;
    txFee = Number(BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports));
    return null;
  }
  if (msg.type === 'done') return null;
  if (msg.type !== 'batch') return null;

  for (const f of msg.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status !== 'filled') {
      // A rejected/failed buy frees the mint for a later retry.
      if (f.side === 'buy' && !positions.has(f.mint)) everBought.delete(f.mint);
      continue;
    }
    if (f.side === 'buy') {
      buySpend.set(f.mint, (buySpend.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)));
      realizedPnl -= Number(BigInt(f.quote_lamports));
      if (!posMeta.has(f.mint)) {
        posMeta.set(f.mint, { entrySlot: f.slot, peakRatio: 1, sold: false });
      }
    } else {
      realizedPnl += Number(BigInt(f.quote_lamports));
      if ((buySpend.get(f.mint) ?? 0) >= 0.01 * SOL) roundTripped.add(f.mint);
      const meta = posMeta.get(f.mint);
      if (meta) meta.sold = true;
    }
  }

  cash = Number(BigInt(msg.account.cash_lamports));
  positions.clear();
  for (const p of msg.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
  }
  for (const mint of [...posMeta.keys()]) {
    if (!positions.has(mint) && !pendingMints('buy').has(mint)) posMeta.delete(mint);
  }

  for (const m of msg.marks ?? []) {
    const c = coin(m.mint, m.slot);
    if (m.slot >= (c.prices[c.prices.length - 1]?.slot ?? -1)) {
      c.vQuote = Number(BigInt(m.virtual_quote_reserves));
      c.vToken = Number(BigInt(m.virtual_token_reserves));
      c.realQuote = Number(BigInt(m.real_quote_reserves));
      notePrice(c, m.slot);
    }
  }
  for (const e of msg.events ?? []) {
    const ts = Number(e.timestamp ?? 0);
    if (ts > 0) {
      if (firstTs === 0) firstTs = ts;
      if (ts > nowTs) nowTs = ts;
    }
    const c = coin(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.vQuote = Number(BigInt(e.virtual_quote_reserves));
      c.vToken = Number(BigInt(e.virtual_token_reserves));
      c.realQuote = 0;
      notePrice(c, e.slot);
    } else if (e.event === 'TradeEvent') {
      c.trades++;
      c.vQuote = Number(BigInt(e.virtual_quote_reserves));
      c.vToken = Number(BigInt(e.virtual_token_reserves));
      c.realQuote = Number(BigInt(e.real_quote_reserves));
      c.recent.push({
        slot: e.slot, buy: !!e.is_buy,
        sol: Number(BigInt(e.quote_amount ?? e.sol_amount)) / SOL,
        user: String(e.user),
      });
      while (c.recent.length > 0 && e.slot - c.recent[0].slot > 6000) c.recent.shift();
      notePrice(c, e.slot);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }

  const orders = decide(msg.slot);
  return JSON.stringify({ type: 'reply', seq: msg.seq, orders });
}

let buffer = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) {
      const reply = handle(JSON.parse(line));
      if (reply !== null) process.stdout.write(reply + '\n');
    }
    nl = buffer.indexOf('\n');
  }
}
if (buffer.trim()) {
  const reply = handle(JSON.parse(buffer.trim()));
  if (reply !== null) process.stdout.write(reply + '\n');
}
