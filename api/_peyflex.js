// All Peyflex calls (cable TV + electricity). Airtime/data stay on Mele.
// Docs: https://client.peyflex.com.ng  ·  header  Authorization: Token <PEYFLEX_TOKEN>
async function call(path, { method = 'GET', body, auth = true, ms = 8000 } = {}) {
  const token = String(process.env.PEYFLEX_TOKEN || '').trim();
  if (!token) throw Object.assign(new Error('Bills are not set up yet (PEYFLEX_TOKEN missing).'), { status: 503 });
  const headers = { Accept: 'application/json' };
  if (auth) headers.Authorization = `Token ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch('https://client.peyflex.com.ng' + path, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  let data = null; try { data = await r.json(); } catch (_) {}
  return { http: r.status, data };
}
async function read(path, opts) {
  const r = await call(path, opts);
  if (r.http >= 300 || !r.data) throw Object.assign(new Error((r.data && (r.data.message || r.data.error)) || 'Bills provider is unavailable. Try again.'), { status: 502 });
  return r.data;
}
const list = (d) => (Array.isArray(d) ? d : d.plans || d.data || d.providers || []);

// Our Peyflex wallet balance in naira, or null when it can't be read. NEVER blocks a sale on its own:
// if Peyflex really is out of money its subscribe call answers "Insufficient wallet balance" and the buyer is refunded.
async function balance() {
  try {
    const r = await call('/api/wallet/balance/', { ms: 5000 });
    const d = r.data || {};
    const v = [d.wallet_credit, d.balance, d.wallet_balance, d.data && d.data.balance, d.data && d.data.wallet_credit].map(Number).find((n) => Number.isFinite(n));
    return r.http < 300 && v !== undefined ? v : null;
  } catch (_) { return null; }
}

// SUCCESS | FAILED (safe to refund) | PENDING (unknown: never auto-refund)
//  - status FAILED (or "contact admin") or a 4xx answer      -> FAILED, nothing was bought
//  - status SUCCESS + token (prepaid)                       -> SUCCESS
//  - status SUCCESS, postpaid (no token exists)             -> SUCCESS
//  - status SUCCESS, prepaid, token missing                 -> PENDING: it may have been bought, so an admin checks (never refund goods that may exist)
//  - timeout / 5xx / anything unclear                       -> PENDING
function outcome({ http, data }, meterType) {
  const d = data || {};
  const status = String(d.status || '').toUpperCase();
  const token = String(d.token || (d.data && d.data.token) || '').trim();
  const message = String(d.message || d.error || (d.data && d.data.message) || '').slice(0, 200);
  if (status === 'FAILED' || /contact admin/i.test(token) || [400, 401, 403, 404, 422].includes(http)) return { status: 'FAILED', token: null, message };
  if (http >= 300 || status !== 'SUCCESS') return { status: 'PENDING', token: null, message };
  if (meterType === 'prepaid' && !token) return { status: 'PENDING', token: null, message: message || 'Success without a token' };
  return { status: 'SUCCESS', token: token || null, message };
}
module.exports = { call, read, list, outcome, balance };
