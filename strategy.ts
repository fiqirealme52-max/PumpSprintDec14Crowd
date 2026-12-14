// Paper-trading strategy for freshly created pump.fun bonding-curve coins.
//
// Idea in one line: only buy very young coins that already show a small
// amount of independent demand (a few distinct buyers, real SOL in the
// curve, creator has not sold, price has not run away yet), size each bet
// small relative to the curve, and leave mechanically on take-profit,
// trailing stop, stop-loss, age, or inactivity. No prediction of which
// coin moons -- the edge, if any, is disciplined early entry plus fast,
// rule-based exits that keep round-trips frequent and drawdown bounded.
//
// Everything is deterministic: no Math.random, no Date.now. Candidate
// ordering is fully specified, so the same batch stream always produces
// the same orders, which also makes parameter sweeps comparable.

export interface Params {
  /** Target stake per buy, in SOL, before the reserve cap is applied. */
  stakeSol: number;
  /** Smallest buy worth placing, in SOL (below this, fees dominate). */
  minOrderSol: number;
  /** Buy only coins at most this many slots old. */
  maxAgeSlots: number;
  /** Minimum distinct buyers seen since creation. */
  minBuyers: number;
  /** Maximum distinct buyers -- beyond this the easy move is likely gone. */
  maxBuyers: number;
  /** Current price must be at most this multiple of the create price. */
  maxPriceMult: number;
  /** Minimum real SOL reserve in the curve before entering. */
  minReserveSol: number;
  /** Hard take-profit, as a fraction (0.18 = +18%). */
  takeProfit: number;
  /** Gain needed before the trailing stop arms (0.08 = +8%). */
  trailArm: number;
  /** Exit if price falls this fraction below the peak (0.07 = -7%). */
  trailDrop: number;
  /** Stop-loss, as a fraction (0.12 = -12%). */
  stopLoss: number;
  /** Force-exit a position held longer than this many slots. */
  maxHoldSlots: number;
  /** Force-exit if the coin has had no trade for this many slots. */
  staleSlots: number;
  /** Stake cap as a fraction of real reserve (kept under the 1% cap). */
  reserveCapFrac: number;
  /** Maximum simultaneously open positions (harness allows 5). */
  maxPositions: number;
  /** Slippage tolerance on buys, in basis points. */
  buySlippageBps: number;
  /** Slippage tolerance on sells -- loose, so exits are not rejected. */
  sellSlippageBps: number;
  /** Cash kept aside for transaction fees, never spent on buys. */
  feeBufferSol: number;
}

export const DEFAULT_PARAMS: Params = {
  // Tuned on the dev window by sweep, chosen for robustness not peak:
  // net +0.0766 SOL, still positive without its top-3 coins, ~flat at 2x fees.
  stakeSol: 0.19,
  minOrderSol: 0.02,
  maxAgeSlots: 30,
  minBuyers: 6,
  maxBuyers: 15,
  maxPriceMult: 1.27,
  minReserveSol: 2.35,
  takeProfit: 0.3,
  trailArm: 0.08,
  trailDrop: 0.07,
  stopLoss: 0.2,
  maxHoldSlots: 100,
  staleSlots: 25,
  reserveCapFrac: 0.0095,
  maxPositions: 5,
  buySlippageBps: 1500,
  sellSlippageBps: 3000,
  feeBufferSol: 0.01,
};

// ---- SDK shapes (structural; the vendor module owns the real types) ----

export interface TradeEvent {
  event: "TradeEvent";
  mint: string;
  sol_amount: string;
  is_buy: boolean;
  user: string;
  creator: string;
  slot: number;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
  real_sol_reserves: string;
  real_quote_reserves: string;
  virtual_quote_reserves: string;
}

export interface CreateEvent {
  event: "CreateEvent";
  mint: string;
  creator: string;
  slot: number;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
}

export interface CompleteEvent {
  event: "CompleteEvent";
  mint: string;
  slot: number;
}

export type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

export interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_quote_reserves: string;
}

