// AzaBazaar client — AIRTIME only now (data moved to VTUGATE, see _vtugate.js).
//
// ENV (Vercel):
//   AZABAZAAR_API_KEY         azb_live_…  (or azb_test_… while testing)
//   AZABAZAAR_WEBHOOK_SECRET  whsec_…     (used by /api/webhooks/azabazaar)
//   AZABAZAAR_SANDBOX         "true" → https://sandbox.azabazaar.com (mock ₦100,000 float). Anything else → live.
//   VTU_FLAT_MARKUP_NAIRA     optional, default 10 — added to every data and airtime price (see sellPriceKobo)
//
// ⚠️ CONFIRM BEFORE GOING LIVE: what is publicly documented is the base URLs, Bearer-key auth,
// Idempotency-Key header, HMAC-SHA256 webhook (X-Azabazaar-Signature, events vtu.completed /
// vtu.failed), network id 1 = MTN, and plan codes like "MT-0112". The exact URL paths, the other
// network ids and the JSON field names below follow the SDK's method names (getBalance, getDataPlans,
// buyAirtime, buyData) but were NOT readable from here. Everything that might differ is in PATHS /
// NETWORKS / the three `pick…` helpers, so the fix is a one-line change after you test in sandbox
// against the Postman collection at github.com/AzaBazaar/azabazaar-sdk.
const crypto = require('crypto');

const PATHS = {
  plans:   (networkId, category = 'data') => `/vtu/plans?network_id=${networkId}&category=${category}`,
  purchase: '/vtu/purchase',
  balance: '/v1/balance',
};
const NETWORKS = {            // our key → { AzaBazaar network id, label }
  mtn:      { id: 1, label: 'MTN' },
  airtel:   { id: 2, label: 'Airtel' },
  glo:      { id: 3, label: 'Glo' },
  '9mobile':{ id: 4, label: '9mobile' },  // AzaBazaar calls it T2 Mobile
};

const clean = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
const baseUrl = () => (clean(process.env.AZABAZAAR_SANDBOX).toLowerCase() === 'true' ? 'https://sandbox.azabazaar.com' : 'https://api.azabazaar.com');

