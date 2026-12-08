// All Peyflex calls (cable + electricity only). Airtime/data stay on Mele.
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
// SUCCESS | FAILED (safe to refund) | PENDING (unknown: never auto-refund)
function outcome({ http, data }, meterType) {
  const status = String((data && data.status) || '').toUpperCase();
  const token = String((data && (data.token || (data.data && data.data.token))) || '').trim();
  if (status === 'FAILED' || /contact admin/i.test(token) || [400, 401, 403, 404, 422].includes(http)) return { status: 'FAILED', token: null };
  if (http >= 300 || status !== 'SUCCESS') return { status: 'PENDING', token: null };
  if (meterType === 'prepaid' && !token) return { status: 'FAILED', token: null };
  // Postpaid may have no token: hold for a manual check instead of refunding a bill that may be paid.
  if (meterType === 'postpaid' && !token) return { status: 'PENDING', token: null };
  return { status: 'SUCCESS', token: token || null };
}
module.exports = { call, read, list, outcome };
