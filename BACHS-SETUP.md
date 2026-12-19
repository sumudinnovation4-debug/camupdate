# Bachs payouts — setup (do these in order)

Withdrawals are paid out **only by Bachs**. Wallet deposits come in through a **Bachs virtual account** (see "Deposits" at the bottom); the old Paystack card top-up is still in the code, tucked under "Pay by card instead" on the Fund screen.

## 1. Bachs dashboard
1. Default mode is **direct**: withdrawals are paid straight from your Bachs balance to each user's saved bank account (no Connect, no per-user accounts). Bachs may need to **approve each new bank account** before it can be paid, and its docs say a destination should belong to the account holder — test in the sandbox, and ask Bachs (dashboard chat) to allow payouts to your users' accounts. Set `BACHS_PAYOUT_MODE=connect` only if you later get Connect.
2. Fund your **platform NGN balance** — every withdrawal is a transfer out of it, and a payout fee (flat, about ₦50) is absorbed by you.
3. Developer Portal → **API keys**: create a key that can manage connected accounts, transfers and payouts.
4. Developer Portal → **Webhooks → Add endpoint**: `https://www.camplugie.com/api/webhooks/bachs`, events `payout.paid`, `payout.failed` (and any other `payout.*`), plus **`collection.succeeded`** (deposits). Copy the **signing secret**.

## 2. Vercel environment variables
| Name | Value |
|---|---|
| `BACHS_API_KEY` | `sk_sandbox_…` while testing, `sk_live_…` to go live (the key picks sandbox or live) |
| `BACHS_WEBHOOK_SECRET` | the webhook signing secret from step 1.4 |
| `MONEY_SUPER_ADMIN_EMAILS` | optional; defaults to `kamaldeenmuhammad11@gmail.com` (only these emails can send money to any account / skip the code) |
| `CRON_SECRET` | unchanged |
Remove the old `KUDA_*` variables.

## 3. Database
Run `sql/bachs-payouts.sql` once in Supabase → SQL Editor, **before** deploying.

## 4. Before you deploy
Settle any withdrawal still `pending` from the Kuda days (they can no longer be checked after this update).

## 5. Test in the sandbox
Sandbox key → save a bank account → withdraw a small amount → confirm the wallet row goes `success`. Then try a failing account and confirm the wallet is refunded once.

## Things to know
- In `connect` mode only: every user gets a Bachs connected account and needs their own real email.
- Everyone who saved a bank account under Kuda is asked to **re-add it once** (Kuda's bank codes don't work on Bachs).
- Super admin (`isSuperAdmin` in `api/_lib.js`): confirmed email on the list **and** `is_admin` in the database, checked on the server from the signed-in token. They skip the withdrawal code, and get a **Send money** tab in the Control Centre (`console.html`) to pay any bank account from the Bachs balance. Every payout is stored in `admin_disbursements` with who sent it.
- Bachs rules say a payout destination should belong to the account it is paid from. Sending to arbitrary third-party accounts may be refused by Bachs — if so the error appears in the Send money tab. Ask Bachs support to confirm it is allowed for your business.


---

# Deposits (Bachs checkout, one-time account number per payment) — setup

**How a student funds the wallet:** Wallet → Fund → types an amount (say ₦5,000) → our server creates a Bachs **checkout session** for that student and amount, restricted to `NGN_BANK_TRANSFER`, with our own `reference` (`fund_…`) and the student's id in the metadata → Bachs's hosted page shows a **one-time account number** for exactly that payment (valid 30 minutes) → the student transfers from any bank app (Moniepoint, OPay, GTB…) → Bachs sends `collection.succeeded` with the `checkout_id` and `reference` → we credit the wallet with the same atomic function as before (`bachs_credit_deposit`).

**No narration/reference code and no BVN step.** The account number itself identifies the payment, so it does not matter that apps like Moniepoint ignore the narration. Camplugie absorbs Bachs's fee: the student is credited exactly what Bachs collected.

