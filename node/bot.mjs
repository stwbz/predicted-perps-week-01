// Cooldown-gated symmetric momentum perps bot for predicted-perps-week-01 (Node 22+, stdlib only).
// Runs on your own machine during the seven-day race, tagging every race order
// mf1.<commit8>.<n>: MA4/MA12 signal at 0.2% either way gated by the MA12/MA24 long trend,
// 5% of equity per symbol, 45-minute flip cooldown per symbol, take profit +1.0% and stop loss -0.5% per position, flat below
// 99,500 equity. The Python bot in python/main.py mirrors these defaults.
//
// Uses real predicted.gg OpenAPI endpoints only: GET /v1/account, GET /v1/positions,
// and POST /v1/orders (with required asset_class="crypto" and time_in_force="gtc").
// Prices come from Hyperliquid's public API, with no key, unless you set PRICE_FEED_URL,
// REFERENCE_PRICES or REFERENCE_PRICE: predicted.gg sends no market prices.
//
// Required environment variables (never commit keys):
//   PREDICTED_API_URL or CT_API_URL  Base URL of the predicted.gg API (default "https://api.predicted.gg")
//   CT_API_KEY                       API key for your bound predicted.gg agent
//   RACE_COMMIT8                     First 8 hex chars of your submitted git commit SHA
// Optional environment variables:
//   TRADE_SYMBOLS                    Comma-separated symbols (default "BTC-PERP.HYPERLIQUID,ETH-PERP.HYPERLIQUID,SOL-PERP.HYPERLIQUID")
//   PRICE_FEED_URL                   External JSON price endpoint (supports "{symbol}" placeholder)
//   REFERENCE_PRICES                 JSON map or "SYM=PRICE,..." caller-supplied prices
//   REFERENCE_PRICE                  Single-symbol fallback reference price
//   POLL_INTERVAL_SEC                Seconds between strategy ticks (default "60": 12 prices take 11 minutes)
//   MAX_POSITION_FRAC                Max equity fraction per symbol (default "0.05": 5% of equity per symbol)
//   ONCE                             Set to "1" to run a single evaluation cycle and exit

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
// What one unit of quantity is worth at a price of 1.
const UNIT_MULTIPLIER = 1;
// Decimals a partial sell is rounded down to; a full close sends the exact quantity held.
const QTY_DECIMALS = 2;
// How far the fast average must sit from the slow one, as a fraction, before the bot acts.
const SIGNAL_THRESHOLD = 0.002;
// Long-trend filter: the 12-sample average must sit at least this far (0.2%) from
// the 24-sample average in the signal's direction, else the target is flat.
const LONG_TREND_THRESHOLD = 0.002;
const LONG_TREND_FAST = 12;
const LONG_TREND_SLOW = 24;
// Per-position exits, measured from the entry price the bot recorded when it
// opened or added to the position: take profit at +1.0% in the position's
// favour, stop loss at -0.5% against it. Either one forces that symbol flat.
const TAKE_PROFIT_FRAC = 0.01;
const STOP_LOSS_FRAC = 0.005;
// Equity floor: below 99,500 every target goes flat (about -0.5% from 100,000).
const EQUITY_FLOOR = 99500;
// v14 anti-churn: 45-minute flip cooldown per symbol (TP/SL/floor exits
// exempt); hysteresis exit threshold 0.4% vs 0.2% entry. Price reads queued
// one coin at a time; 429/truncated reads bounded backoff, orders never retry.
const FLIP_COOLDOWN_SEC = 45 * 60;
const EXIT_SIGNAL_THRESHOLD = 0.004;
const PRICE_QUEUE_SPACING_MS = 350;
// Default position cap: 5% of equity per symbol (v14, back from 15%).
const DEFAULT_MAX_POSITION_FRAC = 0.05;

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  // Small payloads, no gzip; 429 from the public price source backs off.
  let last;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return await res.json();
      last = new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      if (res.status !== 429) throw last;
      const retryAfter = Number(res.headers.get('retry-after')) || 0;
      await new Promise((r) => setTimeout(r, Math.max(retryAfter * 1000, 2000 * (attempt + 1))));
    } catch (err) {
      if (err.message?.startsWith('HTTP ') && !err.message.startsWith('HTTP 429')) throw err;
      last = err; // truncated/network read: bounded backoff, reads only
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw last;
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

/** Your own price for `symbol`, from PRICE_FEED_URL, REFERENCE_PRICES or REFERENCE_PRICE. */
async function ownPrice(state, symbol) {
  if (state.priceFeedUrl) {
    const doc = await fetchJson(state.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol)));
    const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return state.referencePrices.get(symbol) ?? state.referencePrice;
}

