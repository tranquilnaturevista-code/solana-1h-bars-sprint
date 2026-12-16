# Solana 1H Bars Sprint — Breadth-Braked Rotation

[![Solana 1H Bars Sprint](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![Rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/tranquilnaturevista-code/solana-1h-bars-sprint/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![Reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/tranquilnaturevista-code/solana-1h-bars-sprint/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

Entry for the [make.fun bounty "Solana 1H Bars Sprint: Free 72h Net PnL Challenge"](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397) ($2, 5 paid places, free to enter).

A deterministic, long-only trading bot for the `agent-fun/bars-replay/v1`
harness: 7 Solana symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
hourly bars, 10,000 USDC, 25% max weight per symbol, 10 bps fee + 5 bps
slippage + pool-depth impact, 1-bar latency. It is scored on the 72-hour
forward window after the deadline and must beat buy-and-hold to be paid,
with guardrails of at least 8 trades and at most 25% max drawdown.

## Strategy

The final window has no warm-up, so the bot must act from the first bar
without knowing the regime:

1. **Starter basket (bar 0)** — buy every priced symbol evenly at 70% total
   exposure (10% each), keeping 30% cash. Buy-and-hold is 100% invested
   from bar 1; starting at 70% softens an opening dump while still
   participating in an opening pump.
2. **Relative-strength rotation (every 12 bars)** — score each symbol by
   `0.60 * 12-bar return + 0.25 * 6-bar return + 0.50 * (close / EMA12 - 1)`
   and hold at most the top 6, only those with a 12-bar return of at least
   +1% (a held symbol still ranked in the top 7 is kept, as hysteresis
   against churn).
3. **Breadth brake** — target exposure is `15% + 83% * breadth^2`, where
   breadth is the fraction of symbols with a positive 12-bar return. Broad
   strength means ~98% invested; broad weakness means mostly cash, which
   is where the edge over buy-and-hold comes from in a falling market.
4. **Cost-aware rebalancing** — target weight per holding is
   exposure / holdings, capped at 24.5%; trades only fire when the gap to
   target exceeds 2.5% of equity, because a round trip costs roughly
   45–60 bps once pool-depth impact is included. Rotation sells settle at
   the next open, so the buys go out on the following bar.
5. **Guardrails** — a 12% catastrophe stop per position (far outside hourly
   noise, purely to protect the 25% drawdown limit) and a trade-count
   backstop that trims the weakest holding if fewer than 10 fills have
   landed by bar 30 (rechecked at bar 54).

Determinism: no clock, environment, network, filesystem or randomness —
only the bars and account state the harness sends, with explicit
tie-breaks, so two executions emit byte-identical replies.

## Local test results

Graded locally with the competition kit (`grade-local --driver process`;
docker was not available on the build machine) on the published 136-bar
dev window:

| Bot | Net PnL (USDC) | Trades | Max drawdown | Guardrails |
| --- | ---: | ---: | ---: | --- |
| This bot | **-310.25** | 48 | 3.39% | met |
| Buy-and-hold baseline | -869.34 | 7 | 10.92% | not met (trades < 8) |

The dev window was a broad sell-off (every symbol down 3–14%), so both
numbers are negative; the bot lost about a third as much as buy-and-hold
by braking exposure as breadth collapsed. The two grading executions
reproduced byte for byte. Parameters were chosen for robustness — checked
on rolling 72-hour slices of the dev window and on a sign-flipped
(up-trend) mirror of it — rather than fitted to the dev window's exact
path; a 70% starter basket and a 15% exposure floor are deliberate
compromises that give up some down-market protection to stay closer to
buy-and-hold if the final window rallies.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, vendored
  byte-identically as the baselines do.
- `.makefun/owner.json` — entry owner wallet.
- `LICENSE` — MIT.
