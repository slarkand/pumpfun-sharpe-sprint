// Quiet scalper for pump.fun bonding curves (agent-fun/replay/v2).
//
// Goal: maximise HOURLY SHARPE, not raw PnL. A Sharpe entry is ranked on
// steady, controlled gains, so this bot trades small, banks small wins
// often, cuts losers fast, and never chases a pump. One tranche per coin,
// no pyramiding, no hero trades.
//
// Entry, in one paragraph: a mature curve (old enough to have a real
// crowd, enough real SOL behind it) whose recent window is still
// buy-dominated and trending up, but whose price has dipped a little off
// its window high — a small pullback inside an uptrend, bought while
// buyers are still active. Exit by a tight take-profit, a tighter stop,
// an early trailing stop, a momentum-fade rule, or a short hard time
// limit — whichever fires first. Whole position out, every time.
//
// Determinism: every decision comes from the harness state and this file's
// own tape. No clock, no environment, no Math.random anywhere.

import type {
  Batch,
  BotState,
  ChainEvent,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
// Sizes in lamports (bigint); gains in basis points (10_000 = 100%).

const LAMPORTS_PER_SOL = 1_000_000_000n;

// Flow window: how many slots one window spans (~0.4 s per slot).
const WINDOW_SLOTS = 300;
// A window must have at least this many slots of tape before it can trigger.
const MIN_WINDOW_SLOTS = 45;
// Maturity: ignore curves younger than this (~72 s).
const MIN_CURVE_AGE_SLOTS = 180;
// Maturity: ignore curves with fewer trades than this.
const MIN_TRADES = 25;
// Maturity: the curve must already hold at least this much real SOL.
const MIN_REAL_SOL = 8_000_000_000n;
// Entry: buys must be at least this share of window SOL volume.
const MIN_BUY_SHARE_BPS = 9000;
// Entry: at least this many distinct buyers in the window.
const MIN_BUYERS = 12;
// Entry: price must be up at least this much since the window opened.
const MIN_WINDOW_GAIN_BPS = 600;
// Entry: price must have dipped off the window high by at least this much
// (we buy the dip, not the top) ...
const MIN_DIP_BPS = 0;
// ... but not by more than this (a deeper dip is a fade, not a pullback).
const MAX_DIP_BPS = 200;
// One small stake per coin, no adds.
const STAKE = 50_000_000n; // 0.05 SOL
// Do not bother with a buy smaller than this (fees would eat the edge).
const MIN_BUY = 15_000_000n; // 0.015 SOL
// Use at most this share of the harness per-mint size cap, so a fill is not
// clipped by the cap when the reserves move between batches.
const CAP_USE_BPS = 9000;
// Exits.
const STOP_LOSS_BPS = -200; // -2%: cut losers faster than the fee drag
const TRAIL_ARM_BPS = 600; // trailing stop arms once +6% is reached
const TRAIL_GIVEBACK_BPS = 300; // exit 3 points below the peak gain
const TAKE_PROFIT_BPS = 1200; // +12%: with a much stricter entry, let the
// winners run far enough to cover the ~2.8% round-trip fee drag
const MAX_HOLD_SLOTS = 1200; // ~8 minutes, then out no matter what
// Never enter the same mint more than this many times in a run: re-entering
// a faded coin was the biggest leak in the dev grade (one mint, 22 fills).
const MAX_ENTRIES_PER_MINT = 2;
// Momentum-fade exit: the window turned negative while the trade is flat
// or losing — the uptrend is gone, so leave before it gets worse.
const FADE_MAX_GAIN_BPS = 100;
// After a losing exit, do not re-enter the same mint for this long.
const COOLDOWN_SLOTS = 1800;
// At most this many fresh entries per batch (spreads entries over time,
// which is what keeps the hourly equity curve smooth).
const MAX_NEW_PER_BATCH = 1;
// Keep at least this much cash uncommitted before opening anything new.
const CASH_RESERVE = 500_000_000n; // 0.5 SOL
// Slippage allowances.
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 800;

// ------------------------------------------------------------------ tape

/** Per-mint flow tape over the current window, plus lifetime markers. */
interface Flow {
  firstSlot: number;
  winStart: number;
  winOpen: number;
  winHigh: number;
  winLow: number;
  winTrades: number;
  buyLamports: bigint;
  sellLamports: bigint;
  buyers: Set<string>;
  lastPrice: number;
}

/** One open trade, tracked from the decision price (fills land 2 slots later). */
interface Trade {
  entryPrice: number;
  peakGainBps: number;
  entrySlot: number;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function gainBps(now: number, ref: number): number {
  if (ref <= 0) return 0;
  return Math.floor(((now - ref) / ref) * 10000);
}

// ------------------------------------------------------------------ bot

export class QuietScalper {
  readonly #flows = new Map<Pubkey, Flow>();
  readonly #trades = new Map<Pubkey, Trade>();
  /** Mints benched after a losing exit, until this slot. */
  readonly #benched = new Map<Pubkey, number>();
  /** How many times each mint has been entered this run. */
  readonly #entries = new Map<Pubkey, number>();

  /** Fold one batch in and return the orders to send for it. */
  decide(state: BotState, batch: Batch): OrderInput[] {
    const active = this.#absorb(batch);
    this.#pruneClosed(state);
    const orders: OrderInput[] = [];
    orders.push(...this.#closePositions(state));
    orders.push(...this.#openPositions(state, active));
    return orders;
  }

  // --- tape maintenance -------------------------------------------------

  /** Update flow tapes from this batch's events; returns mints that traded. */
  #absorb(batch: Batch): Pubkey[] {
    const active: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!this.#flows.has(e.mint)) {
          this.#flows.set(
            e.mint,
            this.#newFlow(e.slot, priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves))),
          );
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      let flow = this.#flows.get(e.mint);
      if (flow === undefined) {
        flow = this.#newFlow(e.slot, price);
        this.#flows.set(e.mint, flow);
      }
      if (e.slot - flow.winStart >= WINDOW_SLOTS) this.#resetWindow(flow, e.slot, price);
      flow.winTrades += 1;
      flow.lastPrice = price;
      if (price > flow.winHigh) flow.winHigh = price;
      if (price < flow.winLow) flow.winLow = price;
      const sol = BigInt(e.sol_amount);
      if (e.is_buy) {
        flow.buyLamports += sol;
        if (flow.buyers.size < 500) flow.buyers.add(e.user);
      } else {
        flow.sellLamports += sol;
      }
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        active.push(e.mint);
      }
    }
    return active;
  }

  #newFlow(slot: number, price: number): Flow {
    return {
      firstSlot: slot,
      winStart: slot,
      winOpen: price,
      winHigh: price,
      winLow: price,
      winTrades: 0,
      buyLamports: 0n,
      sellLamports: 0n,
      buyers: new Set<string>(),
      lastPrice: price,
    };
  }

  #resetWindow(flow: Flow, slot: number, price: number): void {
    flow.winStart = slot;
    flow.winOpen = price;
    flow.winHigh = price;
    flow.winLow = price;
    flow.winTrades = 0;
    flow.buyLamports = 0n;
    flow.sellLamports = 0n;
    flow.buyers.clear();
  }

  /** Drop bookkeeping for positions the harness already closed. A trade whose
   *  first buy is still in flight (fill lands 2 slots after the decision)
   *  has no position yet — keep its record until the fill arrives. */
  #pruneClosed(state: BotState): void {
    for (const mint of [...this.#trades.keys()]) {
      if (!state.positions.has(mint) && !this.#buyInFlight(state, mint)) {
        this.#trades.delete(mint);
      }
    }
  }

  // --- exits ------------------------------------------------------------

  #closePositions(state: BotState): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, holding] of state.positions) {
      const trade = this.#trades.get(mint);
      if (trade === undefined) continue; // a position we did not open; leave it alone
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || trade.entryPrice <= 0) continue;
      const gain = gainBps(price, trade.entryPrice);
      if (gain > trade.peakGainBps) trade.peakGainBps = gain;
      const flow = this.#flows.get(mint);
      const faded =
        flow !== undefined &&
        flow.winOpen > 0 &&
        gainBps(price, flow.winOpen) < 0 &&
        gain <= FADE_MAX_GAIN_BPS;
      const stopHit = gain <= STOP_LOSS_BPS;
      const trailHit =
        trade.peakGainBps >= TRAIL_ARM_BPS && gain <= trade.peakGainBps - TRAIL_GIVEBACK_BPS;
      const profitHit = gain >= TAKE_PROFIT_BPS;
      const staleHit = state.slot - trade.entrySlot >= MAX_HOLD_SLOTS;
      if (stopHit || trailHit || profitHit || staleHit || faded) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        // A losing exit benches the mint: re-entering the same faded coin
        // was the biggest leak in the sibling breakout bot's dev grade.
        if (gain < 0) this.#benched.set(mint, state.slot + COOLDOWN_SLOTS);
        this.#trades.delete(mint);
      }
    }
    return orders;
  }

  // --- fresh entries ----------------------------------------------------

  #openPositions(state: BotState, active: Pubkey[]): OrderInput[] {
    const orders: OrderInput[] = [];
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return orders;
    if (state.freeCashLamports() < CASH_RESERVE) return orders;
    let opened = 0;
    for (const mint of active) {
      if (opened >= MAX_NEW_PER_BATCH) break;
      if (state.committedPositionCount() + opened >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint)) continue;
      if (this.#buyInFlight(state, mint)) continue;
      const benchedUntil = this.#benched.get(mint);
      if (benchedUntil !== undefined && state.slot < benchedUntil) continue;
      if ((this.#entries.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const created = curve.created_slot ?? this.#flows.get(mint)?.firstSlot ?? state.slot;
      if (state.slot - created < MIN_CURVE_AGE_SLOTS) continue;
      if (curve.trades < MIN_TRADES) continue;
      if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
      const flow = this.#flows.get(mint);
      if (flow === undefined) continue;
      if (state.slot - flow.winStart < MIN_WINDOW_SLOTS) continue;
      if (this.#buyShareBps(flow) < MIN_BUY_SHARE_BPS) continue;
      if (flow.buyers.size < MIN_BUYERS) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || flow.winOpen <= 0) continue;
      // Uptrend confirmed, but buy the dip off the window high — not the top.
      if (gainBps(price, flow.winOpen) < MIN_WINDOW_GAIN_BPS) continue;
      const dip = gainBps(flow.winHigh, price);
      if (dip < MIN_DIP_BPS || dip > MAX_DIP_BPS) continue;
      const size = this.#sizedBuy(state, mint, STAKE);
      if (size === null) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      this.#trades.set(mint, {
        entryPrice: price,
        peakGainBps: 0,
        entrySlot: state.slot,
      });
      this.#entries.set(mint, (this.#entries.get(mint) ?? 0) + 1);
      opened += 1;
    }
    return orders;
  }

  // --- helpers ----------------------------------------------------------

  #buyShareBps(flow: Flow): number {
    const total = flow.buyLamports + flow.sellLamports;
    if (total <= 0n) return 0;
    return Number((flow.buyLamports * 10000n) / total);
  }

  #buyInFlight(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) return true;
    }
    return false;
  }

  /**
   * Size a buy: the wanted amount, clipped to 90% of the harness per-mint
   * size cap and to free cash (leaving one tx fee spare). Null when the
   * clipped size is too small to be worth the fees.
   */
  #sizedBuy(state: BotState, mint: Pubkey, wanted: bigint): bigint | null {
    const cap = state.maxBuyLamports(mint);
    let size = wanted;
    const capShare = (cap * BigInt(CAP_USE_BPS)) / 10000n;
    if (size > capShare) size = capShare;
    const spare = state.freeCashLamports() - state.txFeeLamports();
    if (size > spare) size = spare;
    if (size < MIN_BUY) return null;
    return size;
  }
}
