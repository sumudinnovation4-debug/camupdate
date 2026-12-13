// Kuda Business API client — used ONLY for payouts (wallet → bank withdrawals).
// Paystack still collects every payment; Kuda sends the money out instantly.
//
// Env vars (Vercel → Settings → Environment Variables):
//   KUDA_ENV              "production" for live. Anything else (or unset) = UAT sandbox, so a missing
//                         variable can never move real money.
//   KUDA_BUSINESS_EMAIL   the email on your Kuda Business account
//   KUDA_API_KEY          Business API key (Kuda dashboard → Business API → API Keys)
//   KUDA_ACCOUNT_NUMBER   your Kuda Business MAIN account number — withdrawals are paid from it
//   KUDA_WEBHOOK_USERNAME / KUDA_WEBHOOK_PASSWORD   credentials you set on Kuda's webhook page
//   (optional) KUDA_ACCESS_TOKEN  a fixed token; normally leave unset — tokens are fetched automatically
//
// Every call is: POST {base}/  { serviceType, requestRef, data }  with  Authorization: Bearer <token>.
// Amounts are in kobo, as strings. Server-side only — never import this from frontend code.
const crypto = require('crypto');

const clean = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
const isLive = () => clean(process.env.KUDA_ENV).toLowerCase() === 'production';
const base = () => (isLive() ? 'https://kuda-openapi.kuda.com/v2.1' : 'https://kuda-openapi-uat.kudabank.com/v2.1');
const pick = (...v) => v.find((x) => x !== undefined && x !== null && x !== '');
const makeRef = (prefix) => `${prefix}_${crypto.randomBytes(7).toString('hex')}`; // short + unique, e.g. wd_9f3a1c…

function configured() {
  return !!((clean(process.env.KUDA_ACCESS_TOKEN) || (clean(process.env.KUDA_BUSINESS_EMAIL) && clean(process.env.KUDA_API_KEY)))
    && clean(process.env.KUDA_ACCOUNT_NUMBER));
}

// fetch with a hard timeout. A timeout / dropped connection is flagged `network` — for a transfer that
// means "we do NOT know whether Kuda processed it", so callers must check status before refunding.
async function http(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text };
  } catch (e) {
    throw Object.assign(new Error(`Could not reach Kuda: ${e.name === 'AbortError' ? 'timed out' : e.message}`), { network: true });
  } finally { clearTimeout(timer); }
}

// --- access token (a raw JWT string). Cached for a few minutes; refreshed automatically on a 401. ---
let tokenCache = { token: null, exp: 0 };
async function getToken(force) {
  const fixed = clean(process.env.KUDA_ACCESS_TOKEN);
  if (fixed) return fixed;
  if (!force && tokenCache.token && Date.now() < tokenCache.exp) return tokenCache.token;
  const email = clean(process.env.KUDA_BUSINESS_EMAIL), apiKey = clean(process.env.KUDA_API_KEY);
  if (!email || !apiKey) throw Object.assign(new Error('Kuda credentials are not configured'), { code: 'not_configured', beforeSend: true });
  let r;
  try {
    r = await http(`${base()}/Account/GetToken`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, apiKey }) }, 10000);
  } catch (e) { e.beforeSend = true; throw e; }
  if (!r.ok) throw Object.assign(new Error(`Kuda token request failed (HTTP ${r.status}) — check KUDA_BUSINESS_EMAIL / KUDA_API_KEY / KUDA_ENV`), { code: 'auth', beforeSend: true });
  let token = r.text.trim();
  try { const j = JSON.parse(token); if (typeof j === 'string') token = j; else if (j && (j.token || j.data)) token = String(j.token || j.data); } catch (_) {}
  token = token.replace(/^"+|"+$/g, '');
  if (token.length < 20) throw Object.assign(new Error('Kuda returned an unusable access token'), { code: 'auth', beforeSend: true });
  tokenCache = { token, exp: Date.now() + 9 * 60 * 1000 };
  return token;
}