async function request(path, { method = 'GET', body, idempotencyKey } = {}) {
  const key = clean(process.env.AZABAZAAR_API_KEY);
  if (!key) throw Object.assign(new Error('AZABAZAAR_API_KEY is not set'), { config: true });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  let res;
  try {
    res = await fetch(baseUrl() + path, {
      method, signal: ctl.signal,
      headers: {
        Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    // No answer (timeout / DNS / reset): we do NOT know if it was processed → caller must not refund.
    throw Object.assign(new Error(`Could not reach AzaBazaar: ${e.message}`), { uncertain: true });
  } finally { clearTimeout(timer); }
  let data = null;
  try { data = await res.json(); } catch (_) { /* non-JSON */ }
  return { httpStatus: res.status, ok: res.ok, data };
}

const pickMessage = (d) => String((d && (d.message || d.error || (d.data && d.data.message))) || '').slice(0, 300);
const pickRef = (d) => { const x = d && (d.data || d); return String((x && (x.reference || x.transaction_id || x.id || x.ref)) || ''); };
function pickState(d) {
  const x = d && (d.data && typeof d.data === 'object' ? d.data : d);
  const s = String((x && (x.status || x.state)) || (d && d.status) || '').toLowerCase();
  if (d && d.success === true && !s) return 'success';
  if (['success', 'successful', 'completed', 'delivered'].includes(s)) return 'success';
  if (['pending', 'processing', 'queued', 'in_progress', 'initiated'].includes(s)) return 'pending';
  if (['failed', 'failure', 'error', 'reversed', 'refunded', 'declined'].includes(s)) return 'failed';
  return 'unknown';
}

// Maps a provider response to what the order should do:
//   success | pending (webhook will finish it) | failed (definitive → safe to refund) | uncertain (don't refund)
function interpret({ httpStatus, data }) {
  const state = pickState(data);
  if (state === 'success') return { outcome: 'success', ref: pickRef(data), note: pickMessage(data) };
  if (state === 'pending') return { outcome: 'pending', ref: pickRef(data), note: pickMessage(data) };
  if (state === 'failed')  return { outcome: 'failed',  ref: pickRef(data), note: pickMessage(data) || 'Provider reported failure' };
  if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429) {
    return { outcome: 'failed', ref: '', note: pickMessage(data) || `Rejected (HTTP ${httpStatus})` };
  }
  return { outcome: 'uncertain', ref: pickRef(data), note: pickMessage(data) || `Unclear response (HTTP ${httpStatus})` };
}

async function getBalance() { return request(PATHS.balance); }

let plansCache = {};
async function getDataPlans(networkKey) {
  const net = NETWORKS[networkKey]; if (!net) throw new Error('Unknown network');
  const hit = plansCache[networkKey];
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.plans;
  const r = await request(PATHS.plans(net.id));
  if (!r.ok) throw new Error(pickMessage(r.data) || `Could not load data plans (HTTP ${r.httpStatus})`);
  // Documented response: { status, network_id, plans: [{ service_id, name, plan_type, price, retail_price, reseller_price }] }
  // Also tolerates: plans nested under data, or grouped as { SME: [...], GIFTING: [...] }.
  const d = r.data;
  let raw = Array.isArray(d) ? d : (d && (d.plans ?? (d.data && (d.data.plans ?? d.data)))) ;
  if (raw && !Array.isArray(raw) && typeof raw === 'object') raw = Object.values(raw).flat();
  const list = Array.isArray(raw) ? raw : [];
  const num = (v) => { const n = Number(String(v ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? n : 0; };
  const plans = list.map((p) => ({
    code: String(p.service_id || p.plan_code || p.code || p.id || ''),
    name: String(p.name || p.title || p.plan || ''),
    validity: '',                       // already part of the name, e.g. "MTN SME 1GB (30 Days)"
    type: String(p.plan_type || ''),
    cost_kobo: Math.round((num(p.reseller_price) || num(p.price) || num(p.retail_price)) * 100),
  })).filter((p) => p.code && p.cost_kobo > 0);
  if (!plans.length) {
    // Don't cache an empty result, and surface what the API actually sent so it can be fixed fast.
    const peek = JSON.stringify(d === undefined ? null : d);
    throw new Error(`No data plans returned (${baseUrl().replace('https://', '')}, HTTP ${r.httpStatus}): ${String(peek).slice(0, 180)}`);
  }
  plansCache[networkKey] = { at: Date.now(), plans };
  return plans;
}

const buyAirtime = ({ phone, amountNaira, networkKey, reference }) =>
  request(PATHS.purchase, { method: 'POST', idempotencyKey: reference,
    body: { service_category: 'airtime', network_id: NETWORKS[networkKey].id, phone, amount: amountNaira } });
const buyData = ({ phone, planCode, networkKey, reference }) =>
  request(PATHS.purchase, { method: 'POST', idempotencyKey: reference,
    body: { service_category: 'data', network_id: NETWORKS[networkKey].id, phone, service_id: planCode } });

// What a student pays, in kobo.
//  DATA and AIRTIME are both sold at provider cost + a flat ₦10 (whole naira).
//     e.g. ₦290 data → ₦300, ₦100 airtime → ₦110.
//  EXCEPTION: MTN Daily 110MB, 230MB and 500MB are sold at exact cost (see AT_COST below).
//  Change the flat amount in Vercel with VTU_FLAT_MARKUP_NAIRA (default 10).
//  ⚠️ If you change this, change AIRTIME_FEE in topup.html to the same number.
const envNum = (k, d) => { const v = Number(process.env[k]); return process.env[k] !== undefined && process.env[k] !== '' && Number.isFinite(v) && v >= 0 ? v : d; };
// Plans sold at exact provider cost (no markup): "network|size|category".
const AT_COST = new Set(['mtn|110MB|Daily', 'mtn|230MB|Daily', 'mtn|500MB|Daily']);
// plan (optional) = { network, size, category } — lets specific plans be sold at cost.
function sellPriceKobo(kind, costKobo, plan) {
  const cost = costKobo / 100;
  if (kind === 'data' && plan && AT_COST.has(`${plan.network}|${plan.size}|${plan.category}`)) return Math.ceil(cost) * 100;
  return Math.ceil(cost + envNum('VTU_FLAT_MARKUP_NAIRA', 10)) * 100;
}

function verifyWebhookSignature(rawBuf, signature) {
  const secret = clean(process.env.AZABAZAAR_WEBHOOK_SECRET);
  if (!secret || !signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBuf).digest('hex');
  const given = String(signature).replace(/^sha256=/i, '').trim();
  return given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

module.exports = { NETWORKS, getBalance, getDataPlans, buyAirtime, buyData, interpret, sellPriceKobo, verifyWebhookSignature };
