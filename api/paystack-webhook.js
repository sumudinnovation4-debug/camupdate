// POST /api/paystack-webhook  (set this URL in Paystack: Settings > API Keys & Webhooks)
// Paystack calls this when a transfer finishes. It is the safety net for
// instant withdrawals: if Paystack accepted a transfer and later reports it
// failed or reversed, the money goes back into the user's wallet.
// Every request is checked against Paystack's signature, so nobody else can
// call it.
const crypto = require('crypto');
const { supabaseAdmin, adjustWallet, notifySeller } = require('./_lib');

// Paystack signs the raw body, so Vercel must not parse it first.
module.exports.config = { api: { bodyParser: false } };

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const raw = await readRaw(req);
    const expected = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY || '').update(raw).digest('hex');
    const given = String(req.headers['x-paystack-signature'] || '');
    const ok = given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) return res.status(401).json({ error: 'Invalid signature' });

    const event = JSON.parse(raw.toString('utf8'));
    const reference = event?.data?.reference;
    const isTransferEvent = ['transfer.success', 'transfer.failed', 'transfer.reversed'].includes(event?.event);
    if (!isTransferEvent || !reference || !String(reference).startsWith('wd_')) return res.status(200).json({ ok: true, ignored: true });

    const sb = supabaseAdmin();
    const tag = `[ref:${reference}]`;
    const { data: withdrawal } = await sb.from('wallet_transactions').select('user_id, amount_kobo')
      .eq('type', 'withdrawal').like('note', `%${tag}%`).maybeSingle();
    if (!withdrawal) return res.status(200).json({ ok: true, ignored: true });

    if (event.event === 'transfer.success') {
      return res.status(200).json({ ok: true });
    }

    // failed / reversed -> give the money back, once
    const { data: alreadyRefunded } = await sb.from('wallet_transactions').select('id')
      .eq('type', 'refund').eq('user_id', withdrawal.user_id).like('note', `%${tag}%`).limit(1);
    if (alreadyRefunded && alreadyRefunded.length) return res.status(200).json({ ok: true, already: true });

    const refundKobo = Math.abs(withdrawal.amount_kobo);
    await adjustWallet(sb, withdrawal.user_id, refundKobo);
    await sb.from('wallet_transactions').insert({
      user_id: withdrawal.user_id, type: 'refund', amount_kobo: refundKobo,
      note: `Withdrawal of ₦${(refundKobo / 100).toFixed(2)} could not be completed — money returned to your wallet ${tag}`,
    });
    await notifySeller(sb, {
      sellerId: withdrawal.user_id, type: 'order', title: 'Withdrawal returned to wallet',
      body: `Your withdrawal of ₦${(refundKobo / 100).toLocaleString('en-NG')} couldn't be completed, so the money is back in your wallet. You can try again.`,
    });
    return res.status(200).json({ ok: true, refunded: true });
  } catch (err) {
    console.error('paystack-webhook error:', err.message);
    return res.status(500).json({ error: err.message }); // non-200 makes Paystack retry
  }
};
