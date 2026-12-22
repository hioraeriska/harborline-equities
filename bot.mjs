// Harborline Equities — live US equities momentum basket for predicted.gg.
//
// Why this version exists: the previous bot never traded (process dead,
// zero orders beyond the bind receipt, zero fills). This bot is built to
// actually trade, prove it with a heartbeat log, survive restarts, and
// protect a profit once it has one.
//
// Strategy (single-session tournament, score monotonic in final profit,
// paid cutoff far below what a diversified basket move can produce, and
// a loss below zero costs no more prize than zero itself):
//   * Rank a liquid universe by intraday relative strength (move from
//     the open, last hour, last half hour) from a public quote feed.
//   * Buy the strongest names as an equal-weight basket, sized large
//     enough that a normal basket drift clears the paid cutoff, split
//     across names so one bad print cannot sink the day.
//   * Enter in two tranches; add only if the basket is not bleeding.
//   * Profit lock: once peak profit is meaningful, flatten if it gives
//     back roughly half, and always flatten a large win outright.
//   * Hard stop per attempt, one smaller second attempt if time remains,
//     and a mandatory flat book well before the closing bell.
// Every race order is tagged mf1.<commit8>.<n> for repo-to-tape checks.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const API = process.env.PREDICTED_API_URL || "https://api.predicted.gg";
const KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.RACE_COMMIT8 || "").slice(0, 8);
const STATE_PATH = process.env.BOT_STATE || "./bot-state.json";
const DRY = process.env.DRY_RUN === "1";

const UNIVERSE = [
  "SPY", "QQQ", "DIA", "IWM", "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL",
  "META", "TSLA", "AVGO", "AMD", "NFLX", "JPM", "XOM", "UNH", "LLY",
  "COST", "WMT", "HD", "PG", "JNJ", "V", "MA", "CRM", "ORCL", "PLTR",
  "COIN", "MSTR", "SMCI", "ARM", "MU", "INTC", "BA", "GE", "CAT", "GS",
  "MS", "BAC", "CVX", "PEP", "KO", "MRK", "ABBV", "TMO", "ACN", "TXN",
];
const BASKET_SIZE = 12;
const GROSS_TARGET = 170000; // dollars of long exposure at full size
const FIRST_TRANCHE = 0.6;
const ADD_AFTER_MS = 20 * 60 * 1000;
const STOP_1 = -380; // flatten attempt 1 below this day profit
const STOP_2 = -750; // flatten attempt 2 below this day profit
const LOCK_HARD = 650; // flatten immediately at/above this profit
const FLAT_BY_UTC = "20:45"; // mandatory flat, 15 min before the bell
const NO_NEW_AFTER_UTC = "20:15";

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  try { appendFileSync(STATE_PATH + ".log", line + "\n"); } catch {}
}

function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, "utf8")); } catch {}
  }
  return { seq: 0, attempt: 1, phase: "init", peak: 0, basket: [], enteredAt: 0, added: false, stoppedAt: 0 };
}
const state = loadState();
function save() { writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)); }

async function api(path, options = {}) {
  const res = await fetch(API + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) HarborlineEquities/2.0",
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  if (res.status === 429) {
    const wait = Number(res.headers.get("retry-after") || 5);
    log(`rate limited, waiting ${wait}s`);
    await sleep(wait * 1000);
    return api(path, options);
  }
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return body;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function account() { return api("/v1/account"); }
async function positions() {
  const p = await api("/v1/positions");
  return (p.items || []).filter((x) => Number(x.qty) !== 0);
}
function posValue(list) {
  return list.reduce((sum, x) => sum + Math.abs(Number(x.market_value ?? x.qty * (x.current_price || x.avg_price || 0))), 0);
}

async function placeSlice(symbol, side, qty) {
  state.seq += 1;
  save();
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: "stock",
    side,
    type: "market",
    time_in_force: "day",
    qty: String(qty),
  };
  if (DRY) { log(`DRY order ${side} ${qty} ${symbol} ${clientOrderId}`); return { dry: true }; }
  const out = await api("/v1/orders", { method: "POST", body: JSON.stringify(body) });
  const o = out.order || out;
  log(`order ${side} ${qty} ${symbol} tag=${clientOrderId} status=${o.status} filled=${o.filled_qty}`);
  return o;
}

