// Bachs (https://docs.bachs.io) — how Camplugie pays withdrawals out. Paystack and Bachs both take deposits;
// ONLY Bachs sends money out.
//
// How a withdrawal works on Bachs Connect (each user = one "connected account" with its own balance):
//   1) ensureAccount      — POST /v1/accounts           (once per user, payouts-only, Camplugie is responsible, nobody logs in)
//   2) ensureDestination  — POST /v1/payouts/destinations  (X-Account-Id) — the user's saved bank account
//   3) sendToAccount      — POST /v1/transfers          (platform balance → user's account, instant, free)
//   4) createPayout       — POST /v1/payouts            (X-Account-Id) — user's balance → their bank
//   5) payout.paid / payout.failed webhooks (or GET /v1/payouts/{id}) tell us how it ended.
//   If a payout definitely fails, sweepBack() takes the money back to the platform balance.
//
// Rules from Bachs's own integration guide that this file follows:
//   • money is a DECIMAL STRING ("1500.00"), never a number or kobo;
//   • every POST carries an Idempotency-Key we persist per business operation;
//   • a timeout or 5xx is an UNCERTAIN outcome — reconcile (GET) before sending again, never blindly retry;
//   • webhooks are verified against the RAW body with X-Bachs-Signature-V2 before anything is parsed.
const crypto = require('crypto');

const clean = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
const key = () => clean(process.env.BACHS_API_KEY);
const isLive = () => key().startsWith('sk_live_');
const base = () => clean(process.env.BACHS_BASE_URL) || (isLive() ? 'https://api.bachs.io' : 'https://sandbox-api.bachs.io');
const configured = () => !!key();
const makeRef = (prefix) => `${prefix}_${crypto.randomBytes(7).toString('hex')}`;

// kobo (integer) → "1234.50"   (integer maths only, so there is never a floating-point surprise)
const nairaStr = (kobo) => {
  const k = Math.abs(Math.round(Number(kobo)));
  return `${Math.floor(k / 100)}.${String(k % 100).padStart(2, '0')}`;
};

class BachsError extends Error {
  constructor(message, o = {}) {
    super(message);
    this.name = 'BachsError';
    this.status = o.status || 0;          // HTTP status (0 = never got one)
    this.errorCode = o.errorCode || null; // Bachs's machine-readable error_code
    this.detail = o.detail || message;
    this.raw = o.raw || null;
    this.unknown = !!o.unknown;           // true → Bachs MAY have applied the request (timeout / 5xx / dropped connection)
    this.notConfigured = !!o.notConfigured;
  }
}

// One HTTP call. 2xx → parsed JSON. 4xx (except 408) → BachsError with unknown=false (definitely NOT applied).
// timeout / network / 5xx / 408 → BachsError with unknown=true (reconcile before retrying).
async function call(method, path, { body, accountId, idempotencyKey, timeoutMs = 20000 } = {}) {
  if (!configured()) throw new BachsError('BACHS_API_KEY is not set', { notConfigured: true });
  const headers = { Authorization: `Bearer ${key()}`, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (accountId) headers['X-Account-Id'] = accountId;
  if (idempotencyKey && method !== 'GET') headers['Idempotency-Key'] = idempotencyKey;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let r, text;
  try {
    r = await fetch(base() + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal: ctl.signal });
    text = await r.text();
  } catch (e) {
    throw new BachsError(`Bachs did not answer (${e.name === 'AbortError' ? 'timeout' : e.message})`, { unknown: true });
  } finally { clearTimeout(timer); }
  let json = null; try { json = text ? JSON.parse(text) : null; } catch (_) {}
  if (r.ok) return json || {};
  const detail = (json && (json.detail || json.message)) || text.slice(0, 200) || `HTTP ${r.status}`;
  throw new BachsError(`Bachs ${r.status}: ${detail}`, {
    status: r.status, errorCode: json && json.error_code, detail, raw: json,
    unknown: r.status >= 500 || r.status === 408,
  });
}

// ── Connected accounts ────────────────────────────────────────────────────────────────────────────────────────
// Payouts-only account: it only ever receives money from us and sends it to its owner's bank. We are responsible for
// it (losses) and we absorb Bachs's flat payout fee (fees.collector = 'platform'), so the user gets exactly the net
// amount shown. Both choices are permanent once the account exists. contact_email must be the person's OWN real email.
async function createAccount({ email, name, idempotencyKey }) {
  return call('POST', '/v1/accounts', {
    idempotencyKey,
    body: {
      contact_email: email, display_name: name || undefined, country: 'NG', entity_type: 'individual', dashboard: 'none',
      capabilities: { payouts: { requested: true } },
      responsibilities: { fees: { collector: 'platform' }, losses: { collector: 'platform' } },
    },
  });
}
const getAccount = (id) => call('GET', `/v1/accounts/${encodeURIComponent(id)}`);

