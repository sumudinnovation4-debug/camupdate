// VTUGATE (https://vtugate.com/docs) client — used for DATA and AIRTIME.
//
// ENV (Vercel → Project → Settings → Environment Variables):
//   VTUGATE_API_KEY   your VTUGATE LIVE API key (sent as  Authorization: Bearer <key>)
//
// Documented by VTUGATE: base URL https://api.vtugate.com, POST + application/x-www-form-urlencoded,
// Bearer auth, endpoints /api/v1/fetchdataplans, /api/v1/buydata, /api/v1/transactionstatus.
// The per-field names of those three data endpoints are not visible on the public docs page, so the
// parsing below accepts the common spellings, and every failure turns into a readable message
// (never a blank screen). If a field name is off, the error shows what VTUGATE actually sent.
const PATHS = { airtime: '/api/v1/buyairtime', services: ['/api/v1/fetchservices', '/api/v1/fetchallservices'], plans: '/api/v1/fetchdataplans', buy: '/api/v1/buydata', status: '/api/v1/transactionstatus' };
const NETWORKS = {                // our key → what we send as `network`
  mtn:      { label: 'MTN',     send: 'MTN',     match: /mtn/i },
  airtel:   { label: 'Airtel',  send: 'AIRTEL',  match: /airtel/i },
  glo:      { label: 'Glo',     send: 'GLO',     match: /glo/i },
  '9mobile':{ label: '9mobile', send: '9MOBILE', match: /9\s*mobile|t2|etisalat/i },
};

const clean = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
const BASE = 'https://api.vtugate.com';
const snip = (d) => { try { return JSON.stringify(d === undefined ? null : d).slice(0, 200); } catch (_) { return ''; } };
const pickMessage = (d) => String((d && (d.message || d.error || d.msg || (d.data && d.data.message))) || '').slice(0, 300);

async function request(path, fields = {}) {
  const key = clean(process.env.VTUGATE_API_KEY);
  if (!key) throw Object.assign(new Error('Data service is not set up yet (VTUGATE_API_KEY is missing).'), { config: true });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 25000);
  let res;
  try {
    res = await fetch(BASE + path, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])).toString(),
    });
  } catch (e) {
    // No answer → we can't know if it was processed. Callers must NOT refund on this.
    throw Object.assign(new Error('Could not reach the data provider. Please try again in a moment.'), { uncertain: true });
  } finally { clearTimeout(timer); }
  let data = null; let text = '';
  try { text = await res.text(); data = JSON.parse(text); } catch (_) { /* non-JSON */ }
  return { httpStatus: res.status, ok: res.ok, data, text };
}

function friendlyHttp(r, what) {
  const m = pickMessage(r.data);
  if (r.httpStatus === 401 || r.httpStatus === 403) return `Data provider rejected our key${m ? ` (${m})` : ''}. Please contact support.`;
  if (r.httpStatus === 429) return 'Too many requests to the data provider. Wait a few seconds and try again.';
  if (r.httpStatus >= 500) return `Data provider is having problems right now (HTTP ${r.httpStatus}). Please try again shortly.`;
  return m || `${what} (HTTP ${r.httpStatus}${r.data ? '' : ', unreadable reply'})`;
}

