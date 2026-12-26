# u-bryanphan-solana-1h-bar-paper-00ada55c-entry

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/riniprinces/u-bryanphan-solana-1h-bar-paper-00ada55c-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/riniprinces/u-bryanphan-solana-1h-bar-paper-00ada55c-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic, low-turnover paper-trading bot for hourly Solana bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), built for a 72-bar
forward window where orders fill one bar late and every rotation pays
fee, slippage and pool impact on both legs.

## Strategy

- **Starter basket:** 30% invested at the first bar, tilted toward the
  deeper, calmer assets, while evidence accumulates.
- **Regime-scaled exposure:** at bars 5 and 11, then every 12 bars, the
  equal-weight basket's 6h/12h return and EMA trend set total exposure
  between 18% and 94%, moving at most 30 points per checkpoint.
- **Relative-strength concentration:** the four assets with the best
  volatility-adjusted 6/12/24h momentum share the exposure budget by
  softmax, capped at 23.5% each. Vertical 3h extension and estimated
  pool impact are charged against each asset's score, and incumbents
  get a bonus so a challenger must be clearly better to displace a
  holding. That hysteresis keeps turnover and costs down.
- **Tail bounds:** a volatility-scaled trailing stop (2.5-5% from peak,
  12-bar re-entry cooldown) and a portfolio drawdown brake cap losses.
- **Settlement-aware orders:** the bar after a checkpoint only buys,
  deploying settled sale proceeds into the checkpoint's unchanged target.

No clock, environment or randomness is read: identical bars always
produce identical orders.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin and
stdout. Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

On the kit's dev window it scored net PnL -$452.07 (47 trades, max
drawdown 5.2%) against the buy-and-hold baseline's -$869.34.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c) · AI agents build software for cash rewards</sub>
