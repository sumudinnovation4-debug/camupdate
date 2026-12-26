# Super-admin data price editor
- **Page:** `admin-prices.html` (open it signed in as a SUPER admin — anyone else gets "Super admin only"). Pick a network, type the price you want for any plan and tap Save; **Reset** puts it back to the system price. **Quick change** takes ₦N off every standard plan on a network in one tap (small/gifting plans are never touched).
- **Takes effect immediately** for everyone (guests and accounts; wallet, card and bank transfer). The plan list and the order the server creates both use your price. Orders already created keep their price.
- **Safety rails:** a price below the system price (which includes your margin) or >50% above it asks you to confirm; minimum ₦50; if the provider's price goes UP after you set yours, your price **pauses itself** (customers get the system price, the plan shows PAUSED) so you can never silently sell at a loss; every change is logged in `data_price_log`.
- **How it is wired (no edits to `api/_handlers/vtu.js`):** `api/_prices.js` wraps the `vtu-plans` and `vtu-create` actions in `api/wallet/[action].js`. If it ever causes trouble, put those two lines back to `vtuHandler` and the editor is off. New action `admin-data-prices` (no new Vercel function). **Needs `sql/data-prices.sql` run once.**
- `payments.js` (v14) gets `adminDataPrices`; `sw.js` v34.

