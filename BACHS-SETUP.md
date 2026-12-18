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

# Deposits (Bachs virtual account) — setup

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
