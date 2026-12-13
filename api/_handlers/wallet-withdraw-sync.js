// Settles withdrawals that were left "pending" because Kuda's answer was unclear (timeout, "processing"…).
//   POST (signed-in user)  — checks that user's own pending withdrawals. The wallet page calls it when it sees one.
//   GET  (Vercel Cron)     — daily safety net over everybody's pending withdrawals. Needs the CRON_SECRET env var
//                            (Vercel sends it as "Authorization: Bearer <CRON_SECRET>" automatically).
// Each pending withdrawal is asked about with a Kuda status query; the wallet is refunded only if Kuda says it failed.
const { supabaseAdmin, setCors, requireUser } = require('../_lib');
const K = require('../_kuda');
const P = require('../_payout');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  try {
    const sb = supabaseAdmin();
    if (!K.configured()) return res.status(200).json({ ok: true, skipped: 'kuda not configured' });

    let q = sb.from('wallet_withdrawals').select('*').eq('status', 'pending').eq('provider', 'kuda');
    let ageSec, limit;
    if (req.method === 'GET') {
      const secret = process.env.CRON_SECRET;
      if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Unauthorized' });
      ageSec = 120; limit = 40;
    } else if (req.method === 'POST') {
      const user = await requireUser(req, res, sb);
      if (!user) return;
      q = q.eq('user_id', user.id);
      ageSec = 25; limit = 5;   // Kuda advises waiting 30–60s after a timeout before querying
    } else return res.status(405).json({ error: 'Method not allowed' });

    const { data: rows, error } = await q.lt('created_at', new Date(Date.now() - ageSec * 1000).toISOString()).order('created_at').limit(limit);
    if (error) return res.status(500).json({ error: error.message });

    const results = [];
    for (const wd of rows || []) results.push({ reference: wd.reference, status: await P.reconcileWithdrawal(sb, wd) });
    return res.status(200).json({ ok: true, checked: results.length, still_pending: results.filter((r) => r.status === 'pending').length, results: req.method === 'GET' ? undefined : results.map((r) => ({ status: r.status })) });
  } catch (err) {
    console.error('withdraw-sync error:', err.message);
    return res.status(500).json({ error: 'Could not check withdrawals right now.' });
  }
};
