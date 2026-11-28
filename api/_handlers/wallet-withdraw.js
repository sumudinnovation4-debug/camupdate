// POST { amount_kobo }
// Header: Authorization: Bearer <user's Supabase access token>
// Withdraws from the signed-in user's wallet to their saved bank account.
// This is where P2P money finally leaves the platform, so the 5% commission
// is taken HERE (not when it was originally sent P2P).
//
// Instant payout: the wallet is debited first, then the Paystack transfer is
// sent straight away from the Paystack balance (transfers must be enabled and
// OTP confirmation switched off in the Paystack dashboard). If Paystack
// rejects the transfer the wallet is refunded on the spot, and if Paystack
// reports a failure later the webhook (api/paystack-webhook.js) refunds it.
const crypto = require('crypto');
const { paystack, supabaseAdmin, computeCommission, setCors, requireUser, adjustWallet, notifySeller } = require('../_lib');

const FAILED_STATUSES = ['failed', 'rejected', 'blocked', 'otp', 'abandoned', 'reversed', 'cancelled'];

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;
    const user_id = user.id;

    const amount_kobo = Number(req.body?.amount_kobo);
    if (!Number.isInteger(amount_kobo) || amount_kobo <= 0) return res.status(400).json({ error: 'Enter a valid amount' });

    const { data: recipientRow } = await sb.from('payout_recipients').select('*').eq('user_id', user_id).maybeSingle();
    if (!recipientRow?.paystack_recipient_code) return res.status(400).json({ error: 'Add a payout bank account first' });

    const { commission, payout } = computeCommission(amount_kobo);
    if (payout <= 0) return res.status(400).json({ error: 'Amount is too small to withdraw' });
    const reference = `wd_${crypto.randomUUID()}`;
    const tag = `[ref:${reference}]`;

    // 1) Take the money out of the wallet first (race-safe). Nothing has left
    //    the platform yet, so this is fully reversible.
    try {
      await adjustWallet(sb, user_id, -amount_kobo);
    } catch (e) {
      if (e.code === 'INSUFFICIENT') return res.status(400).json({ error: 'Insufficient wallet balance' });
      throw e;
    }
    await sb.from('wallet_transactions').insert({
      user_id, type: 'withdrawal', amount_kobo: -amount_kobo,
      note: `Withdrew ₦${(amount_kobo / 100).toFixed(2)}, paid out ₦${(payout / 100).toFixed(2)} after 5% commission ${tag}`,
    });

    const refundWallet = async (why) => {
      try {
        await adjustWallet(sb, user_id, amount_kobo);
        await sb.from('wallet_transactions').insert({
          user_id, type: 'refund', amount_kobo,
          note: `Withdrawal of ₦${(amount_kobo / 100).toFixed(2)} could not be completed — money returned to your wallet ${tag}`,
        });
      } catch (e) {
        console.error('CRITICAL: could not refund wallet after failed withdrawal', reference, e.message);
      }
      console.error('Withdrawal failed:', reference, why);
    };

    // 2) Send the money to the bank right now.
    let transfer;
    try {
      transfer = await paystack('/transfer', {
        method: 'POST',
        body: JSON.stringify({
          source: 'balance', amount: payout, currency: 'NGN', reference,
          recipient: recipientRow.paystack_recipient_code,
          reason: 'Camplugie wallet withdrawal',
        }),
      });
    } catch (err) {
      await refundWallet(err.message);
      return res.status(502).json({ error: 'We couldn\u2019t send your withdrawal right now. Your money is safe and back in your wallet — please try again in a few minutes.' });
    }

    const status = String(transfer.data?.status || '').toLowerCase();
    if (FAILED_STATUSES.includes(status)) {
      await refundWallet(`Paystack status: ${status}`);
      return res.status(502).json({ error: 'We couldn\u2019t send your withdrawal right now. Your money is safe and back in your wallet — please try again in a few minutes.' });
    }

    if (status === 'success') {
      await notifySeller(sb, { sellerId: user_id, type: 'order', title: 'Withdrawal sent 💸', body: `₦${(payout / 100).toLocaleString('en-NG')} is on its way to your bank account.` });
    }

    return res.status(200).json({
      ok: true, status: status === 'success' ? 'success' : 'pending',
      payout_kobo: payout, commission_kobo: commission,
      transfer_code: transfer.data?.transfer_code, reference,
    });
  } catch (err) {
    console.error('wallet-withdraw error:', err.message);
    return res.status(500).json({ error: err.message });
  }
};
