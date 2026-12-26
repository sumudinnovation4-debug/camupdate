// Mele Data (MeleData.ng) client — used for DATA and AIRTIME.
//
// ENV (Vercel → Project → Settings → Environment Variables):
//   MELEDATA_API_KEY        your Mele Data key (Live Secret Key for real vending, Test Secret Key for sandbox)
//   MELEDATA_WEBHOOK_SECRET (optional) the whsec_… secret from the Developer page, to verify delivery callbacks
// Docs: https://api.meledata.ng/api/v1/developer  ·  auth "Authorization: Token <key>"  ·  GET /data/plans,
//   POST /data {network, phone, plan, request-id}, POST /topup {network, phone, amount, reference}, GET /airtime/status?ref=
// Optional overrides: MELEDATA_BASE_URL, MELEDATA_AUTH_HEADER, MELEDATA_AUTH_SCHEME, MELEDATA_PATH_PLANS/_DATA/_AIRTIME/_STATUS.
const PATHS = () => ({
  plans:   process.env.MELEDATA_PATH_PLANS   || '/data/plans',
  data:    process.env.MELEDATA_PATH_DATA    || '/data',
  airtime: process.env.MELEDATA_PATH_AIRTIME || '/topup',
  status:  process.env.MELEDATA_PATH_STATUS  || '/airtime/status',
});
const NETWORKS = {
  mtn:      { label: 'MTN',     send: 'MTN',     match: /mtn/i },
  airtel:   { label: 'Airtel',  send: 'AIRTEL',  match: /airtel/i },
  glo:      { label: 'Glo',     send: 'GLO',     match: /glo/i },
  '9mobile':{ label: '9mobile', send: '9MOBILE', match: /9\s*mobile|t2|etisalat/i },
};
// Airtime discount we get from Mele (profit = face value − what we pay). Logged on the order for admin; override in Vercel if Mele changes it.
const DISCOUNT = { mtn: 0.025, airtel: 0.03, glo: 0.035, '9mobile': 0.03 };
const discountFor = (net) => { const v = Number(process.env[`MELEDATA_DISCOUNT_${String(net).toUpperCase().replace(/\W/g, '')}`]); return Number.isFinite(v) && v >= 0 && v < 0.5 ? v : (DISCOUNT[net] || 0); };

const clean = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
const snip = (d) => { try { return JSON.stringify(d === undefined ? null : d).slice(0, 200); } catch (_) { return ''; } };
const pickMessage = (d) => String((d && (d.message || d.error || d.msg || d.detail || (d.data && d.data.message))) || '').slice(0, 300);
const num = (v) => { const n = Number(String(v ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? n : 0; };
const first = (o, keys) => { for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return ''; };

async function request(path, fields = {}, method = 'POST') {
  const key = clean(process.env.MELEDATA_API_KEY), base = (clean(process.env.MELEDATA_BASE_URL) || 'https://api.meledata.ng/api/v1/developer').replace(/\/+$/, '');
  if (!key) throw Object.assign(new Error('Data service is not set up yet (MELEDATA_API_KEY is missing).'), { config: true });
  const scheme = process.env.MELEDATA_AUTH_SCHEME === undefined ? 'Token' : String(process.env.MELEDATA_AUTH_SCHEME).trim();
  const headers = { [clean(process.env.MELEDATA_AUTH_HEADER) || 'Authorization']: scheme ? `${scheme} ${key}` : key, Accept: 'application/json' };
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 25000);
  let url = base + path; const init = { method, signal: ctl.signal, headers };
  if (method === 'GET') { const q = new URLSearchParams(Object.entries(fields).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])).toString(); if (q) url += (url.includes('?') ? '&' : '?') + q; }
  else { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(fields); }
  let res;
  try { res = await fetch(url, init); }
  catch (e) { throw Object.assign(new Error('Could not reach the data provider. Please try again in a moment.'), { uncertain: true }); }
  finally { clearTimeout(timer); }
  let data = null, text = '';
  try { text = await res.text(); data = JSON.parse(text); } catch (_) { /* non-JSON */ }
  return { httpStatus: res.status, ok: res.ok, data, text };
}
function friendlyHttp(r, what) {
  const m = pickMessage(r.data);
  if (r.httpStatus === 401 || r.httpStatus === 403) return `Data provider rejected our key${m ? ` (${m})` : ''}. Please contact support.`;
  if (r.httpStatus === 404) return `Data provider endpoint not found (${what}). Check MELEDATA_BASE_URL and the MELEDATA_PATH_* settings.`;
  if (r.httpStatus === 429) return 'Too many requests to the data provider. Wait a few seconds and try again.';
  if (r.httpStatus >= 500) return `Data provider is having problems right now (HTTP ${r.httpStatus}). Please try again shortly.`;
  return m || `${what} (HTTP ${r.httpStatus}${r.data ? '' : ', unreadable reply'})`;
}
function extractList(d) {
  const dig = (x, depth = 0) => {
    if (Array.isArray(x)) return x;
    if (!x || typeof x !== 'object' || depth > 3) return null;
    for (const k of ['plans', 'data', 'dataplans', 'data_plans', 'bundles', 'result', 'results']) if (x[k] !== undefined) { const got = dig(x[k], depth + 1); if (got) return got; }
    const vals = Object.values(x);
    if (vals.length && vals.every((v) => Array.isArray(v))) return vals.flat();
    return null;
  };
  return dig(d) || [];
}
const falsy = (v) => v === false || /^(0|false|no|disabled|inactive|unavailable|out.?of.?stock)$/i.test(String(v == null ? '' : v).trim());

