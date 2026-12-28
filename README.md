# predicted-perps-week-01

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/stwbz/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/stwbz/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Symmetric long/short momentum bot for crypto perpetuals on predicted.gg: MA4/MA12 signal with a 0.2% threshold gated by the long trend, at most 5% of equity per symbol, per-position take-profit/stop-loss, and an equity floor at 99,500 that forces the book flat.

## Run it

```sh
CT_API_KEY=<your predicted.gg api key> RACE_COMMIT8=<first 8 hex of the submitted commit> python3 python/main.py
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=50xvw0ff&utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>

## Strategy

- Traded symbols are only BTC-PERP.HYPERLIQUID, ETH-PERP.HYPERLIQUID and SOL-PERP.HYPERLIQUID.
- The signal compares a 4-sample moving average with a 12-sample one over 60-second Hyperliquid mids: long above +0.2%, short below -0.2%, flat in between.
- Long-trend gate restored in v14 after the 28 Dec churn audit (fees were 95% of the loss): entries also need MA12 more than 0.2% from MA24 in the signal direction, after 24 samples. Chosen over raising the signal threshold to 0.4-0.5% because the audit showed flips against the prevailing trend, which the gate blocks directly while keeping the 0.2% entry sensitivity.
- Anti-churn: 45-minute cooldown per symbol after any order before a new entry or flip (take-profit, stop-loss and equity-floor exits exempt), and flip hysteresis: reversing an open position needs the opposite MA diff beyond 0.4%, wider than the 0.2% entry threshold.
- Price feed: Hyperliquid l2Book reads are queued one coin at a time with 429/truncation backoff (order placement never retries); a failed or partial feed freezes new entries, and failed ticks never reset the MA buffer.
- Position size is capped at 5% of equity per symbol (MAX_POSITION_FRAC default 0.05, back from 15% in v14, identical in the Python and Node bots), bounded by the per-position exits and the equity floor below.
- Per-position exits from the entry price recorded when the bot opened or added: take profit at +1.0% in the position's favour, stop loss at -0.5% against it; either forces that symbol flat. A position found open after a restart uses the first price seen as its reference.
- Below 99,500 equity every target goes flat, a stop of roughly -0.5% from the 100,000 start.
- Race orders carry the tag `mf1.<commit8>.<n>`, and PREDICTED.json in the repository root binds the agent through its signed receipt.
- The sandbox entrypoint copies PREDICTED.json to /output/PREDICTED.json and nothing else; the live bot runs on your own machine, reading CT_API_KEY from the local environment and never from the repository.
