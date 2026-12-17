// POST {}  (Authorization: Bearer <user token>)
// Returns { banks: [{ code, name }] } — the list of Nigerian banks people pick their payout bank from.
// The list comes from Paystack's bank directory (standard CBN-style bank codes). Bachs checks the code and the
// account again when the bank account is attached to the user's Bachs payout account, so a bank Bachs cannot pay
// is caught before any money moves.
// (File name kept so the /api/paystack/banks address the app already calls does not change.)
const { supabaseAdmin, setCors, requireUser, paystack } = require('../_lib');

let cache = { at: 0, banks: null };

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const user = await requireUser(req, res, supabaseAdmin());
    if (!user) return;
    if (!cache.banks || Date.now() - cache.at > 6 * 3600 * 1000) {
      const r = await paystack('/bank?country=nigeria&perPage=300&use_cursor=false');
      const banks = (r.data || []).filter((b) => b && b.code && b.name && b.active !== false && String(b.currency || 'NGN') === 'NGN')
        .map((b) => ({ code: String(b.code), name: String(b.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (banks.length) cache = { at: Date.now(), banks };
    }
    if (!cache.banks) return res.status(503).json({ error: 'Bank list is temporarily unavailable.', code: 'unavailable' });
    return res.status(200).json({ banks: cache.banks });
  } catch (err) {
    console.error('bank list failed:', err.message);
    return res.status(500).json({ error: 'Could not load the bank list right now.' });
  }
};