// All plans Mele offers for a network (every type), normalised. Cached 5 min.
const cache = {};
async function getDataPlans(networkKey) {
  const net = NETWORKS[networkKey]; if (!net) throw new Error('Unknown network');
  const hit = cache[networkKey]; if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.plans;
  const method = String(process.env.MELEDATA_PLANS_METHOD || 'GET').toUpperCase();   // GET /data/plans
  const r = await request(PATHS().plans, {}, method);
  if (!r.ok) throw new Error(friendlyHttp(r, 'Could not load data plans'));
  let list = extractList(r.data).filter((p) => p && typeof p === 'object');
  if (list.some((p) => p.network || p.network_name || p.provider)) {
    const ids = { 1: 'MTN', 2: 'GLO', 3: '9MOBILE', 4: 'AIRTEL' };   // Mele's numeric network ids
    // Never fall back to the whole list: that would let one network's plan ids be used for another.
    list = list.filter((p) => { const n = p.network || p.network_name || p.provider || ''; return net.match.test(String(ids[n] || n)); });
  }
  const plans = list.map((p) => {
    const size = String(first(p, ['data_size', 'size', 'bundle', 'volume', 'data', 'databundle']));
    let validity = String(first(p, ['validity', 'duration', 'expiry', 'days'])); if (/^\d+$/.test(validity.trim())) validity += ' days';   // bare "7" means 7 days
    const base = String(first(p, ['plan_name', 'name', 'title', 'plan', 'description', 'data_plan']));
    const type = String(first(p, ['plan_type', 'type', 'category']));
    const name = (base || [size, type].filter(Boolean).join(' ')).trim();
    const flags = ['available', 'is_available', 'active', 'is_active', 'in_stock', 'enabled', 'status'].map((k) => p[k]).filter((v) => v !== undefined);
    return {
      type, search: [base, type, size, validity, first(p, ['description'])].filter(Boolean).join(' '),
      code: String(first(p, ['plan_id', 'planId', 'variation_id', 'product_id', 'plan_code', 'code', 'id'])),
      name: (type && name && !new RegExp(type, 'i').test(name) ? `${name} ${type}` : name),
      cost_kobo: Math.round(num(first(p, ['reseller_price', 'price', 'amount', 'cost', 'selling_price'])) * 100),
      available: !flags.some(falsy),
    };
  }).filter((p) => p.code && p.name);
  if (!plans.length) throw new Error(`Couldn't load ${net.label} data plans. ${pickMessage(r.data) || 'No plans in the provider reply'} — ${snip(r.data)}`);
  cache[networkKey] = { at: Date.now(), plans };
  return plans;
}

const buyDataOnce = ({ phone, planCode, networkKey, reference }) => {
  const net = NETWORKS[networkKey]; if (!net) throw new Error('Unknown network');
  return request(PATHS().data, { network: net.send, phone, plan: /^\d+$/.test(String(planCode)) ? Number(planCode) : planCode, 'request-id': reference });
};
const buyAirtime = ({ phone, amountNaira, networkKey, reference }) => {
  const net = NETWORKS[networkKey]; if (!net) throw new Error('Unknown network');
  return request(PATHS().airtime, { network: net.send, phone, amount: amountNaira, reference });
};
const transactionStatus = ({ reference }) => request(PATHS().status, { ref: reference }, 'GET');

