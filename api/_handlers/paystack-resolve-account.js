// POST { account_number, bank_code }   (bank_code = a Kuda bank code from /api/paystack/banks)
// Returns { account_name } so the UI can show "Is this you: JOHN DOE?" before saving.
// Uses Kuda's name enquiry. (File name kept so the address the app already calls does not change.)
const { supabaseAdmin, setCors, requireUser } = require('../_lib');
const K = require('../_kuda');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const user = await requireUser(req, res, supabaseAdmin());
    if (!user) return;

    const { account_number, bank_code } = req.body || {};
    if (!/^\d{10}$/.test(String(account_number || '')) || !bank_code) return res.status(400).json({ error: 'Missing fields' });
    if (!K.configured()) return res.status(503).json({ error: 'Account lookup is temporarily unavailable.', code: 'unavailable' });

    const ne = await K.nameEnquiry(account_number, bank_code);
    return res.status(200).json({ account_name: ne.accountName });
  } catch (err) {
    console.error('resolve-account failed:', err.message);
    const { message } = K.describeKudaError(err.message, err.code);
    return res.status(err.network ? 503 : 400).json({ error: message });
  }
};
