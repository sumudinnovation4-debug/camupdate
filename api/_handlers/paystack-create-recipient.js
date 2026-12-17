// POST { account_number, bank_code }   (bank_code from /api/paystack/banks)
// Header: Authorization: Bearer <user's Supabase access token>
// The bank account is always saved for the signed-in user, after the bank confirms the account name. Withdrawals are
// paid out by Bachs: the first withdrawal attaches this account to the user's Bachs payout account.
// (File name kept so the address the app already calls does not change.)
const { supabaseAdmin, setCors, requireUser, paystack } = require('../_lib');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const sb = supabaseAdmin();
    const authUser = await requireUser(req, res, sb);
    if (!authUser) return;
    const user_id = authUser.id;

    const { account_number, bank_code } = req.body || {};
    const missing = [];
    if (!account_number || !/^\d{10}$/.test(String(account_number))) missing.push('a valid 10-digit account_number');
    if (!bank_code) missing.push('bank_code');
    if (missing.length) return res.status(400).json({ error: `Missing fields: ${missing.join(', ')}` });

    // Take the bank's name from the bank directory, not from the browser, and confirm the account is real.
    let bankName = null, accountName = null;
    try {
      const banks = await paystack('/bank?country=nigeria&perPage=300&use_cursor=false');
      const bank = (banks.data || []).find((b) => String(b.code) === String(bank_code));
      if (!bank) return res.status(400).json({ error: 'Please choose your bank from the list.' });
      bankName = bank.name;
      const r = await paystack(`/bank/resolve?account_number=${encodeURIComponent(account_number)}&bank_code=${encodeURIComponent(bank.code)}`);
      accountName = r && r.data && r.data.account_name;
    } catch (err) {
      console.error('create-recipient lookup failed:', err.message);
      return res.status(err.network ? 503 : 400).json({ error: err.network ? 'Saving bank accounts is temporarily unavailable.' : 'We could not find that account. Check the number and bank.' });
    }
    if (!accountName) return res.status(400).json({ error: 'We could not find that account. Check the number and bank.' });

    const { error: saveErr } = await sb.from('payout_recipients').upsert({
      user_id,
      bachs_bank_code: String(bank_code),
      bachs_destination_id: null,          // a new bank account needs a new Bachs destination
      bachs_destination_key: null,
      paystack_recipient_code: null,
      bank_name: bankName,
      account_number: String(account_number),
      account_name: accountName,
    }, { onConflict: 'user_id' });
    if (saveErr) {
      console.error('payout_recipients save failed (run sql/bachs-payouts.sql?):', saveErr.message);
      return res.status(500).json({ error: `Could not save your bank account: ${saveErr.message}` });
    }
    return res.status(200).json({ ok: true, account_name: accountName });
  } catch (err) {
    console.error('create-recipient error:', err.message);
    return res.status(500).json({ error: 'Could not save your bank account right now. Please try again.' });
  }
};
