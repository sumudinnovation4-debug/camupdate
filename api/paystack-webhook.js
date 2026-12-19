// POST /api/paystack-webhook
// Set this URL in Paystack: Settings → API Keys & Webhooks → Live Webhook URL
//   https://www.camplugie.com/api/paystack-webhook
//
// Paystack calls it for two things:
//   1. charge.success  — a customer's payment went through. This is the safety net for
//      wallet top-ups and order payments: if the buyer closes the tab or loses signal right
//      after paying (so the browser never calls /api/paystack/verify), the money is still
//      credited here.
//   2. transfer.success / transfer.failed / transfer.reversed — a withdrawal finished. If
//      Paystack accepted a transfer and later reports it failed or reversed, the money goes
//      back into the user's wallet.
// Every request is checked against Paystack's signature, so nobody else can call it.
const crypto = require('crypto');
const { supabaseAdmin, adjustWallet, notifySeller } = require('./_lib');
const { applyCharge } = require('./_charge');

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Paystack signs the RAW body, so we need the exact bytes. Normally the body parser is off
// (see `config` at the bottom) and we read the stream. If a platform parsed it anyway, fall
// back to whatever raw/parsed body is on the request so a misconfiguration can't silently
// break every webhook.
async function getRawBody(req) {
  if (typeof req.rawBody === 'string' || Buffer.isBuffer(req.rawBody)) return Buffer.from(req.rawBody);
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body);
  if (req.body && typeof req.body === 'object') return Buffer.from(JSON.stringify(req.body));
  return readRaw(req);
}

async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const raw = await getRawBody(req);
    // Bachs deliveries (payout.paid / payout.failed …) arrive at /api/webhooks/bachs, which vercel.json rewrites to this
    // same function (it is the only one that sees the raw body, and we are at Vercel's 12-function limit).
    if (req.headers['x-bachs-signature-v2'] || req.headers['x-bachs-signature']) return require('./_handlers/bachs-webhook')(req, res, raw);
    const expected = crypto.createHmac('sha512', String(process.env.PAYSTACK_SECRET_KEY || '').trim()).update(raw).digest('hex');
    const given = String(req.headers['x-paystack-signature'] || '');
    const ok = given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) return res.status(401).json({ error: 'Invalid signature' });

    const event = JSON.parse(raw.toString('utf8'));
    const reference = event?.data?.reference;
    const sb = supabaseAdmin();

    // ---------------------------------------------------------------- charge.success
    if (event?.event === 'charge.success') {
      const d = event.data || {};
      if (!reference || d.status !== 'success') return res.status(200).json({ ok: true, ignored: true });
      let meta = d.metadata;
      if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (_) { meta = null; } }
      let order_type = meta && meta.order_type;
      let order_id = meta && meta.order_id;
      if (!['escrow', 'food', 'wallet_topup', 'vtu', 'bill'].includes(order_type) || !order_id) {
        // The popup dropped our metadata — use the record we saved when the payment was started.
        try {
          const { data: intent } = await sb.from('payment_intents').select('order_type, order_id').eq('reference', reference).maybeSingle();
          if (intent) { order_type = intent.order_type; order_id = intent.order_id; }
        } catch (_) { /* table not created yet */ }
      }
      if (!['escrow', 'food', 'wallet_topup', 'vtu', 'bill'].includes(order_type) || !order_id) {
        // Not one of ours (or the popup dropped our metadata). The browser's /verify call
        // still handles it; there is nothing safe to guess here.
        console.warn('charge.success without usable metadata — ignored:', reference);
        return res.status(200).json({ ok: true, ignored: true });
      }
      const out = await applyCharge(sb, { reference, amountPaid: Number(d.amount), order_type, order_id, actor: null });
      if (out.status >= 500) return res.status(500).json(out.body); // non-200 makes Paystack retry
      if (out.status >= 400) console.warn('charge.success not applied:', reference, out.body && out.body.error);
      return res.status(200).json({ ok: true, ...(out.body || {}) });
    }

    // ---------------------------------------------------------------- transfer.*
    const isTransferEvent = ['transfer.success', 'transfer.failed', 'transfer.reversed'].includes(event?.event);
    if (!isTransferEvent || !reference || !String(reference).startsWith('wd_')) return res.status(200).json({ ok: true, ignored: true });

    const tag = `[ref:${reference}]`;
    const { data: withdrawal } = await sb.from('wallet_transactions').select('user_id, amount_kobo')
      .eq('type', 'withdrawal').like('note', `%${tag}%`).limit(1).maybeSingle();
    if (!withdrawal) return res.status(200).json({ ok: true, ignored: true });

    const setWdStatus = async (status) => { try { await sb.from('wallet_withdrawals').update({ status, updated_at: new Date().toISOString() }).eq('reference', reference); } catch (_) {} };
    if (event.event === 'transfer.success') { await setWdStatus('success'); return res.status(200).json({ ok: true }); }
    await setWdStatus('failed');

    // failed / reversed -> give the money back, once
    const { data: alreadyRefunded } = await sb.from('wallet_transactions').select('id')
      .eq('type', 'refund').eq('user_id', withdrawal.user_id).like('note', `%${tag}%`).limit(1);
    if (alreadyRefunded && alreadyRefunded.length) return res.status(200).json({ ok: true, already: true });

    const refundKobo = Math.abs(withdrawal.amount_kobo);
    // Write the refund marker FIRST so a retry (or the instant-refund path in wallet-withdraw)
    // can never credit twice.
    const { error: markErr } = await sb.from('wallet_transactions').insert({
      user_id: withdrawal.user_id, type: 'refund', amount_kobo: refundKobo,
      note: `Withdrawal of ₦${(refundKobo / 100).toFixed(2)} could not be completed — money returned to your wallet ${tag}`,
    });
    if (markErr) return res.status(500).json({ error: markErr.message });
    try {
      await adjustWallet(sb, withdrawal.user_id, refundKobo);
    } catch (e) {
      await sb.from('wallet_transactions').delete().eq('user_id', withdrawal.user_id).eq('type', 'refund').like('note', `%${tag}%`);
      throw e;
    }
    await notifySeller(sb, {
      sellerId: withdrawal.user_id, type: 'order', title: 'Withdrawal returned to wallet',
      body: `Your withdrawal of ₦${(refundKobo / 100).toLocaleString('en-NG')} couldn't be completed, so the money is back in your wallet. You can try again.`,
    });
    return res.status(200).json({ ok: true, refunded: true });
  } catch (err) {
    console.error('paystack-webhook error:', err.message);
    return res.status(500).json({ error: err.message }); // non-200 makes Paystack retry
  }
}

module.exports = handler;
// IMPORTANT: this must come AFTER `module.exports = handler`. Setting it before (as this file
// used to) is wiped out by the assignment above, the body then gets pre-parsed by Vercel, and
// Paystack's signature can never be verified.
module.exports.config = { api: { bodyParser: false } };
