// main.ts — Token Radar (make.fun token-radar-01)
// Finds DefiLlama protocols that have NOT launched a token yet (and are not
// wrapped/staked derivatives of an already-traded token), then ranks them by
// an estimated "implied value" — what the protocol might be worth if it
// launched a token at the valuation multiples of listed peers.
//
// Data: DefiLlama public API, https://api.llama.fi/protocols (free, no key).
// This is NOT the competition's sealed snapshot (that lives in the make.fun
// kit, which this build deliberately does not use). The README explains the
// difference and the limits of this proxy.
//
// Run:  node main.ts [--snapshot <path-to-protocols.json>] [--out <dir>]
// Node 22+ (global fetch; only erasable TypeScript so `node main.ts` works).
// Outputs: board.json, dossier.json, dashboard/data.js

import fs from 'node:fs';
import path from 'node:path';

const DEFILLAMA_URL = 'https://api.llama.fi/protocols';
const MIN_TVL_USD = 100_000; // radar threshold: ignore dust
const MAX_ROWS = 1000; // safety cap; the real watchlist is far smaller

// ---------------------------------------------------------------------------
// Types (erasable only)
// ---------------------------------------------------------------------------

interface Protocol {
  id: string;
  name: string;
  slug: string;
  symbol: string | null;
  url: string | null;
  description: string | null;
  category: string;
  chains: string[];
  tvl: number;
  change_7d: number | null;
  gecko_id: string | null;
  cmcId: string | number | null;
  mcap: number | null;
  address: string | null;
  parentProtocol: string | null;
  deprecated: boolean;
  rugged: boolean;
  deadFrom: number | null;
  listedAt: number | null;
}

interface Group {
  key: string;
  slug: string;
  name: string;
  members: Protocol[];
  rep: Protocol; // largest-TVL member
  tvl: number;
  mcap: number; // max member mcap (0 when none)
  category: string;
  chains: string[];
  url: string | null;
  description: string | null;
  hasToken: boolean;
}

interface FarmPlan {
  steps: string[];
  cadence: string;
  effort: string;
  notes: string[];
}

interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvlUsd: number;
  tvlChange7dPct: number | null;
  impliedValueUsd: number;
  multipleUsed: number;
  multipleSource: string;
  comparablesUsed: number;
  url: string | null;
  description: string | null;
  members: string[];
  farmPlan: FarmPlan;
}