// Is the account allowed to be paid out yet? { ready, status, due }
function accountReadiness(acct) {
  const cap = acct && acct.capabilities && acct.capabilities.payouts;
  const status = cap ? cap.status : (Array.isArray(acct && acct.enabled_capabilities) && acct.enabled_capabilities.includes('payouts') ? 'active' : 'unknown');
  const due = (acct && acct.requirements && acct.requirements.currently_due) || [];
  return { ready: status === 'active', status, due };
}

// ── Payout destinations (the user's bank account, saved on THEIR connected account) ──────────────────────────────────
async function createDestination(accountId, { bankCode, accountNumber, idempotencyKey }) {
  // Nigerian bank details are resolved by Bachs when the destination is saved (the response carries the resolved account_name).
  return call('POST', '/v1/payouts/destinations', {
    accountId, idempotencyKey,
    body: { type: 'bank_account', currency: 'NGN', bank_code: String(bankCode), account_number: String(accountNumber) },
  });
}
const getDestination = (accountId, id) => call('GET', `/v1/payouts/destinations/${encodeURIComponent(id)}`, { accountId });
function destinationUsable(d) {
  if (!d) return false;
  if (d.is_usable === true || d.usable === true) return true;
  if (d.is_usable === false || d.usable === false) return false;
  const s = String(d.status || d.state || '').toLowerCase();
  if (!s) return true; // Bachs gave no status field — let the payout itself decide (it fails safely if the destination isn't approved)
  return ['active', 'approved', 'verified', 'usable', 'ready'].includes(s);
}

// ── Banks ────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Bachs only pays banks (and codes) from ITS OWN list — GET /v1/reference/banks?country=NG → { banks: [{ name, code }] }.
let bankCache = { at: 0, banks: null };
async function banks() {
  if (bankCache.banks && Date.now() - bankCache.at < 6 * 3600 * 1000) return bankCache.banks;
  const r = await call('GET', '/v1/reference/banks?country=NG');
  const list = (r.banks || []).filter((b) => b && b.code && b.name).map((b) => ({ code: String(b.code), name: String(b.name) })).sort((a, b) => a.name.localeCompare(b.name));
  if (list.length) bankCache = { at: Date.now(), banks: list };
  return list;
}

// ── Transfers (platform balance ⇄ a user's account) ──────────────────────────────────────────────────────────────────
const sendToAccount = ({ accountId, amountKobo, group, idempotencyKey }) =>
  call('POST', '/v1/transfers', { idempotencyKey, body: { destination: accountId, amount: nairaStr(amountKobo), currency: 'NGN', transfer_group: group } });
const sweepBack = ({ accountId, amountKobo, group, idempotencyKey }) =>
  call('POST', '/v1/transfers', { accountId, idempotencyKey, body: { destination: 'self', amount: nairaStr(amountKobo), currency: 'NGN', transfer_group: group } });

// ── Payouts ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const createPayout = ({ accountId, destinationId, amountKobo, reference, idempotencyKey }) =>
  call('POST', '/v1/payouts', { accountId, idempotencyKey, body: { destination: destinationId, amount: nairaStr(amountKobo), reference, narration: 'Camplugie' } });
const getPayout = (accountId, id, opts) => call('GET', `/v1/payouts/${encodeURIComponent(id)}`, { accountId, ...(opts || {}) });

// Bachs payout status → 'success' | 'failed' | 'pending'. Anything unrecognised stays pending (never refund on a guess).
function classifyPayout(p) {
  const s = String((p && (p.status || (p.payout && p.payout.status))) || '').toLowerCase();
  if (['paid', 'completed', 'complete', 'succeeded', 'success', 'successful', 'settled'].includes(s)) return 'success';
  if (['failed', 'canceled', 'cancelled', 'rejected', 'returned', 'reversed', 'declined', 'blocked'].includes(s)) return 'failed';
  return 'pending';
}
const payoutFailureText = (p) => String((p && (p.failure_reason || p.failure_message || p.failure_code || p.status_details || p.detail)) || (p && p.status) || 'failed').slice(0, 200);

// Friendly text for students; the raw text goes to ADMINS only.
function describeError(err) {
  const c = String((err && err.errorCode) || '').toLowerCase(), m = String((err && err.message) || '').toLowerCase();
  if (/insufficient|balance/.test(c + m)) return { code: 'unavailable', message: 'Withdrawals are temporarily unavailable. Our team has been alerted — please try again later.' };
  if (/destination|bank|account_number|bank_code/.test(c + m)) return { code: 'RESAVE_BANK', message: 'We could not use that bank account. Please re-add it (Wallet → Bank account) and try again.' };
  if (err && err.unknown) return { code: 'delayed', message: 'Your bank is taking a little longer than usual. We will update your wallet as soon as it responds.' };
  return { code: 'failed', message: 'We could not send that withdrawal right now. Your money is safe in your wallet — please try again shortly.' };
}

