// POST { account_number, bank_code, amount_kobo, narration?, account_name? }   →  /api/wallet/admin-disburse
// Header: Authorization: Bearer <the super admin's Supabase access token>
// SUPER ADMIN ONLY. Sends money from the Camplugie Bachs balance to ANY Nigerian bank account — no one-time code,
// no wallet debit, no fee. Who counts as super admin is decided HERE on the server (isSuperAdmin in _lib.js): the
// caller's token is verified with Supabase, the email must be confirmed and on SUPER_ADMIN_EMAILS, and the profile
// must carry the admin flag. Nothing the browser sends can grant this. Every disbursement is recorded in
// admin_disbursements (who, how much, to which account) and every Bachs call in bachs_requests.
const { supabaseAdmin, setCors, requireUser, isSuperAdmin, paystack } = require('../_lib');
const B = require('../_bachs');
const P = require('../_payout');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;
    if (!(await isSuperAdmin(sb, user))) return res.status(403).json({ error: 'Only the super admin can do this.' });
    if (req.method === 'GET') {   // recent payouts, for the Control Centre
      const { data } = await sb.from('admin_disbursements').select('reference,amount_kobo,account_name,bank_name,status,created_at,note').order('created_at', { ascending: false }).limit(10);
      return res.status(200).json({ rows: data || [] });
    }
    if (!B.configured()) return res.status(503).json({ error: 'Bachs is not configured (BACHS_API_KEY).' });

    const { account_number, bank_code, narration } = req.body || {};
    const amount_kobo = Number(req.body?.amount_kobo);
    if (!Number.isInteger(amount_kobo) || amount_kobo <= 0) return res.status(400).json({ error: 'Enter a valid amount (kobo, whole number)' });
    if (!/^\d{10}$/.test(String(account_number || '')) || !bank_code) return res.status(400).json({ error: 'Enter a 10-digit account number and choose a bank' });

    // Bank name + account name from the bank directory (so the record shows who really got the money).
    let bankName = null, accountName = null;
    try {
      const banks = await paystack('/bank?country=nigeria&perPage=300&use_cursor=false');
      const bank = (banks.data || []).find((b) => String(b.code) === String(bank_code));
      if (!bank) return res.status(400).json({ error: 'Unknown bank code' });
      bankName = bank.name;
      const r = await paystack(`/bank/resolve?account_number=${encodeURIComponent(account_number)}&bank_code=${encodeURIComponent(bank.code)}`);
      accountName = r && r.data && r.data.account_name;
    } catch (e) { console.error('disburse lookup failed:', e.message); }
    accountName = accountName || String(req.body?.account_name || '').trim();
    if (!accountName) return res.status(400).json({ error: 'Could not confirm the account name — check the number and bank, or send account_name.' });

    // Double-click guard: the same payout asked twice within a minute is almost certainly one click too many.
    const since = new Date(Date.now() - 60 * 1000).toISOString();
    const { data: dup } = await sb.from('admin_disbursements').select('reference').eq('admin_id', user.id).eq('account_number', String(account_number)).eq('amount_kobo', amount_kobo).gte('created_at', since).neq('status', 'failed').limit(1);
    if (dup && dup.length) return res.status(409).json({ error: 'That exact payout was just sent. Wait a minute if you really mean to send it again.', reference: dup[0].reference });

    // Ready the Bachs account + destination BEFORE anything is recorded or moved.
    let accountId, destinationId;
    try {
      accountId = await P.getOrCreateAccount(sb, user, 'Camplugie disbursements');
      await P.requireReady(accountId);
      destinationId = await P.makeDestination(sb, accountId, { bankCode: String(bank_code), accountNumber: String(account_number), accountName, key: `${bank_code}:${account_number}` });
    } catch (err) {
      console.error('disburse setup failed:', err.message);
      const code = err.code === 'NEEDS_EMAIL' ? 400 : err.code === 'ACCOUNT_NOT_READY' || err.code === 'DESTINATION_PENDING' ? 409 : (err.name === 'BachsError' && !err.unknown && err.status >= 400 && err.status < 500 ? 400 : 503);
      return res.status(code).json({ error: 'Could not prepare this payout.', detail: String(err.message).slice(0, 400), code: err.code || err.errorCode || null });
    }

    const reference = B.makeRef('ds');
    const row = {
      admin_id: user.id, reference, amount_kobo, bank_code: String(bank_code), bank_name: bankName, account_number: String(account_number), account_name: accountName,
      narration: String(narration || '').slice(0, 120) || null, status: 'pending', bachs_account_id: accountId, bachs_destination_id: destinationId,
    };
    const { error: insErr } = await sb.from('admin_disbursements').insert(row);
    if (insErr) { console.error('admin_disbursements insert failed (run sql/bachs-payouts.sql):', insErr.message); return res.status(500).json({ error: 'Could not record the payout, so nothing was sent.', detail: insErr.message }); }
    const job = { ...row, transferred: false, swept: false, provider_ref: null, created_at: new Date().toISOString() };

    let r = await P.advance(sb, 'disbursement', job);
    if (r.state === 'pending' && job.provider_ref) { await new Promise((ok) => setTimeout(ok, 2500)); r = await P.advance(sb, 'disbursement', job); }
    if (r.state !== 'pending') await P.finishDisbursement(sb, job, r.state, r.reason);

    const body = { status: r.state, reference, amount_kobo, account_name: accountName, bank_name: bankName };
    if (r.state === 'success') return res.status(200).json({ ok: true, ...body });
    if (r.state === 'failed') return res.status(502).json({ ok: false, ...body, error: 'Bachs did not accept this payout. Nothing was sent.', detail: String(r.reason || '').slice(0, 400) });
    return res.status(202).json({ ok: true, ...body, note: 'Bachs has not confirmed it yet. It will settle automatically (webhook / daily check).' });
  } catch (err) {
    console.error('admin-disburse error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Check Admin → disbursements before retrying.', detail: err.message });
  }
};
