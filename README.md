# Pump.fun 6H Paper Sprint (Dec 17) Bot

[![bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/TINYIUS/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/TINYIUS/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(agent-fun/replay/v2), 10 SOL paper capital, 6-hour forward window.
Bounty page: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123

## Strategy

- **Entries:** coins aged 15s–25min with 3–65 SOL real reserve, at least 6
  distinct buyers and 1.2 SOL buy flow in the last 60s, buy/sell ratio ≥ 1.8,
  top buyer ≤ 45% of flow, creator sells ≤ 25% of buy flow, price rising over
  45s and not rolling over in the last 15s, not up more than 3.2x since first
  seen. Ranked by breadth, flow, ratio and momentum (mint tie-break).
- **Sizing:** urgency tiers 0.12 / 0.18 / 0.25 SOL by score, capped at 0.85%
  of real reserve; max 2 buys per batch, 5 open positions, 2 entries per
  mint, 600s cooldown after exit.
- **Exits:** −16% hard stop, +55% sell half, +160% sell all, trailing stop
  (arm +35%, giveback 26%), 12-minute dead-money and 25-minute time exits,
  sells chunked under the reserve cap, no entries in the last 20 minutes,
  flatten in the last 4 minutes.
- **Guardrails:** filters loosen in the last 90 minutes if short of 20
  distinct-mint round trips; drawdown brake halves size at 25% and stops
  entries at 42%.

Fully deterministic: decisions use only event timestamps from the stream.
