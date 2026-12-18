// POST {}   →  /api/wallet/deposit-account            Header: Authorization: Bearer <the user's Supabase access token>
// Returns where the signed-in user sends money to fund their wallet:
//   { account_number, bank_name, account_name, currency: 'NGN', deposit_code, sandbox }
// The account is Camplugie's ONE permanent Bachs virtual account (created on first call, then cached); `deposit_code` is
// the user's personal reference — they put it in the transfer narration so the deposit can be credited to them.
// The money itself arrives by webhook (collection.succeeded → api/_handlers/bachs-webhook.js); nothing here moves money.
const { supabaseAdmin, setCors, requireUser, isAdminUser } = require('../_lib');
const B = require('../_bachs');
const D = require('../_deposit');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;
    if (!B.configured()) return res.status(503).json({ code: 'DEPOSITS_UNAVAILABLE', error: 'Bank-transfer deposits are not available right now. Please try again later.' });

    let va, code;
    try {
      va = await D.ensureVirtualAccount(sb);
      code = await D.getOrCreateDepositCode(sb, user.id);
    } catch (err) {
      console.error('deposit-account failed:', err.message);
      // 403 from Bachs = virtual-accounts capability / API-key scope not switched on yet; the raw reason is for admins only.
      const detail = (await isAdminUser(sb, user.id)) ? String(err.message).slice(0, 300) : undefined;
      return res.status(503).json({ code: 'DEPOSITS_UNAVAILABLE', error: 'Bank-transfer deposits are not available right now. Please try again later.', detail });
    }
    return res.status(200).json({
      account_number: va.account_number, bank_name: va.bank_name, account_name: va.account_name,
      currency: 'NGN', deposit_code: code, sandbox: !B.isLive(),
    });
  } catch (err) {
    console.error('deposit-account error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};
