// POST {}  (Authorization: Bearer <user token>)
// Returns { banks: [{ code, name }] } — the banks Bachs can pay out to, with BACHS's codes. Only banks on this list can
// be chosen, so nobody can save a bank that Bachs would later refuse.
// (File name kept so the /api/paystack/banks address the app already calls does not change.)
const { supabaseAdmin, setCors, requireUser } = require('../_lib');
const B = require('../_bachs');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const user = await requireUser(req, res, supabaseAdmin());
    if (!user) return;
    if (!B.configured()) return res.status(503).json({ error: 'Bank list is temporarily unavailable.', code: 'unavailable' });
    const banks = await B.banks();
    if (!banks.length) return res.status(503).json({ error: 'Bank list is temporarily unavailable.', code: 'unavailable' });
    return res.status(200).json({ banks });
  } catch (err) {
    console.error('bank list failed:', err.message);
    return res.status(503).json({ error: 'Could not load the bank list right now.', code: 'unavailable' });
  }
};