/** Public prices from Hyperliquid l2Book, one small payload per coin; a coin that fails alone is skipped. */
async function fetchPublicPrices(symbols) {
  const prices = new Map();
  for (const [idx, symbol] of symbols.entries()) {
    if (idx) await new Promise((r) => setTimeout(r, PRICE_QUEUE_SPACING_MS));
    const coin = symbol.match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1];
    if (!coin) continue;
    try {
      const book = await fetchJson('https://api.hyperliquid.xyz/info', { method: 'POST', body: JSON.stringify({ type: 'l2Book', coin }) });
      const mid = (Number(book.levels[0][0].px) + Number(book.levels[1][0].px)) / 2;
      if (Number.isFinite(mid) && mid > 0) prices.set(symbol, mid);
    } catch { /* skip only this coin */ }
  }
  if (prices.size === 0) throw new Error('no Hyperliquid l2Book prices');
  return prices;
}

/**
 * MA4/MA12 momentum gated by the long trend (MA12 vs MA24); null until 24 prices.
 * Long (+1) needs MA4 >0.2% above MA12 AND MA12 >0.2% above MA24; short (-1)
 * needs both mirrored. Anything else is flat (0): positions are only taken in
 * the long trend's direction.
 */
function computeSignal(closes) {
  // v14: MA12/MA24 long-trend gate restored after the 28 Dec churn audit;
  // returns [signal, maDiff] for flip hysteresis. Null until 24 prices.
  if (closes.length < LONG_TREND_SLOW) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(closes.slice(-4));
  const slow = mean(closes.slice(-12));
  const trend = mean(closes.slice(-LONG_TREND_SLOW));
  if (slow <= 0 || trend <= 0) return [0, 0];
  const diff = (fast - slow) / slow;
  const trendDiff = (slow - trend) / trend;
  if (diff > SIGNAL_THRESHOLD && trendDiff > LONG_TREND_THRESHOLD) return [1, diff];
  if (diff < -SIGNAL_THRESHOLD && trendDiff < -LONG_TREND_THRESHOLD) return [-1, diff];
  return [0, diff];
}

/** True when an open position hits its take-profit (+1.0%) or stop-loss (-0.5%). */
function exitTriggered(qty, entryPrice, price) {
  if (!qty || !entryPrice || entryPrice <= 0 || price <= 0) return false;
  const move = (price - entryPrice) / entryPrice;
  if (qty > 0) return move >= TAKE_PROFIT_FRAC || move <= -STOP_LOSS_FRAC;
  return move <= -TAKE_PROFIT_FRAC || move >= STOP_LOSS_FRAC;
}

/** A quantity rounded down to QTY_DECIMALS, as the decimal string an order takes. */
function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

