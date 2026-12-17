# Bachs payouts — setup (do these in order)

Withdrawals are now paid out **only by Bachs**. Deposits can come from Paystack **or** Bachs (see "Not done yet").

## 1. Bachs dashboard
1. **Connect must be switched on** for your Bachs account (needs a verified registered business). Ask Bachs support in the dashboard chat if it isn't.
2. Fund your **platform NGN balance** — every withdrawal is a transfer out of it, and a payout fee (flat, about ₦50) is absorbed by you.
3. Developer Portal → **API keys**: create a key that can manage connected accounts, transfers and payouts.
4. Developer Portal → **Webhooks → Add endpoint**: `https://www.camplugie.com/api/webhooks/bachs`, events `payout.paid`, `payout.failed` (and any other `payout.*`). Copy the **signing secret**.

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
- Every user gets a Bachs "connected account" the first time they withdraw. Bachs needs the person's **own real email** (no `+` aliases, no `@camplugie.com`). Phone-only users are asked to add an email once.
- Everyone who saved a bank account under Kuda is asked to **re-add it once** (Kuda's bank codes don't work on Bachs).
- Super admin (`isSuperAdmin` in `api/_lib.js`): confirmed email on the list **and** `is_admin` in the database, checked on the server from the signed-in token. They skip the withdrawal code, and get a **Send money** tab in the Control Centre (`console.html`) to pay any bank account from the Bachs balance. Every payout is stored in `admin_disbursements` with who sent it.
- Bachs rules say a payout destination should belong to the account it is paid from. Sending to arbitrary third-party accounts may be refused by Bachs — if so the error appears in the Send money tab. Ask Bachs support to confirm it is allowed for your business.