// Execute each name in two slices to halve single-print impact.
async function placeOrder(symbol, side, qty) {
  const total = Math.floor(Number(qty));
  if (total < 2) return placeSlice(symbol, side, total);
  const first = Math.ceil(total / 2);
  const a = await placeSlice(symbol, side, first);
  await sleep(400);
  const b = await placeSlice(symbol, side, total - first);
  return b || a;
}

async function quote(sym) {
  const url = `https://query2.finance.yahoo.com/v8/finance/chart/${sym}?range=1d&interval=5m`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)" } });
  if (!res.ok) throw new Error(`quote ${sym} HTTP ${res.status}`);
  const d = await res.json();
  const r = d.chart.result[0];
  const q = r.indicators.quote[0];
  const closes = q.close.filter((c) => c);
  const opens = q.open.filter((o) => o);
  const last = r.meta.regularMarketPrice;
  const pct = (a, b) => (b ? (a / b - 1) * 100 : 0);
  return {
    sym,
    last,
    fromOpen: pct(last, opens[0]),
    m60: closes.length > 13 ? pct(last, closes[closes.length - 13]) : 0,
    m30: closes.length > 7 ? pct(last, closes[closes.length - 7]) : 0,
  };
}

async function rankUniverse() {
  const rows = [];
  for (let i = 0; i < UNIVERSE.length; i += 10) {
    const batch = UNIVERSE.slice(i, i + 10);
    const got = await Promise.allSettled(batch.map(quote));
    for (const g of got) if (g.status === "fulfilled") rows.push(g.value);
  }
  for (const r of rows) r.score = 0.5 * r.fromOpen + 0.3 * r.m60 + 0.2 * r.m30;
  rows.sort((a, b) => b.score - a.score);
  return rows;
}

async function enterBasket(gross, label) {
  const rows = await rankUniverse();
  const spy = rows.find((r) => r.sym === "SPY");
  log(`ranked ${rows.length} names; SPY fromOpen=${spy?.fromOpen.toFixed(2)}% m60=${spy?.m60.toFixed(2)}%`);
  log(`top: ${rows.slice(0, 12).map((r) => `${r.sym}(${r.score.toFixed(2)})`).join(" ")}`);
  // Relative strength only: names actually up from the open, ETF hedges out.
  const picks = rows.filter((r) => r.fromOpen > 0.1 && !["SPY", "QQQ", "DIA", "IWM"].includes(r.sym)).slice(0, BASKET_SIZE);
  if (picks.length < 5) throw new Error(`only ${picks.length} positive-strength names; refusing weak basket`);
  const perName = gross / picks.length;
  state.basket = picks.map((r) => r.sym);
  for (const r of picks) {
    const qty = Math.max(1, Math.floor(perName / r.last));
    try { await placeOrder(r.sym, "buy", qty); }
    catch (e) { log(`buy ${r.sym} failed: ${e.message}`); }
    await sleep(400);
  }
  state.phase = "in";
  state.enteredAt = Date.now();
  state.added = gross >= GROSS_TARGET;
  save();
  log(`${label} entered basket ${state.basket.join(",")} gross~$${Math.round(gross)}`);
}

async function addTranche() {
  const rows = await rankUniverse();
  const bySym = new Map(rows.map((r) => [r.sym, r]));
  const gross = GROSS_TARGET * (1 - FIRST_TRANCHE);
  const perName = gross / state.basket.length;
  for (const sym of state.basket) {
    const r = bySym.get(sym);
    if (!r) continue;
    const qty = Math.max(1, Math.floor(perName / r.last));
    try { await placeOrder(sym, "buy", qty); }
    catch (e) { log(`add ${sym} failed: ${e.message}`); }
    await sleep(400);
  }
  state.added = true;
  save();
  log(`second tranche added, basket now near full gross`);
}

