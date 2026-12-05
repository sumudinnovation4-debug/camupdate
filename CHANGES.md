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