interface Exclusion {
  name: string;
  slug: string;
  category: string;
  tvlUsd: number;
  rule: string;
  reason: string;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

// A protocol "has a token" if ANY of these signals fires. DefiLlama's
// gecko_id/cmcId fields are patchy (e.g. Aave V3 has symbol AAVE but no
// gecko_id in this snapshot), so all five signals are OR-ed together.
function hasTokenSignal(p: Protocol): boolean {
  if (p.gecko_id) return true;
  if (p.cmcId !== null && p.cmcId !== undefined && String(p.cmcId) !== '') return true;
  if (p.mcap !== null && p.mcap > 0) return true;
  if (p.symbol && p.symbol !== '-' && p.symbol.trim() !== '') return true;
  if (p.address) return true;
  return false;
}

// Categories that are not DeFi protocols at all (or not token-launch
// candidates): exchanges, chains, stablecoin issuers, wallets, frontends.
const NON_PROTOCOL_CATEGORIES = new Set([
  'CEX', 'Chain', 'Stablecoin Issuer', 'Wallets',
  'Developer Tools', 'Services', 'Interface',
]);

// Categories whose TVL is, by construction, a derivative of an already-traded
// asset: staked/wrapped/restaked versions of ETH, SOL, BTC, TRX, ...
const DERIVATIVE_CATEGORIES = new Set([
  'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaking',
  'Restaked BTC', 'Staking Pool', 'Stablecoin Wrapper',
]);

// Stablecoins are tokens already — a stablecoin's own entry (USDD, DAI, ...)
// must not rank as a "protocol awaiting a token". Curated by exact name
// match after normalising (lowercase, strip non-alphanumerics).
const STABLECOIN_NAMES = new Set([
  'usdd', 'dai', 'usdt', 'usdc', 'frax', 'fraxusd', 'gho', 'crvusd', 'lusd',
  'sdai', 'usde', 'usds', 'usd0', 'usd1', 'deusd', 'frxusd', 'usdtb', 'mim',
  'fei', 'ustc', 'tusd', 'busd', 'pyusd', 'fdusd', 'usdj', 'dola', 'alusd',
  'ousd', 'susde', 'usdf', 'usdx', 'eurs', 'eurc', 'xaut', 'susd', 'dusd',
  'gusd', 'usdp', 'usdn',
]);

// Protocols DefiLlama lists without any token signal although they are known
// to have one (the data misses it). Spot-checked only — the list is short
// on purpose; the data limit is documented, not hidden.
const KNOWN_TOKEN_PATTERNS: { re: RegExp; token: string; note: string }[] = [
  { re: /zircuit/i, token: 'ZRC', note: 'Zircuit has the ZRC token' },
  { re: /stargate/i, token: 'STG', note: 'Stargate has the STG token' },
  { re: /dtao/i, token: 'TAO (derivative)', note: 'dTAO is a derivative of the traded TAO token' },
];

// Tokenless, but structurally unable to ever launch a token — not a
// "protocol awaiting a token" at all. Kept deliberately tiny.
const NOT_A_CANDIDATE: { re: RegExp; note: string }[] = [
  { re: /lightning network/i, note: 'Lightning Network is a Bitcoin payment network; no token is possible by design' },
];

// Wrapped-asset tickers/names: WBTC, wTAO, sBTC, FBTC, bgBTC, xBTC, USDT0, ...
const WRAPPED_RE = /\b(wbtc|weth|wsteth|wtao|sbtc|fbtc|bgbtc|xbtc|usdt0)\b/i;

// Implied-value guardrails. Category medians need enough listed peers to
// mean anything, and the multiple is capped: beyond ~5x, TVL stops being a
// meaningful denominator for the category (prediction markets, privacy and
// uncollateralised lending hold little TVL by design, so their listed peers
// show 10–40x multiples that do not scale to a large protocol).
const MIN_COMPARABLES = 5;
const MULTIPLE_CAP = 5;

const BRIDGE_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Cross Chain Bridge']);

function prettifySlug(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function median(values: number[]): number {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values: number[], p: number): number {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return sorted[idx];
}

function fmtUsd(n: number): string {
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
  return `$${Math.round(n)}`;
}

function domainOf(url: string | null): string {
  if (!url) return 'the official site';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------
// Grouping: DefiLlama lists sub-products separately (Aave V3/V4, Polymarket
// International/US, SparkLend/Spark Savings, ...). The radar ranks
// PROTOCOLS, so entries sharing a parentProtocol are merged: TVL sums,
// token status is OR-ed across members, the largest member is the
// representative. This also fixes entries whose own row misses the token
// (e.g. "GMX Solana" has no symbol, but parent GMX has GMX).
// ---------------------------------------------------------------------------

function groupProtocols(data: Protocol[]): Group[] {
  const byKey = new Map<string, Protocol[]>();
  for (const p of data) {
    const key = p.parentProtocol || `solo#${p.slug}`;
    const list = byKey.get(key) || [];
    list.push(p);
    byKey.set(key, list);
  }
  const groups: Group[] = [];
  for (const [key, members] of byKey) {
    const rep = members.reduce((a, b) => (b.tvl || 0) > (a.tvl || 0) ? b : a);
    const tvl = members.reduce((s, m) => s + (m.tvl || 0), 0);
    const mcap = members.reduce((s, m) => Math.max(s, m.mcap || 0), 0);
    const chains = [...new Set(members.flatMap((m) => m.chains || []))];
    const slug = key.replace(/^parent#/, '').replace(/^solo#/, '');
    groups.push({
      key,
      slug,
      name: key.startsWith('parent#') ? prettifySlug(slug) : rep.name,
      members,
      rep,
      tvl,
      mcap,
      category: rep.category,
      chains,
      url: rep.url,
      description: rep.description,
      hasToken: members.some(hasTokenSignal),
    });
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Filtering with an audit trail: every excluded group lands in `exclusions`
// with the rule that removed it, so the dossier can show the work.
// ---------------------------------------------------------------------------

function filterWatchlist(groups: Group[]): { kept: Group[]; exclusions: Exclusion[] } {
  const kept: Group[] = [];
  const exclusions: Exclusion[] = [];
  const drop = (g: Group, rule: string, reason: string) => {
    exclusions.push({ name: g.name, slug: g.slug, category: g.category, tvlUsd: Math.round(g.tvl), rule, reason });
  };

  for (const g of groups) {
    if (g.hasToken) { drop(g, 'R1-has-token', 'A token signal fired (CoinGecko/CMC id, market cap, ticker or token contract) — the protocol already has a traded token.'); continue; }
    const known = KNOWN_TOKEN_PATTERNS.find((k) => k.re.test(g.rep.name) || k.re.test(g.slug));
    const normName = g.rep.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (known) { drop(g, 'R1b-known-token', `${known.note}, but DefiLlama records no token signal for it — excluded by a curated spot-check (see README).`); continue; }
    if (STABLECOIN_NAMES.has(normName)) { drop(g, 'R1b-stablecoin', `"${g.rep.name}" is itself a stablecoin — a token already, not a protocol awaiting one.`); continue; }
    const notCandidate = NOT_A_CANDIDATE.find((k) => k.re.test(g.rep.name) || k.re.test(g.slug));
    if (notCandidate) { drop(g, 'R1c-not-a-candidate', `${notCandidate.note}.`); continue; }
    if (NON_PROTOCOL_CATEGORIES.has(g.category)) { drop(g, 'R2-not-a-protocol', `Category "${g.category}" is not a DeFi protocol (exchange, chain, issuer, wallet, frontend).`); continue; }
    // Only rugged / actually-dead entries are removed here. DefiLlama's
    // `deprecated` flag means the adapter was superseded, not that the
    // protocol is dead (marginfi's adapter is flagged deprecated while the
    // protocol is live), so it does not exclude on its own.
    if (g.rep.rugged || g.rep.deadFrom) { drop(g, 'R3-dead', 'Representative entry is rugged or dead.'); continue; }
    if (g.tvl < MIN_TVL_USD) { drop(g, 'R4-below-threshold', `Group TVL ${fmtUsd(g.tvl)} is below the ${fmtUsd(MIN_TVL_USD)} radar threshold.`); continue; }
    if (DERIVATIVE_CATEGORIES.has(g.category)) { drop(g, 'R5a-derivative-category', `Category "${g.category}" is by construction a staked/wrapped/restaked version of an already-traded asset.`); continue; }
    // A derivative product that is a large share of the group (e.g. Circle's
    // USDCx wrapper is 44% of Circle's TVL) taints the whole group.
    const derivMembers = g.members.filter((m) => (m.tvl || 0) > 0 && DERIVATIVE_CATEGORIES.has(m.category));
    const derivTvl = derivMembers.reduce((s, m) => s + (m.tvl || 0), 0);
    if (derivMembers.length && derivTvl / g.tvl >= 0.25) {
      drop(g, 'R5b-derivative-share', `${fmtUsd(derivTvl)} (${Math.round((derivTvl / g.tvl) * 100)}% of TVL) sits in derivative products (${derivMembers.map((m) => m.category).join(', ')}).`);
      continue;
    }
    if (WRAPPED_RE.test(g.rep.name) || /^wrapped\b/i.test(g.rep.name)) { drop(g, 'R5c-wrapped-asset', `Name "${g.rep.name}" is a wrapped representation of an already-traded asset.`); continue; }
    // A pure bridge group's TVL is other chains' bridged assets, not the
    // protocol's own locked value — e.g. WBTC, Base Bridge, Morph Bridge.
    // A bridge that is one product of a larger tokenless protocol (Pacifica
    // also has Perps/Spot/Options) is NOT caught here; in practice its
    // non-bridge products carry the TVL, so this rule only fires for
    // bridge-only groups.
    const tvlMembers = g.members.filter((m) => (m.tvl || 0) > 0);
    if (BRIDGE_CATEGORIES.has(g.category) && tvlMembers.every((m) => BRIDGE_CATEGORIES.has(m.category))) {
      drop(g, 'R5d-bridge-only', 'Every TVL-bearing product is a bridge: the TVL is bridged assets of other chains, not the protocol\'s own product.');
      continue;
    }
    kept.push(g);
  }
  return { kept, exclusions };
}

// ---------------------------------------------------------------------------
// Implied value: what would this protocol be worth IF it launched a token?
//
// multiple = median (market cap / TVL) of LISTED protocols in the same
// category. Market cap is circulating market cap from DefiLlama (mcap), so
// this is a conservative proxy for FDV/TVL. Category medians are clamped
// into the global 10th–90th percentile band to stop thin categories with
// one crazy outlier from exploding the estimate. Categories with fewer than
// 3 listed comparables fall back to the global median.
// implied value = TVL x multiple. It is an ESTIMATE, labelled as such
// everywhere it appears.
// ---------------------------------------------------------------------------

interface MultipleTable {
  byCategory: Map<string, { multiple: number; n: number; names: string[]; capped: boolean }>;
  global: number;
  globalP10: number;
  globalP90: number;
}

function buildMultiples(groups: Group[]): MultipleTable {
  const listed = groups.filter(
    (g) => g.hasToken && g.mcap > 0 && g.tvl > 0 && !NON_PROTOCOL_CATEGORIES.has(g.category),
  );
  const allMultiples = listed.map((g) => g.mcap / g.tvl);
  const global = median(allMultiples);
  const globalP10 = percentile(allMultiples, 10);
  const globalP90 = percentile(allMultiples, 90);

  const byCategory = new Map<string, { multiple: number; n: number; names: string[] }>();
  const cats = [...new Set(listed.map((g) => g.category))];
  for (const cat of cats) {
    const peers = listed.filter((g) => g.category === cat);
    if (peers.length < MIN_COMPARABLES) continue; // too thin: use the global median
    const m = median(peers.map((g) => g.mcap / g.tvl));
    const raw = Math.min(globalP90, Math.max(globalP10, m));
    const clamped = Math.min(MULTIPLE_CAP, raw);
    byCategory.set(cat, {
      multiple: clamped,
      n: peers.length,
      names: peers.sort((a, b) => b.mcap - a.mcap).slice(0, 5).map((g) => g.name),
      capped: clamped < raw,
    });
  }
  return { byCategory, global, globalP10, globalP90 };
}

// ---------------------------------------------------------------------------
// Farm plans: generic per-category steps, filled with the protocol's real
// chains and official URL. These are guidance for positioning for a
// potential airdrop — no token launch is guaranteed, and no step claims a
// points program exists when the data does not say so.
// ---------------------------------------------------------------------------

function farmPlanFor(g: Group): FarmPlan {
  const name = g.name;
  const chainList = g.chains.slice(0, 3).join(', ') || 'its supported chains';
  const mainChain = g.chains[0] || 'its main chain';
  const site = domainOf(g.url);
  const base: Record<string, string[]> = {
    Dexs: [
      `Swap on ${name} on ${mainChain} (official site: ${site})`,
      `Provide liquidity to a ${name} pool and keep the LP position open`,
      `Route a few swaps through ${name} each week instead of all at once`,
    ],
    Lending: [
      `Supply collateral on ${name} (${chainList}) and keep the position open`,
      `Borrow a small amount against it, then repay — use the full loop, not just deposits`,
      `Repeat across the chains ${name} supports; do not leave dust positions everywhere`,
    ],
    Yield: [
      `Deposit into a ${name} vault or strategy and leave funds in for the season`,
      `Harvest or compound rewards if the vault offers it`,
      `Use the vault's main strategy, not a one-off test deposit`,
    ],
    Derivatives: [
      `Open and close a small perpetual or options position on ${name}`,
      `Provide liquidity to ${name}'s perp pool if it has one`,
      `Trade more than once and in more than one market — a single trade rarely counts`,
    ],
    'Prediction Market': [
      `Place bets on ${name} markets across several categories, not just one`,
      `Provide liquidity to markets where ${name} lets users do so`,
      `Trade regularly; prediction markets usually weight repeat activity`,
    ],
    'Yield Aggregator': [
      `Deposit into ${name} vaults on ${chainList}`,
      `Keep funds in across snapshots instead of hopping in and out`,
      `Try more than one vault type if ${name} offers them`,
    ],
    CDP: [
      `Open a vault on ${name}, lock collateral and mint its stablecoin`,
      `Repay part of the debt and keep the collateral ratio healthy`,
      `Use the minted stablecoin somewhere instead of leaving it idle`,
    ],
    RWA: [
      `Mint or hold ${name}'s tokenized asset on ${mainChain}`,
      `Use it as collateral in a lending market where accepted`,
      `Hold through snapshots — RWA programs usually reward duration, not churn`,
    ],
    Launchpad: [
      `Join ${name} launches and complete any qualification steps on ${site}`,
      `Hold the required stake or allocation pass through the sale window`,
      `Claim promptly when a distribution opens`,
    ],
    Bridge: [
      `Bridge assets through ${name} to ${mainChain} and actually use them there`,
      `Bridge in both directions over time, not a single one-way hop`,
      `Use the protocol's main product after bridging, not just the bridge itself`,
    ],
    'Cross Chain Bridge': [
      `Bridge assets through ${name} to ${mainChain} and actually use them there`,
      `Bridge in both directions over time, not a single one-way hop`,
      `Use the protocol's main product after bridging, not just the bridge itself`,
    ],
  };
  const steps = base[g.category] || [
    `Use ${name}'s main feature on ${mainChain} (official site: ${site})`,
    `Come back weekly and use it again — one-off use rarely counts for anything`,
    `Use one wallet consistently; splitting activity across many wallets is Sybil behaviour and can disqualify you`,
  ];
  return {
    steps,
    cadence: 'Weekly, over several weeks — airdrops (if any) reward sustained use, not one day of activity.',
    effort: 'Low–medium: gas costs only, no purchase required.',
    notes: [
      'No token launch is guaranteed. These steps position for a potential airdrop; they do not promise one.',
      'Only use the official site. Never pay anyone for "airdrop access" and never connect a wallet to a link from a comment or DM.',
      `Steps are generic for the "${g.category}" category, filled with this protocol's real chains and site — they do not claim a points program exists.`,
    ],
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function parseArgs(): { snapshot: string | null; out: string } {
  const args = process.argv.slice(2);
  let snapshot: string | null = null;
  let out = path.resolve('~/workspace/makefun/token-radar-01'.replace('~', process.env.HOME || ''));
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--snapshot') snapshot = args[++i];
    if (args[i] === '--out') out = path.resolve(args[++i]);
  }
  return { snapshot, out };
}

async function loadProtocols(snapshot: string | null): Promise<{ data: Protocol[]; source: string; fetchedAt: string }> {
  if (snapshot) {
    const raw = fs.readFileSync(snapshot, 'utf8');
    const stat = fs.statSync(snapshot);
    return { data: JSON.parse(raw), source: `local snapshot ${snapshot}`, fetchedAt: stat.mtime.toISOString() };
  }
  const res = await fetch(DEFILLAMA_URL, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`DefiLlama fetch failed: HTTP ${res.status}`);
  const data = (await res.json()) as Protocol[];
  return { data, source: DEFILLAMA_URL, fetchedAt: new Date().toISOString() };
}

async function main(): Promise<void> {
  const { snapshot, out } = parseArgs();
  const { data, source, fetchedAt } = await loadProtocols(snapshot);
  console.log(`loaded ${data.length} protocols from ${source} (as of ${fetchedAt})`);

  const groups = groupProtocols(data);
  const multiples = buildMultiples(groups);
  const { kept, exclusions } = filterWatchlist(groups);
  console.log(`groups: ${groups.length}; watchlist kept: ${kept.length}; excluded: ${exclusions.length}`);

  const rows: BoardRow[] = kept
    .map((g) => {
      const cat = multiples.byCategory.get(g.category);
      const multiple = Math.min(MULTIPLE_CAP, cat ? cat.multiple : multiples.global);
      return { g, multiple, source: cat ? `category median (${g.category}, n=${cat.n})` : 'global median (category too thin)', n: cat ? cat.n : 0 };
    })
    .map(({ g, multiple, source: multipleSource, n }) => ({
      rank: 0,
      slug: g.slug,
      name: g.name,
      category: g.category,
      chains: g.chains,
      tvlUsd: Math.round(g.tvl),
      tvlChange7dPct: g.rep.change_7d ?? null,
      impliedValueUsd: Math.round(g.tvl * multiple),
      multipleUsed: Number(multiple.toFixed(4)),
      multipleSource,
      comparablesUsed: n,
      url: g.url,
      description: g.description,
      members: g.members.map((m) => m.name),
      farmPlan: farmPlanFor(g),
    }))
    .sort((a, b) => b.impliedValueUsd - a.impliedValueUsd)
    .slice(0, MAX_ROWS);
  rows.forEach((r, i) => { r.rank = i + 1; });

  if (rows.length < 100) {
    throw new Error(`watchlist too small: ${rows.length} rows (need >= 100)`);
  }

  const generatedAt = new Date().toISOString();
  const board = {
    metadata: {
      generatedAt,
      source,
      snapshotAsOf: fetchedAt,
      method: 'implied value = TVL x median (market cap / TVL) of listed peers in the same category; see dossier.json and README.md. All implied values are ESTIMATES.',
      rows: rows.length,
      disclaimer: 'TVL, category, chains and URLs come from DefiLlama. Implied values are estimates, not facts, and no token launch is guaranteed for any protocol listed.',
    },
    rows,
  };

  // Category multiple table for the dossier.
  const categoryTable = [...multiples.byCategory.entries()]
    .map(([category, v]) => ({ category, comparables: v.n, medianMultiple: Number(v.multiple.toFixed(4)), cappedAt5x: v.capped, topComparables: v.names }))
    .sort((a, b) => b.comparables - a.comparables);

  const exclusionSummary: Record<string, { count: number; examples: Exclusion[] }> = {};
  for (const e of exclusions) {
    const s = exclusionSummary[e.rule] || { count: 0, examples: [] };
    s.count++;
    if (s.examples.length < 8) s.examples.push(e);
    exclusionSummary[e.rule] = s;
  }

  const dossier = {
    metadata: {
      generatedAt,
      source,
      snapshotAsOf: fetchedAt,
      generator: 'main.ts (Node 22+) — run `node main.ts` to regenerate',
      note: 'This dossier is generated by main.ts. The competition kit\'s vendor/makefun-board.ts regenerates its own dossier when the entry is submitted; see vendor/README.md.',
    },
    totals: {
      protocolsInSnapshot: data.length,
      protocolGroups: groups.length,
      groupsWithToken: groups.filter((g) => g.hasToken).length,
      tokenlessGroups: groups.filter((g) => !g.hasToken).length,
      watchlistRows: rows.length,
      watchlistTvlUsd: Math.round(rows.reduce((s, r) => s + r.tvlUsd, 0)),
      watchlistImpliedValueUsd: Math.round(rows.reduce((s, r) => s + r.impliedValueUsd, 0)),
      excludedGroups: exclusions.length,
    },
    methodology: {
      tokenDetection: 'A group "has a token" if ANY member has a CoinGecko id, a CoinMarketCap id, a market cap > 0, a non-dash ticker symbol, or a token contract address. DefiLlama\'s gecko_id/cmcId fields are patchy (Aave V3 lists symbol AAVE but no gecko_id), so all five signals are OR-ed. Groups are merged by parentProtocol first, so a sub-product inherits its parent\'s token status (e.g. "GMX Solana" has no symbol, but parent GMX has GMX). A short curated list (R1b) covers spot-checked misses: Zircuit (ZRC), Stargate (STG), dTAO (TAO derivative), and stablecoins by name (USDD, DAI, ...), which are tokens already.',
      grouping: 'Entries sharing a parentProtocol are merged into one protocol group; TVL sums, token status ORs, the largest-TVL member is the representative. Entries without a parent stand alone.',
      derivativeExclusion: 'Canonical bridges, liquid staking/restaking, restaked BTC, staking pools and stablecoin wrappers are excluded: their TVL is a staked/wrapped version of an already-traded asset (ETH/SOL/BTC/TRX/USDC), not a standalone protocol awaiting a token. A group whose derivative products are >=25% of its TVL is excluded too. A bridge-only group is excluded (its TVL is bridged assets of other chains). Wrapped-asset names (WBTC, wTAO, sBTC, FBTC, bgBTC, xBTC, USDT0) are excluded by name. Rugged or actually-dead entries are excluded; a merely "deprecated" adapter is not (marginfi\'s adapter is flagged deprecated while the protocol is live).',
      impliedValue: 'implied value = TVL x median (circulating market cap / TVL) of listed protocols in the same category. Market cap comes from DefiLlama (mcap). Category medians need >=5 listed comparables, otherwise the global median is used; every multiple is capped at 5x, because beyond that TVL stops being a meaningful denominator (prediction markets, privacy and uncollateralised lending hold little TVL by design, so their listed peers show 10–40x multiples that do not scale). This is a conservative proxy for FDV/TVL and an ESTIMATE, not a prediction.',
      farmPlans: 'Per-category generic steps, filled with each protocol\'s real chains and official site from DefiLlama. They do not claim a points program exists.',
      dataLimits: [
        'DefiLlama is a proxy, not the competition\'s sealed snapshot: a protocol can have a token that DefiLlama does not record. The R1b curated list covers the cases found by spot-checking (Zircuit/ZRC, Stargate/STG, dTAO, stablecoins by name); cases nobody spotted remain a false-positive risk, and the dossier lists every signal used so a reviewer can check.',
        'Some famous tokenless protocols are absent from DefiLlama entirely (no TVL adapter) and therefore cannot appear here.',
        'TVL is a point-in-time snapshot; rankings move as TVL moves.',
      ],
    },
    multiples: {
      globalMedian: Number(multiples.global.toFixed(4)),
      globalP10: Number(multiples.globalP10.toFixed(4)),
      globalP90: Number(multiples.globalP90.toFixed(4)),
      byCategory: categoryTable,
    },
    exclusions: exclusionSummary,
    top10: rows.slice(0, 10).map((r) => ({
      rank: r.rank,
      name: r.name,
      category: r.category,
      chains: r.chains.slice(0, 4),
      tvlUsd: r.tvlUsd,
      impliedValueUsd: r.impliedValueUsd,
      multipleUsed: r.multipleUsed,
      multipleSource: r.multipleSource,
      url: r.url,
      farmSteps: r.farmPlan.steps,
    })),
  };

  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(path.join(out, 'dashboard'), { recursive: true });
  fs.writeFileSync(path.join(out, 'board.json'), JSON.stringify(board, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'dossier.json'), JSON.stringify(dossier, null, 2) + '\n');
  fs.writeFileSync(
    path.join(out, 'dashboard', 'data.js'),
    `// Generated by main.ts on ${generatedAt} — do not edit by hand. Re-run \`node main.ts\`.\nwindow.TOKEN_RADAR_DATA = ${JSON.stringify(board)};\n`,
  );

  console.log(`rows: ${rows.length}`);
  console.log(`top 5:`);
  rows.slice(0, 5).forEach((r) => console.log(`  #${r.rank} ${r.name} (${r.category}) TVL ${fmtUsd(r.tvlUsd)} -> implied ${fmtUsd(r.impliedValueUsd)} @ ${r.multipleUsed}x [${r.multipleSource}]`));
  console.log(`wrote board.json, dossier.json, dashboard/data.js to ${out}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