## 1. Bachs
1. Your API key must be allowed to **create checkout sessions** (Developer Portal → API keys → scopes). Sandbox key first (`sk_sandbox_…`).
2. **Bank transfer (`NGN_BANK_TRANSFER`) must be enabled** on your Bachs account — a restriction only narrows what is offered, it never adds a method you don't have. If creating the checkout fails, the admin-only `detail` in the browser's network tab shows Bachs's reason.
3. Webhooks → your existing endpoint `https://www.camplugie.com/api/webhooks/bachs` → subscribe to **`collection.succeeded`** and **`checkout.expired`** (and keep the `payout.*` events).
4. Nothing else. The old permanent virtual account is no longer shown to students, so it needs no setup (see "Old permanent number" below).

## 2. Vercel variables (all optional)
| Name | Default | Meaning |
|---|---|---|
| `SITE_URL` | `https://www.camplugie.com` | where Bachs sends the student back to (`/wallet.html`) |
| `BACHS_CHECKOUT_MAX_NAIRA` | `500000` | biggest single top-up |
| `BACHS_DEPOSIT_LIMIT_NAIRA`, `BACHS_DEPOSIT_DAILY_LIMIT_NAIRA` | `5000000` | Bachs's single/daily deposit limits; a deposit over them goes to review instead of being credited |

## 3. Database
Run `sql/bachs-checkout.sql` once in Supabase → SQL Editor (after `sql/bachs-deposits.sql`), **before** deploying.

## 4. Test in the sandbox
1. Wallet → Fund → ₦1,000 → Pay by bank transfer → the Bachs page opens. **Check it shows exactly ₦1,000 (no extra fee added for the student).**
2. Sandbox deposits can be simulated with the Bachs CLI: `bachs trigger collection.succeeded` (sandbox only) sends a sample event; to test your real path end to end, forward a real sandbox checkout payment the way Bachs's docs describe, then confirm the wallet row appears once.
3. Pay, come back to Camplugie: the wallet page shows "Checking your payment…" then "Wallet funded". Replay the webhook from the Bachs dashboard — the balance must not change.

## Things to know
- **Webhook = source of truth**, but when the student returns to the wallet page we also ask Bachs about that checkout (`GET /v1/checkout-sessions/{id}`), so a late or missed webhook never leaves a paid student waiting. Both paths credit through the same row keyed by checkout, so it can only ever happen once.
- **Underpaid / wrong amount:** the exact-amount account number normally prevents it. If a student sends less, Bachs raises `collection.underpaid` instead of `succeeded` — nothing is credited; look at it in the Bachs dashboard. If Bachs collects a different amount than asked, we credit what was actually collected and log the difference.
- **Expired:** a checkout that expires unpaid is simply closed. If the money still arrives late, `collection.succeeded` credits it anyway.
- **Review queue** (Control Centre → Deposits): checkout payments land there only if we cannot tell which student (no row and no metadata) or the amount is over Bachs's deposit limit. "Ref" there is `checkout_<id>`; the Bachs charge id is stored in the `provider_charge_id` column for support.
- **Old permanent number:** anyone who saved the old account number can still send to it; those deposits still need the code/known-sender match or go to review. The old endpoints (`/api/wallet/deposit-account`, `sql/bachs-deposits.sql`) stay in place for that.
- A deposit **cannot be refunded through the API**. To send one back, contact Bachs support with the charge id.
- Missed webhooks: replay them from the Bachs dashboard (`POST /v1/webhooks/replay`).

---

# (Old) Deposits via the permanent virtual account
Kept for reference — students no longer see this. Sections below describe the narration-code matching that still runs for stray transfers to the old number.

Money comes in by bank transfer to **one permanent NGN account number** that Bachs gives Camplugie. Bachs has no "top up" or "fund balance" call — a deposit simply arrives as a `collection.succeeded` webhook and is credited to the student's wallet. NGN deposits are available immediately (Bachs fee: 1%, capped at ₦300, paid by Camplugie — the student is credited the full amount sent).

## 1. Bachs
1. Your API key needs the scopes **`virtual_accounts:read`** and **`virtual_accounts:write`** (Developer Portal → API keys → Edit scopes; existing keys do NOT get them automatically).
2. The **virtual accounts capability** must be active on your account (needs a representative with first name, last name and BVN on file). Until it is, creating the number answers `403 FORBIDDEN` and the Fund screen says deposits are unavailable. In live mode Bachs asks for it automatically.
3. Webhooks → your existing endpoint `https://www.camplugie.com/api/webhooks/bachs` → also subscribe to **`collection.succeeded`**.
4. Optional: `BACHS_VA_BANK_CODE` in Vercel to choose the bank when the number is first created (`090645` Nombank MFB, `110072` Bank78 MFB). Leave it out and Bachs picks. A number keeps its bank forever.