export interface Position {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

export interface Batch {
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Array<Record<string, unknown>>;
  account: {
    cash_lamports: string;
    positions: Position[];
  };
}

export type OrderInput =
  | {
      side: "buy";
      mint: string;
      quote_lamports: bigint;
      max_slippage_bps: number;
    }
  | {
      side: "sell";
      mint: string;
      token_amount: bigint | string;
      max_slippage_bps: number;
    };

// ---- Internal tracking ----

interface CoinWatch {
  mint: string;
  creator: string;
  bornSlot: number;
  createPrice: number; // lamports per raw token unit at creation
  lastPrice: number; // most recent lamports per raw token unit
  realReserveSol: number;
  buyers: Set<string>;
  creatorSold: boolean;
  completed: boolean;
  lastTradeSlot: number;
}

interface HeldState {
  entrySlot: number;
  peakRatio: number; // best price/entry ratio observed while held
  lastSellOrderSlot: number; // -Infinity until a sell is placed
}

const LAMPORTS_PER_SOL = 1e9;

/** Price in lamports per raw token unit; 0 when reserves are unusable. */
function priceFromReserves(
  quoteReserves: string | undefined,
  tokenReserves: string | undefined,
): number {
  const quote = Number(quoteReserves ?? "0");
  const tokens = Number(tokenReserves ?? "0");
  if (!Number.isFinite(quote) || !Number.isFinite(tokens)) return 0;
  if (quote <= 0 || tokens <= 0) return 0;
  return quote / tokens;
}

/** Prefer quote reserves when present, fall back to SOL reserves. */
function pickReserve(
  quoteReserves: string | undefined,
  solReserves: string | undefined,
): string | undefined {
  if (quoteReserves !== undefined && Number(quoteReserves) > 0) {
    return quoteReserves;
  }
  return solReserves;
}

function lamportsToSol(lamports: string | undefined): number {
  const value = Number(lamports ?? "0");
  return Number.isFinite(value) ? value / LAMPORTS_PER_SOL : 0;
}

export function createBot(p?: Partial<Params>): {
  onBatch(state: unknown, batch: Batch): OrderInput[];
} {
  const cfg: Params = { ...DEFAULT_PARAMS, ...(p ?? {}) };

  const watch = new Map<string, CoinWatch>();
  const held = new Map<string, HeldState>();
  const everBought = new Set<string>();
  // Slot at which we last placed a buy per mint, so a position that shows
  // up a couple of slots later (latency) still gets a sane entry slot.
  const buyOrderSlot = new Map<string, number>();

  function noteCreate(ev: CreateEvent): void {
    if (watch.has(ev.mint)) return;
    const price = priceFromReserves(
      ev.virtual_sol_reserves,
      ev.virtual_token_reserves,
    );
    watch.set(ev.mint, {
      mint: ev.mint,
      creator: ev.creator,
      bornSlot: ev.slot,
      createPrice: price,
      lastPrice: price,
      realReserveSol: 0,
      buyers: new Set<string>(),
      creatorSold: false,
      completed: false,
      lastTradeSlot: ev.slot,
    });
  }

  function noteTrade(ev: TradeEvent): void {
    let coin = watch.get(ev.mint);
    if (!coin) {
      // We never saw this coin created, so its true age is unknown.
      // Track it for exit pricing if we somehow hold it, but bornSlot is
      // set far in the past so it can never pass the youth entry filter.
      const price = priceFromReserves(
        pickReserve(ev.virtual_quote_reserves, ev.virtual_sol_reserves),
        ev.virtual_token_reserves,
      );
      coin = {
        mint: ev.mint,
        creator: ev.creator,
        bornSlot: Number.NEGATIVE_INFINITY,
        createPrice: price,
        lastPrice: price,
        realReserveSol: 0,
        buyers: new Set<string>(),
        creatorSold: false,
        completed: false,
        lastTradeSlot: ev.slot,
      };
      watch.set(ev.mint, coin);
    }
    const price = priceFromReserves(
      pickReserve(ev.virtual_quote_reserves, ev.virtual_sol_reserves),
      ev.virtual_token_reserves,
    );
    if (price > 0) coin.lastPrice = price;
    coin.realReserveSol = lamportsToSol(
      pickReserve(ev.real_quote_reserves, ev.real_sol_reserves),
    );
    coin.lastTradeSlot = ev.slot;
    if (ev.is_buy) {
      coin.buyers.add(ev.user);
    } else if (ev.user === coin.creator || ev.user === ev.creator) {
      coin.creatorSold = true;
    }
  }

  function noteMark(mark: Mark): void {
    const coin = watch.get(mark.mint);
    if (!coin) return;
    const price = priceFromReserves(
      mark.virtual_quote_reserves,
      mark.virtual_token_reserves,
    );
    if (price > 0) coin.lastPrice = price;
    const reserve = lamportsToSol(mark.real_quote_reserves);
    if (reserve > 0) coin.realReserveSol = reserve;
  }

  function onBatch(_state: unknown, batch: Batch): OrderInput[] {
    const now = batch.slot;

    // 1. Ingest everything the chain told us in this batch.
    for (const ev of batch.events ?? []) {
      if (ev.event === "CreateEvent") noteCreate(ev);
      else if (ev.event === "TradeEvent") noteTrade(ev);
      else if (ev.event === "CompleteEvent") {
        const coin = watch.get(ev.mint);
        if (coin) coin.completed = true;
      }
    }
    for (const mark of batch.marks ?? []) noteMark(mark);

    const positions = batch.account?.positions ?? [];
    const positionByMint = new Map<string, Position>();
    for (const pos of positions) positionByMint.set(pos.mint, pos);

    // Drop held-state for positions that have closed.
    for (const mint of [...held.keys()]) {
      if (!positionByMint.has(mint)) held.delete(mint);
    }

    const orders: OrderInput[] = [];

    // 2. Exits first: freeing slots and cash matters more than entries,
    //    and a mechanical exit should never wait behind a new buy.
    const heldMints = [...positionByMint.keys()].sort();
    for (const mint of heldMints) {
      const pos = positionByMint.get(mint)!;
      let state = held.get(mint);
      if (!state) {
        state = {
          entrySlot: buyOrderSlot.get(mint) ?? now,
          peakRatio: 1,
          lastSellOrderSlot: Number.NEGATIVE_INFINITY,
        };
        held.set(mint, state);
      }

      // Entry price from actual cost basis: lamports paid per raw token.
      const costLamports = Number(pos.cost_lamports);
      const tokenAmount = Number(pos.token_amount);
      const entryPrice =
        costLamports > 0 && tokenAmount > 0
          ? costLamports / tokenAmount
          : 0;
      const coin = watch.get(mint);
      const currentPrice = coin?.lastPrice ?? 0;
      const ratio =
        entryPrice > 0 && currentPrice > 0 ? currentPrice / entryPrice : 0;
      if (ratio > state.peakRatio) state.peakRatio = ratio;

      const holdSlots = now - state.entrySlot;
      const lastTrade = coin?.lastTradeSlot ?? state.entrySlot;
      const quietSlots = now - lastTrade;

      const takeProfitHit = ratio >= 1 + cfg.takeProfit;
      const trailingHit =
        state.peakRatio >= 1 + cfg.trailArm &&
        ratio > 0 &&
        ratio <= state.peakRatio * (1 - cfg.trailDrop);
      const stopLossHit = ratio > 0 && ratio <= 1 - cfg.stopLoss;
      const tooOld = holdSlots > cfg.maxHoldSlots;
      const stale = quietSlots >= cfg.staleSlots;
      const graduated = coin?.completed === true;

      if (
        !takeProfitHit &&
        !trailingHit &&
        !stopLossHit &&
        !tooOld &&
        !stale &&
        !graduated
      ) {
        continue;
      }
      // A sell placed in the last few slots may still be in flight
      // (2-slot latency); do not spam duplicate sells for one position.
      // If it truly failed, the position persists and we retry after
      // this grace window.
      if (now - state.lastSellOrderSlot < 4) continue;

      state.lastSellOrderSlot = now;
      orders.push({
        side: "sell",
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: cfg.sellSlippageBps,
      });
    }

    // 3. Entries. Positions being sold this batch still occupy a slot
    //    until the sell fills, so they count against the cap.
    let openCount = positions.length;
    // Keep a small buffer unspent so transaction fees never strand a
    // position we cannot afford to exit.
    let cashSol = Math.max(
      0,
      lamportsToSol(batch.account?.cash_lamports) - cfg.feeBufferSol,
    );

    if (openCount < cfg.maxPositions && cashSol >= cfg.minOrderSol) {
      const candidates: CoinWatch[] = [];
      for (const coin of watch.values()) {
        const age = now - coin.bornSlot;
        if (age < 0 || age > cfg.maxAgeSlots) continue;
        if (coin.completed || coin.creatorSold) continue;
        if (everBought.has(coin.mint)) continue;
        if (positionByMint.has(coin.mint)) continue;
        const buyerCount = coin.buyers.size;
        if (buyerCount < cfg.minBuyers || buyerCount > cfg.maxBuyers) {
          continue;
        }
        if (coin.realReserveSol < cfg.minReserveSol) continue;
        if (coin.createPrice <= 0 || coin.lastPrice <= 0) continue;
        if (coin.lastPrice > coin.createPrice * cfg.maxPriceMult) continue;
        candidates.push(coin);
      }

      // Deterministic order: deepest real reserve first (most proven
      // demand, least slippage), mint string as the tie-break.
      candidates.sort((a, b) => {
        if (b.realReserveSol !== a.realReserveSol) {
          return b.realReserveSol - a.realReserveSol;
        }
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });

      for (const coin of candidates) {
        if (openCount >= cfg.maxPositions) break;
        // Size: target stake, capped by a fraction of real reserve so
        // we stay under the harness 1%-of-reserve order cap and do not
        // move the curve against ourselves, and capped by free cash.
        const stake = Math.min(
          cfg.stakeSol,
          coin.realReserveSol * cfg.reserveCapFrac,
          cashSol,
        );
        if (stake < cfg.minOrderSol) continue;
        // Round, not floor: float dust would otherwise shave a lamport
        // off stakes like 0.0285 SOL, and the 0.95% reserve cap leaves
        // far more headroom than one lamport.
        const quoteLamports = BigInt(Math.round(stake * LAMPORTS_PER_SOL));
        if (quoteLamports <= 0n) continue;

        orders.push({
          side: "buy",
          mint: coin.mint,
          quote_lamports: quoteLamports,
          max_slippage_bps: cfg.buySlippageBps,
        });
        everBought.add(coin.mint);
        buyOrderSlot.set(coin.mint, now);
        cashSol -= stake;
        openCount += 1;
      }
    }

    // 4. Housekeeping: a 6-hour stream creates far more coins than we
    //    can ever trade. Forget old, unheld coins so memory stays flat;
    //    everBought still prevents re-entering anything we traded.
    if (watch.size > 4000) {
      for (const [mint, coin] of watch) {
        if (watch.size <= 3000) break;
        if (positionByMint.has(mint)) continue;
        if (now - coin.bornSlot > 500) watch.delete(mint);
      }
    }

    return orders;
  }

  return { onBatch };
}
