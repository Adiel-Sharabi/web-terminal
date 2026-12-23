'use strict';
// --- Published list prices per model (#632) ------------------------------------------------
//
// The ONE copy of what a model costs at LIST PRICE, so the report can show it beside the weighted
// units (lib/usage-weights.js). Units stay as they are: this is a second column, never a new unit.
// It is not what a subscription pays, and fast mode, batch and region multipliers are not applied.
//
// Source and date below are printed beside every figure. A price is only ever COPIED from that page:
// a model that is not in this table has NO price (its units are reported as unpriced), never a guess.
// To change a price, change it here and the date with it; the ledger keeps tokens, so a correction
// applies to the whole history at once.
//
// Prices are USD per million tokens. They are not proportional to units: cache reads cost 0.05x of
// input on Opus 5.5 and Sonnet 5.5 (units assume 0.1x), so a price is computed from TOKENS.

const SOURCE = Object.freeze({ url: 'https://platform.claude.com/docs/en/about-claude/pricing', read: '2026-12-23' });

const p = (input, cacheWrite5m, cacheWrite1h, cacheRead, output) => Object.freeze({ input, cacheWrite5m, cacheWrite1h, cacheRead, output });

/** Model name as the ledger writes it (no `claude-` prefix, no date suffix) -> its list price.
 *  `long`: a request whose prompt is over `over` tokens pays these instead. */
const PRICES = Object.freeze({
  'fable-5-2': p(8, 10, 16, 0.20, 40),
  'fable-5-1': p(10, 12.5, 20, 0.25, 50),
  'fable-5': p(10, 12.5, 20, 1, 50),
  'opus-5-6': p(4, 5, 8, 0.20, 20),
  'opus-5-5': p(4, 5, 8, 0.20, 20),
  'opus-5': p(5, 6.25, 10, 0.50, 25),
  'opus-4-8': p(5, 6.25, 10, 0.50, 25),
  'opus-4-7': p(5, 6.25, 10, 0.50, 25),
  'opus-4-6': p(5, 6.25, 10, 0.50, 25),
  'opus-4-5': p(5, 6.25, 10, 0.50, 25),
  'sonnet-5-6': p(2, 2.5, 4, 0.10, 10),
  'sonnet-5-5': p(2, 2.5, 4, 0.10, 10),
  'sonnet-5': p(2, 2.5, 4, 0.20, 10),
  'sonnet-4-6': p(3, 3.75, 6, 0.30, 15),
  'sonnet-4-5': p(3, 3.75, 6, 0.30, 15),
  'haiku-5-5': Object.freeze({ ...p(0.10, 0.125, 0.20, 0.01, 0.50), long: Object.freeze({ over: 100000, ...p(0.50, 0.625, 1, 0.05, 2.50) }) }),
  'haiku-4-5': p(1, 1.25, 2, 0.10, 5),
});

/** The table's name for a ledger model name: without a date suffix or a `[1m]` mark. */
const priceName = (model) => String(model || '').replace(/^claude-/, '').replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');

const priceOf = (model) => (Object.hasOwn(PRICES, priceName(model)) ? PRICES[priceName(model)] : null);

/** The prompt size over which [model] pays its long price; null when it has one price. */
function longTierOver(model) {
  const x = priceOf(model);
  return x && x.long ? x.long.over : null;
}

const n = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const dollars = (t, x) => {
  const cw = n(t.cw);
  const cw1h = Math.min(n(t.cw1h), cw);
  return (n(t.in) * x.input + (cw - cw1h) * x.cacheWrite5m + cw1h * x.cacheWrite1h + n(t.cr) * x.cacheRead + n(t.out) * x.output) / 1e6;
};

/** List-price dollars of a token tally `{in, out, cr, cw, cw1h}`; [long] is the part of it that was in
 *  requests over the long tier. null when the model has no price here. */
function usdOf(model, tok, long = null) {
  const x = priceOf(model);
  if (!x || !tok) return null;
  const usd = dollars(tok, x);
  return long && x.long ? usd - dollars(long, x) + dollars(long, x.long) : usd;
}

/** One ledger `session` record priced per model: `{models: {name: usd|null}, usd, unpricedUnits}`.
 *  A model's tokens are its own `tok`, or the session's when it used one model only. A record that
 *  holds neither (written before #632 and not read again) is unpriced. `usd` sums the priced part. */
function sessionPrice(record) {
  const entries = Object.entries((record && record.models) || {});
  const models = {};
  let usd = 0;
  let unpricedUnits = 0;
  for (const [name, v] of entries) {
    const tok = v.tok || (entries.length === 1 ? record.tok : null);
    let x = tok && Object.keys(tok).length ? usdOf(name, tok, v.long) : null;
    // A chat that reported its own use (lib/usage-tokens.js) on a model with no price here: the cost it gave.
    if (x === null && entries.length === 1 && typeof record.usd === 'number') x = record.usd;
    models[name] = x;
    if (x === null) unpricedUnits += n(v.units);
    else usd += x;
  }
  return { models, usd, unpricedUnits };
}

module.exports = { SOURCE, PRICES, priceName, priceOf, longTierOver, usdOf, sessionPrice };
