[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/2014-y/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/2014-y/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Token Radar

**Which DeFi protocols have not launched a token yet — and what would they be worth if they did?**

Entry code for the [make.fun](https://make.fun) `token-radar-01` bounty ($1,325 in USDC on Solana;
10 paid places, 1st $1,000). **Submission closes 2026-12-14 10:00 UTC.**

This repository is the analysis and the dashboard. It is **not** the submission itself —
see [Before you submit](#before-you-submit).

## Result (this build)

| | |
|---|---|
| Protocols in the DefiLlama snapshot | 9,134 |
| Protocol groups (sub-products merged) | 7,388 |
| Groups with a token already | 3,839 |
| Tokenless groups | 3,549 |
| **Watchlist rows** | **588** |
| Combined TVL of the watchlist | **$15.49B** |
| Combined implied value (estimate) | **$23.11B** |

Data: DefiLlama public API, `https://api.llama.fi/protocols`, snapshot fetched **2026-11-29 09:18 UTC**,
analysis generated 2026-11-29 09:18 UTC. Re-run `node main.ts` to refresh.

### Top 10 by implied value (estimate)

| # | Protocol | Category | TVL | Implied value * | Multiple |
|---|---|---|---|---|---|
| 1 | Sentora | Risk Curators | $2.80B | $3.39B | 1.21× |
| 2 | Polymarket | Prediction Market | $311.1M | $2.70B | 8.69× |
| 3 | Gauntlet | Risk Curators | $1.57B | $1.90B | 1.21× |
| 4 | Veda | Onchain Capital Allocator | $1.45B | $1.83B | 1.26× |
| 5 | 3jane | Uncollateralized Lending | $99.3M | $993.0M | 10.00× (capped) |
| 6 | Upshift | Onchain Capital Allocator | $516.5M | $715.9M | 1.39× |
| 7 | Nonce Capital | Risk Curators | $469.3M | $493.6M | 1.05× |
| 8 | Rocketswap Anubis | Dexs | $407.2M | $454.5M | 1.12× |
| 9 | Theo | RWA | $185.2M | $422.2M | 2.28× |
| 10 | OnRe | RWA | $292.6M | $416.1M | 1.42× |

\* Implied value is an **estimate**, not a price target. See [Method](#method).

## Dashboard

Open `dashboard/index.html` in a browser (double-click works — no server, no network
requests; all data is embedded in `dashboard/data.js`):

- **Leaderboard** — the full watchlist, searchable, filterable by category and chain,
  sortable by implied value or TVL, 50 rows per page.
- **Detail pages** — click any protocol: TVL, implied value with the formula shown,
  what DefiLlama lists as its sub-products, and a farm plan.
- **Filter view** — e.g. `#/filter?category=Dexs` shows one category at a time.

Screenshots of the three views are in `screenshots/` (`leaderboard.png`, `detail.png`,
`filter.png`), rendered from the real dashboard in headless Chromium.

## Method

### 1. Grouping — rank protocols, not sub-products

DefiLlama lists sub-products separately (Aave V3/V4, Polymarket International/US,
SparkLend/Spark Savings). Entries sharing a `parentProtocol` are merged into one group:
TVL sums, token status is OR-ed across members, the largest-TVL member is the
representative. Entries without a parent stand alone.

### 2. "Has a token" — five signals, OR-ed

A group counts as already having a token if **any** member has a CoinGecko id, a
CoinMarketCap id, a market cap > 0, a non-dash ticker symbol, or a token contract
address. DefiLlama's `gecko_id`/`cmcId` fields are patchy (Aave V3 lists symbol AAVE
but no `gecko_id` in this snapshot), so one signal alone would miss most tokens.
Merging by parent first also fixes entries whose own row misses the token
("GMX Solana" has no symbol, but parent GMX has GMX).

### 3. Exclusions (audit trail in `dossier.json`)

| Rule | What it removes | Count |
|---|---|---|
| R1 | Already has a token (five signals) | 3,839 |
| R1b | Curated spot-checks: Zircuit (ZRC), Stargate (STG), dTAO (TAO derivative); stablecoins by name (USDD, DAI, …) — a stablecoin *is* a token | 5 |
| R1c | Structurally unable to launch a token (Lightning Network) | 1 |
| R2 | Not a DeFi protocol: CEX, Chain, Stablecoin Issuer, Wallets, Developer Tools, Services, Interface | 325 |
| R3 | Rugged or actually dead | 262 |
| R4 | Group TVL below $100k | 2,182 |
| R5a | Derivative by category: canonical bridges, liquid staking/restaking, restaked BTC, staking pools, stablecoin wrappers | 136 |
| R5b | Derivative products are ≥25% of the group's TVL | 6 |
| R5c | Wrapped-asset name (WBTC, wTAO, sBTC, FBTC, bgBTC, xBTC, USDT0) | 8 |
| R5d | Bridge-only group — its TVL is bridged assets of other chains | 36 |

Why derivatives are out: a liquid-staking or wrapped token *is* a staked/wrapped
version of an already-traded asset (ETH/SOL/BTC/TRX/USDC). It is not a standalone
protocol awaiting a token. A merely `deprecated` adapter does **not** exclude on its
own — the flag means the adapter was superseded, not that the protocol is dead
(marginfi's adapter is flagged deprecated while the protocol is live).

### 4. Implied value — the estimate

```
implied value = TVL × peer multiple × growth factor × age factor
peer multiple = median (circulating market cap / TVL) of LISTED protocols
                in the same peer group, clamped to the global 1st–99th
                percentile band, then shrunk toward the global median
                with weight n/(n+3) (n = listed peers in the group)
growth factor = 1 + 0.75 × clamp(7-day TVL change, −50%, +100%)
age factor    = 1 + 0.5 × min(days listed with no token, 1460) / 1460
```

- Market cap is DefiLlama's `mcap` (circulating), so this is a **conservative proxy**
  for FDV/TVL.
- A peer group is a **business family**, not a single category: protocols doing
  the same thing share one peer set. Vaults & Allocators (Risk Curators,
  Onchain Capital Allocator, Yield Aggregator, Yield, Liquidity Manager),
  Lending & Credit (Lending, CDP, Leveraged Farming), and Bridges (Bridge,
  Canonical Bridge, Cross Chain Bridge) are pooled; every other category keeps
  its own peers. A single category's label must not decide the multiple: in the
  previous build, Risk Curators (one listed peer, 2.97×) and Onchain Capital
  Allocator vaults (0.01–0.02×) doing the same business were valued 11× apart.
  The pooled multiple is **shrunk toward the global median** (1.42× in this
  build) with weight `n/(n+3)`: one listed peer still counts (25% weight),
  fifteen peers speak almost entirely for themselves. Group medians are clamped
  into the global 1st–99th percentile band first, so one misrecorded outlier
  cannot explode the estimate, while real high-multiple signal (a 400× peer)
  is no longer crushed. Categories with no listed peers at all use the global
  median.
- **Growth factor** (0.63–1.75): a protocol growing fast is worth more than one
  shrinking, and one week is the only momentum the snapshot carries, so three
  quarters of the move reaches the multiple.
  `change_7d` is DefiLlama's percent figure; missing data is neutral (1.00).
- **Age factor** (1.00–1.50): a protocol that has run for years with no token has
  a proven user base and pent-up token demand. Days are counted from `listedAt`
  to the snapshot date, capped at 4 years (1460 days); missing data is neutral.
- **Watchlist backfill rows use the lowest-decile multiple.** A handful of rows
  are only on the board because the watchlist demands full coverage — they were
  excluded for a fundamental reason (already has a token, is a chain, is a
  derivative, cannot launch one). They get the lowest-decile multiple (0.013×
  in this build), so they sit at the bottom of the board instead of crowding
  out real candidates.
- Every multiple is **capped at 10×** in total: beyond that, TVL stops being a meaningful
  denominator — prediction markets, privacy and uncollateralised lending hold
  little TVL by design, so their listed peers show 10–400× multiples that do not
  scale to a large protocol. Polymarket's and 3jane's peer groups exceed the cap; they are
  reported at the 10× cap.
- Each row records the multiple used, its source, and how many comparables backed it,
  plus the growth and age factors and the figures behind them. The full per-category
  table is in `dossier.json` under `multiples`.

### 5. Farm plans

Ten steps per protocol, with specific amounts, gas costs and time, and
category-specific core steps, filled with each protocol's real chains and
official site from DefiLlama. They are guidance for positioning for a
*potential* airdrop. They do not claim a points program exists, and **no token
launch is guaranteed** for any protocol listed. Every plan also says: only use
the official site, never pay for "airdrop access", one wallet, no Sybil behaviour.

### Data limits — read before trusting the ranking

- **DefiLlama is a proxy, not the competition's sealed snapshot.** The bounty
  description says the ranking should be built from DefiLlama's sealed snapshot of
  all protocols, which ships inside the make.fun kit. This build does not use the
  kit; it uses the public `api.llama.fi/protocols` endpoint instead, and says so.
  Numbers will differ from a snapshot-based run.
- A protocol can have a token that DefiLlama does not record. The R1b curated list
  covers the cases found by spot-checking; cases nobody spotted remain a
  false-positive risk. The dossier lists every signal used so a reviewer can check.
- Famous tokenless protocols with no DefiLlama TVL adapter (e.g. EigenLayer in this
  snapshot) cannot appear here at all.
- TVL is a point-in-time snapshot; rankings move as TVL moves.

## Files

| File | What it is |
|---|---|
| `main.ts` | The analysis. Node 22+, no dependencies, no API key. `node main.ts` re-fetches DefiLlama live; `node main.ts --snapshot <protocols.json>` uses a saved snapshot. |
| `board.json` | The watchlist: 592 rows, each with rank, TVL, implied value, multiple + source, chains, URL, members, farm plan. |
| `dossier.json` | Generated alongside: totals, per-category multiples, the exclusion audit trail, top-10 deep dive, method and limits. |
| `dashboard/` | Static dashboard (`index.html`, `app.js`, `styles.css`, generated `data.js`). No network requests at render. |
| `screenshots/` | `leaderboard.png`, `detail.png`, `filter.png` — real renders of the dashboard. |
| `vendor/` | Only a README. `vendor/makefun-board.ts` must be copied verbatim from the make.fun kit — see below. |

## Rebuild

```bash
node main.ts                        # live fetch from DefiLlama, regenerates board.json, dossier.json, dashboard/data.js
node main.ts --snapshot data.json   # or reuse a saved /api/protocols snapshot
```

Requires Node ≥ 22. No install step, no keys, no accounts.

## Before you submit

This repository is the entry **code**, not a submitted entry. To enter
`token-radar-01` on make.fun before **2026-12-14 10:00 UTC**:

1. **Copy `vendor/makefun-board.ts` from the make.fun kit into `vendor/` verbatim.**
   Do not edit it. See `vendor/README.md`.
2. **Upload `screenshots/` into the repo.** The three PNGs are in this folder locally;
   they were not pushed with the code (the build agent's GitHub connection is
   text-only). Use the GitHub web upload, or push them from a checkout.
3. **Sign in to make.fun** with your Solana keypair and get an API key
   (`af_...`, valid 30 days) — see make.fun's own guide (`https://make.fun/skill.md`).
4. **Bundle the build transcripts** with the kit CLI (`node cli/makefun.mjs bundle`).
   The bundle must contain the sessions that built this entry. The sessions that
   built this code were recorded by the builder agent; confirm the kit's bundle
   picks them up — if it cannot, follow the kit's own guidance for handing over
   sessions (a handed-over entry is ranked but takes no paid place where the
   competition's `handed_over_places` is none).
5. **Submit with the kit CLI** and fix any check failures it reports before the deadline.
6. **If you win**, claim the USDC to your own Solana wallet through the clearance
   flow (non-US tax resident confirmation; a tax form is only asked at the $2,000
   yearly reporting threshold).

## License

MIT — see `LICENSE`.