## 2. Database
Run `sql/bachs-deposits.sql` once in Supabase → SQL Editor, **before** deploying.

## 3. How a deposit finds its student
Bachs gives ONE number for the whole business, so it cannot say who paid. Matching is Camplugie's job:
1. **Deposit code** — every student has a personal code (like `CP7K2M9Q`) shown on Wallet → Fund. They put it in the transfer's narration/remark. Found in the narration → credited.
2. **Known sender** — once a deposit has carried a student's code, that sender bank account is remembered; their next deposit without a code is credited to the same student (only if exactly one student is tied to that account). Turn off with `BACHS_DEPOSIT_PAYER_MATCH=off`.
3. **Anything else → review queue**, never guessed: Control Centre → **Deposits** (super admin). Check the money is in the Bachs balance, then credit it to the right student by typing their code.

**Large deposits:** Bachs holds a deposit over its limit (default ₦5,000,000 per deposit and per UTC day) for manual review but still sends the webhook straight away. So a deposit over the limit is **not** auto-credited — it goes to the review queue, with the likely student suggested. If Bachs raised your limits, set `BACHS_DEPOSIT_LIMIT_NAIRA` / `BACHS_DEPOSIT_DAILY_LIMIT_NAIRA` to match.

## 4. Test in the sandbox
- Wallet → Fund shows a number starting `90` with "(test)" after the bank name and a "Test mode" note. **A sandbox number can never receive money and Bachs cannot simulate a deposit into it**, so the credit path cannot be tried end-to-end before going live. Check creation + display in sandbox; check the first real deposit live with a small amount (put the code in the narration), and once without the code to see it land in the review queue.
- Sandbox and live numbers are stored separately; swapping the key to `sk_live_…` fetches the real number by itself.

## Things to know
- A deposit **cannot be refunded through the API**. To send one back, contact Bachs support with the `charge_id` (shown as "Ref" in the Deposits tab).
- Deposits keep arriving even if payouts are restricted.
- Redelivered/replayed webhooks never double-credit: every deposit is keyed by Bachs's `charge_id` and credited by one atomic database function (`bachs_credit_deposit`).
- Missed webhooks (endpoint was down): replay them from the Bachs dashboard (`POST /v1/webhooks/replay` with the `charge_id`).


---

# Airtime, data & bills paid by bank transfer (Bachs) — setup

**How it works:** on the airtime/data page and the cable/electricity page, anyone (guest or signed-in account) who picks **Bank transfer** now pays through a Bachs checkout (one-time account number for exactly that order, valid 30 minutes) instead of Paystack. The server reads the price from the order, Bachs's `collection.succeeded` webhook marks the order paid, and the airtime/data/bill is delivered by the same code as before (AzaBazaar / Peyflex / Meledata). Paystack is used for **cards only** (the popup is limited to cards). Account holders can also pay from the wallet. Nothing about delivery changed — Bachs only collects the money.

1. **SQL:** run `sql/bachs-order-checkouts.sql` once in Supabase → SQL Editor.
2. **Bachs webhook:** nothing new — the existing endpoint already receives `collection.succeeded`, `checkout.completed` and `checkout.expired`.
3. **No new Vercel variables.** `BACHS_API_KEY`, `BACHS_WEBHOOK_SECRET` and `SITE_URL` are reused.
4. **Limits:** Bachs's NGN minimum is ₦100, so airtime/data under ₦100 automatically goes to card instead. Bachs's fee on each transfer is absorbed by you (the customer pays exactly the order price).
5. **Underpayment:** if a customer pays *less* than the order costs, nothing is delivered and the row in `bachs_order_checkouts` is marked `review` (with a note). Refund or top up by hand.
6. **Safety nets:** the page asks the server every 4 seconds, and the server asks Bachs directly, so a missed webhook cannot leave a paid customer waiting; a closed tab does not matter because the webhook delivers the order on its own.
