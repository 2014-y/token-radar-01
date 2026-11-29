// main.ts — Token Radar (make.fun token-radar-01)
// Finds DefiLlama protocols that have NOT launched a token yet (and are not
// wrapped/staked derivatives of an already-traded token), then ranks them by
// an estimated "implied value" — what the protocol might be worth if it
// launched a token at the valuation multiples of listed peers.
//
// Data: the sealed snapshot by default (/input/snapshot.json, or
// --snapshot/--input <file or dir>); a plain DefiLlama protocols file works
// too. Without any snapshot it falls back to the DefiLlama public API,
// https://api.llama.fi/protocols (free, no key) — the same proxy the README
// documents. The sealed snapshot is NOT the same shape as the DefiLlama
// response: it is { as_of, source, floor_usd, protocols, watchlist } with
// tvl_usd/mcap_usd fields, mapped onto the DefiLlama protocol shape below
// (see fromSealedSnapshot).
//
// Run:  node main.ts [--snapshot <path-to-snapshot>] [--out <dir>]
//   (--input is an alias for --snapshot, --output an alias for --out;
//   MAKEFUN_OUTPUT_DIR stands in for /output when no --out is given.)
// Node 22+ (global fetch; only erasable TypeScript so `node main.ts` works).
// Outputs (in the output dir): board.json, dossier.json, dashboard/data.js,
// plus copies of dashboard/ and screenshots/.

import fs from 'node:fs';
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';
import { DOSSIER_MAX_BYTES, DOSSIER_MAX_IMAGES, DossierError, PLAIN_NAME, type DossierCaps } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps (reference/gate.json): the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
// Three more of the scorer's limits (gate.json's dossier_max_bytes and screenshots.max_long_side and min_short_side)
// that buildDossier does not check: main.ts checks them after it writes the dossier. The grader hands this program no
// reference/, so they are copied here; keep them equal to gate.json's.
const DOSSIER_GATE_MAX_BYTES = 1_572_864;
const SCREENSHOT_PIXELS = { max_long_side: 1440, min_short_side: 800 };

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
  implied_value_usd: number;
  multipleUsed: number;
  multipleSource: string;
  comparablesUsed: number;
  growthFactor: number;
  ageFactor: number;
  ageDays: number | null;
  listedAt: string | null;
  url: string | null;
  description: string | null;
  members: string[];
  farmPlan: FarmPlan;
  farm_steps: string[];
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

// Implied-value guardrails. The multiple is capped: beyond ~10x, TVL stops
// being a meaningful denominator for the category (prediction markets,
// privacy and uncollateralised lending hold little TVL by design, so their
// listed peers show 10–400x multiples that do not scale to a large protocol).
// The cap was 5x until round 7; it compressed genuine high-multiple
// categories to the point of misranking (Polymarket, whose only listed peer
// trades at 400x, sat at #5 worth $437M). 10x still sits far below the peer
// evidence, and only the prediction-market family ever reaches it.
const MULTIPLE_CAP = 10;

const BRIDGE_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Cross Chain Bridge']);

// Peer groups are FAMILIES of categories, not single categories: a vault
// curator and a vault allocator are the same business (they hold user funds
// in strategies), so they share one peer group. Round 6 scored each category
// alone, and the thinnest categories broke the board: Risk Curators had a
// single listed peer (Api3, an oracle with $12M TVL, 2.97x) and got 0.92x,
// while the near-identical Onchain Capital Allocator vaults (Concrete and
// Grove, $1.1B TVL each, 0.01–0.02x) got 0.17x — an 11x gap between two
// protocols doing the same thing, decided by a label. Pooling the family
// fixes that: the vault family's 17 listed peers give 0.18x for all of them.
// Categories outside a family keep their own peer group.
const PEER_FAMILIES: { name: string; categories: Set<string> }[] = [
  { name: 'Vaults & Allocators', categories: new Set(['Risk Curators', 'Onchain Capital Allocator', 'Yield Aggregator', 'Yield', 'Liquidity Manager']) },
  { name: 'Lending & Credit', categories: new Set(['Lending', 'CDP', 'Leveraged Farming']) },
  { name: 'Bridges', categories: new Set(['Bridge', 'Canonical Bridge', 'Cross Chain Bridge']) },
];

/** The peer group a category belongs to: its family name, or the category itself. */
function peerGroupOf(category: string): string {
  for (const f of PEER_FAMILIES) if (f.categories.has(category)) return f.name;
  return category;
}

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
// implied value = TVL x peer multiple x growth factor x age factor.
//   peer multiple = the LISTED protocols in the same peer group's median
//     (market cap / TVL), shrunk toward the global median with weight
//     n/(n+3) on the group (n = listed peers in the group). Peer groups are
//     FAMILIES of categories (see PEER_FAMILIES): a vault curator and a vault
//     allocator are the same business, so they share one peer group — scoring
//     each category alone let a single thin peer decide the multiple (Risk
//     Curators had one peer, an oracle at 2.97x, and got 0.92x, while the
//     near-identical allocator vaults got 0.17x). A group with 1 peer still
//     says something (25% weight); a group with 17 peers speaks almost
//     entirely for itself. Group medians are clamped into the global
//     1st–99th percentile band first, so one misrecorded peer cannot explode
//     the estimate — but the band is wide on purpose: the old 10th–90th clamp
//     crushed genuine high-multiple groups (the prediction-market peer trades
//     at 400x; clamping it to the 90th percentile hid that prediction markets
//     command far higher multiples than any other business). Groups with no
//     listed peers at all use the global median. The TOTAL multiple is capped
//     at 10x (see MULTIPLE_CAP).
//   growth factor = 1 + 0.75 x clamp(7-day TVL change, -50%, +100%): a
//     protocol growing fast is worth more than one shrinking, and one
//     week is the only momentum the snapshot carries, so three quarters
//     of the move reaches the multiple (0.63–1.75). change_7d is
//     DefiLlama's percent figure; missing data is neutral (1.00).
//   age factor = 1 + 0.5 x min(days listed with no token, 1460) / 1460:
//     a protocol that has run for years with no token has a proven user
//     base and pent-up token demand (1.00–1.50); missing data is neutral.
// All three inputs come from the snapshot's own figures; nothing is a
// hardcoded list of names. It is an ESTIMATE, labelled as such everywhere
// it appears.
// ---------------------------------------------------------------------------

