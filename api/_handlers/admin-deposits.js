// /api/wallet/admin-deposits        SUPER ADMIN ONLY (same check as admin-disburse: confirmed email on the list + admin flag).
//   GET                         → { review: [...deposits waiting for a person], recent: [...latest credited] }
//   POST { charge_id, deposit_code | user_id }   → credit a deposit that is in review to that user.
// A deposit lands in review when it carried no (or an unclear) deposit code and the sender is not a known payer, when it is
// over the single/daily deposit limit (Bachs may still be holding it — check the money is in your Bachs balance first), or
// when it arrived on a number that is not Camplugie's. Crediting goes through the same atomic database function as the
// automatic path, so it can only ever happen once. A deposit CANNOT be refunded through the Bachs API — to send one back,
// contact Bachs support with the charge_id.
const { supabaseAdmin, setCors, requireUser, isSuperAdmin } = require('../_lib');
const D = require('../_deposit');

const COLS = 'charge_id,status,review_reason,user_id,matched_by,amount_kobo,sender_name,sender_bank,sender_account_number,narration,created_at,credited_at';

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;
    if (!(await isSuperAdmin(sb, user))) return res.status(403).json({ error: 'Only the super admin can do this.' });

    if (req.method === 'GET') {
      try { await D.releaseAllHeldCheckouts(sb); } catch (e) { console.error('release held checkouts failed:', e.message); }   // top-ups of known students never wait here
      const [{ data: review }, { data: recent }] = await Promise.all([
        sb.from('bachs_deposits').select(COLS).eq('status', 'review').order('created_at', { ascending: false }).limit(50),
        sb.from('bachs_deposits').select(COLS).eq('status', 'credited').order('created_at', { ascending: false }).limit(10),
      ]);
      // Show who the suggested / credited user is (name + email), so the admin is not working from bare ids.
      const ids = [...new Set([...(review || []), ...(recent || [])].map((r) => r.user_id).filter(Boolean))];
      const names = {};
      if (ids.length) {
        const { data: ps } = await sb.from('profiles').select('id, username, email').in('id', ids);
        (ps || []).forEach((p) => { names[p.id] = [p.username, p.email].filter(Boolean).join(' · ') || null; });
      }
      const dress = (r) => ({ ...r, user_label: r.user_id ? (names[r.user_id] || r.user_id) : null });
      return res.status(200).json({ review: (review || []).map(dress), recent: (recent || []).map(dress) });
    }

    const chargeId = String(req.body?.charge_id || '').trim();
    if (!chargeId) return res.status(400).json({ error: 'charge_id is required' });
    let userId = String(req.body?.user_id || '').trim();
    const code = String(req.body?.deposit_code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!userId && code) {
      const { data: c } = await sb.from('deposit_codes').select('user_id').eq('code', code).maybeSingle();
      if (!c) return res.status(404).json({ error: 'No user has that deposit code' });
      userId = c.user_id;
    }
    if (!userId) return res.status(400).json({ error: 'Give a deposit_code or user_id to credit' });

    const { data: dep } = await sb.from('bachs_deposits').select('charge_id,status').eq('charge_id', chargeId).maybeSingle();
    if (!dep) return res.status(404).json({ error: 'Deposit not found' });
    if (dep.status === 'credited') return res.status(409).json({ error: 'That deposit was already credited.' });
    const { data: target } = await sb.from('profiles').select('id').eq('id', userId).maybeSingle();
    if (!target) return res.status(404).json({ error: 'That user does not exist' });

    const out = await D.creditDeposit(sb, { chargeId, userId, by: 'admin', resolvedBy: user.id });
    return res.status(200).json({ ok: true, status: out });
  } catch (err) {
    console.error('admin-deposits error:', err.message);
    return res.status(500).json({ error: 'Could not complete that.', detail: String(err.message).slice(0, 300) });
  }
};
