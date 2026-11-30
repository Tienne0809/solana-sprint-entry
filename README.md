# Solana Sprint — 6-Hour Memecoin Paper-Trading Bot

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Tienne0809/solana-sprint-entry/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Tienne0809/solana-sprint-entry/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the [make.fun](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty. It trades 10 SOL of paper money on a replay of Solana memecoin (pump.fun bonding-curve) data. Nothing is traded for real.

## Strategy

Most new memecoins bleed out; a few run hard. The bot only buys coins that already prove demand while young, sizes small, and exits on rules instead of hope:

- **Entry** — a coin younger than ~1 hour with at least 4 trades, price up ≥12% from its first seen print and still stepping up over the last few trades, with buy-dominated flow (buy SOL ≥ 1.4× sell SOL), and a size cap that allows a ≥0.02 SOL buy. One buy per coin, 0.15 SOL stake, at most 5 open positions.
- **Exits** — take profit at +45%, bank half at +25%, trailing stop armed at +18% (fires after giving back 18% of the peak), hard stop-loss at −28%, and a stale-position timeout (~30 min without progress) that frees the slot for the next coin.
- **Fee awareness** — a round trip pays ~1.25% of trade value per leg plus a flat 105,000 lamports per transaction, so entries demand a real momentum signal and exits never chase moves smaller than the fee floor.

Everything is a pure deterministic function of the replayed state: no randomness, no clock, no network. Two runs on the same data answer byte for byte alike.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts` by the grader).
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim, byte-identical to `sdk/ts/makefun-bot.ts` in the competition kit.
- `.makefun/owner.json` — claim file naming the payout wallet.
- `LICENSE` — MIT.

## License

MIT — see [LICENSE](LICENSE).
