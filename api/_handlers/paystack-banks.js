// POST {}  (Authorization: Bearer <user token>)
// Returns { banks: [{ code, name }] } — Paystack's full list of Nigerian banks, so people can
// add ANY bank (Kuda, Moniepoint, Wema, Union…) instead of the 12 that used to be hard-coded in
// wallet.html. Cached in memory for a few hours so it costs Paystack almost nothing.
const { paystack, supabaseAdmin, setCors, requireUser } = require('../_lib');

let cache = { at: 0, banks: null };
const TTL = 6 * 60 * 60 * 1000;

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const user = await requireUser(req, res, supabaseAdmin());
    if (!user) return;
    if (cache.banks && Date.now() - cache.at < TTL) return res.status(200).json({ banks: cache.banks });

    const seen = new Map();
    for (let page = 1; page <= 5; page++) {
      const r = await paystack(`/bank?country=nigeria&currency=NGN&perPage=100&page=${page}`);
      const rows = Array.isArray(r.data) ? r.data : [];
      for (const b of rows) {
        if (b && b.code && b.name && b.active !== false && !b.is_deleted) seen.set(String(b.code), String(b.name));
      }
      if (rows.length < 100) break;
    }
    const banks = [...seen.entries()].map(([code, name]) => ({ code, name })).sort((a, b) => a.name.localeCompare(b.name));
    if (banks.length) cache = { at: Date.now(), banks };
    return res.status(200).json({ banks });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