// One normalised call. Never throws for a business-level "no" (that is just { success:false }); throws only
// for transport problems — err.network (outcome unknown) or err.beforeSend (nothing was sent).
async function kuda(serviceType, data = {}, { requestRef, timeoutMs = 20000 } = {}) {
  const ref = requestRef || makeRef('rq');
  const body = JSON.stringify({ serviceType, requestRef: ref, data });
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(attempt > 0);
    const r = await http(`${base()}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
      body,
    }, timeoutMs);
    if ((r.status === 401 || r.status === 403) && attempt === 0) { tokenCache = { token: null, exp: 0 }; continue; } // rejected unprocessed → safe to retry
    return parse(r, ref, serviceType);
  }
}

function parse(r, requestRef, serviceType) {
  let j = null; try { j = JSON.parse(r.text); } catch (_) {}
  const b = (j && typeof j === 'object') ? j : {};
  const d = b.data !== undefined ? b.data : b.Data;
  const dd = (d && typeof d === 'object') ? d : {};
  const flag = pick(b.status, b.Status, b.success, b.Success);
  const code = pick(b.responseCode, b.ResponseCode, b.statusCode, b.StatusCode, dd.responseCode, dd.ResponseCode);
  return {
    serviceType, requestRef, httpStatus: r.status, httpOk: r.ok,
    success: flag === true || String(flag).toLowerCase() === 'true',
    code: code === undefined ? null : String(code),
    message: pick(b.message, b.Message, dd.message, dd.Message) || null,
    data: d === undefined ? null : d,
    raw: j || r.text.slice(0, 2000),
  };
}

// ---- response classification --------------------------------------------------------------------------------
// Kuda's documented codes: 00 success · 01 pending · 91/k91 timeout · k26 duplicate reference · 51 insufficient balance.
// The extra "definitely failed" codes are standard NIBSS/NIP codes. Anything we don't recognise is 'unknown' and is
// NEVER refunded blindly: it is confirmed with a status query first (see reconcile in _payout.js).
const OK_CODES = new Set(['00', 'k00']);
const PENDING_CODES = new Set(['01', '09', '68', '91', 'k91', 'k01']);
const FAILED_CODES = new Set(['03', '05', '06', '07', '08', '12', '13', '16', '17', '30', '34', '51', 'k51', '57', '58', '61', '63', '65']);

function classifyTransfer(r) {
  const code = String(r.code || '').toLowerCase();
  if (OK_CODES.has(code)) return 'success';
  if (code === 'k26') return 'duplicate';
  if (PENDING_CODES.has(code)) return 'pending';
  if (FAILED_CODES.has(code)) return 'failed';
  if (r.httpStatus >= 500 || r.httpStatus === 408) return 'unknown';       // server-side trouble: outcome unclear
  if (r.httpStatus >= 400) return 'failed';                                 // request rejected before processing
  return 'unknown';
}

function classifyStatusQuery(r) {
  const code = String(r.code || '').toLowerCase();
  if (OK_CODES.has(code)) return 'success';
  if (FAILED_CODES.has(code)) return 'failed';
  if (PENDING_CODES.has(code)) return 'pending';
  const text = (JSON.stringify(r.data || '') + ' ' + (r.message || '')).toLowerCase();
  if (/not\s*found|no (such )?(record|transaction)|does not exist/.test(text)) return 'unknown';
  if (/unsuccess|fail|reject|declin|revers|insufficient/.test(text)) return 'failed';
  if (/success|completed|approved/.test(text)) return 'success';
  if (/pend|process|queue|progress|initiat/.test(text)) return 'pending';
  return 'unknown';
}

function kudaError(r, fallback) {
  return Object.assign(new Error(r.message || fallback), { kuda: true, code: r.code, httpStatus: r.httpStatus });
}

// Turns Kuda's raw error text into a stable code + a message that is safe to show a student. Raw text is only
// logged / shown to admins.
function describeKudaError(raw, code) {
  const m = String(raw || '') + ' ' + String(code || '');
  const rules = [
    ['balance', /insufficient|not enough|\b51\b/i, 'Withdrawals are temporarily delayed while we top up our payout balance. Your money is safe — please try again in a few hours.'],
    ['bad_account', /invalid account|account (number|name)|not found|does not exist|invalid bank|bank code|closed|dormant|beneficiary|cannot validate|unable to (validate|verify)/i, 'We couldn\u2019t verify your saved bank account. Please re-add it in Wallet → Bank account and try again.'],
    ['rate_limit', /too many|rate limit|\b429\b/i, 'Too many requests — please wait a minute and try again.'],
    ['unavailable', /token|unauthori[sz]ed|forbidden|credentials|not configured|ip address|whitelist|api key/i, 'Withdrawals are temporarily unavailable. Our team has been alerted — please try again later.'],
  ];
  for (const [c, re, message] of rules) if (re.test(m)) return { code: c, message };
  return { code: 'unknown', message: 'We couldn\u2019t send your withdrawal right now. Your money is safe and back in your wallet \u2014 please try again in a few minutes.' };
}

// ---- operations -------------------------------------------------------------------------------------------
let bankCache = { at: 0, banks: null };
const BANK_TTL = 6 * 60 * 60 * 1000;
// Kuda's OWN bank codes (they differ from Paystack's and from UAT) — so the list always comes from Kuda.
async function getBankList() {
  if (bankCache.banks && Date.now() - bankCache.at < BANK_TTL) return bankCache.banks;
  const r = await kuda('BANK_LIST', {}, { requestRef: makeRef('bl'), timeoutMs: 20000 });
  const d = r.data;
  const arr = Array.isArray(d) ? d : (d && (d.banks || d.Banks || d.bankList || d.BankList || d.data)) || [];
  const seen = new Map();
  for (const b of (Array.isArray(arr) ? arr : [])) {
    const code = pick(b.bankCode, b.BankCode, b.code), name = pick(b.bankName, b.BankName, b.name);
    if (code && name) seen.set(String(code), String(name));
  }
  const banks = [...seen.entries()].map(([code, name]) => ({ code, name })).sort((a, b) => a.name.localeCompare(b.name));
  if (!banks.length) throw kudaError(r, 'Kuda returned no banks');
  bankCache = { at: Date.now(), banks };
  return banks;
}

async function nameEnquiry(accountNumber, bankCode) {
  const r = await kuda('NAME_ENQUIRY', { beneficiaryAccountNumber: String(accountNumber), beneficiaryBankCode: String(bankCode) }, { requestRef: makeRef('ne'), timeoutMs: 15000 });
  const d = (r.data && typeof r.data === 'object') ? r.data : {};
  const name = pick(d.beneficiaryName, d.BeneficiaryName, d.accountName, d.AccountName, d.name);
  if (!name || r.success === false && !r.data) throw kudaError(r, 'Could not verify this account');
  return { accountName: String(name).trim(), accountNumber: String(accountNumber), bankCode: String(bankCode), raw: r };
}

async function singleTransfer({ reference, accountNumber, bankCode, accountName, amountKobo, narration }) {
  return kuda('SINGLE_FUND_TRANSFER', {
    beneficiaryAccount: String(accountNumber),
    beneficiaryBankCode: String(bankCode),
    beneficiaryName: String(accountName),
    clientAccountNumber: clean(process.env.KUDA_ACCOUNT_NUMBER),
    amount: String(amountKobo),
    narration: String(narration || 'Camplugie withdrawal').slice(0, 60),
  }, { requestRef: reference, timeoutMs: 25000 });
}

// Transaction Status Query by the ORIGINAL transfer requestRef. Kuda's example sets isThirdPartyBankTransfer
// false; if that finds nothing we also try true (other-bank transfers) before giving up.
async function transferStatus(reference, { timeoutMs = 15000 } = {}) {
  let last = null;
  for (const third of [false, true]) {
    const r = await kuda('TRANSACTION_STATUS_QUERY', { isThirdPartyBankTransfer: third, transactionRequestReference: reference }, { requestRef: makeRef('tsq'), timeoutMs });
    const state = classifyStatusQuery(r);
    last = { r, state };
    if (state !== 'unknown') return last;
  }
  return last;
}

// ---- helpers for saved bank accounts ------------------------------------------------------------------------
const normBank = (s) => String(s || '').toLowerCase().replace(/microfinance|\bmfb\b|\bbank\b|\bplc\b|\blimited\b|\bltd\b|\bnigeria\b/g, '').replace(/[^a-z0-9]/g, '');
// Old saved accounts only remember the bank NAME (Paystack's code was never stored). Match it to Kuda's list —
// only on an unambiguous match.
async function findBankCodeByName(name) {
  const want = normBank(name); if (!want) return null;
  const hits = (await getBankList()).filter((b) => normBank(b.name) === want);
  return hits.length === 1 ? hits[0].code : null;
}
const nameTokens = (s) => new Set(String(s || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((t) => t.length > 1));
function sameName(a, b) {
  const A = nameTokens(a), B = nameTokens(b);
  if (!A.size || !B.size) return false;
  let n = 0; for (const t of A) if (B.has(t)) n++;
  return n >= Math.min(2, A.size, B.size);
}

module.exports = { configured, kuda, getBankList, nameEnquiry, singleTransfer, transferStatus, classifyTransfer, classifyStatusQuery, describeKudaError, findBankCodeByName, sameName, makeRef, isLive };
