# Young-Coin Momentum, Mechanical Exits

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/fiqirealme52-max/PumpSprintDec14Crowd/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/fiqirealme52-max/PumpSprintDec14Crowd/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for pump.fun bonding-curve coins.
It buys only very young coins that already show a small amount of
independent demand, sizes every bet small relative to the curve, and
exits on fixed rules. It makes no attempt to predict which coin moons;
the bet is that disciplined early entry plus fast, mechanical exits
produce frequent round-trips with bounded drawdown on fresh data.

## How it works

Every mint is tracked from its create event: birth slot, create price,
creator, the set of distinct buyers, whether the creator has ever
sold, the latest real reserve, and the latest price
(`virtual_quote_reserves / virtual_token_reserves`, falling back to
SOL reserves).

### Entry — all conditions must hold

- Age at most 20 slots since creation.
- Between 2 and 5 distinct buyers so far: some demand, not yet crowded.
- Price at most 1.27x the create price: the move has not already happened.
- Real reserve at least 2.35 SOL: real money is in the curve.
- The creator has never sold.
- We have never bought this mint before, a position slot is free
  (max 5 open), and cash covers the order.

Candidates are ranked deterministically by real reserve (deepest
first), tie-broken by mint address. Stake targets 0.19 SOL but is
capped at 0.95% of the coin's real reserve — under the harness
1%-of-reserve order cap, and small enough not to move the curve
against ourselves — and by available cash. Orders under 0.02 SOL are
skipped because fees would dominate them. Buy slippage tolerance is
1500 bps.

### Exit — first rule that fires sells the whole position

Entry price comes from the position's actual cost basis
(`cost_lamports / token_amount`); current price comes from the latest
trade or mark.

- Take-profit at +18%.
- Trailing stop: once the position has been up +8%, exit if price
  falls 7% below its peak.
- Stop-loss at -12%.
- Held longer than 50 slots.
- No trade in the coin for 25 slots (stale).
- The bonding curve completes.

Sells use a loose 3000 bps slippage tolerance so exits are not
rejected, and a position is not re-sold within 4 slots of a sell
order while that order may still be in flight (2-slot latency).

## Parameters

All thresholds live in `DEFAULT_PARAMS` in `strategy.ts` and can be
overridden via `createBot(partialParams)` for sweeps: `stakeSol`,
`minOrderSol`, `maxAgeSlots`, `minBuyers`, `maxBuyers`,
`maxPriceMult`, `minReserveSol`, `takeProfit`, `trailArm`,
`trailDrop`, `stopLoss`, `maxHoldSlots`, `staleSlots`,
`reserveCapFrac`, `maxPositions`, `buySlippageBps`, `sellSlippageBps`,
`feeBufferSol`.

## Design notes

- Deterministic: no `Math.random`, no `Date.now`; identical batch
  streams produce identical orders.
- Coins whose create event was never seen are never bought — their
  true age is unknown, and youth is the core of the entry filter.
- A mint is bought at most once, ever; there is no averaging down and
  no re-entry after an exit.
- Old, unheld coins are pruned from tracking so memory stays flat
  over a long stream.
- Exits are evaluated before entries each batch, and positions with a
  sell in flight still count against the 5-position cap until they
  actually close.

## Files

- `strategy.ts` — the bot: `Params`, `DEFAULT_PARAMS`, `createBot`.
- `main.ts` — entrypoint wiring the strategy into the vendor runner.
