// POST { receiver_id, amount_kobo, note }
// Header: Authorization: Bearer <user's Supabase access token>
// Moves money from the signed-in user's wallet to another user's wallet. No
// Paystack call here — it's just our own ledger. Commission is only taken
// later, when the receiver withdraws to their bank (see wallet-withdraw.js).
const { supabaseAdmin, setCors, requireUser, adjustWallet } = require('../_lib');
const PIN = require('../_pin');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;
    const sender_id = user.id;

    const { receiver_id, note } = req.body || {};
    const amount_kobo = Number(req.body?.amount_kobo);
    if (!receiver_id || !Number.isInteger(amount_kobo) || amount_kobo <= 0) {
      return res.status(400).json({ error: 'Missing or invalid fields' });
    }
    if (sender_id === receiver_id) return res.status(400).json({ error: 'Cannot send to yourself' });

    const { data: receiver } = await sb.from('profiles').select('id').eq('id', receiver_id).maybeSingle();
    if (!receiver) return res.status(404).json({ error: 'Recipient not found' });

    if (!(await PIN.gate(sb, user, req.body && req.body.pin, res))) return;   // transaction PIN

    try {
      await adjustWallet(sb, sender_id, -amount_kobo);
    } catch (e) {
      if (e.code === 'INSUFFICIENT') return res.status(400).json({ error: 'Insufficient wallet balance' });
      throw e;
    }
    try {
      await adjustWallet(sb, receiver_id, amount_kobo);
    } catch (e) {
      await adjustWallet(sb, sender_id, amount_kobo).catch((err) => console.error('CRITICAL: P2P rollback failed', sender_id, amount_kobo, err.message));
      throw e;
    }

    const { data: tr } = await sb.from('p2p_transfers').insert({ sender_id, receiver_id, amount_kobo, note: note || null }).select('id').maybeSingle();
    const reference = tr && tr.id ? 'TF-' + String(tr.id).replace(/-/g, '').slice(0, 10).toUpperCase() : null;
    await sb.from('wallet_transactions').insert({ user_id: sender_id, type: 'p2p_out', amount_kobo: -amount_kobo, note });
    await sb.from('wallet_transactions').insert({ user_id: receiver_id, type: 'p2p_in', amount_kobo, note });

    return res.status(200).json({ ok: true, status: 'success', reference, amount_kobo, created_at: new Date().toISOString() });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