async function flatten(reason) {
  const list = await positions();
  log(`flatten (${reason}): ${list.length} positions, value~$${Math.round(posValue(list))}`);
  for (const p of list) {
    const qty = Math.abs(Number(p.qty));
    const side = Number(p.qty) > 0 ? "sell" : "buy";
    try { await placeOrder(p.symbol, side, qty); }
    catch (e) { log(`flatten ${p.symbol} failed: ${e.message}`); }
    await sleep(400);
  }
  state.phase = "flat";
  state.stoppedAt = Date.now();
  save();
}

function utcHHMM() { return new Date().toISOString().slice(11, 16); }

async function main() {
  if (!KEY) throw new Error("CT_API_KEY missing");
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error("RACE_COMMIT8 must be 8 hex chars");
  log(`Harborline bot starting commit8=${COMMIT8} dry=${DRY} state=${STATE_PATH} phase=${state.phase} attempt=${state.attempt}`);
  const acct0 = await account();
  log(`account equity=${acct0.equity} cash=${acct0.cash} buying_power=${acct0.buying_power}`);
  const startEquity = 100000;

  while (true) {
    try {
      const now = utcHHMM();
      const acct = await account();
      const equity = Number(acct.equity);
      const profit = equity - startEquity;
      const list = await positions();
      const invested = posValue(list);
      if (profit > state.peak) { state.peak = profit; save(); }
      log(`heartbeat ${now}Z equity=${equity.toFixed(2)} profit=${profit.toFixed(2)} peak=${state.peak.toFixed(2)} positions=${list.length} invested~$${Math.round(invested)} phase=${state.phase} attempt=${state.attempt}`);

      if (now >= FLAT_BY_UTC) {
        if (list.length) await flatten("mandatory flat before close");
        log(`flat for the close; final profit=${profit.toFixed(2)}`);
        if (now >= "21:05") return;
        await sleep(120000);
        continue;
      }

      if (state.phase === "init" || (state.phase === "flat" && state.attempt === 2 && invested < 1000)) {
        if (now > NO_NEW_AFTER_UTC) { log("too late for a new basket"); await sleep(120000); continue; }
        if (state.phase === "flat" && Date.now() - state.stoppedAt < 10 * 60 * 1000) {
          await sleep(60000); continue;
        }
        const gross = state.attempt === 1 ? GROSS_TARGET * FIRST_TRANCHE : GROSS_TARGET * 0.5;
        await enterBasket(gross, `attempt ${state.attempt}`);
      } else if (state.phase === "in") {
        const stop = state.attempt === 1 ? STOP_1 : STOP_2;
        if (profit >= LOCK_HARD) {
          await flatten(`hard profit lock at ${profit.toFixed(0)}`);
          state.phase = "done"; save();
        } else if (state.peak >= 120 && profit < state.peak * 0.55) {
          await flatten(`trailing lock peak=${state.peak.toFixed(0)} now=${profit.toFixed(0)}`);
          state.phase = "done"; save();
        } else if (profit <= stop) {
          await flatten(`stop attempt ${state.attempt} at ${profit.toFixed(0)}`);
          if (state.attempt === 1 && now < "19:30") {
            state.attempt = 2; state.peak = 0; save();
            log("will retry smaller after cooldown with a fresh ranking");
          } else { state.phase = "done"; save(); }
        } else if (!state.added && Date.now() - state.enteredAt >= ADD_AFTER_MS) {
          if (profit > -180) await addTranche();
          else { state.added = true; save(); log("skipping add: basket bleeding"); }
        }
      } else if (state.phase === "done" && list.length) {
        await flatten("done but still holding");
      }
    } catch (e) {
      log(`loop error: ${e.message}`);
    }
    await sleep(60000);
  }
}

main().catch((e) => { log(`fatal: ${e.message}`); process.exit(1); });
