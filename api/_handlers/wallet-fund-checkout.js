// /api/wallet/fund-checkout      Header: Authorization: Bearer <the user's Supabase access token>
//   POST { amount_kobo }              → { checkout_id, checkout_url, amount_kobo, expires_at }
//        Creates a Bachs hosted checkout restricted to NGN_BANK_TRANSFER for THIS student and THIS amount. Bachs's page shows a
//        one-time account number tied to the exact order (valid ~30 min), so the student never types a code or narration.
//        Open checkout_url. The wallet is credited by the collection.succeeded webhook (api/_deposit.js) — nothing here moves money.
//   GET  ?checkout_id=chk_…&sync=1    → { status: open|paid|expired|review, amount_kobo }
//   GET  ?list=1&sync=1               → { items: [your last 8 top-ups], credited_now_kobo } (asks Bachs about unpaid / recently expired ones)
//        Used by the wallet page after the student comes back. sync=1 also asks Bachs directly, so a late/missed webhook
//        cannot leave a paid student waiting (same atomic credit, keyed by checkout, so it can never double-credit).
// Camplugie absorbs Bachs's fee: the student is credited exactly what they paid.
const { supabaseAdmin, setCors, requireUser, isAdminUser } = require('../_lib');
const B = require('../_bachs');
const D = require('../_deposit');