const num = (v) => { const n = Number(String(v ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? n : 0; };
const first = (o, keys) => { for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return ''; };

// Finds the array of plans wherever it sits: [..], {plans:[..]}, {data:[..]}, {data:{plans:[..]}}, or grouped {SME:[..],GIFTING:[..]}.
function extractList(d) {
  const dig = (x, depth = 0) => {
    if (Array.isArray(x)) return x;
    if (!x || typeof x !== 'object' || depth > 3) return null;
    for (const k of ['plans', 'data', 'dataplans', 'data_plans', 'bundles', 'result', 'results']) {
      if (x[k] !== undefined) { const got = dig(x[k], depth + 1); if (got) return got; }
    }
    const vals = Object.values(x);
    if (vals.length && vals.every((v) => Array.isArray(v))) return vals.flat();
    return null;
  };
  return dig(d) || [];
}

// ---- service ids ---------------------------------------------------------------------------
// VTUGATE's plans endpoint wants a `service_id` ("Service id is required"). We ask its services list
// which ids exist, pick the DATA service for the network, and fall back to likely names.
const flatten = (x, out = [], depth = 0) => {
  if (Array.isArray(x)) x.forEach((i) => flatten(i, out, depth + 1));
  else if (x && typeof x === 'object' && depth < 6) { out.push(x); Object.values(x).forEach((v) => flatten(v, out, depth + 1)); }
  return out;
};
let servicesCache = null;
async function loadServices() {
  if (servicesCache && Date.now() - servicesCache.at < 60 * 60 * 1000) return servicesCache.items;
  let items = [];
  for (const path of PATHS.services) {
    try {
      const r = await request(path, {});
      if (r.ok && r.data) { items = flatten(r.data).filter((o) => first(o, ID_KEYS)); if (items.length) break; }
    } catch (e) { if (e.config) throw e; }
  }
  servicesCache = { at: Date.now(), items };
  return items;
}
const ID_KEYS = ['service_id', 'serviceId', 'serviceID', 'code', 'slug', 'id'];
const idOf = (o) => String(first(o, ID_KEYS));
async function serviceCandidates(net, key) {
  const found = [];
  try {
    const items = await loadServices();
    const txt = (o) => Object.values(o).filter((v) => typeof v === 'string').join(' ');
    for (const o of items) {
      const t = txt(o);
      if (net.match.test(t) && /data/i.test(t) && !/airtime/i.test(String(first(o, ['name', 'title', 'category', 'type'])).replace(/data/gi, ''))) found.push(idOf(o));
    }
  } catch (e) { if (e.config) throw e; }
  const n = key.toLowerCase();
  const guesses = [`${n}-data`, `${n}_data`, `${n}data`, `${n.toUpperCase()}_DATA`, `${n.toUpperCase()}DATA`, n, n.toUpperCase()];
  const f = [...new Set(found)].filter(Boolean).slice(0, 8);
  return { found: f, guesses: [...new Set(guesses)].filter((g) => !f.includes(g)) };
}

const plansCache = {};
function parsePlans(d, net) {
  let list = extractList(d).filter((p) => p && typeof p === 'object');
  const withNet = list.filter((p) => p.network || p.network_name || p.provider);
  if (withNet.length) {
    const only = list.filter((p) => net.match.test(String(p.network || p.network_name || p.provider || '')));
    if (only.length) list = only;
  }
  return list.map((p) => {
    const size = String(first(p, ['data_size', 'size', 'bundle', 'volume', 'data', 'databundle']));
    const validity = String(first(p, ['validity', 'duration', 'expiry', 'days']));
    const base = String(first(p, ['plan_name', 'name', 'title', 'plan', 'description', 'data_plan']));
    const type = String(first(p, ['plan_type', 'type', 'category']));
    const name = (base || [size, type].filter(Boolean).join(' ')).trim();
    return {
      type, search: [base, type, size, validity, first(p, ['description'])].filter(Boolean).join(' '),   // everything we can match size/validity/type on
      code: String(first(p, ['plan_id', 'planId', 'variation_id', 'product_id', 'productId', 'plan_code', 'code', 'id', 'service_id'])),
      name: (type && name && !new RegExp(type, 'i').test(name) ? `${name} ${type}` : name),
      validity: base && /day|week|month|hr|hour/i.test(base) ? '' : validity,
      cost_kobo: Math.round(num(first(p, ['reseller_price', 'price', 'amount', 'cost', 'selling_price', 'retail_price'])) * 100),
    };
  }).filter((p) => p.code && p.name && p.cost_kobo > 0);
}

async function getDataPlans(networkKey) {
  const net = NETWORKS[networkKey]; if (!net) throw new Error('Unknown network');
  const hit = plansCache[networkKey];
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.plans;

  const { found, guesses } = await serviceCandidates(net, networkKey);
  const byCode = new Map(); const svcOf = {};
  let lastMsg = '', lastPeek = '';
  const tryService = async (serviceId) => {
    const r = await request(PATHS.plans, { service_id: serviceId, network: net.send });
    if (r.httpStatus === 401 || r.httpStatus === 403 || r.httpStatus === 429 || r.httpStatus >= 500) throw new Error(friendlyHttp(r, 'Could not load data plans'));
    const plans = r.ok && !(r.data && r.data.status === false) ? parsePlans(r.data, net) : [];
    for (const p of plans) if (!byCode.has(p.code)) { byCode.set(p.code, p); svcOf[p.code] = serviceId; }
    if (!plans.length) { lastMsg = pickMessage(r.data) || lastMsg; lastPeek = snip(r.data) || String(r.text || '').slice(0, 160); }
    return plans.length;
  };
  // Every data service VTUGATE lists for this network (SME, Gifting, CG…) → merge all their plans (daily, weekly, monthly).
  for (const id of found) await tryService(id);
  // Only if the list gave nothing usable, fall back to guessing names; stop at the first that works.
  if (!byCode.size) for (const id of guesses) { if (await tryService(id)) break; }

  if (!byCode.size) throw new Error(`Couldn't load ${net.label} data plans. ${lastMsg || 'No plans in the provider reply'}${lastPeek ? ` — ${lastPeek}` : ''}`);
  const plans = [...byCode.values()];
  plansCache[networkKey] = { at: Date.now(), plans, svcOf };
  return plans;
}

async function buyData({ phone, planCode, networkKey, reference }) {
  const net = NETWORKS[networkKey]; if (!net) throw new Error('Unknown network');
  if (!plansCache[networkKey]) await getDataPlans(networkKey).catch(() => {});   // cold start: re-find the plan's service id
  const serviceId = plansCache[networkKey] && plansCache[networkKey].svcOf[String(planCode)];
  return request(PATHS.buy, { service_id: serviceId, network: net.send, phone, plan_id: planCode, plan: planCode, reference, request_id: reference });
}
const buyAirtime = ({ phone, amountNaira, networkKey, reference }) => {
  const net = NETWORKS[networkKey]; if (!net) throw new Error('Unknown network');
  return request(PATHS.airtime, { network: net.send, phone, amount: amountNaira, reference, request_id: reference });
};
const transactionStatus = ({ reference }) => request(PATHS.status, { reference, request_id: reference, ref: reference });

// success | pending | failed (definitive → safe to refund) | uncertain (don't refund)
function interpret({ httpStatus, data }) {
  const x = data && typeof data.data === 'object' && data.data ? data.data : (data || {});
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

module.exports = { NETWORKS, getDataPlans, buyData, buyAirtime, transactionStatus, interpret };
