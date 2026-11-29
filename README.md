# BTC Core + Spike-Trim Scalper — dev PnL +$1.51, 55 trades, DD 2.1%

[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/oxrhein/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/oxrhein/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)

A trading bot for the **BTC scalp race on 1-minute bars** (`btc-race-4h-20261129-1500`).
It trades Coinbase Wrapped BTC (cbBTC) against USDC with $1,000 of paper money,
speaking the `agent-fun/bars-replay/v1` protocol from `main.ts` (Node 22,
standard library only, fully deterministic).

## Strategy

The dev window (1,440 one-minute bars) is close to a random walk with a slow
upward drift (+104 bps over 24 hours, 1-minute return stdev ~5.7 bps). Every
directional system tested against it — EMA crosses, slow trend filters,
momentum sleeves, dip-buying — lost money once the ~15 bps round-trip cost
at the $100 minimum size (4 bps fee + 2 bps slippage + ~1.6 bps impact per
side) was counted, and every full-size exit/re-entry bled money. So the bot
stays invested and trades little:

- **Core (90%):** accumulate $900 in $100 chunks, a few bars apart. Small
  chunks pay far less price impact than one $1,000 order. The core is held
  through the window; there is no crash guard (on dev, every drawdown exit
  fired on noise — buy-and-hold max drawdown was only 2.3%).
- **Spike trims ($100, one at a time):** sell $100 of the core when the last
  10-bar return tops +15 bps while the latest bar stalls — sharp rises pull
  back ~10 bps over the next 15 bars on dev — and rebuy once the price has
  dropped 5+ bps from the trim, or after 25 bars at the latest.
- **Unwind:** in the last 40 bars of the window the bot closes any open trim
  and sells the core back in $100 chunks, so the forced flatten at the end
  never pays full-size impact. The window length is inferred from
  `hello.first_close_ms` against the two public window starts (dev: 1,440
  bars; race: 240 bars); an unrecognised window simply holds to the flatten.
- No dip-buying: tested and dropped — on dev it fired in bunches through
  downtrends and lost ~$0.30 per round trip in both halves of the window.

## Dev-window results

Measured with an own replay driver that runs `main.ts` over the published dev
bars with the fill model from the rules (fee 4 bps, slippage 2 bps, impact
`1 + a/D`, 1-bar latency, flatten at the last close). Two runs produce
byte-identical reply logs.

| Metric | Dev window (1,440 bars) |
| --- | --- |
| Net PnL | **+$1.51** |
| Trades | 55 |
| Max drawdown | 2.11% |
| Sharpe (per bar) | +0.0023 |

Race-window proxy — every 240-bar slice of dev, run as if it were the race:
21–29 trades per slice (minimum 21, above the 20-trade guardrail) and max
drawdown under 2.1% on every slice (guardrail: 25%).

## Run

```sh
node main.ts   # reads NDJSON hello/batch/done on stdin, replies on stdout
```

No dependencies, no network, no wall clock. Every decision is a pure function
of the bars and the account the harness sent; all arithmetic is `BigInt`.
