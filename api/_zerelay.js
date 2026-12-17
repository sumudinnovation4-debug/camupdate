// Zerelay (https://zerelay.com) — email + SMS sender used for one-time codes (OTP).
// Written to Zerelay's published API: base https://api.zerelay.com, header "X-API-Key",
//   POST /sms/send        { to, body, sender_id?, route?, reference? }   (Nigerian numbers)
//   POST /send-email      { to, subject, body(HTML), sender_identity_id? }
// Both take an "Idempotency-Key" header so a retry can never send the same code twice.
//
// Env (Vercel):
//   ZERELAY_API_KEY               required  (sk_live_… for real sends; sk_test_… sends nothing — the code is printed in the Vercel logs)
//   ZERELAY_SENDER_ID             optional  SMS sender name (e.g. Camplugie) — only if registered on your Zerelay account
//   ZERELAY_SMS_ROUTE             optional  SMS route name from your Zerelay dashboard
//   ZERELAY_SENDER_IDENTITY_ID    optional  number of the verified email sender in Zerelay (otherwise Zerelay's default is used)
//   ZERELAY_BASE_URL              optional  defaults to https://api.zerelay.com
const clean = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
const BASE = () => (clean(process.env.ZERELAY_BASE_URL) || 'https://api.zerelay.com').replace(/\/+$/, '');
const KEY = () => clean(process.env.ZERELAY_API_KEY);

const configured = () => !!KEY();
const isTestKey = () => /^sk_test_/i.test(KEY());

function detailOf(body, fallback) {
  const d = body && typeof body === 'object' ? body.detail : null;
  if (Array.isArray(d)) return d.map((x) => (x && x.msg ? `${(x.loc || []).join('.')}: ${x.msg}` : String(x))).join('; ');
  return d ? String(d) : (body && body.message) || fallback;
}

async function call(path, body, idemKey) {
  if (!configured()) throw Object.assign(new Error('ZERELAY_API_KEY is not set'), { notConfigured: true });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  let res;
  try {
    res = await fetch(BASE() + path, {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        'X-API-Key': KEY(),
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'camplugie-otp/1.0',
        ...(idemKey ? { 'Idempotency-Key': String(idemKey) } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw Object.assign(new Error('Could not reach Zerelay: ' + (e.name === 'AbortError' ? 'timed out' : e.message)), { network: true });
  } finally { clearTimeout(timer); }
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (!res.ok) throw Object.assign(new Error(`Zerelay ${path} failed (HTTP ${res.status}): ${detailOf(data, 'no detail')}`), { httpStatus: res.status, body: data });
  return data || {};
}

// to: 11-digit local number, e.g. 08031234567
async function sendSms({ to, body, reference, idemKey }) {
  const payload = { to, body };
  if (clean(process.env.ZERELAY_SENDER_ID)) payload.sender_id = clean(process.env.ZERELAY_SENDER_ID);
  if (clean(process.env.ZERELAY_SMS_ROUTE)) payload.route = clean(process.env.ZERELAY_SMS_ROUTE);
  if (reference) payload.reference = reference;
  return call('/sms/send', payload, idemKey);
}

async function sendEmail({ to, subject, html, idemKey }) {
  const payload = { to, subject, body: html };
  const ident = parseInt(clean(process.env.ZERELAY_SENDER_IDENTITY_ID), 10);
  if (Number.isInteger(ident)) payload.sender_identity_id = ident;
  return call('/send-email', payload, idemKey);
}

module.exports = { configured, isTestKey, sendSms, sendEmail };
