// POST { amount_kobo }
// Header: Authorization: Bearer <user's Supabase access token>
// Withdraws from the signed-in user's wallet to their saved bank account.
// Fee: 1.5% of the amount, capped at ₦300 (see withdrawalFee in _lib.js). It is taken out of the amount
// before the transfer, so the bank receives amount − fee. Every withdrawal is also recorded in wallet_withdrawals.
//
// Instant payout: the wallet is debited first, then the Paystack transfer is
// sent straight away from the Paystack balance (transfers must be enabled and
// OTP confirmation switched off in the Paystack dashboard). If Paystack
// rejects the transfer the wallet is refunded on the spot, and if Paystack
// reports a failure later the webhook (api/paystack-webhook.js) refunds it.
const crypto = require('crypto');
const { paystack, supabaseAdmin, withdrawalFee, setCors, requireUser, isAdminUser, adjustWallet, notifySeller, describePaystackError } = require('../_lib');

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

    // Control Centre switches (tolerate the table not existing yet)
    try {
      const { data: cfg } = await sb.from('app_settings').select('key,value').in('key', ['withdrawals_enabled', 'min_withdrawal_naira']);
      const c = Object.fromEntries((cfg || []).map(r => [r.key, r.value]));
      if (c.withdrawals_enabled === false) return res.status(503).json({ error: 'Withdrawals are paused for a short while. Your money is safe in your wallet — please try again later.', code: 'WITHDRAWALS_PAUSED' });
      const minK = Math.round((Number(c.min_withdrawal_naira) || 0) * 100);
      if (minK && amount_kobo < minK) return res.status(400).json({ error: `Minimum withdrawal is ₦${(minK / 100).toLocaleString('en-NG')}` });
    } catch (_) {}

    const { data: recipientRow } = await sb.from('payout_recipients').select('*').eq('user_id', user_id).maybeSingle();
    if (!recipientRow?.paystack_recipient_code) return res.status(400).json({ error: 'Add a payout bank account first' });

    const { fee: commission, net: payout } = withdrawalFee(amount_kobo);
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
      note: `Withdrew ₦${(amount_kobo / 100).toFixed(2)}, fee ₦${(commission / 100).toFixed(2)}, paid out ₦${(payout / 100).toFixed(2)} ${tag}`,
    });
    // History row (amount, fee, net, bank, status). Best effort: a missing table must never block a withdrawal.
    const setWd = async (patch) => { try { await sb.from('wallet_withdrawals').update({ ...patch, updated_at: new Date().toISOString() }).eq('reference', reference); } catch (_) {} };
    try {
      await sb.from('wallet_withdrawals').insert({
        user_id, reference, status: 'pending', withdrawal_amount: amount_kobo, withdrawal_fee: commission, net_amount: payout,
        bank_name: recipientRow.bank_name || null, account_number_last4: String(recipientRow.account_number || '').slice(-4) || null, account_name: recipientRow.account_name || null,
      });
    } catch (e) { console.error('wallet_withdrawals insert failed (run sql/wallet-withdrawals.sql):', e.message); }

    // Gives the money back to the wallet — but only ONCE, even if the webhook (or a second
    // request) gets there at the same moment: the refund marker row is written first.
    const refundWallet = async (why) => {
      try {
        const { data: done } = await sb.from('wallet_transactions').select('id')
          .eq('type', 'refund').eq('user_id', user_id).like('note', `%${tag}%`).limit(1);
        if (done && done.length) return;
        const { error: markErr } = await sb.from('wallet_transactions').insert({
          user_id, type: 'refund', amount_kobo,
          note: `Withdrawal of ₦${(amount_kobo / 100).toFixed(2)} could not be completed — money returned to your wallet ${tag}`,
        });
        if (markErr) throw new Error(markErr.message);
        try { await adjustWallet(sb, user_id, amount_kobo); }
        catch (e) { await sb.from('wallet_transactions').delete().eq('user_id', user_id).eq('type', 'refund').like('note', `%${tag}%`); throw e; }
      } catch (e) {
        console.error('CRITICAL: could not refund wallet after failed withdrawal', reference, e.message);
      }
      await setWd({ status: 'failed' });
      console.error('Withdrawal failed:', reference, why);
    };

    // The real Paystack reason is logged (Vercel → Logs) and shown to ADMINS only; students get
    // a clear message plus a stable `code` instead of one generic sentence for every cause.
    const fail = async (rawReason, httpStatus = 502) => {
      await refundWallet(rawReason);
      const { code, message } = describePaystackError(rawReason);
      const body = { error: message, code, refunded: true };
      try { if (await isAdminUser(sb, user_id)) body.detail = String(rawReason).slice(0, 300); } catch (_) {}
      return res.status(httpStatus).json(body);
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
      if (err.network) {
        // No answer from Paystack: the transfer MAY have been created. Ask Paystack by our own
        // reference before giving the money back — otherwise a timeout could pay the user twice.
        try {
          const check = await paystack(`/transfer/verify/${encodeURIComponent(reference)}`);
          const st = String(check.data?.status || '').toLowerCase();
          if (st && !FAILED_STATUSES.includes(st)) {
            return res.status(200).json({ ok: true, status: st === 'success' ? 'success' : 'pending', payout_kobo: payout, commission_kobo: commission, reference });
          }
        } catch (verifyErr) {
          if (verifyErr.network || !/not found|no transfer/i.test(verifyErr.message || '')) {
            // Still can't tell. Leave the wallet debited; the Paystack webhook refunds it if the
            // transfer turns out to have failed. Better a short wait than a double payout.
            console.error('Withdrawal outcome unknown, left pending:', reference, verifyErr.message);
            return res.status(202).json({ ok: true, status: 'pending', payout_kobo: payout, commission_kobo: commission, reference });
          }
        }
      }
      return fail(err.message);
    }

    const status = String(transfer.data?.status || '').toLowerCase();
    if (FAILED_STATUSES.includes(status)) {
      // 'otp' = Paystack is holding the transfer waiting for a confirmation code, because
      // "Confirm transfers before sending" is ON in the dashboard. API payouts can never be
      // approved by a person, so treat it as a failure and tell the admin what to switch off.
      return fail(status === 'otp' ? 'Paystack transfer is waiting for OTP confirmation (transfer approval is switched on)' : `Paystack status: ${status}`);
    }

    if (status === 'success') {
      await setWd({ status: 'success' });
      await notifySeller(sb, { sellerId: user_id, type: 'order', title: 'Withdrawal sent 💸', body: `₦${(payout / 100).toLocaleString('en-NG')} is on its way to your bank account.` });
    }

    return res.status(200).json({
      ok: true, status: status === 'success' ? 'success' : 'pending',
      payout_kobo: payout, net_kobo: payout, fee_kobo: commission, commission_kobo: commission,
      transfer_code: transfer.data?.transfer_code, reference,
    });
  } catch (err) {
    console.error('wallet-withdraw error:', err.message);
    return res.status(500).json({ error: 'Something went wrong while processing your withdrawal. Please check your wallet and try again.' });
  }
};