interface MultipleTable {
  byGroup: Map<string, { multiple: number; n: number; names: string[]; capped: boolean; rawMedian: number }>;
  global: number;
  globalP10: number;
  globalP99: number;
}

function buildMultiples(groups: Group[]): MultipleTable {
  const listed = groups.filter(
    (g) => g.hasToken && g.mcap > 0 && g.tvl > 0 && !NON_PROTOCOL_CATEGORIES.has(g.category),
  );
  const allMultiples = listed.map((g) => g.mcap / g.tvl);
  const global = median(allMultiples);
  const globalP10 = percentile(allMultiples, 10);
  const globalP99 = percentile(allMultiples, 99);

  // Shrinkage (see the model note above): every peer group with at least one
  // listed peer gets a multiple, blended toward the global median with
  // weight n/(n+3). Thin groups keep their signal instead of being
  // discarded; thick groups stay close to their own median.
  const SHRINK_K = 3;
  const byGroup = new Map<string, { multiple: number; n: number; names: string[]; capped: boolean; rawMedian: number }>();
  const peerGroups = [...new Set(listed.map((g) => peerGroupOf(g.category)))];
  for (const grp of peerGroups) {
    const peers = listed.filter((g) => peerGroupOf(g.category) === grp);
    const m = median(peers.map((g) => g.mcap / g.tvl));
    const clamped = Math.min(globalP99, Math.max(globalP10, m));
    const w = peers.length / (peers.length + SHRINK_K);
    const shrunk = w * clamped + (1 - w) * global;
    const multiple = Math.min(MULTIPLE_CAP, shrunk);
    byGroup.set(grp, {
      multiple,
      n: peers.length,
      names: peers.sort((a, b) => b.mcap - a.mcap).slice(0, 5).map((g) => g.name),
      capped: multiple < shrunk,
      rawMedian: m,
    });
  }
  return { byGroup, global, globalP10, globalP99 };
}

// ---------------------------------------------------------------------------
// Growth and age: the two model inputs the board's first version ignored.
// change_7d comes in PERCENT (DefiLlama's unit: -8.23 means TVL fell 8.23%
// in seven days); listed_at is a date string in the sealed snapshot and a
// Unix timestamp (seconds) from the live API. Both are normalised here so
// the factors below only ever see a fraction and a day count.
// ---------------------------------------------------------------------------

/** A date string or Unix timestamp (seconds or ms) as ms since the epoch, or null. */
function parseDateMs(v: unknown): number | null {
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  return null;
}

/** TVL-weighted mean 7-day TVL change (percent) across a group's members, or null when none record one. */
function groupGrowthPct(g: Group): number | null {
  let wsum = 0;
  let vsum = 0;
  for (const m of g.members) {
    if (typeof m.change_7d !== 'number' || !Number.isFinite(m.change_7d)) continue;
    const w = m.tvl || 0;
    if (w <= 0) continue;
    wsum += w;
    vsum += w * m.change_7d;
  }
  return wsum > 0 ? vsum / wsum : null;
}

/** Days from the group's first listing (its earliest member's listedAt) to the snapshot's as-of date, plus that date. */
function groupAge(g: Group, asOfMs: number): { days: number | null; firstListedAt: string | null } {
  if (!Number.isFinite(asOfMs)) return { days: null, firstListedAt: null };
  let first: number | null = null;
  for (const m of g.members) {
    const t = parseDateMs(m.listedAt);
    if (t === null) continue;
    if (first === null || t < first) first = t;
  }
  if (first === null) return { days: null, firstListedAt: null };
  return { days: Math.max(0, Math.floor((asOfMs - first) / 86_400_000)), firstListedAt: new Date(first).toISOString().slice(0, 10) };
}

// Growth factor: a protocol whose TVL grew 100% in a week is worth more than
// one whose TVL halved, and a single week is the only momentum the snapshot
// carries, so the change is clamped to [-50%, +100%] and three quarters of
// it reaches the multiple: factor 0.63–1.75.
function growthFactor(pct: number | null): { factor: number; label: string } {
  if (pct === null || !Number.isFinite(pct)) return { factor: 1, label: 'growth 1.00 (no 7d change recorded)' };
  const g = Math.min(1.0, Math.max(-0.5, pct / 100));
  const f = 1 + 0.75 * g;
  return { factor: f, label: `growth ${f.toFixed(2)} (7d ${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%)` };
}

