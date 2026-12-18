// POST { amount_kobo, otp_code? }
// Header: Authorization: Bearer <user's Supabase access token>
// Withdraws from the signed-in user's wallet to their saved bank account — paid out INSTANTLY by Bachs
// (Paystack and Bachs both take deposits; ONLY Bachs sends money out).
// Fee: 1.5% of the amount, capped at ₦300 (see withdrawalFee in _lib.js). It is taken out of the amount
// before the transfer, so the bank receives amount − fee. Every withdrawal is recorded in wallet_withdrawals.
// The super admin (see isSuperAdmin in _lib.js) skips the one-time code.
//
// Order of events (nothing irreversible happens until step 4):
//   1) the user's Bachs account + saved-bank destination are made ready   — BEFORE any money moves
//   2) one-time code is checked (not for the super admin)
//   3) wallet is debited                                                  — race-safe, reversible
//   4) platform balance → user's Bachs account → their bank               — see advance() in _payout.js.
//      A definite "no" from Bachs refunds the wallet on the spot; an unclear answer (timeout / processing) stays
//      "pending" and is settled later by Bachs's webhook, the wallet page, or the daily sweep (wallet-withdraw-sync.js).
const { supabaseAdmin, withdrawalFee, setCors, requireUser, isAdminUser, isSuperAdmin, adjustWallet } = require('../_lib');
const B = require('../_bachs');
const P = require('../_payout');
const OTP = require('../_otp');
const PIN = require('../_pin');

