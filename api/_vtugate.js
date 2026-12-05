// VTUGATE (https://vtugate.com/docs) client — used for DATA only. Airtime stays on AzaBazaar.
//
// ENV (Vercel → Project → Settings → Environment Variables):
//   VTUGATE_API_KEY   your VTUGATE LIVE API key (sent as  Authorization: Bearer <key>)
//
// Documented by VTUGATE: base URL https://api.vtugate.com, POST + application/x-www-form-urlencoded,
// Bearer auth, endpoints /api/v1/fetchdataplans, /api/v1/buydata, /api/v1/transactionstatus.
// The per-field names of those three data endpoints are not visible on the public docs page, so the
// parsing below accepts the common spellings, and every failure turns into a readable message
// (never a blank screen). If a field name is off, the error shows what VTUGATE actually sent.
const PATHS = { plans: '/api/v1/fetchdataplans', buy: '/api/v1/buydata', status: '/api/v1/transactionstatus' };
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

const plansCache = {};
async function getDataPlans(networkKey) {
  const net = NETWORKS[networkKey]; if (!net) throw new Error('Unknown network');
  const hit = plansCache[networkKey];
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.plans;

  const r = await request(PATHS.plans, { network: net.send });
  if (!r.ok) throw new Error(friendlyHttp(r, 'Could not load data plans'));
  if (r.data && r.data.status === false) throw new Error(pickMessage(r.data) || 'The data provider could not return plans right now.');

  let list = extractList(r.data).filter((p) => p && typeof p === 'object');
  // If the reply mixes networks, keep only the one asked for.
  const withNet = list.filter((p) => p.network || p.network_name || p.provider);
  if (withNet.length) {
    const only = list.filter((p) => net.match.test(String(p.network || p.network_name || p.provider || '')));
    if (only.length) list = only;
  }
  const plans = list.map((p) => {
    const size = String(first(p, ['data_size', 'size', 'bundle', 'volume', 'data', 'databundle']));
    const validity = String(first(p, ['validity', 'duration', 'expiry', 'days']));
    const base = String(first(p, ['plan_name', 'name', 'title', 'plan', 'description', 'data_plan']));
    const type = String(first(p, ['plan_type', 'type', 'category']));
    const name = (base || [size, type].filter(Boolean).join(' ')).trim();
    return {
      code: String(first(p, ['plan_id', 'planId', 'service_id', 'plan_code', 'variation_id', 'product_id', 'productId', 'code', 'id'])),
      name: (type && name && !new RegExp(type, 'i').test(name) ? `${name} ${type}` : name),
      validity: base && /day|week|month|hr|hour/i.test(base) ? '' : validity,
      cost_kobo: Math.round(num(first(p, ['reseller_price', 'price', 'amount', 'cost', 'selling_price', 'retail_price'])) * 100),
    };
  }).filter((p) => p.code && p.name && p.cost_kobo > 0);

  if (!plans.length) {
    throw new Error(`No ${net.label} data plans came back from the provider. ${pickMessage(r.data) || `Reply: ${snip(r.data) || String(r.text || '').slice(0, 160)}`}`);
  }
  plansCache[networkKey] = { at: Date.now(), plans };
  return plans;
}

const buyData = ({ phone, planCode, networkKey, reference }) => {
  const net = NETWORKS[networkKey]; if (!net) throw new Error('Unknown network');
  return request(PATHS.buy, { network: net.send, phone, plan_id: planCode, plan: planCode, reference, request_id: reference });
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

module.exports = { NETWORKS, getDataPlans, buyData, transactionStatus, interpret };
