// The recipes' worker steps in JavaScript, step for step the same as examples/recipes/python/worker.py and
// examples/hello/python/worker.py: the same inputs, outputs, failures and progress lines. The page shows each
// function's own source beside the recipe. `ctx` is the in-page worker's: attempt, execution, activity, progress(line),
// checkCancelled(), inbox(timeoutSeconds), usage({inputTokens, outputTokens}).

/** An ordinary failure: retried while attempts remain (Python: any exception, "<Type>: <message>"). */
export class RuntimeError extends Error { constructor(m) { super(m); this.name = 'RuntimeError'; } }
/** A failure no retry can fix (the SDK's PermanentFailure, error kind `permanent`). */
export class PermanentFailure extends Error { constructor(m) { super(m); this.name = 'PermanentFailure'; } }
/** The run was cancelled (the SDK's Cancelled, error kind `cancelled`). */
export class Cancelled extends Error { constructor(m = '') { super(m); this.name = 'Cancelled'; } }

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
// Pydantic's coercion of the inputs a workflow gives as text ("3" for an int, "true" for a bool)
const int = (v) => { const n = Number(v); if (!Number.isInteger(n)) throw new RuntimeError(`ValidationError: ${v} is not an integer`); return n; };
const bool = (v) => v === true || v === 'true' || v === 'True' || v === '1';

// ------------------------------------------------------------------------------------------------ hello
export const hello = {
  async greet(inp, ctx) {
    ctx.progress(`greeting ${inp.name}`);
    return { greeting: `Hello, ${inp.name}!`, by: 'javascript' };
  },
  async split(inp) {
    return { items: String(inp.text).split(',').map((s) => s.trim()).filter(Boolean) };
  },
};

// ------------------------------------------------------------------------------------------------ the recipes
const UNIT_PRICES = { mug: 1200, poster: 1800, 't-shirt': 2500 };      // in cents
const PAYMENTS = new Map();   // stands in for the payment provider, which keeps one payment per key

export const recipes = {
  // One step
  async greet(inp) {
    return { greeting: `Hello, ${inp.name}!` };
  },

  // Passing data
  async price(inp) {
    const unit = UNIT_PRICES[inp.item];
    const shipping = bool(inp.express) ? 900 : 300;
    return { unitMinor: unit, shippingMinor: shipping, totalMinor: unit * int(inp.quantity) + shipping };
  },

  // When a step fails
  async 'fetch-rate'(inp, ctx) {
    if (ctx.attempt <= int(inp.failures ?? 0)) {
      throw new RuntimeError(`rate service unavailable (attempt ${ctx.attempt})`);      // retried
    }
    return { rate: { EUR: 1.0, GBP: 0.85, USD: 1.08 }[inp.currency], attempt: ctx.attempt };
  },
  async charge(inp, ctx) {
    if (String(inp.card).endsWith('0002')) {
      throw new PermanentFailure('declined: the card was refused');                     // not retried
    }
    const key = `${ctx.execution}/${ctx.activity}`;        // the same for every attempt of this step
    if (!PAYMENTS.has(key)) PAYMENTS.set(key, `pay-${PAYMENTS.size + 1}`);
    return { payment: PAYMENTS.get(key), chargedMinor: Math.round(int(inp.amountMinor) * Number(inp.rate)) };
  },
  async 'send-receipt'(inp, ctx) {
    ctx.progress(`receipt for ${inp.payment} sent`);
    return { sent: true };
  },

  // Waiting for a person
  async 'wait-for-approval'(inp, ctx) {
    ctx.progress(`waiting for approval of ${inp.release}`);
    for (;;) {
      await ctx.checkCancelled();                          // a cancel of the run ends the wait
      for (const m of await ctx.inbox(20)) {               // the signals sent to this run
        if (m.class === 'signal' && m.name === 'approve') {
          const who = (m.body || {}).by || 'someone';
          ctx.progress(`approved by ${who}`);
          return { approvedBy: who };
        }
      }
    }
  },

  // One child run per item
  async split(inp) {
    return { items: String(inp.text).split(',').map((s) => s.trim()).filter(Boolean) };
  },
  async resize(inp) {
    if (!String(inp.photo).endsWith('.jpg')) throw new PermanentFailure(`not a photo: ${inp.photo}`);
    await sleep(1);                                        // stands in for the work
    return { thumbnail: `thumbs/${int(inp.width)}/${inp.photo}` };
  },

  // The right worker
  async train(inp) {
    return { model: `model-of-${inp.dataset}` };
  },

  // Deadlines and budgets
  async summarize(inp, ctx) {
    let n = 0;
    while (n < int(inp.calls)) {
      await ctx.checkCancelled();
      await sleep(0.5);                                    // stands in for one model call
      n += 1;
      const used = await ctx.usage({ inputTokens: 200, outputTokens: 100 });
      ctx.progress(`call ${n}: ${used.usage.inputTokens + used.usage.outputTokens} tokens so far`);
      if (used.over) break;                                // the run is over its budget, and is cancelled: call no more
    }
    return { summary: `summary after ${n} calls` };
  },
};

/** The handlers by step type. */
export const HANDLERS = {
  ...Object.fromEntries(Object.entries(hello).map(([k, f]) => [`com.example.hello.${k}`, f])),
  ...Object.fromEntries(Object.entries(recipes).map(([k, f]) => [`com.example.recipes.${k}`, f])),
};

/** Forgets the stand-in payment provider's payments (a Reset). */
export const resetPayments = () => PAYMENTS.clear();
