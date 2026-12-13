// POST { account_number, bank_code, bank_name }   (bank_code = a Kuda bank code from /api/paystack/banks)
// Header: Authorization: Bearer <user's Supabase access token>
// The bank account is always saved for the signed-in user. It is verified with Kuda's name enquiry and stored
// with Kuda's bank code, so every later withdrawal is a single instant transfer from the Camplugie Kuda account.
// (No Paystack recipient any more. File name kept so the address the app already calls does not change.)
const { supabaseAdmin, setCors, requireUser } = require('../_lib');
const K = require('../_kuda');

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
    if (!K.configured()) return res.status(503).json({ error: 'Saving bank accounts is temporarily unavailable.', code: 'unavailable' });

    // Only banks Kuda really supports — and take the bank's name from Kuda, not from the browser.
    const bank = (await K.getBankList()).find((b) => b.code === String(bank_code));
    if (!bank) return res.status(400).json({ error: 'Please choose your bank from the list.' });

    let ne;
    try { ne = await K.nameEnquiry(account_number, bank.code); }
    catch (err) {
      console.error('create-recipient name enquiry failed:', err.message);
      const { message } = K.describeKudaError(err.message, err.code);
      return res.status(err.network ? 503 : 400).json({ error: message });
    }

    const { error: saveErr } = await sb.from('payout_recipients').upsert({
      user_id,
      kuda_bank_code: bank.code,
      paystack_recipient_code: null,
      bank_name: bank.name,
      account_number: String(account_number),
      account_name: ne.accountName,
    }, { onConflict: 'user_id' });
    if (saveErr) {
      console.error('payout_recipients save failed (run sql/kuda-payouts.sql?):', saveErr.message);
      return res.status(500).json({ error: `Could not save your bank account: ${saveErr.message}` });
    }

    return res.status(200).json({ ok: true, account_name: ne.accountName });
  } catch (err) {
    console.error('create-recipient error:', err.message);
    return res.status(500).json({ error: 'Could not save your bank account right now. Please try again.' });
  }
};