// success | pending | failed (definitive → safe to refund / safe to try the other plan) | uncertain (never refund / never retry)
function interpret({ httpStatus, data }) {
  const x = data && typeof data.data === 'object' && data.data && !Array.isArray(data.data) ? data.data : (data || {});
  const raw = String(x.transaction_status || x.status_text || x.state || (typeof x.status === 'string' ? x.status : '') || (data && typeof data.status === 'string' ? data.status : '') || '').toLowerCase();
  const ref = String(x.reference || x.transaction_id || x.ref_no || x.ref || x.id || '');
  const note = pickMessage(data);
  if (['success', 'successful', 'completed', 'delivered', 'approved'].includes(raw)) return { outcome: 'success', ref, note };
  if (['pending', 'processing', 'queued', 'in_progress', 'initiated'].includes(raw)) return { outcome: 'pending', ref, note };
  if (['failed', 'failure', 'error', 'reversed', 'refunded', 'declined', 'rejected'].includes(raw)) return { outcome: 'failed', ref, note: note || 'Provider reported failure' };
  if (data && data.status === true && httpStatus < 300) return { outcome: 'success', ref, note };
  if (data && data.status === false) return { outcome: 'failed', ref, note: note || 'Provider declined the purchase' };
  if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429) return { outcome: 'failed', ref, note: note || `Rejected (HTTP ${httpStatus})` };
  return { outcome: 'uncertain', ref, note: note || `Unclear response (HTTP ${httpStatus})` };
}

// DATA — each order is bought from exactly ONE source and never crosses over:
//   order.source === 'GIFTING' (small data, under 1GB): only the Gifting plan. If it fails, it fails — we never try SME.
//   order.source === 'SME'     (big data, 1GB and up) : SME first; if SME definitively fails, the same size + validity from CG/Corporate (still not Gifting).
//   order.source empty (orders created before the two-source update): old behaviour — SME then CG.
// order: { id, phone, network, source, plan_code_sme, plan_code_cg, plan_code_gift }
// Returns which source delivered ('GIFTING' | 'SME' | 'CG') so it can be logged on the order.
async function buyDataWithFallback(order) {
  const tries = [];
  if (order.source === 'GIFTING') {
    if (order.plan_code_gift) tries.push({ source: 'GIFTING', code: order.plan_code_gift, ref: order.id });
  } else {
    if (order.plan_code_sme) tries.push({ source: 'SME', code: order.plan_code_sme, ref: order.id });
    // CG/Corporate is the backup INSIDE big data. Set BIG_DATA_CG_FALLBACK=off in Vercel to use it only when a plan has no SME version at all.
    if (order.plan_code_cg && (!tries.length || process.env.BIG_DATA_CG_FALLBACK !== 'off')) tries.push({ source: 'CG', code: order.plan_code_cg, ref: tries.length ? `${order.id}-cg` : order.id });
  }
  if (!tries.length) return { out: { outcome: 'failed', ref: '', note: 'No plan available' }, source: null, reference: order.id };
  let last = null;
  for (const t of tries) {
    let r;
    try { r = await buyDataOnce({ phone: order.phone, planCode: t.code, networkKey: order.network, reference: t.ref }); }
    catch (e) { if (e.config || !tries[1] || t.source === 'CG') throw e; if (e.uncertain) throw e; last = { out: { outcome: 'failed', ref: '', note: e.message }, source: t.source, reference: t.ref }; continue; }
    let out = interpret(r);
    for (let i = 0; out.outcome === 'pending' && i < 3; i++) {       // ask again a few times before giving up waiting
      await new Promise((ok) => setTimeout(ok, 2500));
      try { out = interpret(await transactionStatus({ reference: t.ref })); } catch (_) { break; }
    }
    last = { out, source: t.source, reference: t.ref };
    if (out.outcome !== 'failed') return last;       // success / pending / uncertain → never try another plan (could double-deliver)
  }
  return last;                                       // every allowed plan of this source failed definitively
}

module.exports = { NETWORKS, discountFor, getDataPlans, buyDataWithFallback, buyAirtime, transactionStatus, interpret };