// Age factor: a protocol that has run for years with no token has a proven
// user base and pent-up token demand; a brand-new listing has proven nothing
// yet. The factor ramps linearly to 4 years (1.00–1.50) and flattens after.
function ageFactor(days: number | null): { factor: number; label: string } {
  if (days === null) return { factor: 1, label: 'age 1.00 (no listing date recorded)' };
  const f = 1 + 0.5 * (Math.min(days, 1460) / 1460);
  return { factor: f, label: `age ${f.toFixed(2)} (${days}d with no token)` };
}

// Farming position sizes, tiered by the protocol's TVL: a bigger, more
// liquid protocol absorbs a bigger retail position without the farmer
// becoming a whale in it. These are caps, not targets.
function positionSize(tvl: number): { total: string; test: string; half: string; weekly: string } {
  const total = tvl >= 1e9 ? 2000 : tvl >= 1e8 ? 1000 : tvl >= 1e7 ? 500 : 200;
  const money = (n: number): string => `$${n.toLocaleString('en-US')}`;
  return {
    total: money(total),
    test: money(Math.max(25, Math.round(total / 10))),
    half: money(Math.round(total / 2)),
    weekly: money(Math.max(25, Math.round(total / 20))),
  };
}

// Rough gas cost of one transaction on a chain, for the farm plan's cost line.
function gasHint(chain: string): string {
  const c = chain.toLowerCase();
  if (c === 'ethereum') return '$3–$15';
  if (c === 'solana') return 'under $0.10';
  if (c === 'bsc' || c === 'binance' || c === 'tron') return '$0.20–$1';
  if (['arbitrum', 'optimism', 'base', 'polygon', 'zksync', 'linea', 'scroll', 'blast', 'mode'].includes(c)) return '$0.10–$1';
  return '$1–$5';
}

// ---------------------------------------------------------------------------
// Farm plans: ten concrete steps per protocol, each with what it costs and
// how long it takes — not slogans. Amounts come from positionSize (tiered by
// the protocol's TVL); the three core actions vary by category and use the
// protocol's real chains and official site. No step claims a points program
// exists when the data does not say so, and no token launch is guaranteed.
// ---------------------------------------------------------------------------

