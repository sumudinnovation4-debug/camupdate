// POST https://camplugie.com/api/webhooks/meledata   (set this as the Webhook URL on the Mele Data /developer page)
// Mele tells us how a pending airtime/data order ended (status "delivered" or "failed"). It is the safety net for
// orders that were still "processing" when we last asked. Signed with HMAC-SHA512 (header X-Mele-Signature) using the
// whsec_… secret → put that in Vercel as MELEDATA_WEBHOOK_SECRET. Needs the RAW body, so the body parser is off.
// (This replaces the old AzaBazaar webhook file, so the project stays at 11 of 12 Vercel functions.)
const crypto = require('crypto');
const { supabaseAdmin } = require('../_lib');
const { settleFromWebhook } = require('../_vtu');

const readRaw = (req) => new Promise((resolve, reject) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => resolve(Buffer.concat(c))); req.on('error', reject); });
async function getRaw(req) {
  if (typeof req.rawBody === 'string' || Buffer.isBuffer(req.rawBody)) return Buffer.from(req.rawBody);
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body);
  if (req.body && typeof req.body === 'object') return Buffer.from(JSON.stringify(req.body));
  return readRaw(req);
}
const same = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); };
function signatureOk(raw, sig) {
  const secret = String(process.env.MELEDATA_WEBHOOK_SECRET || '').trim();
  if (!secret || !sig) return false;
  const hmac = (buf) => crypto.createHmac('sha512', secret).update(buf).digest('hex');
  let compact = null; try { compact = Buffer.from(JSON.stringify(JSON.parse(raw.toString('utf8')))); } catch (_) {}   // Mele's sample signs JSON.stringify(body)
  return same(hmac(raw), sig) || (compact && same(hmac(compact), sig));
}

async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const raw = await getRaw(req);
    if (!signatureOk(raw, req.headers['x-mele-signature'])) return res.status(401).json({ error: 'Invalid signature' });
    const d = (JSON.parse(raw.toString('utf8')).data) || {};
    const st = String(d.status || '').toLowerCase();
    const state = ['delivered', 'success', 'successful', 'completed'].includes(st) ? 'success' : ['failed', 'failure', 'reversed', 'refunded'].includes(st) ? 'failed' : null;
    if (!state) return res.status(200).json({ ok: true, ignored: true });
    const out = await settleFromWebhook(supabaseAdmin(), {
      reference: String(d.reference || '').replace(/-cg$/, ''),          // the CG retry is sent as "<order id>-cg"
      providerRef: String(d.reference || ''), state, note: String(d.message || '').slice(0, 300),
    });
    return res.status(200).json({ ok: true, ...out });
  } catch (err) {
    console.error('meledata-webhook error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}
module.exports = handler;
module.exports.config = { api: { bodyParser: false } };