const RESAVE = { error: 'Please re-add your bank account (Wallet → Bank account) so we can send your withdrawal instantly.', code: 'RESAVE_BANK' };

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;
    const user_id = user.id;
    const superAdmin = await isSuperAdmin(sb, user);

    const amount_kobo = Number(req.body?.amount_kobo);
    if (!Number.isInteger(amount_kobo) || amount_kobo <= 0) return res.status(400).json({ error: 'Enter a valid amount' });

    // Control Centre switches (tolerate the table not existing yet)
    try {
      const { data: cfg } = await sb.from('app_settings').select('key,value').in('key', ['withdrawals_enabled', 'min_withdrawal_naira']);
      const c = Object.fromEntries((cfg || []).map(r => [r.key, r.value]));
      if (c.withdrawals_enabled === false && !superAdmin) return res.status(503).json({ error: 'Withdrawals are paused for a short while. Your money is safe in your wallet — please try again later.', code: 'WITHDRAWALS_PAUSED' });
      const minK = Math.round((Number(c.min_withdrawal_naira) || 0) * 100);
      if (minK && amount_kobo < minK) return res.status(400).json({ error: `Minimum withdrawal is ₦${(minK / 100).toLocaleString('en-NG')}` });
    } catch (_) {}

    // Transaction PIN — asked first, before any one-time code is used up or any Bachs call is made. The super admin skips it.
    if (!superAdmin && !(await PIN.gate(sb, user, req.body && req.body.pin, res))) return;

    if (!B.configured()) {
      console.error('Bachs is not configured (BACHS_API_KEY) — withdrawals are blocked');
      return res.status(503).json({ error: 'Withdrawals are temporarily unavailable. Our team has been alerted — please try again later.', code: 'unavailable' });
    }

    const { data: rec } = await sb.from('payout_recipients').select('*').eq('user_id', user_id).maybeSingle();
    if (!rec || !rec.account_number) return res.status(400).json({ error: 'Add a payout bank account first' });
    if (!rec.bachs_bank_code) return res.status(400).json(RESAVE);   // saved before Bachs → bank code not valid here

    const { fee: commission, net: payout } = withdrawalFee(amount_kobo);
    if (payout <= 0) return res.status(400).json({ error: 'Amount is too small to withdraw' });

    // Raw provider text is logged and shown to ADMINS only; students get a clear message + a stable `code`.
    const failBody = async (err, extra = {}) => {
      const { code, message } = B.describeError(err);
      const body = { error: message, code, ...extra };
      try { if (await isAdminUser(sb, user_id)) body.detail = String((err && err.message) || err).slice(0, 300); } catch (_) {}
      return body;
    };

    // 1) Make the user's Bachs account and bank destination ready (no money has moved yet, so any problem here is free).
    let accountId, destinationId;
    try {
      accountId = await P.getOrCreateAccount(sb, user, rec.account_name);
      await P.requireReady(accountId);
      const key = `${rec.bachs_bank_code}:${rec.account_number}`;
      if (rec.bachs_destination_id && rec.bachs_destination_key === key) destinationId = rec.bachs_destination_id;
      else {
        destinationId = await P.makeDestination(sb, accountId, { bankCode: rec.bachs_bank_code, accountNumber: rec.account_number, accountName: rec.account_name, key });
        await sb.from('payout_recipients').update({ bachs_destination_id: destinationId, bachs_destination_key: key }).eq('user_id', user_id);
      }
    } catch (err) {
      console.error('withdraw setup failed:', err.message);
      if (err.code === 'NEEDS_EMAIL') return res.status(400).json({ error: 'Please add and verify a regular email address on your account (Settings) to withdraw. Phone-only accounts need one email, once.', code: 'NEEDS_EMAIL' });
      if (err.code === 'ACCOUNT_NOT_READY' || err.code === 'DESTINATION_PENDING') return res.status(409).json(await failBody(err, { error: 'We are still setting up your withdrawals. Please try again in a few minutes — your money is safe.', code: 'SETTING_UP' }));
      if (err.name === 'BachsError' && !err.unknown && err.status >= 400 && err.status < 500) return res.status(400).json(await failBody(err, { error: RESAVE.error, code: RESAVE.code }));
      return res.status(503).json(await failBody(err));
    }

    // 2) One-time code (sent to the email OR phone the user verified). Checked after every cheap test has passed
    //    and before any money moves — and it only works for THIS amount and THIS saved bank account. The super admin skips it.
    if (!superAdmin && OTP.withdrawOtpRequired()) {
      const given = String(req.body?.otp_code || '').replace(/\D/g, '');
      if (given.length !== 6) return res.status(428).json({ error: 'Enter the 6-digit code we sent you to confirm this withdrawal.', code: 'OTP_REQUIRED' });
      const chk = await OTP.checkWithdrawCode(sb, user, { code: given, amount_kobo, account_number: rec.account_number });
      if (!chk.ok) { if (chk.why) console.error('withdraw otp:', chk.code, chk.why); return res.status(chk.status || 400).json({ error: chk.error, code: chk.code, attempts_left: chk.attempts_left }); }
    }

    const reference = B.makeRef('wd');
    const tag = `[ref:${reference}]`;
    const wd = {
      user_id, reference, withdrawal_amount: amount_kobo, net_amount: payout, status: 'pending', provider: 'bachs',
      bachs_account_id: accountId, bachs_destination_id: destinationId, transferred: false, swept: false, provider_ref: null,
      created_at: new Date().toISOString(),
    };

    // 3) Take the money out of the wallet first (race-safe, fully reversible until Bachs accepts the payout).
    try { await adjustWallet(sb, user_id, -amount_kobo); }
    catch (e) {
      if (e.code === 'INSUFFICIENT') return res.status(400).json({ error: 'Insufficient wallet balance' });
      throw e;
    }
    await sb.from('wallet_transactions').insert({
      user_id, type: 'withdrawal', amount_kobo: -amount_kobo,
      note: `Withdrew ₦${(amount_kobo / 100).toFixed(2)}, fee ₦${(commission / 100).toFixed(2)}, paid out ₦${(payout / 100).toFixed(2)} ${tag}`,
    });
    // The history row is REQUIRED (it is how an unclear payout is found and settled later) — without it, undo and stop.
    const { error: wdErr } = await sb.from('wallet_withdrawals').insert({
      user_id, reference, status: 'pending', provider: 'bachs', withdrawal_amount: amount_kobo, withdrawal_fee: commission, net_amount: payout,
      bank_name: rec.bank_name || null, account_number_last4: String(rec.account_number).slice(-4) || null, account_name: rec.account_name || null,
      bachs_account_id: accountId, bachs_destination_id: destinationId,
    });
    if (wdErr) {
      console.error('wallet_withdrawals insert failed (run sql/bachs-payouts.sql):', wdErr.message);
      try { await P.refundWithdrawal(sb, wd, 'could not record withdrawal'); } catch (e) { console.error('CRITICAL: refund after setup failure failed', reference, e.message); }
      return res.status(500).json({ error: 'Withdrawals are being set up — please try again shortly. Your money is safe.', code: 'setup', refunded: true });
    }

    // Everything the app needs to show a bank-style receipt.
    const receipt = { reference, bank_name: rec.bank_name || null, account_name: rec.account_name || null, account_last4: String(rec.account_number).slice(-4), amount_kobo, fee_kobo: commission, net_kobo: payout, created_at: wd.created_at };

    const refundAndFail = async (reason, err, httpStatus = 502) => {
      try { await P.refundWithdrawal(sb, wd, `Bachs: ${reason}`); } catch (e) { console.error('CRITICAL: could not refund wallet after failed withdrawal', reference, e.message); }
      return res.status(httpStatus).json(await failBody(err || new Error(reason), { refunded: true, receipt }));
    };
    const pendingReply = () => res.status(202).json({ ok: true, status: 'pending', payout_kobo: payout, net_kobo: payout, fee_kobo: commission, commission_kobo: commission, reference, receipt });
    const successReply = async (note) => {
      await P.markSuccess(sb, wd, note);
      return res.status(200).json({ ok: true, status: 'success', payout_kobo: payout, net_kobo: payout, fee_kobo: commission, commission_kobo: commission, reference, receipt });
    };

    // 4) Send it. advance() is idempotent: a timeout is never a reason to refund or to start over with a new reference.
    let r = await P.advance(sb, 'withdrawal', wd);
    if (r.state === 'pending' && wd.provider_ref) {            // accepted but still processing → look once more in a moment
      await new Promise((ok) => setTimeout(ok, 2500));
      r = await P.advance(sb, 'withdrawal', wd);
    }
    if (r.state === 'success') return successReply('confirmed by Bachs');
    if (r.state === 'failed') return refundAndFail(r.reason || 'rejected', r.error);
    return pendingReply();
  } catch (err) {
    console.error('wallet-withdraw error:', err.message);
    return res.status(500).json({ error: 'Something went wrong while processing your withdrawal. Please check your wallet and try again.' });
  }
};
