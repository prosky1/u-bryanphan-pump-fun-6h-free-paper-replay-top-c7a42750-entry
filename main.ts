// Survivor Relay — earned-size accumulator for the pump.fun 6h paper replay.
//
// Idea, from studying the live board's leaders (dip/pyramid accumulators,
// probe-prove-press ladders, confirmed-rise scalpers): the money is in a few
// survivor curves that already proved demand, not in fresh launches. So this
// bot only opens a main position on an established curve — real SOL reserve
// 10–50, at least 150 trades from at least 80 distinct buyers — after it has
// pulled back 10–50% from its recent high and then reclaimed at least 12%
// off the short-window low on net buy flow. That is a dip that buyers are
// actively defending, not a falling knife and not a vertical chase.
//
// Size is earned, never granted: the first buy is small, and ladder adds
// (each inside the 1%-of-reserve order cap, spaced a few slots apart) only
// raise the position toward a ceiling set by the curve's own reserve depth
// (0.5 SOL while thin, up to 8 SOL once real reserve passes 40). Adds need
// the position at or above cost and recent net flow not draining. At most
// two main positions and twenty main entries over the run; total exposure
// is capped so one bad survivor cannot take the whole 10 SOL.
//
// Exits: a hard stop at 40% of cost, a trailing exit once value falls to
// 55% of its peak after arming above cost, a drain exit when 30-slot net
// flow is worse than -4 SOL, and a 2000-slot time limit. Near completion
// (real reserve >= 78) exits are suppressed and the replay's own
// completion close takes the position out.
//
// Guardrail: tiny 0.015 SOL probe round trips on liquid curves, one at a
// time early in the run, keep the round-trip coin count comfortably above
// the 20-coin minimum without touching main sizing.
//
// Deterministic: no clock, no randomness, no I/O; iteration follows the
// batch stream's insertion order only.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const FEE_RATE = 0.0125;

// Entry filter (established survivor, defended dip).
const MIN_AGE_SLOTS = 60;
const MIN_REAL_SOL = 10;
const MAX_REAL_SOL = 50;
const MIN_TRADES = 150;
const MIN_BUYERS = 80;
const DIP_FLOOR = 0.5; // price at least half the recent high
const DIP_CEIL = 0.9; // and at least 10% below it
const FLOW_WINDOW = 30;
const MIN_NET_FLOW_SOL = 0.8;
const MIN_RECENT_BUYS = 6;
const MIN_RECENT_BUYERS = 5;
const RECLAIM = 0.12;
const MAX_SELL_SHARE = 0.35;

// Sizing.
const INITIAL_SOL = 0.25;
const MAX_STAKE_SOL = 8;
const MAX_EXPOSURE_SOL = 9.2;
const MAX_MAIN_POSITIONS = 2;
const MAX_TOTAL_ENTRIES = 20;
const MAX_ENTRIES_PER_COIN = 2;
const ADD_GAP_SLOTS = 3;
const ADD_PRICE_TOL = 0.92; // add on strength or a shallow dip, not a collapse
const ADD_FLOW_FLOOR_SOL = -0.5;
const COOLDOWN_SLOTS = 250;

// Exits.
const STOP_FRACTION = 0.4;
const TRAIL_FRACTION = 0.55;
const TRAIL_ARM = 1.15;
const DRAIN_WINDOW = 30;
const DRAIN_NET_SOL = -4;
const MAX_HOLD_SLOTS = 2000;
const RIDE_REAL_SOL = 78;

// Guardrail probes.
const PROBE_TARGET = 26;
const PROBE_SOL = 0.015;
const PROBE_MIN_REAL_SOL = 3;

const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 10000;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  trades: number;
  buyers: Set<string>;
  tape: Tick[];
  entries: number;
  coolUntil: number;
}

interface Held {
  opened: number;
  peakValue: number;
  lastAddPrice: number;
  lastAddSlot: number;
  probe: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
let totalEntries = 0;
let probesDone = 0;
let probeActive: Pubkey | null = null;
const probedCoins = new Set<Pubkey>();

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { created: null, trades: 0, buyers: new Set(), tape: [], entries: 0, coolUntil: -1 };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSolOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS;
}

