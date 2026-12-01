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
