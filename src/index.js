// Telegram Stars bot boilerplate for Cloudflare Workers + D1.
// Flow: /buy -> sendInvoice (XTR) -> pre_checkout_query -> successful_payment -> grant premium in D1.
// Env: BOT_TOKEN, WEBHOOK_SECRET (secrets); DB (D1 binding); PRICE_STARS, PREMIUM_DAYS (vars).

const API = (env, method) => `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`;

export async function tg(env, method, body) {
  const r = await fetch(API(env, method), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!j.ok) console.error(method, j.description);
  return j;
}

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);

export async function getUser(env, id) {
  return env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
}

export async function upsertUser(env, from) {
  await env.DB.prepare(
    `INSERT INTO users (id, username, lang, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET username = excluded.username, lang = excluded.lang`
  ).bind(from.id, from.username || null, from.language_code || null, now()).run();
}

export function isPremium(user) {
  return !!user && (user.premium_until || 0) > now();
}

export async function sendInvoice(env, chatId) {
  const price = parseInt(env.PRICE_STARS || '100', 10);
  const days = parseInt(env.PREMIUM_DAYS || '30', 10);
  return tg(env, 'sendInvoice', {
    chat_id: chatId,
    title: (env.PREMIUM_TITLE || 'Premium for {days} days').replace('{days}', days),
    description: env.PREMIUM_DESC || 'Unlocks all premium features.',
    payload: `premium:${days}`,
    provider_token: '',          // empty for Telegram Stars
    currency: 'XTR',
    prices: [{ label: 'Premium', amount: price }],
  });
}

async function onPreCheckout(env, q) {
  // Validate payload/price here. Must answer within 10 seconds.
  const ok = /^premium:\d+$/.test(q.invoice_payload) && q.currency === 'XTR';
  return tg(env, 'answerPreCheckoutQuery', ok
    ? { pre_checkout_query_id: q.id, ok: true }
    : { pre_checkout_query_id: q.id, ok: false, error_message: 'Invalid order, please try again.' });
}

async function onPayment(env, msg) {
  const p = msg.successful_payment;
  const days = parseInt((p.invoice_payload.split(':')[1]) || '30', 10);
  // Idempotency: INSERT first and only credit if this request actually inserted the row.
  // (SELECT-then-INSERT races when Telegram delivers the same update twice concurrently.)
  const ins = await env.DB.prepare('INSERT OR IGNORE INTO payments (charge_id, user_id, amount, payload, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(p.telegram_payment_charge_id, msg.from.id, p.total_amount, p.invoice_payload, now()).run();
  if (!ins.meta || ins.meta.changes !== 1) return; // duplicate delivery of the same update
  // Single atomic UPDATE: early renewals stack on top of the remaining time.
  await env.DB.prepare('UPDATE users SET premium_until = MAX(?, COALESCE(premium_until, 0)) + ? WHERE id = ?')
    .bind(now(), days * DAY, msg.from.id).run();
  const until = ((await getUser(env, msg.from.id)) || {}).premium_until || now() + days * DAY;
  return tg(env, 'sendMessage', {
    chat_id: msg.chat.id,
    text: `Thank you! Premium is active until ${new Date(until * 1000).toISOString().slice(0, 10)}.`,
  });
}

// Admin-only refund: /refund <charge_id>
async function refund(env, msg, chargeId) {
  if (String(msg.from.id) !== String(env.ADMIN_ID)) return;
  const pay = await env.DB.prepare('SELECT * FROM payments WHERE charge_id = ?').bind(chargeId).first();
  if (!pay) return tg(env, 'sendMessage', { chat_id: msg.chat.id, text: 'Payment not found.' });
  if (pay.refunded) return tg(env, 'sendMessage', { chat_id: msg.chat.id, text: 'Already refunded.' });
  const r = await tg(env, 'refundStarPayment', { user_id: pay.user_id, telegram_payment_charge_id: chargeId });
  if (r.ok) {
    await env.DB.batch([
      env.DB.prepare('UPDATE payments SET refunded = 1 WHERE charge_id = ?').bind(chargeId),
      // Take back only the days this payment bought (an earlier renewal stays intact).
      env.DB.prepare('UPDATE users SET premium_until = MAX(0, COALESCE(premium_until, 0) - ?) WHERE id = ?')
        .bind(parseInt((String(pay.payload || '').split(':')[1]) || '30', 10) * DAY, pay.user_id),
    ]);
  }
  return tg(env, 'sendMessage', { chat_id: msg.chat.id, text: r.ok ? 'Refunded.' : `Refund failed: ${r.description}` });
}

// Override this to build your bot. Return true if handled.
export async function onCommand(env, msg, cmd, args, user) {
  switch (cmd) {
    case '/start':
      await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: 'Hi! /buy — get Premium, /status — your plan, /paysupport — payment help.' });
      return true;
    case '/buy':
      await sendInvoice(env, msg.chat.id);
      return true;
    case '/status':
      await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: isPremium(user)
        ? `Premium until ${new Date(user.premium_until * 1000).toISOString().slice(0, 10)}` : 'Free plan. /buy to upgrade.' });
      return true;
    case '/paysupport': // required by Telegram terms for bots selling digital goods
      await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: env.PAYSUPPORT_TEXT || 'Payment issues? Describe the problem and the date of payment; we reply within 48 hours.' });
      return true;
    case '/refund':
      await refund(env, msg, args[0]);
      return true;
  }
  return false;
}

// onCmd lets a bot built on top override commands and fall back to onCommand.
export async function handleUpdate(env, u, onCmd = onCommand) {
  if (u.pre_checkout_query) return onPreCheckout(env, u.pre_checkout_query);
  const msg = u.message;
  if (!msg || !msg.from) return;
  await upsertUser(env, msg.from);
  if (msg.successful_payment) return onPayment(env, msg);
  if (msg.text && msg.text.startsWith('/')) {
    const [raw, ...args] = msg.text.trim().split(/\s+/);
    const cmd = raw.split('@')[0].toLowerCase();
    const user = await getUser(env, msg.from.id);
    await onCmd(env, msg, cmd, args, user);
  }
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'POST' && url.pathname === '/webhook') {
      if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
      const u = await req.json();
      const work = handleUpdate(env, u).catch((e) => console.error(e.stack || e));
      // Answer 200 right away and finish in the background: slow replies make Telegram
      // re-send the same update (handlers are idempotent anyway, but fewer retries = less noise).
      if (ctx && ctx.waitUntil) ctx.waitUntil(work); else await work;
      return new Response('ok'); // always 200 so Telegram doesn't retry forever
    }
    if (url.pathname === '/setup') {
      // One-time: GET /setup?key=WEBHOOK_SECRET registers the webhook and commands.
      if (url.searchParams.get('key') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
      const wh = await tg(env, 'setWebhook', { url: `${url.origin}/webhook`, secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ['message', 'pre_checkout_query'] });
      await tg(env, 'setMyCommands', { commands: [
        { command: 'start', description: 'Start' }, { command: 'buy', description: 'Get Premium' },
        { command: 'status', description: 'Your plan' }, { command: 'paysupport', description: 'Payment support' }] });
      return Response.json(wh);
    }
    return new Response('Stars bot is running');
  },
};
