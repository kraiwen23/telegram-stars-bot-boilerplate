# Telegram Stars Bot Boilerplate — Cloudflare Workers + D1

Sell digital goods and subscriptions in your Telegram bot with **Telegram Stars (XTR)** —
no server, no payment provider, no KYC with a processor, runs on the **free Cloudflare tier**.

One file (`src/index.js`, ~150 lines), zero runtime dependencies.

**Live demo:** [@crypto_price_alerts_777_bot](https://t.me/crypto_price_alerts_777_bot) — a crypto price alert bot
built on this exact core (try `/buy` to see the Stars invoice flow).
Also in production: [@fop_nagaduvannia_bot](https://t.me/fop_nagaduvannia_bot) — tax deadline reminders for Ukrainian
sole proprietors (D1 profiles, daily cron, Stars subscription for accountants).

## Features

- Webhook bot on Cloudflare Workers, verified with `X-Telegram-Bot-Api-Secret-Token`
- `/buy` → Stars invoice (`currency: XTR`, empty `provider_token`)
- `pre_checkout_query` validation (answered well within the 10 s limit)
- `successful_payment` → premium period stored in D1, **idempotent** (INSERT-first + `meta.changes` check, so even concurrent duplicate updates don't double-credit)
- Webhook answers `200` immediately and finishes work in `ctx.waitUntil` — fewer Telegram retries
- **Native auto-renewing subscriptions** — `/subscribe` creates a Stars invoice link with `subscription_period` (30 days);
  renewals arrive as `successful_payment` with `is_recurring` and simply move `premium_until` to `subscription_expiration_date`;
  `/cancel` turns auto-renewal off via `editUserStarSubscription` (the paid period stays active)
- Buying again **extends** the current premium instead of resetting it
- Admin `/refund <charge_id>` via `refundStarPayment` (takes back only the refunded days; a second refund of the same charge is refused)
- `/paysupport` command — required by Telegram's terms for bots selling digital goods
- `/setup` endpoint registers the webhook and bot commands in one request
- Extensible: wrap `handleUpdate(env, update, yourOnCommand)` and fall back to the built-in `onCommand`
- Local test suite with an in-memory D1 emulator (`node:sqlite`) — no Cloudflare account needed to run it

## Quick start (≈10 minutes)

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy the token.
2. Deploy:

```bash
git clone https://github.com/kraiwen23/telegram-stars-bot-boilerplate && cd telegram-stars-bot-boilerplate
npm i -D wrangler
npx wrangler d1 create stars-bot            # put database_id into wrangler.toml
npx wrangler d1 execute stars-bot --remote --file=schema.sql
npx wrangler secret put BOT_TOKEN           # token from @BotFather
npx wrangler secret put WEBHOOK_SECRET      # any random string, e.g. `openssl rand -hex 16`
npx wrangler deploy
curl "https://stars-bot.<your-subdomain>.workers.dev/setup?key=<WEBHOOK_SECRET>"
```

3. Open your bot, send `/buy`, pay with Stars. `/status` shows your plan.

## Configuration (`wrangler.toml` → `[vars]`)

| var | default | meaning |
|-----|---------|---------|
| `PRICE_STARS` | `100` | price of one premium period in Stars |
| `PREMIUM_DAYS` | `30` | length of a premium period |
| `PREMIUM_TITLE` | `Premium for {days} days` | invoice title |
| `PREMIUM_DESC` | `Unlocks all premium features.` | invoice description |
| `PAYSUPPORT_TEXT` | generic text | reply to `/paysupport` |
| `SUB_PRICE_STARS` | `PRICE_STARS` | monthly price of the auto-renewing subscription |
| `SUB_TITLE` / `SUB_DESC` | generic text | subscription invoice title / description |
| `ADMIN_ID` | — | your Telegram user id, enables `/refund` |

## One-time payment vs. subscription

| | `/buy` (one-time) | `/subscribe` (native subscription) |
|---|---|---|
| Telegram method | `sendInvoice` | `createInvoiceLink` + `subscription_period: 2592000` |
| Renewal | user buys again (time stacks) | Telegram charges automatically every 30 days |
| Period | any (`PREMIUM_DAYS`) | 30 days only (Telegram limit) |
| Cancel | — | `/cancel` → `editUserStarSubscription(is_canceled: true)` |

Upgrading an existing database: `ALTER TABLE users ADD COLUMN sub_charge_id TEXT;` and `ALTER TABLE payments ADD COLUMN credited INTEGER DEFAULT 1;`

## Building your own bot on top

```js
import core, { handleUpdate, onCommand, isPremium, tg } from './index.js';

async function myCommands(env, msg, cmd, args, user) {
  if (cmd === '/secret') {
    if (!isPremium(user)) return tg(env, 'sendMessage', { chat_id: msg.chat.id, text: 'Premium only. /buy' });
    return tg(env, 'sendMessage', { chat_id: msg.chat.id, text: 'Here is your premium content.' });
  }
  return onCommand(env, msg, cmd, args, user); // keep /buy, /subscribe, /cancel, /status, /paysupport, /refund
}
```

Then call `handleUpdate(env, update, myCommands)` from your own `fetch` handler (see `export default` in `src/index.js`).
Add a `scheduled()` handler and a cron trigger if you need periodic jobs (the demo bot checks prices every minute).

## Tests

```bash
node test/test.mjs     # Node 22.5+ (uses built-in node:sqlite)
```

Covers: webhook secret, invoice, pre-checkout accept/reject, payment, duplicate payment (incl. concurrent delivery), early renewal, `/status`, admin-only partial and repeated refund.

## Getting your Stars out

Stars accumulate on the bot's balance. Withdraw them to TON via [Fragment](https://fragment.com) with a non-custodial
TON wallet (Tonkeeper, TON Space). Telegram holds new Stars for a while before they become withdrawable — check the
current rules in @BotFather → your bot → Monetization.

How much is that in money? Per Telegram's official price table, users pay about $19.99 per 1,000 Stars and the bot owner
receives $13.00 per 1,000 Stars. To convert any amount to USD, TON, USDT, INR, NGN and other currencies, see the
[Telegram Stars to USD calculator](https://cryptodcacalc.com/telegram-stars-to-usd/).

## Support the project

If this saved you time, a star on GitHub helps. Donations:

- **USDT (TRC20):** `TUaV9by8aqzkKTSCvcwB59j6DYpBqSWpyU`
- **TON / USDT on TON:** `UQDDxOmsHzVft5R2TIFsYdFqJgW3t17zoI6G9VZYoudHHQaM`

A **Pro** edition (admin panel, multiple products and tiers, referral program, i18n, revenue stats) is planned —
open an issue with what you need, it decides what gets built first.

## License

MIT — see [LICENSE](LICENSE).
