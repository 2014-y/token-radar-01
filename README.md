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
| **Watchlist rows** | **589** |
| Combined TVL of the watchlist | **$15.49B** |
| Combined implied value (estimate) | **$25.07B** |

Data: DefiLlama public API, `https://api.llama.fi/protocols`, snapshot fetched **2026-11-29 05:14 UTC**,
analysis generated 2026-11-29 05:14 UTC. Re-run `node main.ts` to refresh.

### Top 10 by implied value (estimate)

| # | Protocol | Category | TVL | Implied value * | Multiple |
|---|---|---|---|---|---|
| 1 | Sentora | Risk Curators | $2.79B | $4.72B | 1.69× |
| 2 | Gauntlet | Risk Curators | $1.57B | $2.68B | 1.71× |
| 3 | Veda | Onchain Capital Allocator | $1.45B | $2.42B | 1.67× |
| 4 | Polymarket | Prediction Market | $312.6M | $1.56B | 5.00× (capped) |
| 5 | Upshift | Onchain Capital Allocator | $516.4M | $928.2M | 1.80× |
| 6 | Nonce Capital | Risk Curators | $468.5M | $693.1M | 1.48× |
| 7 | Rocketswap Anubis | Dexs | $406.5M | $447.0M | 1.10× |
| 8 | Mellow Protocol | Onchain Capital Allocator | $218.5M | $431.4M | 1.97× |
| 9 | RockawayX | Risk Curators | $264.2M | $409.8M | 1.55× |
| 10 | OnRe | RWA | $292.6M | $408.3M | 1.40× |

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
| R4 | Group TVL below $100k | 2,181 |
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
                in the same category
growth factor = 1 + 0.5 × clamp(7-day TVL change, −50%, +100%)
age factor    = 1 + 0.5 × min(days listed with no token, 1460) / 1460
```

- Market cap is DefiLlama's `mcap` (circulating), so this is a **conservative proxy**
  for FDV/TVL.
- A category median needs **≥5 listed comparables**, otherwise the global median
  (1.43× in this build) is used.
- **Growth factor** (0.75–1.50): a protocol growing fast is worth more than one
  shrinking, but one week is noisy, so only half the move reaches the multiple.
  `change_7d` is DefiLlama's percent figure; missing data is neutral (1.00).
- **Age factor** (1.00–1.50): a protocol that has run for years with no token has
  a proven user base and pent-up token demand. Days are counted from `listedAt`
  to the snapshot date, capped at 4 years (1460 days); missing data is neutral.
- Every multiple is **capped at 5×** in total: beyond that, TVL stops being a meaningful
  denominator — prediction markets, privacy and uncollateralised lending hold
  little TVL by design, so their listed peers show 10–40× multiples that do not
  scale to a large protocol. Polymarket's category median exceeds the cap; it is
  reported at the 5× cap.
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
