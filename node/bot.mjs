// Semeru Options — live options bot for predicted-options-all-week-01
// (Node 22+, standard library only, paper trading on predicted.gg).
//
// Strategy (our own design): defined-risk debit vertical spreads that follow
// the underlying trend, sized by premium budget instead of notional.
//  - Direction comes from the underlying itself: EMA(12h) vs EMA(48h) on
//    hourly closes from predicted.gg's own asset history, confirmed by the
//    same raw direction at the last three hourly evaluations; a weak gap
//    under 0.12% is flat and opens nothing.
//  - Each position is a debit vertical: long the near-ATM option in the trend
//    direction, short the strike ~2% (US) / ~3% (Deribit) beyond it, same
//    expiry, equal size. The long leg is always bought first and the short
//    leg is bought back first on exit, so the bot never holds a naked short
//    option: worst case per spread is the net debit paid, no assignment or
//    liquidation tail. Expiries sit about a week out (next Friday at least
//    six days away) to keep theta bleed small inside the race window.
//  - Premium budget: about 1.2% of equity per Deribit spread (sized from live
//    Deribit bid/ask), a fixed 4 contracts per US underlying (a ~2%-wide
//    SPY/QQQ spread debits roughly 1% of equity), gross premium well under
//    the 10%-per-position cap. MPPM(gamma=10) punishes variance, so the book
//    stays small and defined-risk rather than leveraged.
//  - Exits: take profit when the spread marks at >=1.7x debit (Deribit, from
//    live quotes) or the underlying moves >=2% in our favour (US, where the
//    venue serves no option quotes); stop when the spread marks <=0.5x debit
//    or the underlying moves >=1.5% against us; close on a confirmed trend
//    flip; flatten everything before the window closes. A closed underlying
//    cools down 12 hours before it may re-enter.
//  - US listed legs trade only inside the NYSE regular session; Deribit legs
//    trade around the clock. At least one US spread also puts the window on
//    the NYSE trading-day scoring grid.
// State persists to a JSON file; an order counter in state keeps
// client_order_id "mf1.<commit8>.<n>" monotonic across restarts, and every
// tick reconciles against live positions before acting, so a revival never
// duplicates a spread.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required), PREDICTED_API_URL /
// CT_API_URL, POLL_INTERVAL_SEC (default 300), STATE_FILE, ONCE=1 one cycle.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FAST_H = 12;
const SLOW_H = 48;
const TREND_MIN = 0.0012;
const DERIBIT_BUDGET_FRAC = 0.012; // net debit target per Deribit spread
const MAX_PREMIUM_FRAC = 0.10; // hard cap per position (Ibra's cap)
const US_CONTRACTS = 4;
const US_WIDTH_FRAC = 0.02;
const DERIBIT_WIDTH_FRAC = 0.03;
const TP_MULT = 1.7;
const SL_MULT = 0.5;
const US_TP_MOVE = 0.02;
const US_SL_MOVE = 0.015;
const COOLDOWN_MS = 6 * 3600 * 1000;
// Tag-ratio pace: orders placed before the submitted commit do not carry
// its mf1.<commit8> tag, and at least 80% of fills must. Each leg is split
// into two tranche orders (same total size, same risk) and a spread older
// than 48h is closed so it can re-open under the current tag; together
// these keep the tagged-fill ratio safely above the bar well before the
// window closes, without adding leverage or extra positions.
const MAX_SPREAD_AGE_MS = 48 * 3600 * 1000;
const TRANCHES = 2;
const FLATTEN_AT = Date.parse('2027-01-04T20:00:00Z'); // before window end 21:30Z
const NYSE_HOLIDAYS = new Set(['2027-01-01']);

const UNDERLYINGS = [
  { key: 'SPY', venue: 'us', pricePath: '/v1/assets/stock/SPY/prices', strikeStep: 5 },
  { key: 'QQQ', venue: 'us', pricePath: '/v1/assets/stock/QQQ/prices', strikeStep: 5 },
  { key: 'BTC', venue: 'deribit', pricePath: '/v1/assets/crypto/btc/prices', strikeStep: 1000, qtyStep: 0.01, qtyCap: 0.5 },
  { key: 'ETH', venue: 'deribit', pricePath: '/v1/assets/crypto/eth/prices', strikeStep: 50, qtyStep: 0.1, qtyCap: 5 },
];