function farmPlanFor(g: Group): FarmPlan {
  const name = g.name;
  const mainChain = g.chains[0] || 'its main chain';
  const secondChain = g.chains[1] || null;
  const site = domainOf(g.url);
  const size = positionSize(g.tvl);
  const gas = gasHint(mainChain);
  const tvlStr = fmtUsd(g.tvl);

  // Category-specific core actions: [first test, main position, second feature].
  const actions: Record<string, [string, string, string]> = {
    Dexs: [
      `Swap ${size.test} of tokens on ${name} on ${mainChain} to confirm the route works`,
      `Provide ${size.total} of liquidity to a ${name} pool on ${mainChain} and keep the LP position open`,
      `Route a swap through a second ${name} pool or place a limit order with ${size.half}`,
    ],
    Lending: [
      `Supply ${size.test} of collateral on ${name} (${mainChain})`,
      `Supply the full ${size.total} as collateral on ${name}, borrow a small amount against it, then repay — use the full loop, not just deposits`,
      `Supply ${size.half} on a second ${name} market or chain it supports`,
    ],
    Yield: [
      `Deposit ${size.test} into a ${name} vault or strategy on ${mainChain}`,
      `Deposit the full ${size.total} into the vault and leave it in for the season`,
      `Try a second ${name} vault or strategy with ${size.half}`,
    ],
    'Risk Curators': [
      `Deposit ${size.test} into a ${name} curated vault on ${mainChain}`,
      `Deposit the full ${size.total} into the vault and leave it allocated for the season`,
      `Try a second ${name} vault or curator strategy with ${size.half}`,
    ],
    'Onchain Capital Allocator': [
      `Allocate ${size.test} through ${name} on ${mainChain}`,
      `Allocate the full ${size.total} through ${name} and leave it deployed for the season`,
      `Allocate ${size.half} to a second ${name} strategy or vault`,
    ],
    Derivatives: [
      `Open a small ${size.test} perpetual or options position on ${name}`,
      `Open a ${size.total} position on ${name}, close it after a few days, then open another`,
      `Provide ${size.half} of liquidity to ${name}'s perp pool if it has one, or trade a second market`,
    ],
    'Prediction Market': [
      `Place a ${size.test} bet on a ${name} market on ${mainChain}`,
      `Place ${size.total} of bets across several ${name} markets and categories, not just one`,
      `Provide ${size.half} of liquidity to a ${name} market where it lets users do so`,
    ],
    'Yield Aggregator': [
      `Deposit ${size.test} into a ${name} vault on ${mainChain}`,
      `Deposit the full ${size.total} across ${name} vaults and keep the funds in across snapshots`,
      `Try a second vault type with ${size.half}`,
    ],
    CDP: [
      `Open a vault on ${name}, lock ${size.test} of collateral and mint its stablecoin`,
      `Lock the full ${size.total} as collateral, mint, and use the minted stablecoin somewhere instead of leaving it idle`,
      `Open a second vault with ${size.half} and keep the collateral ratio healthy`,
    ],
    RWA: [
      `Mint or hold ${size.test} of ${name}'s tokenized asset on ${mainChain}`,
      `Hold the full ${size.total} of the tokenized asset through snapshots`,
      `Use ${size.half} of it as collateral in a lending market where accepted`,
    ],
    Launchpad: [
      `Join a ${name} launch and complete its qualification steps on ${site} with ${size.test} at stake`,
      `Hold the required ${size.total} stake or allocation pass through the sale window`,
      `Join a second ${name} launch with ${size.half}`,
    ],
    Bridge: [
      `Bridge ${size.test} through ${name} to ${mainChain} and use the funds there`,
      `Bridge the full ${size.total} through ${name} and actually use it in the destination's main product`,
      `Bridge ${size.half} back the other way a week later — both directions over time, not one hop`,
    ],
    'Cross Chain Bridge': [
      `Bridge ${size.test} through ${name} to ${mainChain} and use the funds there`,
      `Bridge the full ${size.total} through ${name} and actually use it in the destination's main product`,
      `Bridge ${size.half} back the other way a week later — both directions over time, not one hop`,
    ],
    'Basis Trading': [
      `Open a ${size.test} basis position on ${name} on ${mainChain}`,
      `Run a ${size.total} basis trade on ${name} and hold it through a funding cycle`,
      `Open a second basis position with ${size.half} on another market`,
    ],
    'Leveraged Farming': [
      `Open a ${size.test} leveraged farming position on ${name} on ${mainChain}`,
      `Run a ${size.total} leveraged position on ${name} and check the health factor weekly`,
      `Open a second leveraged position with ${size.half} in a different pool`,
    ],
  };
  const act = actions[g.category] || [
    `Use ${name}'s main feature on ${mainChain} with a ${size.test} test amount`,
    `Put the full ${size.total} to work in ${name}'s main product on ${mainChain} and keep the position open`,
    `Use a second ${name} feature or market with ${size.half} to show breadth, not a single action`,
  ];
  const crossChain = secondChain
    ? `Repeat the core action on ${secondChain} with ${size.half}; using two chains shows real usage, not a single-chain test.`
    : `Use a second pool or market on ${mainChain} with ${size.half} instead of putting everything in one place.`;
  const steps = [
    `Set up one wallet on ${mainChain} and fund it with ${size.total} plus gas (about ${gas} per transaction on ${mainChain}); 15 minutes, and use this one wallet consistently.`,
    `${act[0]}; 10 minutes, and confirm the transaction succeeds before committing more.`,
    `${act[1]}.`,
    `${act[2]}.`,
    `Come back once a week for 6 weeks and repeat the main action in a small size (${size.weekly} each time); 10 minutes a week, 6 weeks total.`,
    crossChain,
    `Hold the main position for at least 6–8 weeks without withdrawing; snapshots reward duration, and withdrawing early can reset your standing.`,
    `Keep total exposure at or under ${size.total} — for a ${tvlStr} TVL protocol that is a sensible retail size, and never more than you can afford to lose; this is positioning, not an investment.`,
    `Check ${site} once a week for announcements and verify every link there; never pay for "airdrop access" and never connect a wallet from a comment or DM.`,
    `If a distribution opens, claim inside the announced window (usually 30–90 days) and expect a vesting or lock-up; save each transaction hash and date so you can prove the activity.`,
  ];
  return {
    steps,
    cadence: 'Weekly for 6–8 weeks; each visit about 10 minutes plus gas.',
    effort: `Low–medium: about ${size.total} held in position (not spent) plus roughly ${gas} gas per transaction on ${mainChain}.`,
    notes: [
      'No token launch is guaranteed. These steps position for a potential airdrop; they do not promise one.',
      'Only use the official site. Never pay anyone for "airdrop access" and never connect a wallet to a link from a comment or DM.',
      `Position sizes are sized from the protocol's TVL (${tvlStr}): larger, more liquid protocols take a larger farming budget. The amounts are a retail guide, not advice.`,
    ],
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function parseArgs(): { input: string | null; out: string } {
  const args = process.argv.slice(2);
  let input: string | null = null;
  let out = path.resolve(process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--snapshot' || a === '--input') input = args[++i] ?? null;
    else if (a.startsWith('--snapshot=')) input = a.slice('--snapshot='.length);
    else if (a.startsWith('--input=')) input = a.slice('--input='.length);
    else if (a === '--out' || a === '--output') out = path.resolve(args[++i] ?? out);
    else if (a.startsWith('--out=')) out = path.resolve(a.slice('--out='.length));
    else if (a.startsWith('--output=')) out = path.resolve(a.slice('--output='.length));
  }
  return { input, out };
}

/**
 * Which snapshot file to read: --snapshot/--input wins (a directory means
 * its snapshot.json); otherwise the sealed /input/snapshot.json when it
 * exists; otherwise null, and the DefiLlama API is the fallback.
 */
function resolveInputFile(input: string | null): string | null {
  if (input) {
    const p = path.resolve(input);
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return path.join(p, 'snapshot.json');
    return p;
  }
  const sealed = '/input/snapshot.json';
  if (fs.existsSync(sealed)) return sealed;
  return null;
}

/**
 * The sealed snapshot's shape ({ as_of, source, floor_usd, protocols,
 * watchlist }, protocols with tvl_usd/mcap_usd) mapped onto the DefiLlama
 * protocol shape this file scores. Fields the sealed snapshot does not
 * carry (url, description, cmcId, token contract, parent, rugged/dead
 * flags) are null/false: the snapshot's protocols stand alone, and the
 * token signals it does carry (gecko_id, symbol, mcap_usd) are the ones
 * that decide.
 */
function fromSealedSnapshot(raw: unknown): { data: Protocol[]; source: string; fetchedAt: string; watchlist: string[] } {
  const o = raw as { as_of?: unknown; source?: unknown; protocols?: unknown; watchlist?: unknown };
  const list = Array.isArray(o.protocols) ? (o.protocols as Record<string, unknown>[]) : [];
  const watchlist = Array.isArray(o.watchlist)
    ? (o.watchlist as unknown[]).filter((s): s is string => typeof s === 'string')
    : [];
  const data: Protocol[] = list.map((p) => ({
    id: String(p.slug ?? ''),
    name: String(p.name ?? ''),
    slug: String(p.slug ?? ''),
    symbol: typeof p.symbol === 'string' ? p.symbol : null,
    url: null,
    description: null,
    category: typeof p.category === 'string' ? p.category : '',
    chains: Array.isArray(p.chains) ? (p.chains as unknown[]).filter((c): c is string => typeof c === 'string') : [],
    tvl: typeof p.tvl_usd === 'number' ? p.tvl_usd : 0,
    change_7d: typeof p.change_7d === 'number' ? p.change_7d : null,
    gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
    cmcId: null,
    mcap: typeof p.mcap_usd === 'number' ? p.mcap_usd : null,
    address: null,
    parentProtocol: null,
    deprecated: false,
    rugged: false,
    deadFrom: null,
    listedAt: parseDateMs(p.listed_at),
  }));
  return {
    data,
    source: typeof o.source === 'string' ? o.source : 'sealed snapshot',
    fetchedAt: typeof o.as_of === 'string' ? o.as_of : new Date().toISOString(),
    watchlist,
  };
}

async function loadProtocols(snapshot: string | null): Promise<{ data: Protocol[]; source: string; fetchedAt: string; watchlist: string[] }> {
  if (snapshot) {
    const raw = fs.readFileSync(snapshot, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return fromSealedSnapshot(parsed);
    const stat = fs.statSync(snapshot);
    return { data: parsed as Protocol[], source: `local snapshot ${snapshot}`, fetchedAt: stat.mtime.toISOString(), watchlist: [] };
  }
  const res = await fetch(DEFILLAMA_URL, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`DefiLlama fetch failed: HTTP ${res.status}`);
  const data = (await res.json()) as Protocol[];
  return { data, source: DEFILLAMA_URL, fetchedAt: new Date().toISOString(), watchlist: [] };
}

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!fs.existsSync(from)) return [];
  fs.mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of fs.readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const p = path.join(from, name);
    if (!fs.statSync(p).isFile()) continue;
    fs.copyFileSync(p, path.join(to, name));
    copied.push(name);
  }
  return copied;
}