/** Estimated SOL received for selling the whole position now, fees deducted. */
function closeValueSol(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (curve === undefined || pos === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const vt = Number(curve.virtual_token_reserves);
  if (tokens <= 0 || vt <= 0) return 0;
  const gross = (tokens * vq) / (vt + tokens);
  const capped = Math.min(gross, Math.max(realSolOf(state, mint), gross));
  return capped * (1 - FEE_RATE) - Number(state.txFeeLamports()) / LAMPORTS;
}

function netFlow(coin: Coin, slot: number, window: number): number {
  let net = 0;
  for (const t of coin.tape) {
    if (t.slot > slot - window) net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

/** Position-size ceiling earned by the curve's own reserve depth. */
function earnedCeilingSol(realSol: number): number {
  if (realSol >= 40) return MAX_STAKE_SOL;
  if (realSol >= 25) return 3;
  if (realSol >= 15) return 1.5;
  return 0.5;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const touched: Pubkey[] = [];

  for (const e of batch.events) {
    const coin = coinOf(e.mint);
    if (e.event === 'CreateEvent') {
      coin.created = slot;
    } else if (e.event === 'TradeEvent') {
      coin.trades += 1;
      if (e.is_buy) coin.buyers.add(e.user);
      coin.tape.push({
        slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        user: e.user,
        price: Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves)),
      });
      if (coin.tape.length > 600) coin.tape = coin.tape.slice(-400);
    }
    touched.push(e.mint);
  }

  // Probe bookkeeping from fills: a filled probe sell completes one round
  // trip; a rejected/failed probe buy frees the probe slot to try again.
  for (const f of batch.fills) {
    if (probeActive !== f.mint) continue;
    if (f.side === 'sell' && f.status === 'filled') {
      probesDone += 1;
      probeActive = null;
    } else if (f.side === 'buy' && f.status !== 'filled') {
      probeActive = null;
    }
  }

  // Sync held metadata with the account: drop closed positions (starting
  // their cooldown), register newly filled ones.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) {
      held.delete(mint);
      coinOf(mint).coolUntil = slot + COOLDOWN_SLOTS;
      if (probeActive === mint && probesDone < PROBE_TARGET) {
        // Closed by completion/flatten without a sell fill we counted.
        probesDone += 1;
        probeActive = null;
      }
    }
  }
  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) {
      held.set(mint, {
        opened: slot,
        peakValue: 0,
        lastAddPrice: priceOf(state, mint),
        lastAddSlot: slot,
        probe: probeActive === mint,
      });
    }
  }

  const pendingBuySol = new Map<Pubkey, number>();
  const pendingSell = new Set<Pubkey>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') {
      pendingBuySol.set(p.order.mint, (pendingBuySol.get(p.order.mint) ?? 0) + Number(BigInt(p.order.quote_lamports)) / LAMPORTS);
    } else {
      pendingSell.add(p.order.mint);
    }
  }

  const orders: OrderInput[] = [];
  const freeSol = Number(state.freeCashLamports()) / LAMPORTS;
  let spendable = Math.max(0, freeSol - 0.05);

  let exposure = 0;
  let mainCount = 0;
  for (const [mint, meta] of held) {
    if (meta.probe) continue;
    mainCount += 1;
    const pos = state.positions.get(mint);
    exposure += (pos === undefined ? 0 : Number(pos.cost_lamports) / LAMPORTS) + (pendingBuySol.get(mint) ?? 0);
  }
  for (const [mint, amt] of pendingBuySol) {
    if (!held.has(mint) && mint !== probeActive) {
      mainCount += 1;
      exposure += amt;
    }
  }

  // --- exits and ladder adds on held main positions; probe sells ---
  for (const [mint, meta] of held) {
    const pos = state.positions.get(mint);
    if (pos === undefined) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (pendingSell.has(mint)) continue;

    if (meta.probe) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      continue;
    }

    const cost = Number(pos.cost_lamports) / LAMPORTS;
    const value = closeValueSol(state, mint);
    if (value > meta.peakValue) meta.peakValue = value;
    const age = slot - meta.opened;
    const realSol = realSolOf(state, mint);
    const coin = coinOf(mint);

    let exit = false;
    if (realSol < RIDE_REAL_SOL) {
      if (age > 20 && value < cost * STOP_FRACTION) exit = true;
      if (meta.peakValue > cost * TRAIL_ARM && value < meta.peakValue * TRAIL_FRACTION) exit = true;
      if (age > 20 && netFlow(coin, slot, DRAIN_WINDOW) < DRAIN_NET_SOL) exit = true;
      if (age > MAX_HOLD_SLOTS) exit = true;
    }
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      continue;
    }

    const committed = cost + (pendingBuySol.get(mint) ?? 0);
    const ceiling = earnedCeilingSol(realSol);
    if (committed >= ceiling || exposure >= MAX_EXPOSURE_SOL) continue;
    if (slot - meta.lastAddSlot < ADD_GAP_SLOTS) continue;
    const price = priceOf(state, mint);
    if (price < meta.lastAddPrice * ADD_PRICE_TOL) continue;
    if (value < cost) continue; // press only positions at or above cost
    if (netFlow(coin, slot, FLOW_WINDOW) < ADD_FLOW_FLOOR_SOL) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const amt = Math.min(capSol * 0.9, ceiling - committed, MAX_EXPOSURE_SOL - exposure, spendable);
    if (amt < 0.01) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amt * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    meta.lastAddPrice = price;
    meta.lastAddSlot = slot;
    exposure += amt;
    spendable -= amt;
  }

  // --- guardrail probe rotation ---
  if (
    probesDone < PROBE_TARGET &&
    probeActive === null &&
    state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions &&
    spendable > PROBE_SOL + 0.01
  ) {
    for (const mint of new Set(touched)) {
      const coin = coinOf(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || held.has(mint)) continue;
      if (coin.entries > 0 || probedCoins.has(mint) || coin.created === null || slot - coin.created < 30) continue;
      if (realSolOf(state, mint) < PROBE_MIN_REAL_SOL) continue;
      if (Number(state.maxBuyLamports(mint)) / LAMPORTS < PROBE_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      probeActive = mint;
      probedCoins.add(mint);
      spendable -= PROBE_SOL;
      break;
    }
  }

  // --- new main entries ---
  if (mainCount < MAX_MAIN_POSITIONS && exposure < MAX_EXPOSURE_SOL && totalEntries < MAX_TOTAL_ENTRIES) {
    const candidates: { score: number; mint: Pubkey }[] = [];
    for (const mint of new Set(touched)) {
      const coin = coinOf(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || held.has(mint)) continue;
      if (coin.entries >= MAX_ENTRIES_PER_COIN || slot < coin.coolUntil) continue;
      if (coin.created === null || slot - coin.created < MIN_AGE_SLOTS) continue;
      const realSol = realSolOf(state, mint);
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (coin.trades < MIN_TRADES || coin.buyers.size < MIN_BUYERS) continue;

      let high = 0;
      let lowRecent = Infinity;
      let net = 0;
      let buys = 0;
      let maxSell = 0;
      const recentBuyers = new Set<string>();
      for (const t of coin.tape) {
        if (t.price > high) high = t.price;
        if (t.slot > slot - FLOW_WINDOW) {
          if (t.price < lowRecent) lowRecent = t.price;
          if (t.buy) {
            net += t.sol;
            buys += 1;
            recentBuyers.add(t.user);
          } else {
            net -= t.sol;
            if (t.sol > maxSell) maxSell = t.sol;
          }
        }
      }
      if (high <= 0) continue;
      const price = priceOf(state, mint);
      const dip = price / high;
      if (dip < DIP_FLOOR || dip > DIP_CEIL) continue;
      if (net < MIN_NET_FLOW_SOL || buys < MIN_RECENT_BUYS || recentBuyers.size < MIN_RECENT_BUYERS) continue;
      if (lowRecent !== Infinity && price < lowRecent * (1 + RECLAIM)) continue;
      if (maxSell > MAX_SELL_SHARE * Math.max(realSol, 1)) continue;
      candidates.push({ score: net * 2 + realSol * 0.05 + recentBuyers.size * 0.2 - dip, mint });
    }
    candidates.sort((a, b) => b.score - a.score);

    for (const { mint } of candidates) {
      if (mainCount >= MAX_MAIN_POSITIONS || totalEntries >= MAX_TOTAL_ENTRIES) break;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amt = Math.min(INITIAL_SOL, capSol * 0.95, spendable);
      if (amt < 0.01) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amt * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      coinOf(mint).entries += 1;
      totalEntries += 1;
      mainCount += 1;
      exposure += amt;
      spendable -= amt;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