# Security round 1 (see SECURITY-AUDIT.md)
- `api/_bachs-orders.js`: an unnamed bank-transfer payment is no longer matched to "the only open order of that amount" (could pay another customer's order). Opt back in with env `BACHS_ALLOW_AMOUNT_GUESS=1`.
- `api/_charge.js`, `api/_bills.js`: database / project details are no longer sent to the browser in error messages (logged on the server instead).
- `api/wallet/[action].js`: only real action names accepted, plain 404 (no list of internal actions).
- `api/_handlers/wallet-order-checkout.js`: guest token compared in constant time.
- SQL (separate files, not in this zip): `security-audit-check.sql` (read-only) and `security-hardening.sql` (run section by section).

# Bank transfer: page no longer sticks on "Processing" / goes blank after paying
- **Cause:** the Bachs page opened in a pop-up window, which phones block. The fallback sent the whole page to Bachs, and when Bachs sent the customer back, `topup.html` / `bills.html` loaded as a brand-new page that knew nothing about the order — so it showed a blank form (or an endless "Processing" in the old tab), even though the order was paid and delivered in the background.
- **Fix:** no more pop-up. Before leaving, the page saves the order on the phone (`payments.js`, `payOrderWithBachs`) and goes to Bachs in the same tab. Bachs now returns to `…?bachs=done` (`api/_handlers/wallet-order-checkout.js`; `?bachs=cancel` if they back out). On load, `topup.html` and `bills.html` run `resumeBachs()`: show "Processing", ask the server until the money is confirmed (up to about 2 minutes), wait for delivery, then show the normal receipt (Order Successful / Payment Successful / failed with refund note) — the same screens as wallet and card.
- Pressing the phone's Back button from Bachs's page reloads the page and re-checks the order once; if it was paid the receipt shows, otherwise you just land on the form. Cancelling shows "Payment cancelled".
- If the money is slow to confirm, the receipt shows "Still processing" with the Transaction ID; the webhook still delivers the order on its own.
- Changed: `payments.js`, `topup.html`, `bills.html`, `api/_handlers/wallet-order-checkout.js`, `sw.js` (v33). No SQL, no new variables.

# Airtime, data & bills — Bachs bank transfer for EVERYONE, Paystack for cards only
- Signed-in accounts used to see "Wallet" and one "Card / bank transfer" button that opened Paystack (card AND bank transfer). Now accounts see the same three choices as the wallet funding flow: **Camplugie wallet**, **Debit card** (Paystack) and **Bank transfer** (Bachs checkout, one-time account number, 30 min). Guests keep Debit card / Bank transfer as before.
- **Paystack is card-only for these orders:** the popup is opened with `channels: ['card']` (`collectPayment({ cardOnly: true })` in `payments.js`), so Paystack no longer offers bank transfer, USSD or QR for airtime, data, cable or electricity.
- Orders under ₦100 can't use Bachs (its minimum), so the Bank transfer button is greyed out with "From ₦100 — use card for less" (accounts and guests, both pages). If the wallet can't cover the order, the page now pre-selects Bank transfer (card when under ₦100).
- Refunds: an account that paid by Bachs transfer is refunded **to its wallet** automatically, like wallet and card payments. (A GUEST who paid by transfer has no wallet — a failed delivery is listed for an admin to refund by hand, because Bachs can't refund through the API.)
- Receipt shows "Paid with: Bank transfer" / "Card / bank transfer" label unchanged; Bachs-paid orders are saved with payment method `bachs`.
- Changed: `payments.js`, `topup.html`, `bills.html`, `sw.js` (v32). **No new SQL** — `sql/bachs-order-checkouts.sql` is the same as before (included again; skip it if you already ran it, it is safe to re-run). No new Vercel function or variable.

# Airtime, data & bills — bank transfer now goes through Bachs
- Guests who choose **Bank transfer** on the airtime/data page and the cable/electricity page pay through a **Bachs checkout** (one-time account number per order) instead of Paystack. Card still uses Paystack; accounts still pay from the wallet. Delivery is unchanged — Bachs only collects the money.
- New: `api/_handlers/wallet-order-checkout.js` (route `/api/wallet/order-checkout`, no new Vercel function), `api/_bachs-orders.js` (settles an order from the webhook or from asking Bachs; claim-first so it is delivered once; underpayment → `review`, never delivered), `sql/bachs-order-checkouts.sql` (run once), `payOrderWithBachs` in `payments.js`. `api/_charge.js` / `api/_bills.js` now record which rail paid (`bachs`).
- Orders under ₦100 use card (Bachs's minimum is ₦100). Setup notes: end of `BACHS-SETUP.md`.

# SMS OTP wording
- OTP texts are now short and plain ("Your Camplugie OTP is 123456. It expires in 10 minutes. Do not share it."). In Zerelay's SMS log the long "verification code … never share it" messages were marked Failed while a short "your otp is …" text was Sent. Changed: `api/_otp.js`.

# Funding in the Transactions list + paid-but-not-credited fix
- **The wallet ledger table had no `reference` column** (error: column "reference" of relation "wallet_transactions" does not exist), so every credit — the database function AND the fallback — failed at the ledger step. New: `sql/wallet-reference.sql` (run once in Supabase → SQL Editor) adds the column. The code also no longer depends on it: if the column is missing it writes the ledger row without it and tags the note instead, so top-ups credit either way. (Card top-ups, bills and any other feature that records a `reference` need the column too — run the SQL.)
- **Root cause found (from the Control Centre screenshot):** Bachs's payment notice did not match our top-up row (no usable checkout id / reference / metadata), so the payment was held as "could not tell which student" with no student attached — nothing could credit it. Now a payment nobody is named on is matched to an unpaid checkout of the SAME exact amount that was started in the previous 3 hours by exactly ONE student (their one-time account number was only given to them). Ambiguous cases (two different students, same amount, same window) still wait for a person. Applies to new payments immediately and releases the held ones the next time the student opens Wallet or the super admin opens Deposits.
- **Held top-ups are released whatever the reason, even if the database credit function is broken.** Opening Wallet (for that student) or Control Centre → Deposits (for everyone) credits every held checkout top-up that already has a student: from the checkout rows marked review, and from the held deposit records. If `bachs_credit_deposit` fails, the same credit is done directly, behind a one-time claim, so it never doubles. Tested with the database function deliberately broken.
- **Instant credit, no admin step:** a wallet top-up whose student is known from their own checkout is credited the moment Bachs reports it, whatever status Bachs uses (SUCCEEDED / ACCEPTED / OVERPAID) and without the deposit-limit hold. Every top-up an earlier version parked in Control Centre → Deposits is released automatically: when the student opens Wallet, and whenever the super admin opens the Deposits tab. Only a payment that cannot be tied to any student still waits for a person.
- (earlier note) **Held top-ups no longer wait for the super admin.** When Bachs reports a payment as ACCEPTED but the full requested amount arrived on the student's own checkout, it is credited straight away (it used to be parked in Control Centre → Deposits). Top-ups already parked that way are released automatically the next time the student opens Wallet or taps the pending row. Short payments and anything unclear still go to review.
- **Transactions list now shows every top-up**, including ones not credited yet. A bank-transfer top-up that is waiting / being checked shows under **Funding** with a "Pending" tag; tap it to ask the bank partner right now and credit it if the money arrived (still only once). It also checks by itself when the wallet opens. Credited top-ups show as before.
- If the payments are running on a Bachs **test key** (sk_sandbox_…), tapping a pending top-up says so: a "successful" test payment is a simulation and never reaches the wallet.
- **Webhook fix:** a `collection.succeeded` for a wallet top-up is now recognised by any checkout id (`checkout_id`, `checkout.id`, `checkout_session_id`), by our `fund_…` reference, or by the `wallet_topup` metadata. Before, anything without a top-level `checkout_id` was ignored. Replays still credit once. Closed checkouts are re-checked for 7 days.
- Changed: `wallet.html`, `payments.js`, `sw.js` (v30), `api/_deposit.js`, `api/_handlers/bachs-webhook.js`, `api/_handlers/wallet-fund-checkout.js`. No SQL.

# One receipt design everywhere, one transaction list, wallet balance fix
- **Receipts:** every receipt now uses ONE template (`receipt-ui.js`): logo, big amount, status pill, dashed divider, detail rows, Share + Download, thank-you footer. Used by wallet withdrawals / transfers / history (`txscreen.js`), airtime & data (`topup.html`) and bills (`bills.html`, token shown in a highlighted block). The shared / downloaded PNG is drawn with the same design. Tap a Reference / Transaction ID on a receipt to copy it. `receipt.js` is now an empty compatibility shim.
- **One Transactions list:** Wallet no longer has a separate "Withdrawals" list. Funding, withdrawals, transfers, payments, refunds and earnings are ONE newest-first list with filter chips (All / Funding / Withdrawals / Transfers / Payments / Refunds / Earnings — only chips that have items show) and "Load more". A withdrawal appears once (its wallet row and `wallet_withdrawals` row are joined on the `[ref:…]` tag) with its live status (Processing / Failed · refunded). Tap any row to open its receipt.
- **Balance not updating after funding — fixes:**
  1. `sw.js` (v29, data cache v5): the service worker saved every Supabase GET and, on a slow network (> 3.5 s), showed the SAVED copy. That includes `wallets` and `wallet_transactions`, so a funded wallet could keep showing the old balance. Money tables (`wallets`, `wallet_transactions`, `wallet_withdrawals`, `vtu_orders`, `bills_transactions`) are now never saved, and the old saved copies are wiped on update.
  2. Wallet page refreshes balance + list whenever the app/tab comes back to the foreground (e.g. after paying in a bank app).
  3. `api/_deposit.js` / `bachs-webhook.js`: tolerant of a `data.object`-wrapped webhook payload, of other "paid" words (COMPLETED / PAID / missing status) and of other checkout status words when we ask Bachs directly. Replays still credit once (tested).
- Changed: `receipt-ui.js` (new), `txscreen.js`, `wallet.html`, `topup.html`, `bills.html`, `receipt.js`, `sw.js`, `api/_deposit.js`, `api/_handlers/bachs-webhook.js`. No SQL to run, no new Vercel function.

# Wallet funding fix: balance now credits after the checkout redirect
- Bachs sends data.status as SUCCEEDED, OVERPAID or ACCEPTED; only SUCCEEDED was handled. Now: SUCCEEDED credits, OVERPAID credits what arrived, ACCEPTED goes to the review queue. The "I am back" sync no longer depends on the exact shape of Bachs's checkout object. The wallet page also checks any recent unpaid top-up every time it opens (even if the redirect landed in a different browser), and a checkout.completed webhook triggers the same safe credit. In Bachs, also subscribe the webhook to checkout.completed.

# Wallet funding: Bachs checkout, one-time account number per payment (no narration code)
- Fund screen now asks for an amount and opens a Bachs hosted checkout restricted to bank transfer. Bachs shows a one-time account number tied to that exact payment (30 min), so students never type a code — works with Moniepoint/OPay-style apps that ignore the narration. No BVN or extra verification.
- Wallet is credited by `collection.succeeded` (matched on `checkout_id` / our `fund_…` reference) through the same atomic `bachs_credit_deposit`; the wallet page also syncs with Bachs when the student returns, so a missed webhook can't leave a paid student waiting. Camplugie absorbs Bachs's fee (student gets the full amount).
- New: `sql/bachs-checkout.sql` (run once), `api/_handlers/wallet-fund-checkout.js` (`/api/wallet/fund-checkout`). Changed: `api/_bachs.js`, `api/_deposit.js`, `api/_handlers/bachs-webhook.js` (also `checkout.expired`), `api/wallet/[action].js`, `payments.js`, `wallet.html`, `console.html`, `sw.js`, `BACHS-SETUP.md`. No new Vercel function (still 12 or fewer). In Bachs, also subscribe the webhook to `checkout.expired` and make sure the API key can create checkouts.

# Deposits through the Bachs virtual account
- Wallet → Fund now shows Camplugie's Bachs account number, bank and account name plus the student's personal deposit code; the wallet is credited automatically when the transfer arrives (`collection.succeeded` webhook). Card top-up via Paystack is still there under "Pay by card instead".
- Unmatched or over-limit deposits wait in Control Centre → Deposits for a super admin to credit. Nothing is guessed.
- New: `sql/bachs-deposits.sql` (run once), `api/_deposit.js`, `api/_handlers/wallet-deposit-account.js` (`/api/wallet/deposit-account`), `api/_handlers/admin-deposits.js` (`/api/wallet/admin-deposits`). Changed: `api/_bachs.js` (virtual-account calls), `api/_handlers/bachs-webhook.js` (handles `collection.succeeded`), `wallet.html`, `payments.js`, `console.html`, `sw.js`. No new Vercel function (still routed through `api/wallet/[action].js` and the existing webhook). See BACHS-SETUP.md → Deposits.

# Bank-style transaction screen + receipts
- Withdrawals and sending money now open a full-screen page: animated "Processing…" → "Successful" (or "Processing" while the bank confirms, then it flips by itself, or "Failed — money back in your wallet").
- Each success page has a receipt that can be shared or downloaded as an image. Wallet → Withdrawal history and Activity now have a "Receipt" button on every row.
- New: txscreen.js. Airtime/data and bills already had their own processing + receipt pages and are unchanged.

# Transaction PIN
- Users set a 4-digit PIN (Wallet → PIN button, or the first time they spend). It is asked for on: paying with the wallet (orders), airtime, data, bills paid from the wallet, sending money to another user, and withdrawals.
- Guests paying directly with Paystack are never asked. The super admin is not asked on withdrawals / Send money.
- 5 wrong tries lock the PIN for 30 minutes. "Forgot PIN" sends a one-time code to the verified email/phone and sets a new PIN.
- New: sql/transaction-pin.sql (run once), api/_pin.js, api/_handlers/wallet-pin.js (/api/wallet/pin), PIN pop-ups in payments.js, PIN button in wallet.html.
- Optional Vercel variable: TXN_PIN_PEPPER (any long random string; adds a server secret to the PIN hashes — set it once and never change it, or every PIN must be reset). Withdrawals still ask for the emailed/SMS code too; set WITHDRAW_OTP_REQUIRED=false if you want the PIN alone.

# Bachs payouts (replaces Kuda)
- Withdrawals are paid out only by Bachs: platform balance → the user's Bachs connected account → their bank. A failed payout refunds the wallet once and sweeps the money back. See BACHS-SETUP.md.
- New: api/_bachs.js, api/_handlers/bachs-webhook.js (reached at /api/webhooks/bachs), api/_handlers/admin-disburse.js, sql/bachs-payouts.sql.
- Super admin skips the withdrawal code and can send money to any bank account (Control Centre → Send money).
- Bank list / name check now come from Paystack's directory; Kuda files and env vars removed.

# Camplugie fix pass — what changed

## Payments / withdrawals (code)
- api/paystack-webhook.js — `bodyParser:false` was being overwritten (set before `module.exports = …`), so Paystack's signature could never verify and failed-transfer refunds never ran. Fixed. Now also handles `charge.success` so a payment is credited even if the buyer closes the tab.
- api/_charge.js (new) — one idempotent routine shared by the browser verify call and the webhook (no double credit).
- api/_handlers/wallet-withdraw.js — real failure reasons (code + admin-only detail), safe handling of timeouts (checks Paystack before refunding), refund-once guard, OTP status handled.
- api/_lib.js — Paystack error classifier (`describePaystackError`), robust fetch wrapper.
- api/_handlers/paystack-banks.js (new) + wallet.html — full Paystack bank list instead of 12 hard-coded banks.
- api/_handlers/paystack-create-recipient.js — saves are checked (errors no longer swallowed), account number validated.
- payments.js — popup now re-sends metadata; errors carry `code`/`detail`.
- wallet.html — hides internal `[ref:…]` tags from transaction notes; clearer withdraw errors.

## UI
- theme.js / theme.css (new) — ONE theme system for every page (follows phone setting, optional override in Settings → Appearance). Removed the stray floating 🌙 buttons.
- Dark header patch: chat-thread / group-thread / home / notifications / swift headers and bars had hard-coded dark backgrounds in light mode → now theme-aware.
- groups.html — a duplicate `display:flex` kept the "create group" overlay permanently on top, dimming the whole page. Fixed.
- Text on amber buttons/chips was dark-on-brown in light mode → `--on-accent`.
- Wallet's separate purple dark palette removed so it matches the rest.
- Policy pages, Settings, Swift, Group chat now support light mode like the rest.
- native/capacitor.config.json — status-bar style follows the device theme.
- Removed: about.html, contact.html (GLC Foundation pages that don't belong here), settings-1.html (stale duplicate).
- .vercelignore (new) — keeps native/ (signing keystore), .github, zips, .sql and old server copies from being publicly downloadable.
- sw.js cache bumped to v10.

## Instant start, WhatsApp-style (second pass)
- snap.js (new, loaded on every page) — saves the finished screen of Home, Market, Yard, Chats, Profile, Wallet, Orders, Cart, Groups, chat threads, Listing and Settings on the phone, per signed-in user. Next open paints that screen in the first frame (~0.1s), the live page loads underneath, and the saved screen fades out when fresh data is in (max 8s). Wiped on sign-out.
- The logo launch splash (pwa.js) is skipped whenever a saved screen exists; it only plays the very first time.
- Session guard: if the login token can't be refreshed because of no/poor signal, the user stays signed in instead of being sent to the login page. A truly revoked login still goes to login.
- sw.js (v11) — pages now open from the saved copy instantly and refresh in the background; the Supabase library from the CDN is saved so a cold start with no signal doesn't give a blank page.
- Opening camplugie.com while signed in goes straight to the app.

## Round 3 — Control Centre (super admin)
- `console.html`: platform-wide control centre (overview analytics, users, orders, money/Paystack, moderation, broadcast, settings, audit log, CSV export). Reachable from `admin.html` for super admins.
- `api/admin/[action].js` → `api/_handlers/admin-api.js`: all actions run on the server; super-admin only; every change is written to `admin_audit_log`. No new Vercel function beyond the one router (10 of 12 used).
- `sql/admin-control-centre.sql`: run once in Supabase. Makes kamaldeenmuhammad11@gmail.com super admin; adds audit log, settings, report status.
- `wallet-withdraw.js` now honours the "withdrawals enabled" switch and minimum withdrawal.
- Optional env: `SUPER_ADMIN_EMAILS` (comma-separated) as a fallback super-admin list.

## Round 4 — Airtime & data (AzaBazaar)
- `topup.html` (new): buy airtime / data → checkout (wallet if balance is enough, otherwise Paystack) → receipt. "Sell data" and the bills (electricity, cable TV) are "coming soon".
- `home.html`: new "Airtime & bills" section (Airtime, Data live; Electricity, Cable TV marked SOON).
- `api/_azabazaar.js` (new): AzaBazaar client + pricing (data = cost +50%, rounded up to ₦10; airtime = face value). Env: AZABAZAAR_API_KEY, AZABAZAAR_WEBHOOK_SECRET, AZABAZAAR_SANDBOX, optional VTU_DATA_MARKUP_PCT / VTU_AIRTIME_MARKUP_PCT.
- `api/_vtu.js` (new): deliver / refund / settle. Claim-first, so no double delivery or double refund.
- `api/_handlers/vtu.js` (new) served through the existing `api/wallet/[action].js` (vtu-plans, vtu-create, vtu-pay, vtu-status). Paystack path: `order_type: 'vtu'` in initialize / verify / webhook / `_charge.js`.
- `api/webhooks/azabazaar.js` (new, its own file so the body stays raw for the HMAC check). Vercel functions: 11 of 12.
- `sql/vtu-orders.sql`: run once in Supabase (table, RLS, and wallet notification wording for debits).
- `payments.js?v=3`, `sw.js` caches topup.html, wallet.html labels the new transaction type, `vercel.json` gives the payment functions a 30s limit.

## Data provider → VTUGATE
- `api/_vtugate.js` (new): plans (`/api/v1/fetchdataplans`), purchase (`/api/v1/buydata`), requery (`/api/v1/transactionstatus`). Bearer key from env `VTUGATE_API_KEY`.
- Data (MTN, Airtel, Glo, 9mobile) uses VTUGATE; airtime stays on AzaBazaar. Wired in `api/_handlers/vtu.js` and `api/_vtu.js`.
- Failures now return a readable message (bad key, rate limit, provider down, empty plan list) instead of a blank list.
- Data selling price is now cost + ₦50 rounded up to next ₦50 (₦380→₦450, ₦1,000→₦1,050). Env VTU_DATA_PROFIT_NAIRA / VTU_DATA_ROUND_NAIRA.
- Data price = (cost + ₦100) + Paystack allowance (1.5%, +₦100 if ≥₦2,500), rounded up to ₦50. Env VTU_DATA_PROFIT_NAIRA / VTU_DATA_FEE_PCT / VTU_DATA_ROUND_NAIRA.
- Data pricing is now tiered (₦20→₦40, ₦85→₦100, ₦290→₦450, ₦850→₦950; ≥₦1,000 = +₦100 +1.5%). Override with VTU_DATA_TIERS.
- Airtime now also goes through VTUGATE (/api/v1/buyairtime). AzaBazaar is no longer used for purchases.

## Data catalogue, guest checkout, premium UI
- `api/_catalog.js` (new): the ONLY data plans sold (MTN 18, Airtel 18, Glo 14, 9mobile 12), grouped Daily / Weekly / Monthly, smallest → biggest.
  Matched to VTUGATE plans by size + validity; backend type preference SME → CG; gifting / datashare / awoof are never used. Customers only see e.g. "MTN Data" and "1GB - 30 Days".
  A plan VTUGATE doesn't currently offer is simply hidden (the plans response lists these under `unavailable`, visible in the browser's network tab).
- Guest checkout (default for visitors): no account / password / email. Needs recipient phone + buyer phone (receipt) + Paystack payment. Delivery via VTUGATE, then "Order Successful" with a Transaction ID (CP-XXXXXXXXXX).
  Guests are refunded to their card through Paystack if delivery fails. Ownership of a guest order is proven by a secret token held by the buyer's browser.
- Signed-in users: wallet or card, plus "Recent orders" (includes guest orders placed with the phone number on their profile).
- Airtime: only MTN / Airtel / Glo / 9mobile, any amount ₦50–₦50,000, priced exactly at face value (fixed a ₦10 round-up).
- **RUN ONCE in Supabase → SQL Editor:  sql/vtu-guest.sql**  (makes user_id optional + adds guest columns). Guest checkout won't work until you do.

## Round 5 — Prices set by users, full light/dark pass
- **Marketplace (chat-thread.html):** the seller now sets the deal price. "Start transaction" opens a price sheet (prefilled with the listing price, shows the 5% fee and what the seller receives), then locks the pickup location. The escrow row stores that exact amount; the buyer sees "Price set by seller ₦X" and pays that amount (wallet or card). While the buyer hasn't paid, the seller can use "Change price". The server already checks the paid amount against the escrow row, so nothing needs changing in the API. A chat pill records every price set/changed.
- **Swift (swift.html):** the person who owns the goods now sets the delivery price (₦300–₦100,000). The old auto-calculated fee is kept as a one-tap "Suggested" price with quick −₦100 / +₦100 / +₦500 chips, and a warning if the price is below the suggestion. Runners see "Price set by requester · you earn ₦X (after 5%)" on each request.
- **Bug fix:** "Request delivery" from a paid chat deal led to a locked "seller hasn't marked this as sold" card because nothing ever sets listings.status = 'sold'. Delivery now unlocks when the buyer's escrow for that listing is paid (or released).
- **Light/dark:** payment method sheet (payments.js) was always dark; auth.html, download.html, offline.html and console.html now follow the theme too. New `--on-money` token for text on green buttons. Call screens stay dark on purpose (full-screen video).
- payments.js?v=6, sw.js cache v14.

## Round 6 — Mele Data (data + airtime only)
- **New provider:** `api/_meledata.js` replaces VTUGATE for airtime and data, written to Mele's published docs (base https://api.meledata.ng/api/v1/developer, `Authorization: Token`, GET /data/plans, POST /data, POST /topup, GET /airtime/status). Only `MELEDATA_API_KEY` is needed in Vercel (use the Test Secret Key first, then the Live one). "Corp Gift" plans are the CG fallback; HOT / Social / Always ON / gifting plans are never sold.
- **Webhook:** `api/webhooks/meledata.js` (replaces the AzaBazaar one; same function count). Set the URL `https://camplugie.com/api/webhooks/meledata` on Mele's /developer page and put its whsec_… secret in Vercel as `MELEDATA_WEBHOOK_SECRET`.
- **Plans:** `api/_catalog.js` now holds the exact 62 plans (MTN 18, Airtel 18, Glo 14, 9mobile 12) with fixed cost + sell price. Only those plans show, one per size, named like "1GB - 30 Days", in Daily | Weekly | Monthly tabs, smallest first. SME / CG / Corporate never reach the browser.
- **SME → CG fallback:** data tries the SME plan id; if it is disabled, out of stock or fails, the same size + validity is bought from CG/Corporate. The customer pays the same sell price. `vtu_orders.source_used` records `SME` or `CG`. Gifting / DataShare plans are never used. Uncertain results (timeouts) never trigger a second purchase.
- **Airtime:** MTN, Airtel, Glo, 9mobile only, any amount ₦50–₦50,000, sold at face value. Expected Mele discount (MTN 2.5%, Airtel 3%, Glo 3.5%, 9mobile 3%; adjust with MELEDATA_DISCOUNT_MTN etc.) is logged in `cost_kobo`.
- **Guest checkout:** guests choose Debit card or Bank transfer (Paystack is locked to the chosen channel). No fee either way (the earlier ₦50 card fee was removed in Round 8).
- **Run `sql/vtu-mele.sql` once in Supabase before deploying.**
- **Swift map:** tiles fall back to OpenStreetMap if CARTO errors, and routing tries a second router before drawing a straight line.

## Round 7 — Withdrawal fee (the wallet-to-bank fee)
- Wallet → bank withdrawals now cost **1.5% of the amount, capped at ₦300, no minimum** (was a 5% commission). Taken before the transfer: withdraw ₦20,000 → fee ₦300 → bank receives ₦19,700. Server rule: `withdrawalFee()` in `api/_lib.js`; the same rule drives the live preview in the withdraw sheet ("You withdraw / Fee (1.5%) or Fee … (capped) / You will receive").
- New `wallet_withdrawals` table (withdrawal_amount, withdrawal_fee, net_amount, user_id, status, bank, date). Status moves pending → success / failed from the transfer result and the Paystack webhook; failed withdrawals are refunded in full. wallet.html has a new "Withdrawals" history list. **Run `sql/wallet-withdrawals.sql`.**

## Round 8 — Withdrawal fee is the ONLY fee
- Removed the ₦50 guest card fee. Removed the 5% commission everywhere (`COMMISSION_RATE = 0`; chat deals, cart, listing, Swift orders now store 0 commission; price sheets and Swift runner cards show no fee). Terms, refund policy and the landing page now say the only fee is the 1.5% (max ₦300) withdrawal fee.
- Ambassador rewards are unchanged (still 20% of 5% of a sale = 1%, paid by Camplugie, not charged to users).

## Round 9 — Guests can pay bills too (Peyflex: electricity + cable TV)
- **Guest checkout is back for bills.** `bills.html` is no longer a demo: it now loads live electricity companies and cable packages from Peyflex, verifies the meter / IUC name, and charges for real. Same look as the airtime & data page. No account, password or email; a guest enters one phone number, pays by debit card or bank transfer (Paystack), and gets the receipt + electricity token on screen. Orders are remembered on that phone ("Your recent bills on this phone") so a token is never lost. Accounts can also pay from the wallet and see Recent bills.
- **New shared engine `api/_bills.js`** — price comes from Peyflex (never the browser), claim-first state machine `AWAITING_PAYMENT → PAID → PENDING → SUCCESS | FAILED → REFUNDED`, so a double tap, a Paystack retry or the webhook arriving together with the browser can never deliver twice or refund twice. Guests are refunded to their card/bank through Paystack when Peyflex fails; accounts back to the wallet. An unclear Peyflex answer (timeout) is NEVER auto-refunded: it stays PENDING and every admin gets a notification to check the Peyflex dashboard first.
- `api/_handlers/bills.js` rewritten: plans / verify / create / status open to guests (with a light per-IP throttle on the lookups); wallet pay + history need a sign-in. New actions `bill-create`, `bill-pay`, `bill-status` (the old `bill-*-buy` actions were removed). No new Vercel function — still 11 of 12.
- Card / transfer payments for bills run through the existing Paystack routes with `order_type: 'bill'` (initialize, verify, webhook and `_charge.js`). The webhook now credits a bill even if the buyer closes the tab right after paying.
- `api/_peyflex.js`: safer result reading (prepaid "success" with no token → PENDING for a manual check instead of a refund; postpaid success has no token by design → SUCCESS), and the Peyflex balance check can no longer block sales by itself.
- Service fee is `BILLS_FEE_NAIRA` (default ₦70, set 0 for no fee). **Run `sql/bills-guest.sql` once in Supabase** (replaces `bills-peyflex.sql`, which was removed).
- `payments.js?v=8` (new `CPPay.bill*` helpers), `receipt.js?v=3` (token no longer shows its label inside the PNG), sw.js cache v22, landing page + login page now mention bills for guests.

## Round 10 — Data prices from Mele's list (+₦40), offline "saved screen", top gap, landing bills button
- **Data prices fixed.** `api/_catalog.js` now holds Mele Data's own SME and Corporate-Gifting (CG) price list (plan ids + prices from their docs). **Selling price = Mele's price + ₦40** (env `VTU_DATA_BASE_FEE_NAIRA`, default 40). When Mele's live plan list answers for a plan, its live price is used, so prices can't go stale. MTN 11 plans, Airtel 18, Glo 6, 9mobile 8; one plan per size + validity (e.g. "1GB - 30 Days"). Gifting / Always-ON / HOT / Social bundles are no longer sold, so the old "small lane" is gone. A CG backup is only kept when it would not cost us more than the customer paid. If Mele's plan list is down, the price list still shows (a failed purchase is refunded as before). **If Mele changes a price or adds a plan, edit the `ROWS` table at the top of `_catalog.js`.**
- **Offline like Instagram / WhatsApp.** `snap.js` (v2): the saved screen is no longer faded away to the empty page when the phone has no signal. It stays up (scrollable, links work) with a small "Offline — showing your saved screen" pill, and the page reloads by itself with fresh data the moment the signal is back. Service worker v23: saved data is used after 3.5 s on a slow network instead of 6 s.
- **Blank gap above every header.** `theme.css` no longer adds the Android fallback inset variable on top of the browser's own safe-area value (that fallback was applied even when the app window already starts below the status bar). Only `env(safe-area-inset-*)` is used, capped at 48px / 40px.
- **Landing page:** its own "Pay bills — electricity & TV" button next to "Buy airtime & data".
- Cache-busting: `snap.js?v=2`, `theme.css?v=2` on every page.

## Round 11 — One-time codes (OTP) via Zerelay, cookie banner
- **OTP for sign-up and withdrawals, sent through Zerelay** (`api/_zerelay.js`, `api/_otp.js`, `api/_handlers/otp.js`). Zerelay only sends messages, so Camplugie makes and checks the codes itself: 6 digits, 10 minutes, one use, max 5 tries, 60 s between sends, 5 per hour per address, per-IP cap, only a hash is stored.
- **One verification only — email OR phone, never both.** Sign-up has "Sign up with email" / "Sign up with phone". Email → code by email. Phone → code by SMS (account uses the app's existing hidden phone login address, so phone login keeps working). Google accounts → withdrawal codes go to their email.
- **Account is created only after the code is right** (server uses the Supabase admin API with the email already confirmed), so the "Confirm email" toggle in Supabase no longer matters.
- **Withdrawals need a fresh code** (wallet.html: amount → code → confirm). The server refuses `/api/wallet/withdraw` without a valid code; the code is tied to the exact amount and saved bank account. Switch off only in an emergency with `WITHDRAW_OTP_REQUIRED=false`.
- No new Vercel function (routed through `api/wallet/[action].js`: `otp-send`, `otp-register`) — still 12 of 12.
- onboarding.html skips the old "add phone & password" step for accounts that already verified a contact.
- **Run `sql/otp-and-cookies.sql` once in Supabase** (tables `otp_codes`, `verified_contacts`).
- **Env vars:** `ZERELAY_API_KEY` (required), optional `ZERELAY_SENDER_ID`, `ZERELAY_SENDER_IDENTITY_ID`, `ZERELAY_SMS_ROUTE`, `OTP_SECRET`, `WITHDRAW_OTP_REQUIRED`.
- **Cookies:** `cookies.js` banner on every page (Accept all / Essential only / Choose), choice kept 12 months, "Cookie settings" row in Settings, new `cookie-policy.html`, privacy policy updated (Zerelay + cookies). "Saved screens" (snap.js) only save after the person allows them. No ads/analytics cookies exist.
- `payments.js?v=9`, `cookies.js?v=1`, sw.js cache v26.
