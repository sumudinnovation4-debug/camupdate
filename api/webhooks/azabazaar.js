// POST https://camplugie.com/api/webhooks/azabazaar   (set this in AzaBazaar → API settings)
// AzaBazaar tells us how an airtime/data order ended (vtu.completed / vtu.failed). It is the safety
// net for orders that were still "processing" when the provider answered, or when the answer got lost.
// The body is HMAC-SHA256 signed with AZABAZAAR_WEBHOOK_SECRET (header X-Azabazaar-Signature), so we
// need the RAW bytes → the body parser is switched off (see the bottom of this file).
// This is Vercel function #11 of 12 (it has to be its own file so the body stays raw).
const { supabaseAdmin } = require('../_lib');
const { verifyWebhookSignature } = require('../_azabazaar');
const { settleFromWebhook } = require('../_vtu');

function readRaw(req) {
  return new Promise((resolve, reject) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => resolve(Buffer.concat(c))); req.on('error', reject); });
}
async function getRaw(req) {
  if (typeof req.rawBody === 'string' || Buffer.isBuffer(req.rawBody)) return Buffer.from(req.rawBody);
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body);
  if (req.body && typeof req.body === 'object') return Buffer.from(JSON.stringify(req.body));
  return readRaw(req);
}

async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const raw = await getRaw(req);
    if (!verifyWebhookSignature(raw, req.headers['x-azabazaar-signature'])) return res.status(401).json({ error: 'Invalid signature' });
    const event = JSON.parse(raw.toString('utf8'));
    const name = String(event.event || event.type || '');
    const d = event.data || {};
    const state = name === 'vtu.completed' ? 'success' : name === 'vtu.failed' ? 'failed' : null;
    if (!state) return res.status(200).json({ ok: true, ignored: true });   // bill.* etc. — not used yet
    const out = await settleFromWebhook(supabaseAdmin(), {
      reference: String(d.reference || d.client_reference || d.idempotency_key || ''),
      providerRef: String(d.transaction_id || d.id || d.provider_reference || ''),
      state, note: String(d.message || d.reason || '').slice(0, 300),
    });
    return res.status(200).json({ ok: true, ...out });
  } catch (err) {
    console.error('azabazaar-webhook error:', err.message);
    return res.status(500).json({ error: err.message });   // non-200 → AzaBazaar retries
  }
}
module.exports = handler;
// Must come AFTER the assignment above (same trap that broke the Paystack webhook once).
module.exports.config = { api: { bodyParser: false } };