const MIN_KOBO = 100 * 100;   // Bachs's NGN minimum is ₦100
const maxKobo = () => { const n = Number(String(process.env.BACHS_CHECKOUT_MAX_NAIRA || '').trim()); return Math.round((n > 0 ? n : 500000) * 100); };
const site = () => String(process.env.SITE_URL || 'https://www.camplugie.com').trim().replace(/\/+$/, '');
const looksLikeEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || ''));

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;

    // ── status (+ optional sync with Bachs) ─────────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      let relErr = null;
      try { const rr = await D.releaseAllHeldCheckouts(sb, user.id); relErr = rr.errors[0] || null; } catch (e) { relErr = String(e.message).slice(0, 300); console.error('release held failed:', e.message); }
      const dbg = relErr && (await isAdminUser(sb, user.id)) ? relErr : undefined;   // the real reason, for admins only
      const wantSync = String(req.query.sync || '') === '1' && B.configured();
      // A checkout is worth asking Bachs about while it is open, and for a week after it "expired" (money can still land late).
      const checkable = (r) => r.status === 'open' || r.status === 'review' || (r.status === 'expired' && Date.now() - new Date(r.created_at).getTime() < 7 * 86400 * 1000);
      const syncRow = async (r) => {
        try {
          const st = await D.reconcileCheckout(sb, r);
          if (st === 'paid' || st === 'review') return st;
          return r.status === 'expired' ? 'expired' : st;   // an expired row stays expired unless Bachs says the money arrived
        } catch (e) { console.error('fund-checkout sync failed:', e.message); return r.status; }
      };

      // the student's recent top-ups (the wallet page's "Top-ups" list)
      if (String(req.query.list || '') === '1') {
        const { data: rows } = await sb.from('bachs_checkouts').select('checkout_id, reference, amount_kobo, status, created_at, paid_at, expires_at').eq('user_id', user.id).order('created_at', { ascending: false }).limit(8);
        const list = rows || [];
        let creditedNow = 0;
        if (wantSync) for (const r of list.filter(checkable).slice(0, 4)) { const was = r.status; r.status = await syncRow(r); if (was !== 'paid' && r.status === 'paid') creditedNow += Number(r.amount_kobo); }
        return res.status(200).json({ items: list, credited_now_kobo: creditedNow, live: B.isLive(), v: 'instant-2', release_error: dbg });
      }

      const id = String(req.query.checkout_id || '').trim();   // none → the student's latest checkout
      let q = sb.from('bachs_checkouts').select('*').eq('user_id', user.id);
      q = id ? q.eq('checkout_id', id) : q.order('created_at', { ascending: false }).limit(1);
      const { data: rows } = await q;
      const row = rows && rows[0];
      if (!row) return res.status(404).json({ error: 'Checkout not found' });
      let status = row.status;
      if (wantSync && checkable(row)) status = await syncRow(row);
      return res.status(200).json({ checkout_id: row.checkout_id, status, amount_kobo: row.amount_kobo, created_at: row.created_at, credited_now: row.status !== 'paid' && status === 'paid' });
    }

    // ── create ────────────────────────────────────────────────────────────────────────────────────────────────
    if (!B.configured()) return res.status(503).json({ code: 'DEPOSITS_UNAVAILABLE', error: 'Bank-transfer funding is not available right now. Please try again later.' });
    const amountKobo = Number(req.body && req.body.amount_kobo);
    if (!Number.isInteger(amountKobo) || amountKobo < MIN_KOBO) return res.status(400).json({ error: 'The minimum you can add is ₦100.' });
    if (amountKobo > maxKobo()) return res.status(400).json({ error: `The most you can add at once is ₦${(maxKobo() / 100).toLocaleString('en-NG')}.` });

    // Same amount still open? Give the same checkout back (a double tap must not make two account numbers).
    const soon = new Date(Date.now() + 2 * 60 * 1000).toISOString();
    const { data: open } = await sb.from('bachs_checkouts').select('*').eq('user_id', user.id).eq('status', 'open').eq('amount_kobo', amountKobo).gt('expires_at', soon).order('created_at', { ascending: false }).limit(1);
    if (open && open[0] && open[0].checkout_url) {
      return res.status(200).json({ checkout_id: open[0].checkout_id, checkout_url: open[0].checkout_url, amount_kobo: amountKobo, expires_at: open[0].expires_at, reused: true });
    }
    // Simple abuse guard: at most 15 new checkouts per hour per student.
    const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
    const { count } = await sb.from('bachs_checkouts').select('checkout_id', { count: 'exact', head: true }).eq('user_id', user.id).gt('created_at', hourAgo);
    if ((count || 0) >= 15) return res.status(429).json({ error: 'Too many attempts. Please wait a little and try again.' });

    const reference = B.makeRef('fund');
    let s;
    try {
      s = await B.createCheckout({
        amountKobo, reference, successUrl: `${site()}/wallet.html`, cancelUrl: `${site()}/wallet.html`,
        email: looksLikeEmail(user.email) ? user.email : null, expiresInMinutes: 30,
        metadata: { purpose: 'wallet_topup', user_id: user.id, amount_kobo: String(amountKobo) },
      });
    } catch (err) {
      console.error('fund-checkout create failed:', err.message);
      const detail = (await isAdminUser(sb, user.id)) ? String(err.message).slice(0, 300) : undefined;
      return res.status(503).json({ code: 'DEPOSITS_UNAVAILABLE', error: 'Bank-transfer funding is not available right now. Please try again later.', detail });
    }
    const checkoutId = String(s.checkout_id || s.id || ''), url = String(s.checkout_url || s.url || '');
    if (!checkoutId || !url) { console.error('fund-checkout: Bachs answered without an id/url', JSON.stringify(s).slice(0, 300)); return res.status(503).json({ code: 'DEPOSITS_UNAVAILABLE', error: 'Bank-transfer funding is not available right now. Please try again later.' }); }

    const expiresAt = s.expires_at || new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const { error: insErr } = await sb.from('bachs_checkouts').insert({ checkout_id: checkoutId, reference, user_id: user.id, amount_kobo: amountKobo, checkout_url: url, status: 'open', expires_at: expiresAt });
    // Not fatal: the webhook carries user_id in the metadata we set, so a payment is still credited to the right student.
    if (insErr) console.error('fund-checkout: could not save checkout row:', insErr.message);
    return res.status(200).json({ checkout_id: checkoutId, checkout_url: url, amount_kobo: amountKobo, expires_at: expiresAt });
  } catch (err) {
    console.error('fund-checkout error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};