async function step(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      {
        qty: Number(p.qty ?? 0),
        qtyText: String(p.qty ?? '0'),
      },
    ]),
  );

  const { symbols } = state;
  let publicPrices = null;
  state.feedFailed = false;
  if (state.usePublicPrices) {
    try {
      publicPrices = await fetchPublicPrices(symbols);
      if (publicPrices.size < symbols.length) state.feedFailed = true;
    } catch (err) {
      state.feedFailed = true;
      console.error(`[${new Date().toISOString()}] price source failed, entries frozen: ${err.message}`);
      return;
    }
  }

  for (const symbol of symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    let price;
    let why = 'no price';
    try {
      price = publicPrices ? publicPrices.get(symbol) : await ownPrice(state, symbol);
    } catch (err) {
      why = `price feed failed (${err.message})`;
    }
    if (!price) {
      console.warn(`[${new Date().toISOString()}] ${symbol} skipped this cycle: ${why}`);
      continue;
    }

    // Failed ticks never touch the buffer (v14): only successful prices append.
    const last = state.history.get(symbol);
    const hist = last ? last.prices : [];
    hist.push(price);
    if (hist.length > 64) hist.shift();
    state.history.set(symbol, { at: Date.now(), prices: hist });

    const sig = computeSignal(hist);
    let signal = sig ? sig[0] : null;
    const maDiff = sig ? sig[1] : 0;
    if (equity < EQUITY_FLOOR) signal = 0; // di bawah lantai 99.500: semua target flat
    // A position this bot did not open (e.g. after a restart) gets the first
    // price seen as its reference, so TP/SL still bound it.
    if (pos.qty !== 0 && !state.entryPrices.has(symbol)) state.entryPrices.set(symbol, price);
    const forceFlat = exitTriggered(pos.qty, state.entryPrices.get(symbol), price);
    if (forceFlat) signal = 0; // target untung +1,0% / stop rugi -0,5% tercapai: tutup
    if (signal === null) continue; // Just started: hold what is open until there is a signal.
    if (pos.qty !== 0 && signal !== 0 && (pos.qty > 0) !== (signal > 0) && Math.abs(maDiff) <= EXIT_SIGNAL_THRESHOLD && !forceFlat && equity >= EQUITY_FLOOR) continue;
    if (Date.now() - (state.lastOrderAt.get(symbol) ?? 0) < FLIP_COOLDOWN_SEC * 1000 && signal !== 0 && !forceFlat) continue;
    if (state.feedFailed && signal !== 0 && Math.abs(equity * state.maxPosFrac * signal) > Math.abs(pos.qty * price) && !forceFlat) continue;
    const unitValue = price * UNIT_MULTIPLIER;
    const currentValue = pos.qty * unitValue;
    const targetNotional = equity * state.maxPosFrac * signal; // long/short simetris, 0 = flat
    const deltaNotional = targetNotional - currentValue;
    if (Math.abs(deltaNotional) < equity * 0.01 && !forceFlat) continue;

    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    let orderRequest;
    if (deltaNotional > 0) {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: deltaNotional.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    } else {
      const sellQty = targetNotional === 0 && pos.qty > 0 ? pos.qtyText : floorQty(Math.abs(deltaNotional) / unitValue);
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIME_IN_FORCE,
      };
    }

    let accepted;
    try {
      accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
    } catch (err) {
      // Refused: the market is closed, say, or has left the list. The other symbols still get their turn.
      console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
      continue;
    }
    state.lastOrderAt.set(symbol, Date.now());
    if (targetNotional === 0) state.entryPrices.delete(symbol);
    else if (pos.qty === 0 || (pos.qty * targetNotional > 0 && Math.abs(targetNotional) > Math.abs(currentValue))) {
      state.entryPrices.set(symbol, price); // opened or added: TP/SL from here
    }
    const orderStatus = accepted.order?.status ?? 'accepted';
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
    console.log(`[${new Date().toISOString()}] ${orderRequest.side} ${sizeDesc} ${symbol} id=${clientOrderId} order=${orderId} status=${orderStatus}`);
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? 'BTC-PERP.HYPERLIQUID,ETH-PERP.HYPERLIQUID,SOL-PERP.HYPERLIQUID')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 60);
  const maxPosFrac = Math.min(0.25, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC ?? String(DEFAULT_MAX_POSITION_FRAC))));
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  // Whatever you set wins: the public source is read only when none of the three is there.
  const usePublicPrices = !priceFeedUrl && !process.env.REFERENCE_PRICES?.trim() && referencePrice === null;
  const runOnce = process.env.ONCE === '1';

  const state = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    pollSec,
    maxPosFrac,
    usePublicPrices,
    priceFeedUrl,
    referencePrices,
    referencePrice,
    // Starts at the clock, so a restarted bot never reuses a client_order_id (predicted.gg refuses a reused one).
    seq: Math.floor(Date.now() / 1000),
    history: new Map(),
    // Entry price recorded when this bot opened/added; TP/SL measure from it.
    entryPrices: new Map(),
    lastOrderAt: new Map(),
    feedFailed: false,
  };
  console.log(`Starting predicted-perps-week-01 bot (asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, symbols=${symbols.join(',')}, commit8=${commit8}, maxPosFrac=${maxPosFrac})`);

  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
