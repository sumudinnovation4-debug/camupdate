// Settles withdrawals (and super-admin disbursements) that were left "pending" because Bachs's answer was unclear
// (timeout, "processing"…).
//   POST (signed-in user)  — checks that user's own pending withdrawals. The wallet page calls it when it sees one.
//   GET  (Vercel Cron)     — daily safety net over everybody's pending items, plus any failed payout whose money
//                            still has to be swept back to the platform balance. Needs the CRON_SECRET env var
//                            (Vercel sends it as "Authorization: Bearer <CRON_SECRET>" automatically).
// Each pending item is settled through advance() in _payout.js: it asks Bachs what really happened; the wallet is
// refunded only if Bachs says it failed.
const { supabaseAdmin, setCors, requireUser } = require('../_lib');
const B = require('../_bachs');
const P = require('../_payout');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  try {
    const sb = supabaseAdmin();
    if (!B.configured()) return res.status(200).json({ ok: true, skipped: 'bachs not configured' });

    let q = sb.from('wallet_withdrawals').select('*').eq('status', 'pending').eq('provider', 'bachs');
    let ageSec, limit, cron = false;
    if (req.method === 'GET') {
      const secret = process.env.CRON_SECRET;
      if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Unauthorized' });
      ageSec = 120; limit = 40; cron = true;
    } else if (req.method === 'POST') {
      const user = await requireUser(req, res, sb);
      if (!user) return;
      q = q.eq('user_id', user.id);
      ageSec = 20; limit = 5;
    } else return res.status(405).json({ error: 'Method not allowed' });

    const { data: rows, error } = await q.lt('created_at', new Date(Date.now() - ageSec * 1000).toISOString()).order('created_at').limit(limit);
    if (error) return res.status(500).json({ error: error.message });

    const results = [];
    for (const wd of rows || []) results.push({ reference: wd.reference, status: await P.reconcileWithdrawal(sb, wd) });

    if (cron) {
      // pending super-admin disbursements
      const { data: ds } = await sb.from('admin_disbursements').select('*').eq('status', 'pending').lt('created_at', new Date(Date.now() - ageSec * 1000).toISOString()).order('created_at').limit(40);
      for (const d of ds || []) results.push({ reference: d.reference, status: await P.reconcileDisbursement(sb, d) });
      // failed payouts whose money is still parked in a user's Bachs account
      const { data: wf } = await sb.from('wallet_withdrawals').select('*').eq('provider', 'bachs').eq('status', 'failed').eq('transferred', true).eq('swept', false).limit(40);
      for (const w of wf || []) await P.sweepIfNeeded(sb, 'withdrawal', w);
      const { data: df } = await sb.from('admin_disbursements').select('*').eq('status', 'failed').eq('transferred', true).eq('swept', false).limit(40);
      for (const d of df || []) await P.sweepIfNeeded(sb, 'disbursement', d);
    }
    return res.status(200).json({ ok: true, checked: results.length, still_pending: results.filter((r) => r.status === 'pending').length, results: cron ? undefined : results.map((r) => ({ reference: r.reference, status: r.status })) });
  } catch (err) {
    console.error('withdraw-sync error:', err.message);
    return res.status(500).json({ error: 'Could not check withdrawals right now.' });
  }
};