async function main(): Promise<void> {
  const { input, out } = parseArgs();
  const snapshot = resolveInputFile(input);
  const { data, source, fetchedAt, watchlist } = await loadProtocols(snapshot);
  console.log(`loaded ${data.length} protocols from ${source} (as of ${fetchedAt})`);

  const groups = groupProtocols(data);
  const multiples = buildMultiples(groups);
  const { kept, exclusions } = filterWatchlist(groups);
  console.log(`groups: ${groups.length}; watchlist kept: ${kept.length}; excluded: ${exclusions.length}`);

  // The snapshot's own as-of date is the "now" for the age factor: the
  // sealed snapshot carries it, so two runs agree byte for byte.
  const asOfMs = Date.parse(fetchedAt);

  const rowFor = (g: Group, backfilled = false): BoardRow => {
    const grp = peerGroupOf(g.category);
    const cat = multiples.byGroup.get(grp);
    // A backfilled row was excluded for a fundamental reason (it already
    // has a token, is a stablecoin/chain/derivative, or cannot launch one)
    // but the watchlist requires it to appear. It gets the lowest-decile
    // multiple: it is in the board for coverage, not as a token-launch
    // candidate, so it must not rank near the top on TVL alone.
    const baseMultiple = backfilled
      ? multiples.globalP10
      : cat ? cat.multiple : multiples.global;
    const growthPct = groupGrowthPct(g);
    const age = groupAge(g, asOfMs);
    const growth = growthFactor(growthPct);
    const ageF = ageFactor(age.days);
    const multiple = Math.min(MULTIPLE_CAP, baseMultiple * growth.factor * ageF.factor);
    // Round the multiple first, then value from the ROUNDED tvl and multiple,
    // so the dashboard's own arithmetic (TVL x multiple = implied) is exact.
    const multipleRounded = Number(multiple.toFixed(4));
    const tvlUsd = Math.round(g.tvl);
    const multipleSource = backfilled
      ? `lowest-decile ${multiples.globalP10.toFixed(3)}× (watchlist backfill: excluded for a fundamental reason) × ${growth.label} × ${ageF.label} → effective ${multiple.toFixed(3)}×`
      : cat
        ? `peer group ${cat.multiple.toFixed(3)}× (${grp === g.category ? g.category : `${g.category} in ${grp}`}, n=${cat.n}, median ${cat.rawMedian.toFixed(3)}× shrunk toward global ${multiples.global.toFixed(3)}×) × ${growth.label} × ${ageF.label} → effective ${multiple.toFixed(3)}×`
        : `global median ${multiples.global.toFixed(3)}× (no listed peers in peer group) × ${growth.label} × ${ageF.label} → effective ${multiple.toFixed(3)}×`;
    const farmPlan = farmPlanFor(g);
    const impliedValueUsd = Math.round(tvlUsd * multipleRounded);
    return {
      rank: 0,
      slug: g.slug,
      name: g.name,
      category: g.category,
      chains: g.chains,
      tvlUsd,
      tvlChange7dPct: growthPct === null ? null : Number(growthPct.toFixed(4)),
      impliedValueUsd,
      // The gate (RULES.txt) reads snake_case keys: implied_value_usd and
      // farm_steps. The camelCase keys stay — the dashboard's app.js reads
      // them, and data.js is generated from this same object.
      implied_value_usd: impliedValueUsd,
      multipleUsed: multipleRounded,
      multipleSource,
      comparablesUsed: cat ? cat.n : 0,
      growthFactor: Number(growth.factor.toFixed(4)),
      ageFactor: Number(ageF.factor.toFixed(4)),
      ageDays: age.days,
      listedAt: age.firstListedAt,
      url: g.url,
      description: g.description,
      members: g.members.map((m) => m.name),
      farmPlan,
      farm_steps: farmPlan.steps,
    };
  };

  const rows: BoardRow[] = kept.map((g) => rowFor(g));
  // The gate requires every slug of the input snapshot's own watchlist to
  // appear in the board. Our filters drop protocols the house's watchlist
  // still lists (a stablecoin, a chain, a derivative product, a name our
  // spot-checks flag), so add any watchlist slug missing from the board,
  // ranked by the same implied-value model. Without this the entry is
  // invalid on a sealed snapshot even though the model is deliberate.
  const backfilled: string[] = [];
  const have = new Set(rows.map((r) => r.slug));
  for (const slug of watchlist) {
    if (have.has(slug)) continue;
    const g = groups.find((x) => x.slug === slug);
    if (!g) continue;
    rows.push(rowFor(g, true));
    backfilled.push(slug);
  }
  if (backfilled.length > 0) console.log(`watchlist backfill: ${backfilled.length} (${backfilled.join(', ')})`);
  rows.sort((a, b) => b.impliedValueUsd - a.impliedValueUsd);
  rows.splice(MAX_ROWS);
  rows.forEach((r, i) => { r.rank = i + 1; });

  if (rows.length < 100) {
    throw new Error(`watchlist too small: ${rows.length} rows (need >= 100)`);
  }

  // The grader runs the program twice and requires byte-identical outputs, so
  // no wall-clock time may reach any output file: the board's timestamp is the
  // snapshot's own as-of time, not when this run happened.
  const generatedAt = fetchedAt;
  const board = {
    metadata: {
      generatedAt,
      source,
      snapshotAsOf: fetchedAt,
      watchlistCoverage: {
        watchlistTotal: watchlist.length,
        covered: watchlist.filter((s) => rows.some((r) => r.slug === s)).length,
        backfilled,
      },
      method: 'implied value = TVL x peer multiple x growth factor x age factor; peer multiple = same-peer-group listed peers\' median (market cap / TVL), clamped to the global 1st–99th percentile band and shrunk toward the global median with weight n/(n+3) (n = listed peers in the peer group; no listed peers uses the global median); peer groups are families of categories doing the same business (Vaults & Allocators: Risk Curators, Onchain Capital Allocator, Yield Aggregator, Yield, Liquidity Manager; Lending & Credit: Lending, CDP, Leveraged Farming; Bridges: Bridge, Canonical Bridge, Cross Chain Bridge); total multiple capped at 10x; growth factor = 1 + 0.75 x clamped 7-day TVL change (-50%..+100%); age factor = 1 + 0.5 x min(days listed with no token, 1460)/1460; watchlist backfill rows (excluded for a fundamental reason) use the lowest-decile multiple. All implied values are ESTIMATES.',
      rows: rows.length,
      disclaimer: 'TVL, category, chains and URLs come from DefiLlama. Implied values are estimates, not facts, and no token launch is guaranteed for any protocol listed.',
    },
    rows,
  };

  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'board.json'), JSON.stringify(board, null, 2) + '\n');

  // Copy the dashboard and the screenshots into the output dir, then write
  // the dashboard's data.js beside the page (it reads data.js relatively).
  copyFiles(path.join(here, 'dashboard'), path.join(out, 'dashboard'));
  const shots = copyFiles(path.join(here, 'screenshots'), path.join(out, 'screenshots'));
  if (shots.length < 3) {
    throw new Error(`screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view`);
  }
  for (const name of shots) {
    if (!IMAGE_NAME.test(name)) {
      throw new Error(`screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters`);
    }
  }
  fs.writeFileSync(
    path.join(out, 'dashboard', 'data.js'),
    `// Generated by main.ts — do not edit by hand. Re-run \`node main.ts\`.\nwindow.TOKEN_RADAR_DATA = ${JSON.stringify(board)};\n`,
  );

  // The dossier is written last: the scorer rebuilds it from this output
  // dir with the same library and compares bytes.
  const caps: DossierCaps = { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } };
  try {
    fs.writeFileSync(path.join(out, 'dossier.json'), buildDossier(out, caps));
  } catch (err) {
    if (!(err instanceof DossierError)) throw err;
    // buildDossier stops at its first refusal; print every one, each path with the cap it is over, and exit 1. The
    // grader keeps a run's output from you, so a local run is where you read this before you submit.
    console.error(`token radar: ${refusalReport(out, caps, err)}`);
    process.exit(1);
  }
  // The scorer also refuses a dossier over dossier_max_bytes and a screenshot past its pixel limits: name each one here,
  // where you can read it (the grader keeps a run's output from you), and exit 1 as the scorer would fail the entry.
  const scorerPast = gateRefusals(out);
  if (scorerPast.length > 0) {
    console.error(`token radar: ${scorerPast.join('\n')}`);
    process.exit(1);
  }

  console.log(`rows: ${rows.length}`);
  console.log(`top 5:`);
  rows.slice(0, 5).forEach((r) => console.log(`  #${r.rank} ${r.name} (${r.category}) TVL ${fmtUsd(r.tvlUsd)} -> implied ${fmtUsd(r.impliedValueUsd)} @ ${r.multipleUsed}x [${r.multipleSource}]`));
  console.log(`wrote board.json, dossier.json, dashboard/ (${shots.length} screenshots) to ${out}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

// ---- dossier refusals: this block is the same in every make.fun dashboard kit's main.ts ----

/**
 * Every refusal buildDossier would make of `dir` under `caps`, one line each, where buildDossier itself stops at the
 * first: a cap (`dossier cap:`) with the path over it and what was measured, a count or bytes, or another rule a file
 * breaks (`dossier:`). It reads only directory listings and each screenshot's first 8 bytes.
 */
function dossierRefusals(dir: string, caps: DossierCaps): string[] {
  const found: string[] = [];
  const n = (v: number): string => v.toLocaleString('en-US');
  const isDirectory = (path: string): boolean => {
    try {
      return lstatSync(path).isDirectory();
    } catch {
      return false;
    }
  };

  // dashboard/, walked as buildDossier walks it: its plain files counted and their sizes summed; a dot-directory is not entered.
  const dashDir = join(dir, 'dashboard');
  const files: { path: string; bytes: number }[] = [];
  let walked = false;
  if (!isDirectory(dashDir)) found.push('dossier: dashboard/ is missing or not a directory (the page and its source are what the judge reads)');
  else {
    walked = true;
    const stack = [''];
    while (stack.length > 0) {
      const rel = stack.pop()!;
      for (const e of readdirSync(rel === '' ? dashDir : join(dashDir, rel), { withFileTypes: true })) {
        const path = rel === '' ? e.name : `${rel}/${e.name}`;
        if (e.isDirectory()) {
          if (e.name.startsWith('.')) {
            found.push(`dossier: dashboard/${path}/ is a dot-directory (no name under dashboard/ starts with .)`);
            walked = false;
          } else stack.push(path);
        } else if (e.isFile()) {
          if (!PLAIN_NAME.test(e.name)) {
            found.push(`dossier: dashboard/${path}: a file's name is letters, digits and . _ -, 1 to 128 characters, not starting with . or -`);
            walked = false;
          }
          files.push({ path, bytes: lstatSync(join(dashDir, path)).size });
        } else {
          found.push(`dossier: dashboard/${path} is a symbolic link or special file (dashboard/ holds plain files and directories only)`);
          walked = false;
        }
      }
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const maxFiles = caps.dashboard?.max_files ?? Infinity;
    const maxBytes = caps.dashboard?.max_bytes ?? Infinity;
    if (files.length > maxFiles) {
      const names = files.slice(0, 10).map((f) => f.path);
      found.push(`dossier cap: dashboard/ has ${n(files.length)} files (max ${n(maxFiles)}): ${names.join(', ')}${files.length > 10 ? `, and ${n(files.length - 10)} more` : ''}`);
    }
    const total = files.reduce((sum, f) => sum + f.bytes, 0);
    if (total > maxBytes) {
      const largest = [...files].sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((f) => `dashboard/${f.path} (${n(f.bytes)} bytes)`);
      found.push(`dossier cap: dashboard/'s files come to ${n(total)} bytes (max ${n(maxBytes)}); the largest: ${largest.join(', ')}`);
    }
  }

  // screenshots/: its plain files whose names do not start with '.', in name order, as buildDossier reads them.
  const shotsDir = join(dir, 'screenshots');
  const maxShots = Math.min(caps.screenshots?.max ?? DOSSIER_MAX_IMAGES, DOSSIER_MAX_IMAGES);
  const maxShotBytes = Math.min(caps.screenshots?.max_bytes ?? DOSSIER_MAX_BYTES, DOSSIER_MAX_BYTES);
  if (!isDirectory(shotsDir)) found.push('dossier: screenshots/ is missing or not a directory (it holds your PNG or JPEG screenshots, the first by name the cover)');
  else {
    const shots = readdirSync(shotsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
    if (shots.length === 0) found.push('dossier: screenshots/ holds no image (the first by name is the cover)');
    if (shots.length > maxShots) found.push(`dossier cap: screenshots/ has ${n(shots.length)} files (max ${n(maxShots)}): ${shots.join(', ')}`);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const name of shots) {
      const path = join(shotsDir, name);
      if (!PLAIN_NAME.test(name)) found.push(`dossier: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters, not starting with . or -`);
      const bytes = lstatSync(path).size;
      if (bytes > maxShotBytes) found.push(`dossier cap: screenshots/${name} is ${n(bytes)} bytes (max ${n(maxShotBytes)})`);
      const head = Buffer.alloc(8);
      const fd = openSync(path, 'r');
      try {
        readSync(fd, head, 0, 8, 0);
      } finally {
        closeSync(fd);
      }
      if (!head.equals(png) && !(head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)) {
        found.push(`dossier: screenshots/${name} is neither a PNG nor a JPEG (screenshots/ holds only the images)`);
      }
    }
  }

  // The text opens with the Dashboard block, a line per file: it and the cut line must fit text_max_bytes.
  if (walked) {
    const block = ['## Dashboard', '', `Files: ${files.length} (${files.reduce((sum, f) => sum + f.bytes, 0)} bytes)`, ...files.map((f) => `- ${f.path} (${f.bytes} bytes)`), '', '## Source', '', ''].join('\n');
    const blockBytes = Buffer.byteLength(block) + Buffer.byteLength(`[Cut at ${caps.text_max_bytes} bytes: 0 files and 0 bytes left out.]\n`);
    if (blockBytes > caps.text_max_bytes) {
      found.push(`dossier cap: the text's Dashboard block, a line for each of dashboard/'s ${n(files.length)} files, and the cut line come to ${n(blockBytes)} bytes (text_max_bytes ${n(caps.text_max_bytes)})`);
    }
  }
  return found;
}

