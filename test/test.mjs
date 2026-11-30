// Local end-to-end test, no Cloudflare account needed: `node test/test.mjs` (Node 22.5+).
// D1 is emulated with node:sqlite, Telegram API is mocked.
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import worker, { isPremium, getUser } from '../src/index.js';

const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const norm = (a) => a.map((x) => (typeof x === 'boolean' ? +x : x));
function stmt(sql, args = []) {
  return {
    bind: (...a) => stmt(sql, a),
    first: async (col) => { const r = db.prepare(sql).get(...norm(args)); return r ? (col ? r[col] : { ...r }) : null; },
    all: async () => ({ results: db.prepare(sql).all(...norm(args)).map((r) => ({ ...r })) }),
    run: async () => { const r = db.prepare(sql).run(...norm(args)); return { meta: { changes: Number(r.changes) } }; },
  };
}
let crash = false; // simulate the Worker dying in the middle of a batch
let queue = Promise.resolve(); // D1 executes batches one at a time, each as a transaction
const DB = { prepare: (sql) => stmt(sql), batch: (s) => (queue = queue.catch(() => {}).then(async () => {
  db.exec('BEGIN');
  try {
    const out = [];
    for (const x of s) {
      if (crash && out.length === 1) { crash = false; throw new Error('worker died'); }
      out.push(await x.run());
    }
    db.exec('COMMIT'); return out;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
})) };

const sent = [];
globalThis.fetch = async (url, opt) => {
  const m = String(url).split('/').pop();
  sent.push({ m, ...JSON.parse(opt.body) });
  return new Response(JSON.stringify({ ok: true, result: true }));
};

const env = { DB, BOT_TOKEN: 'x', WEBHOOK_SECRET: 's', PRICE_STARS: '100', PREMIUM_DAYS: '30', ADMIN_ID: '1' };
const post = (u, secret = 's') => worker.fetch(new Request('https://bot.test/webhook', {
  method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: JSON.stringify(u) }), env);
const msg = (text, id = 2) => ({ message: { from: { id, username: 'u' + id }, chat: { id }, text } });
const last = () => sent[sent.length - 1];

// webhook secret check
assert.equal((await post(msg('/start'), 'wrong')).status, 403);

// /buy -> invoice in XTR
await post(msg('/buy'));
assert.equal(last().m, 'sendInvoice');
assert.equal(last().currency, 'XTR');
assert.equal(last().prices[0].amount, 100);

// pre-checkout: valid and invalid payloads
await post({ pre_checkout_query: { id: 'q1', invoice_payload: 'premium:30', currency: 'XTR' } });
assert.equal(last().ok, true);
await post({ pre_checkout_query: { id: 'q2', invoice_payload: 'hack', currency: 'XTR' } });
assert.equal(last().ok, false);

// successful payment -> premium; duplicate update is ignored
const pay = { message: { from: { id: 2 }, chat: { id: 2 }, successful_payment: {
  telegram_payment_charge_id: 'ch1', total_amount: 100, invoice_payload: 'premium:30', currency: 'XTR' } } };
await Promise.all([post(pay), post(pay)]); // same update delivered twice concurrently
let u = await getUser(env, 2);
assert.ok(isPremium(u));
const until = u.premium_until;
await post(pay);
assert.equal((await getUser(env, 2)).premium_until, until, 'duplicate payment must not extend premium');
assert.ok(until - Math.floor(Date.now() / 1000) <= 30 * 86400, 'concurrent duplicate must be credited once');

// early renewal stacks on top of remaining time
const pay2 = structuredClone(pay); pay2.message.successful_payment.telegram_payment_charge_id = 'ch2';
await post(pay2);
assert.equal((await getUser(env, 2)).premium_until, until + 30 * 86400);

// /status
await post(msg('/status'));
assert.match(last().text, /Premium until/);

// refund: non-admin ignored, admin works
const before = sent.length;
await post(msg('/refund ch1', 3));
assert.equal(sent.length, before);
await post(msg('/refund ch2', 1));
assert.equal(sent[sent.length - 2].m, 'refundStarPayment');
assert.equal((await getUser(env, 2)).premium_until, until, 'refund takes back only the refunded days');
await post(msg('/refund ch2', 1));
assert.equal(last().text, 'Already refunded.');
await post(msg('/refund ch1', 1));
assert.ok(!isPremium(await getUser(env, 2)));

// native subscription: /subscribe -> invoice link with 30-day period
globalThis.fetch = async (url, opt) => {
  const m = String(url).split('/').pop();
  sent.push({ m, ...JSON.parse(opt.body) });
  return new Response(JSON.stringify({ ok: true, result: m === 'createInvoiceLink' ? 'https://t.me/$inv' : true }));
};
await post(msg('/subscribe', 5));
assert.equal(sent[sent.length - 2].m, 'createInvoiceLink');
assert.equal(sent[sent.length - 2].subscription_period, 2592000);
assert.equal(last().reply_markup.inline_keyboard[0][0].url, 'https://t.me/$inv');
await post({ pre_checkout_query: { id: 'q3', invoice_payload: 'sub:30', currency: 'XTR' } });
assert.equal(last().ok, true);
// /cancel without a subscription
await post(msg('/cancel', 5));
assert.match(last().text, /no active subscription/);
const t0 = Math.floor(Date.now() / 1000);
const sub = (ch, exp, rec) => ({ message: { from: { id: 5 }, chat: { id: 5 }, successful_payment: {
  telegram_payment_charge_id: ch, total_amount: 100, invoice_payload: 'sub:30', currency: 'XTR',
  subscription_expiration_date: exp, is_recurring: rec, is_first_recurring: !rec } } });
await post(sub('s1', t0 + 30 * 86400, false));
assert.equal((await getUser(env, 5)).premium_until, t0 + 30 * 86400);
await post(sub('s1', t0 + 30 * 86400, false)); // duplicate
await post(sub('s2', t0 + 60 * 86400, true));  // renewal sets, not adds
let u5 = await getUser(env, 5);
assert.equal(u5.premium_until, t0 + 60 * 86400);
assert.equal(u5.sub_charge_id, 's2');
assert.match(last().text, /renewed/);
await post(msg('/cancel', 5));
assert.equal(sent[sent.length - 2].m, 'editUserStarSubscription');
assert.equal(sent[sent.length - 2].is_canceled, true);
assert.equal(sent[sent.length - 2].telegram_payment_charge_id, 's2');
assert.ok(isPremium(await getUser(env, 5)), 'cancel keeps the paid period');

// crash between recording the charge and crediting it: retry must credit exactly once
const pay3 = structuredClone(pay); pay3.message.from.id = 7; pay3.message.chat.id = 7;
pay3.message.successful_payment.telegram_payment_charge_id = 'ch3';
crash = true;
await post(pay3).catch(() => {});
assert.ok(!isPremium(await getUser(env, 7)), 'crashed batch must leave nothing behind');
await post(pay3); // Telegram retries the update
const u7 = (await getUser(env, 7)).premium_until;
assert.ok(isPremium(await getUser(env, 7)), 'retry after a crash must credit');
await post(pay3);
assert.equal((await getUser(env, 7)).premium_until, u7, 'and only once');

// with ctx.waitUntil (real Workers): a failed credit must NOT be answered 200, or Telegram won't retry
const ctx = { waitUntil: (p) => p };
const pay4 = structuredClone(pay); pay4.message.from.id = 8; pay4.message.chat.id = 8;
pay4.message.successful_payment.telegram_payment_charge_id = 'ch4';
const postCtx = (u) => worker.fetch(new Request('https://bot.test/webhook', {
  method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 's' }, body: JSON.stringify(u) }), env, ctx);
crash = true;
assert.equal((await postCtx(pay4)).status, 500, 'failed credit -> 500 so Telegram re-delivers');
assert.ok(!isPremium(await getUser(env, 8)));
assert.equal((await postCtx(pay4)).status, 200);
assert.ok(isPremium(await getUser(env, 8)), 're-delivery credits');

console.log('all tests passed');