// ── Virtual accounts (deposits) ──────────────────────────────────────────────────────────────────────────────────
// ONE permanent NGN number per Bachs account (not per customer). It receives bank transfers from any Nigerian bank; each
// one arrives as a collection.succeeded webhook. There is no "top up" / "fund balance" call — money only comes in by the
// customer sending a transfer to this number. Needs the API key scopes virtual_accounts:read + virtual_accounts:write and
// the virtual-accounts capability to be active (before that, POST answers 403 FORBIDDEN).
//   GET  /v1/virtual-accounts?currency=NGN → the number, or 404 NOT_FOUND if there is none yet
//   POST /v1/virtual-accounts {currency}   → creates it; calling again returns the SAME number, so it is safe to retry
//        (so no Idempotency-Key here: a cached early failure must never be replayed once the capability is on)
const getVirtualAccount = (currency = 'NGN') => call('GET', `/v1/virtual-accounts?currency=${encodeURIComponent(currency)}`);
const createVirtualAccount = ({ currency = 'NGN', bankCode } = {}) =>
  call('POST', '/v1/virtual-accounts', { body: { currency, ...(bankCode ? { bank_code: String(bankCode) } : {}) } });
// → { id, currency, account_number, account_name, bank_name, bank_code, status } or null when Bachs sent no number
function normalizeVirtualAccount(r) {
  let o = r && (r.virtual_account || r.data) || r;
  if (Array.isArray(o)) o = o[0];
  if (!o || !o.account_number) return null;
  return {
    id: String(o.id || ''), currency: String(o.currency || 'NGN'), account_number: String(o.account_number),
    account_name: o.account_name || null, bank_name: o.bank_name || null, bank_code: o.bank_code ? String(o.bank_code) : null, status: o.status || null,
  };
}


// ── Checkout sessions (wallet funding) ───────────────────────────────────────────────────────────────────────────
// POST /v1/checkout-sessions with a raw `pricing` (no catalog product) restricted to payment_method_types
// ['NGN_BANK_TRANSFER']. Bachs's hosted page then shows ONE-TIME account number valid for this exact order, so the payer
// never types a code. `reference` (ours, unique, ≤128) and `metadata` come back on collection.succeeded together with the
// checkout_id. success_url gets ?checkout_id=<id> appended by Bachs, so it must NOT already contain a query string.
// Needs the API key to be allowed to create checkouts (Developer Portal → API keys → scopes).
const createCheckout = ({ amountKobo, reference, metadata, successUrl, cancelUrl, email, expiresInMinutes = 30 }) =>
  call('POST', '/v1/checkout-sessions', {
    idempotencyKey: reference,
    body: {
      pricing: { currency: 'NGN', amount: nairaStr(amountKobo), price_type: 'fixed' },
      payment_method_types: ['NGN_BANK_TRANSFER'],
      reference, metadata, success_url: successUrl, cancel_url: cancelUrl, expires_in_minutes: expiresInMinutes,
      ...(email ? { customer: { email } } : {}),
    },
  });
const getCheckout = (id) => call('GET', `/v1/checkout-sessions/${encodeURIComponent(id)}`);

// ── Webhooks ───────────────────────────────────────────────────────────────────────────────────────────────────────
// X-Bachs-Signature-V2: "t=<unix>,v1=<hex>[,v1=<hex>…]" — hex HMAC-SHA256 of  `${t}.${rawBody}`  with the endpoint's signing
// secret. More than one v1 can appear while a secret is rotating; any match is enough. Falls back to the older
// X-Bachs-Timestamp + X-Bachs-Signature pair (same maths). Timestamp must be within 5 minutes.
function verifyWebhook(raw, headers, secret, toleranceSec = 300) {
  if (!secret) return { ok: false, why: 'BACHS_WEBHOOK_SECRET not set' };
  const h = (n) => String(headers[n] || '');
  let t = null, sigs = [];
  const v2 = h('x-bachs-signature-v2');
  if (v2) {
    for (const part of v2.split(',')) { const i = part.indexOf('='); if (i < 0) continue; const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim(); if (k === 't') t = v; if (k === 'v1') sigs.push(v); }
  } else { t = h('x-bachs-timestamp'); if (h('x-bachs-signature')) sigs.push(h('x-bachs-signature').trim()); }
  if (!t || !/^\d+$/.test(t) || !sigs.length) return { ok: false, why: 'missing signature headers' };
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec) return { ok: false, why: 'stale timestamp' };
  const want = crypto.createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
  const wb = Buffer.from(want);
  const ok = sigs.some((s) => { const sb = Buffer.from(String(s)); return sb.length === wb.length && crypto.timingSafeEqual(sb, wb); });
  return ok ? { ok: true } : { ok: false, why: 'bad signature' };
}

module.exports = {
  configured, isLive, makeRef, nairaStr, BachsError, call,
  createAccount, getAccount, accountReadiness,
  createDestination, getDestination, destinationUsable, banks,
  sendToAccount, sweepBack, createPayout, getPayout, classifyPayout, payoutFailureText,
  getVirtualAccount, createVirtualAccount, normalizeVirtualAccount,
  createCheckout, getCheckout,
  describeError, verifyWebhook,
};