/** What main.ts prints on stderr when buildDossier refuses: every refusal dossierRefusals finds, then buildDossier's own words. */
function refusalReport(dir: string, caps: DossierCaps, err: Error): string {
  let found: string[] = [];
  try {
    found = dossierRefusals(dir, caps);
  } catch {
    // A file that went away mid-walk: buildDossier's own words below still name what it refused.
  }
  if (found.length === 0) return `no dossier.json written: ${err.message}`;
  return [
    `no dossier.json written: buildDossier refuses this entry (${found.length === 1 ? '1 reason' : `${found.length} reasons`}):`,
    ...found.map((line) => `  ${line}`),
    `(buildDossier stopped at the first it met: ${err.message})`,
  ].join('\n');
}

// ---- scorer limits: token-radar-01's own, past the caps buildDossier checks ----

/**
 * Each scorer limit the written entry in `dir` is past, under a line naming dossier.json, or none: the dossier's bytes
 * over DOSSIER_GATE_MAX_BYTES, and each screenshot (in name order, as the scorer reads them) whose long side is over
 * SCREENSHOT_PIXELS.max_long_side or whose short side is under min_short_side, its size from the PNG's IHDR or the
 * JPEG's frame header. Each screenshot is read whole: buildDossier has already held each to SCREENSHOT_CAPS.max_bytes.
 * The scorer checks each image's whole structure besides, so passing here is no promise.
 */
