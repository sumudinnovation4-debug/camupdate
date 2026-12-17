// POST { account_number, bank_code }   (bank_code from /api/paystack/banks)
// Returns { account_name } so the UI can show "Is this you: JOHN DOE?" before saving.
// (File name kept so the address the app already calls does not change.)
const { supabaseAdmin, setCors, requireUser } = require('../_lib');
const B = require('../_bachs');
const { resolveName } = require('../_bankname');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const user = await requireUser(req, res, supabaseAdmin());
    if (!user) return;
    const { account_number, bank_code } = req.body || {};
    if (!/^\d{10}$/.test(String(account_number || '')) || !bank_code) return res.status(400).json({ error: 'Missing fields' });
    const bank = (await B.banks()).find((b) => String(b.code) === String(bank_code));
    if (!bank) return res.status(400).json({ error: 'Please choose your bank from the list.' });
    const name = await resolveName(String(account_number), bank);
    if (!name) return res.status(400).json({ error: 'We could not find that account. Check the number and bank.' });
    return res.status(200).json({ account_name: name });
  } catch (err) {
    console.error('resolve-account failed:', err.message);
    return res.status(err.network ? 503 : 400).json({ error: err.network ? 'Account lookup is temporarily unavailable.' : 'We could not find that account. Check the number and bank.' });
  }
};
