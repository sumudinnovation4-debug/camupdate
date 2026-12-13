// POST { amount_kobo }
// Header: Authorization: Bearer <user's Supabase access token>
// Withdraws from the signed-in user's wallet to their saved bank account — paid out INSTANTLY from the
// Camplugie Kuda Business account (Paystack only collects money in; Kuda sends it out).
// Fee: 1.5% of the amount, capped at ₦300 (see withdrawalFee in _lib.js). It is taken out of the amount
// before the transfer, so the bank receives amount − fee. Every withdrawal is recorded in wallet_withdrawals.
//
// Order of events (nothing irreversible happens until step 3):
//   1) name enquiry on the saved account  — confirms the account is real, BEFORE any money moves
//   2) wallet is debited                  — race-safe, reversible
//   3) SINGLE_FUND_TRANSFER to the bank   — if Kuda says "failed" the wallet is refunded on the spot;
//      if the answer is unclear (timeout / pending) the withdrawal stays "pending" and is settled later by a Kuda
//      status query, triggered by Kuda's webhook, the wallet page, or the daily sweep (see wallet-withdraw-sync.js).
const crypto = require('crypto');
const { supabaseAdmin, withdrawalFee, setCors, requireUser, isAdminUser, adjustWallet } = require('../_lib');
const K = require('../_kuda');
const P = require('../_payout');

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

    if (!K.configured()) {
      console.error('Kuda is not configured (KUDA_* env vars) — withdrawals are blocked');
      return res.status(503).json({ error: 'Withdrawals are temporarily unavailable. Our team has been alerted — please try again later.', code: 'unavailable' });
    }

    const { data: rec } = await sb.from('payout_recipients').select('*').eq('user_id', user_id).maybeSingle();
    if (!rec || !rec.account_number) return res.status(400).json({ error: 'Add a payout bank account first' });

    const { fee: commission, net: payout } = withdrawalFee(amount_kobo);
    if (payout <= 0) return res.status(400).json({ error: 'Amount is too small to withdraw' });

    // Raw provider text is logged and shown to ADMINS only; students get a clear message + a stable `code`.
    const failBody = async (rawReason, extra = {}) => {
      const { code, message } = K.describeKudaError(rawReason, extra.kudaCode);
      const body = { error: message, code, ...extra.body };
      try { if (await isAdminUser(sb, user_id)) body.detail = String(rawReason).slice(0, 300); } catch (_) {}
      return body;
    };

    // 1) Which Kuda bank code? Accounts saved before Kuda have only a bank NAME — match it, then prove it with name enquiry.
    let bankCode = rec.kuda_bank_code || null, migrated = false;
    if (!bankCode) {
      try { bankCode = await K.findBankCodeByName(rec.bank_name); migrated = !!bankCode; } catch (e) { console.error('bank lookup failed:', e.message); }
      if (!bankCode) return res.status(400).json(RESAVE);
    }

    // 2) Is the account real and still the same person's? (before any money moves)
    let ne;
    try { ne = await K.nameEnquiry(rec.account_number, bankCode); }
    catch (err) {
      console.error('name enquiry failed:', err.message);
      if (err.network || err.beforeSend) return res.status(503).json(await failBody(err.message));
      return res.status(400).json(await failBody(err.message, { kudaCode: err.code }));
    }
    if (!K.sameName(ne.accountName, rec.account_name)) { console.error('name mismatch', rec.account_name, '≠', ne.accountName); return res.status(400).json(RESAVE); }
    if (migrated) { try { await sb.from('payout_recipients').update({ kuda_bank_code: bankCode }).eq('user_id', user_id); } catch (_) {} }

    const reference = K.makeRef('wd');
    const tag = `[ref:${reference}]`;
    const wd = { user_id, reference, withdrawal_amount: amount_kobo, net_amount: payout, status: 'pending' };

    // 3) Take the money out of the wallet first (race-safe, fully reversible until the transfer is accepted).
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
      user_id, reference, status: 'pending', provider: 'kuda', withdrawal_amount: amount_kobo, withdrawal_fee: commission, net_amount: payout,
      bank_name: rec.bank_name || null, account_number_last4: String(rec.account_number).slice(-4) || null, account_name: rec.account_name || null,
    });
    if (wdErr) {
      console.error('wallet_withdrawals insert failed (run sql/kuda-payouts.sql):', wdErr.message);
      try { await P.refundWithdrawal(sb, wd, 'could not record withdrawal'); } catch (e) { console.error('CRITICAL: refund after setup failure failed', reference, e.message); }
      return res.status(500).json({ error: 'Withdrawals are being set up — please try again shortly. Your money is safe.', code: 'setup', refunded: true });
    }

    const refundAndFail = async (rawReason, kudaCode, httpStatus = 502) => {
      try { await P.refundWithdrawal(sb, wd, rawReason); } catch (e) { console.error('CRITICAL: could not refund wallet after failed withdrawal', reference, e.message); }
      return res.status(httpStatus).json(await failBody(rawReason, { kudaCode, body: { refunded: true } }));
    };
    const pendingReply = () => res.status(202).json({ ok: true, status: 'pending', payout_kobo: payout, net_kobo: payout, fee_kobo: commission, commission_kobo: commission, reference });
    const successReply = async (note) => {
      await P.markSuccess(sb, wd, note);
      return res.status(200).json({ ok: true, status: 'success', payout_kobo: payout, net_kobo: payout, fee_kobo: commission, commission_kobo: commission, reference });
    };

    // 4) Send the money to the bank right now.
    let r;
    try {
      r = await K.singleTransfer({ reference, accountNumber: rec.account_number, bankCode, accountName: ne.accountName, amountKobo: payout, narration: 'Camplugie withdrawal' });
    } catch (err) {
      if (err.beforeSend) return refundAndFail(err.message, err.code, 503);   // never reached Kuda → safe to refund
      // Timeout / dropped connection / anything unexpected: Kuda MAY have paid. Do NOT refund and do NOT retry with a
      // new reference — leave it pending; the status query settles it.
      console.error('Withdrawal outcome unknown, left pending:', reference, err.message);
      await P.audit(sb, { reference, service: 'SINGLE_FUND_TRANSFER', response: null, note: 'no response: ' + err.message });
      return pendingReply();
    }
    await P.audit(sb, { reference, service: 'SINGLE_FUND_TRANSFER', response: r.raw, httpStatus: r.httpStatus, note: `code=${r.code} class=${K.classifyTransfer(r)}` });

    const state = K.classifyTransfer(r);
    if (state === 'success') return successReply('transfer accepted');
    if (state === 'failed') return refundAndFail(`Kuda: ${r.message || 'rejected'} (code ${r.code || 'n/a'}, HTTP ${r.httpStatus})`, r.code);

    // pending / duplicate / unknown → ask Kuda once, right now, what happened.
    const t = await K.transferStatus(reference, { timeoutMs: 15000 }).catch((e) => { console.error('immediate status query failed:', e.message); return null; });
    if (t) await P.audit(sb, { reference, service: 'TRANSACTION_STATUS_QUERY', response: t.r.raw, httpStatus: t.r.httpStatus, note: t.state });
    if (t && t.state === 'success') return successReply('confirmed by status query');
    if (t && t.state === 'failed') return refundAndFail(`Kuda status: ${t.r.message || t.r.code || 'failed'}`, t.r.code);
    return pendingReply();
  } catch (err) {
    console.error('wallet-withdraw error:', err.message);
    return res.status(500).json({ error: 'Something went wrong while processing your withdrawal. Please check your wallet and try again.' });
  }
};
