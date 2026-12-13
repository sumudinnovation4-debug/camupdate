// POST /api/webhooks/kuda   (rewritten to /api/hub?r=kuda-webhook in vercel.json — keeps us under Vercel's 12-function limit)
// Set in Kuda: Business API → Settings → Webhooks → Transactions → URL  https://www.camplugie.com/api/webhooks/kuda
// with a username + password of your choice, and put the same two in Vercel as KUDA_WEBHOOK_USERNAME / KUDA_WEBHOOK_PASSWORD.
//
// Kuda sends NO signature: each request carries a `username` header (plain) and a `password` header (Base64).
// A webhook is only a nudge — we never trust its contents for money. When it mentions one of OUR withdrawals
// (clientRequestRef = our wd_… reference) we ask Kuda directly with a status query and settle from that answer.
// Incoming credits (e.g. Paystack settlements) are ignored.
const crypto = require('crypto');
const { supabaseAdmin } = require('../_lib');
const P = require('../_payout');

const same = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const wantU = process.env.KUDA_WEBHOOK_USERNAME, wantP = process.env.KUDA_WEBHOOK_PASSWORD;
    if (!wantU || !wantP) { console.error('KUDA_WEBHOOK_USERNAME / KUDA_WEBHOOK_PASSWORD not set — rejecting webhook'); return res.status(401).json({ error: 'Not configured' }); }
    const gotU = String(req.headers['username'] || '');
    const gotP = Buffer.from(String(req.headers['password'] || ''), 'base64').toString('utf8');
    if (!same(gotU, wantU) || !same(gotP, wantP)) return res.status(401).json({ error: 'Unauthorized' });

    let p = req.body; if (typeof p === 'string') { try { p = JSON.parse(p); } catch (_) { p = null; } }
    p = p || {};
    const ref = String(p.clientRequestRef || '');
    const type = String(p.transactionType || '').toLowerCase();
    if (!/^wd_/.test(ref) || type === 'credit') return res.status(200).json({ ok: true, ignored: true });

    const sb = supabaseAdmin();
    const { data: wd } = await sb.from('wallet_withdrawals').select('*').eq('reference', ref).eq('provider', 'kuda').maybeSingle();
    if (!wd) return res.status(200).json({ ok: true, ignored: true });

    // A "Reversal" can arrive after a payout looked successful — check those too.
    const status = await P.reconcileWithdrawal(sb, wd, { allowSuccess: type === 'reversal', timeoutMs: 6000 });
    return res.status(200).json({ ok: true, status });
  } catch (err) {
    console.error('kuda-webhook error:', err.message);
    return res.status(200).json({ ok: true }); // the daily sweep / wallet page will still settle anything we missed
  }
};
