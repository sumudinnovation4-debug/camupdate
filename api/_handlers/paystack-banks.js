// POST {}  (Authorization: Bearer <user token>)
// Returns { banks: [{ code, name }] } — Kuda's list of Nigerian banks, with KUDA's bank codes (they differ from
// Paystack's). Withdrawals are paid out through Kuda, so this is the list people must pick their bank from.
// (File name kept so the /api/paystack/banks address the app already calls does not change.)
const { supabaseAdmin, setCors, requireUser } = require('../_lib');
const K = require('../_kuda');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const user = await requireUser(req, res, supabaseAdmin());
    if (!user) return;
    if (!K.configured()) return res.status(503).json({ error: 'Bank list is temporarily unavailable.', code: 'unavailable' });
    return res.status(200).json({ banks: await K.getBankList() });
  } catch (err) {
    console.error('bank list failed:', err.message);
    return res.status(500).json({ error: 'Could not load the bank list right now.' });
  }
};