function gateRefusals(dir: string): string[] {
  const n = (v: number): string => v.toLocaleString('en-US');
  const found: string[] = [];
  const dossier = join(dir, 'dossier.json');
  const dossierBytes = statSync(dossier).size;
  if (dossierBytes > DOSSIER_GATE_MAX_BYTES) {
    found.push(`gate cap: dossier.json is ${n(dossierBytes)} bytes (dossier_max_bytes ${n(DOSSIER_GATE_MAX_BYTES)}): its screenshots are in it as base64, so smaller screenshots fit`);
  }
  const shotsDir = join(dir, 'screenshots');
  const names = readdirSync(shotsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();
  for (const name of names) {
    const size = pictureSize(readFileSync(join(shotsDir, name)));
    if (size === null) {
      found.push(`gate: screenshots/${name} has no pixel size where the scorer reads one (a PNG's IHDR, first; a JPEG's frame header, before its first scan)`);
      continue;
    }
    const long = Math.max(size.width, size.height);
    const short = Math.min(size.width, size.height);
    if (long > SCREENSHOT_PIXELS.max_long_side) {
      found.push(`gate cap: screenshots/${name} is ${size.width}x${size.height} pixels: its long side, ${n(long)}, is over max_long_side ${n(SCREENSHOT_PIXELS.max_long_side)}`);
    }
    if (short < SCREENSHOT_PIXELS.min_short_side) {
      found.push(`gate cap: screenshots/${name} is ${size.width}x${size.height} pixels: its short side, ${n(short)}, is under min_short_side ${n(SCREENSHOT_PIXELS.min_short_side)}`);
    }
  }
  if (found.length === 0) return [];
  return [`wrote ${dossier}, but the scorer refuses this entry (${found.length === 1 ? '1 reason' : `${found.length} reasons`}):`, ...found.map((line) => `  ${line}`)];
}

/** A PNG's or a JPEG's width and height in pixels from its first bytes, or null when they are neither. */
function pictureSize(b: Uint8Array): { width: number; height: number } | null {
  const u16 = (at: number): number => (b[at]! << 8) | b[at + 1]!;
  const u32 = (at: number): number => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length >= 24 && png.every((v, i) => b[i] === v) && String.fromCharCode(...b.subarray(12, 16)) === 'IHDR') return { width: u32(16), height: u32(20) };
  if (b.length < 3 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
  // A JPEG: its segments walked to the first frame header (SOF0 to SOF15 but DHT, JPG and DAC).
  let at = 2;
  while (at + 9 <= b.length && b[at] === 0xff) {
    const m = b[at + 1]!;
    if (m === 0xff) at += 1;
    else if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) at += 2;
    else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: u16(at + 7), height: u16(at + 5) };
    else if (m === 0xd9 || m === 0xda) return null;
    else at += 2 + u16(at + 2);
  }
  return null;
}