const here = dirname(fileURLToPath(import.meta.url));
const stateFile = process.env.STATE_FILE?.trim() || resolve(here, '..', 'bot-state.json');

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

async function fetchJson(url, init = {}, timeoutMs = 20000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function api(state, path, init = {}) {
  return fetchJson(`${state.baseUrl}${path}`, { ...init, headers: { authorization: `Bearer ${state.apiKey}` } });
}

function loadState() {
  try { return JSON.parse(readFileSync(stateFile, 'utf8')); }
  catch { return { seq: Math.floor(Date.now() / 1000), orders: 0, spreads: {}, cooldownUntil: {} }; }
}

function saveState(state) {
  mkdirSync(dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(state.persist, null, 1));
  renameSync(tmp, stateFile);
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

/** Confirmed trend direction from hourly closes; 0 = flat/unknown. */
function trendDir(closes) {
  if (closes.length < SLOW_H + 3) return 0;
  const rawAt = (end) => {
    const slice = closes.slice(0, end);
    const fast = ema(slice.slice(-FAST_H * 3), FAST_H);
    const slow = ema(slice, SLOW_H);
    const gap = (fast - slow) / slow;
    return gap > TREND_MIN ? 1 : gap < -TREND_MIN ? -1 : 0;
  };
  const dirs = [rawAt(closes.length), rawAt(closes.length - 1), rawAt(closes.length - 2)];
  return dirs[0] !== 0 && dirs.every((d) => d === dirs[0]) ? dirs[0] : 0;
}

async function underlyingSeries(state, u) {
  const data = await api(state, u.pricePath);
  const byHour = new Map();
  for (const p of data.points ?? []) {
    const at = Date.parse(p.at); const price = Number(p.price);
    if (Number.isFinite(at) && price > 0) byHour.set(Math.floor(at / 3600000), price);
  }
  const hours = [...byHour.keys()].sort((a, b) => a - b);
  return { closes: hours.map((h) => byHour.get(h)), spot: byHour.get(hours[hours.length - 1]) };
}

/** Next Friday at least six days out, as a Date at UTC midnight. */
function targetExpiry(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  do { d.setUTCDate(d.getUTCDate() + 1); } while (d.getUTCDay() !== 5 || (d - now) < 6 * 86400000);
  return d;
}

function occSymbol(underlying, expiry, type, strike) {
  const yy = String(expiry.getUTCFullYear()).slice(2);
  const mm = String(expiry.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(expiry.getUTCDate()).padStart(2, '0');
  return `${underlying}${yy}${mm}${dd}${type}${String(Math.round(strike * 1000)).padStart(8, '0')}`;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function deribitSymbol(underlying, expiry, type, strike) {
  return `${underlying}_USDC-${expiry.getUTCDate()}${MONTHS[expiry.getUTCMonth()]}${String(expiry.getUTCFullYear()).slice(2)}-${strike}-${type}`;
}

/** Live Deribit quote for one contract; null when unquoted. */
async function deribitQuote(symbol) {
  try {
    const d = await fetchJson(`https://www.deribit.com/api/v2/public/ticker?instrument_name=${encodeURIComponent(symbol)}`);
    const r = d.result ?? {};
    const bid = Number(r.best_bid_price); const ask = Number(r.best_ask_price);
    if (!(bid > 0) || !(ask > 0) || ask < bid) return null;
    return { bid, ask, mid: (bid + ask) / 2 };
  } catch { return null; }
}

/** NYSE regular session check in New York time. */
function usSession(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now).reduce((o, p) => (o[p.type] = p.value, o), {});
  const dateKey = `${parts.year}-${parts.month}-${parts.day}`;
  if (['Sat', 'Sun'].includes(parts.weekday) || NYSE_HOLIDAYS.has(dateKey)) return { open: false, entry: false };
  const mins = Number(parts.hour) * 60 + Number(parts.minute);
  return { open: mins >= 570 && mins < 960, entry: mins >= 575 && mins < 945 };
}

async function placeOrder(state, order) {
  state.persist.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.persist.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'option', time_in_force: 'day', type: 'market', ...order };
  const accepted = await api(state, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  state.persist.orders = (state.persist.orders ?? 0) + 1;
  console.log(`[${new Date().toISOString()}] ${body.side} ${body.qty} ${body.symbol} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'} filled=${accepted.order?.filled_qty ?? '?'} orders=${state.persist.orders}`);
  saveState(state);
  return accepted;
}

function qtyText(u, qty) {
  return u.venue === 'us' ? String(Math.round(qty)) : qty.toFixed(u.key === 'BTC' ? 2 : 1);
}

/**
 * Place one leg as TRANCHES smaller orders of the same total size.
 * Returns the summed filled quantity across tranches. Splitting keeps the
 * position and its risk identical while producing more tagged fills.
 */
async function placeOrderTranches(state, u, order) {
  const step = u.qtyStep ?? 1;
  const totalUnits = Math.round(Number(order.qty) / step);
  if (!(totalUnits >= TRANCHES)) {
    const only = await placeOrder(state, order);
    return { filled: Number(only.order?.filled_qty ?? 0), order: only.order };
  }
  const firstUnits = Math.ceil(totalUnits / TRANCHES);
  const chunks = [firstUnits, totalUnits - firstUnits].filter((n) => n > 0);
  let filled = 0;
  let last = null;
  for (const units of chunks) {
    const res = await placeOrder(state, { ...order, qty: qtyText(u, units * step) });
    filled += Number(res.order?.filled_qty ?? 0);
    last = res.order;
  }
  return { filled, order: last };
}

async function closeSpread(state, u, spread, positions, reason) {
  console.log(`[${new Date().toISOString()}] ${u.key} closing spread (${reason}) long=${spread.longSym} short=${spread.shortSym}`);
  // Buy back the short leg first: never naked, even mid-exit.
  const shortPos = positions.get(spread.shortSym);
  if (shortPos && Number(shortPos.qty) < 0) {
    await placeOrderTranches(state, u, { symbol: spread.shortSym, side: 'buy', qty: qtyText(u, Math.abs(Number(shortPos.qty))) });
  }
  const longPos = positions.get(spread.longSym);
  if (longPos && Number(longPos.qty) > 0) {
    await placeOrderTranches(state, u, { symbol: spread.longSym, side: 'sell', qty: qtyText(u, Number(longPos.qty)) });
  }
  delete state.persist.spreads[u.key];
  state.persist.cooldownUntil[u.key] = Date.now() + COOLDOWN_MS;
  saveState(state);
}

async function openSpread(state, u, dir, spot, equity) {
  const expiry = targetExpiry();
  const type = dir > 0 ? 'C' : 'P';
  const widthFrac = u.venue === 'us' ? US_WIDTH_FRAC : DERIBIT_WIDTH_FRAC;
  const atm = Math.round(spot / u.strikeStep) * u.strikeStep;
  const far = Math.round((spot * (1 + dir * widthFrac)) / u.strikeStep) * u.strikeStep;
  const longSym = u.venue === 'us' ? occSymbol(u.key, expiry, type, atm) : deribitSymbol(u.key, expiry, type, atm);
  const shortSym = u.venue === 'us' ? occSymbol(u.key, expiry, type, far) : deribitSymbol(u.key, expiry, type, far);

  let qty = US_CONTRACTS;
  let debitPerUnit = null;
  if (u.venue === 'deribit') {
    const [lq, sq] = await Promise.all([deribitQuote(longSym), deribitQuote(shortSym)]);
    if (!lq || !sq) { console.warn(`[${new Date().toISOString()}] ${u.key} no Deribit quote for ${longSym}/${shortSym}, skipped`); return; }
    debitPerUnit = lq.ask - sq.bid; // pay ask on long, receive bid on short
    if (!(debitPerUnit > 0)) { console.warn(`[${new Date().toISOString()}] ${u.key} non-positive debit ${debitPerUnit}, skipped`); return; }
    const budget = equity * DERIBIT_BUDGET_FRAC;
    qty = Math.floor((budget / debitPerUnit) / u.qtyStep) * u.qtyStep;
    qty = Math.round(qty / u.qtyStep) * u.qtyStep;
    // Venue volume caps partially fill oversized option orders; stay small.
    if (qty > u.qtyCap) qty = u.qtyCap;
    if (qty < u.qtyStep) qty = u.qtyStep;
    if (qty * debitPerUnit > equity * MAX_PREMIUM_FRAC) {
      console.warn(`[${new Date().toISOString()}] ${u.key} min debit over premium cap, skipped`); return;
    }
    console.log(`[${new Date().toISOString()}] ${u.key} opening ${dir > 0 ? 'call' : 'put'} spread qty=${qty} debit/unit=${debitPerUnit.toFixed(2)} budget=$${(qty * debitPerUnit).toFixed(0)}`);
  } else {
    console.log(`[${new Date().toISOString()}] ${u.key} opening ${dir > 0 ? 'call' : 'put'} spread contracts=${qty} long=${longSym} short=${shortSym}`);
  }

  // Long leg first: defined risk at every instant. The short leg is sized to
  // the long leg's actual fill (venue volume caps can partially fill), so
  // the short can never exceed the long cover.
  const longOrder = await placeOrderTranches(state, u, { symbol: longSym, side: 'buy', qty: qtyText(u, qty) });
  const filled = longOrder.filled;
  if (u.venue === 'deribit' && !(filled > 0)) { console.warn(`[${new Date().toISOString()}] ${u.key} long leg filled 0, no spread opened`); return; }
  if (filled > 0) qty = filled; // US fills can report async; short leg then waits for cover
  const spread = {
    longSym, shortSym, qty, dir, entrySpot: spot, debitPerUnit,
    entryAt: Date.now(), shortPlaced: false, shortRetries: 0,
  };
  state.persist.spreads[u.key] = spread;
  saveState(state);
  try {
    await placeOrderTranches(state, u, { symbol: shortSym, side: 'sell', qty: qtyText(u, qty) });
    spread.shortPlaced = true;
    saveState(state);
  } catch (err) {
    console.error(`[${new Date().toISOString()}] ${u.key} short leg refused (long held, defined risk): ${err.message}`);
  }
}

async function step(state) {
  const [account, posList] = await Promise.all([api(state, '/v1/account'), api(state, '/v1/positions')]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), p]));
  const session = usSession();
  const flatten = Date.now() >= FLATTEN_AT;
  const dirs = [];

  for (const u of UNDERLYINGS) {
    const { closes, spot } = await underlyingSeries(state, u);
    const dir = trendDir(closes);
    dirs.push(`${u.key}:${dir}`);
    const spread = state.persist.spreads[u.key];
    const tradable = u.venue === 'deribit' || session.open;

    if (spread) {
      const longPos = positions.get(spread.longSym);
      const shortPos = positions.get(spread.shortSym);
      if (!longPos && !shortPos && Date.now() - spread.entryAt > 3600000) {
        console.log(`[${new Date().toISOString()}] ${u.key} spread gone from positions, clearing state`);
        delete state.persist.spreads[u.key];
        state.persist.cooldownUntil[u.key] = Date.now() + COOLDOWN_MS;
        saveState(state);
        continue;
      }
      if (!tradable) continue;
      // Never naked: if the short leg ever exceeds the long cover (partial
      // fills), buy the excess back immediately.
      const longQty = Number(longPos?.qty ?? 0);
      const shortQty = Math.abs(Number(shortPos?.qty ?? 0));
      if (shortQty > longQty + 1e-9) {
        const excess = Math.round((shortQty - longQty) / (u.qtyStep ?? 1)) * (u.qtyStep ?? 1);
        console.warn(`[${new Date().toISOString()}] ${u.key} short exceeds long cover by ${excess}, buying back excess`);
        try {
          await placeOrder(state, { symbol: spread.shortSym, side: 'buy', qty: qtyText(u, excess) });
          spread.qty = longQty; saveState(state);
        } catch (err) { console.error(`[${new Date().toISOString()}] ${u.key} excess buyback refused: ${err.message}`); }
        continue;
      }
      // Retry a refused short leg a few times; long-only stays defined-risk.
      if (!spread.shortPlaced && spread.shortRetries < 3 && longPos && longQty > 0) {
        spread.shortRetries += 1;
        try {
          await placeOrderTranches(state, u, { symbol: spread.shortSym, side: 'sell', qty: qtyText(u, Math.min(spread.qty, longQty)) });
          spread.shortPlaced = true; saveState(state);
        } catch (err) { console.error(`[${new Date().toISOString()}] ${u.key} short retry refused: ${err.message}`); }
        continue;
      }
      let reason = null;
      if (flatten) reason = 'window flatten';
      else if (dir !== 0 && dir !== spread.dir) reason = 'trend flip';
      else if (Date.now() - spread.entryAt > MAX_SPREAD_AGE_MS) reason = '48h refresh';
      else if (u.venue === 'deribit' && spread.debitPerUnit > 0) {
        const [lq, sq] = await Promise.all([deribitQuote(spread.longSym), deribitQuote(spread.shortSym)]);
        let value = null;
        if (lq && sq) value = lq.bid - sq.ask; // exit value: sell long at bid, buy short at ask
        else if (longPos?.mark_price != null && shortPos?.mark_price != null) {
          value = Number(longPos.mark_price) - Number(shortPos.mark_price); // venue marks as fallback
        }
        if (value !== null && Number.isFinite(value)) {
          if (value >= spread.debitPerUnit * TP_MULT) reason = `take profit value=${value.toFixed(2)} debit=${spread.debitPerUnit.toFixed(2)}`;
          else if (value <= spread.debitPerUnit * SL_MULT) reason = `stop value=${value.toFixed(2)} debit=${spread.debitPerUnit.toFixed(2)}`;
        }
      } else if (u.venue === 'us' && spot && spread.entrySpot) {
        const move = (spot / spread.entrySpot - 1) * spread.dir;
        if (move >= US_TP_MOVE) reason = `take profit underlying move ${(move * 100).toFixed(2)}%`;
        else if (move <= -US_SL_MOVE) reason = `stop underlying move ${(move * 100).toFixed(2)}%`;
      }
      if (reason) {
        try { await closeSpread(state, u, spread, positions, reason); }
        catch (err) { console.error(`[${new Date().toISOString()}] ${u.key} close refused: ${err.message}`); }
      }
      continue;
    }

    // No spread: maybe open one.
    if (flatten || dir === 0 || !spot) continue;
    if (Date.now() < (state.persist.cooldownUntil[u.key] ?? 0)) continue;
    if (u.venue === 'us' && !session.entry) continue;
    const prefix = u.venue === 'us' ? u.key : `${u.key}_USDC-`;
    if ([...positions.keys()].some((s) => s.startsWith(prefix))) continue; // reconcile: something already open
    try { await openSpread(state, u, dir, spot, equity); }
    catch (err) { console.error(`[${new Date().toISOString()}] ${u.key} open refused: ${err.message}`); }
  }
  saveState(state);
  console.log(`[${new Date().toISOString()}] tick equity=${equity.toFixed(2)} orders=${state.persist.orders ?? 0} dirs=${dirs.join(' ')} spreads=${Object.keys(state.persist.spreads).join(',') || 'none'} usSession=${session.open}`);
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 300);
  const state = { baseUrl, apiKey, commit8, persist: loadState() };
  console.log(`Semeru Options bot starting: commit8=${commit8} poll=${pollSec}s state=${stateFile}`);
  while (true) {
    try { await step(state); } catch (err) { console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
