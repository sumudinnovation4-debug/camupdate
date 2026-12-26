// /api/wallet/order-checkout   — pay an airtime / data / cable / electricity ORDER by bank transfer through a Bachs checkout.
//   POST { op: 'create', order_type: 'vtu' | 'bill', order_id, guest_token? }  → { checkout_id, checkout_url, amount_kobo, expires_at }
//   POST { op: 'status', order_type, order_id, guest_token? }                  → { status: open|paid|expired|review, order_status }
// Guests prove ownership with the secret guest_token they were given when the order was created; account holders by their login.
// The PRICE is read from the order itself (never from the browser). Nothing here moves money or delivers anything: the Bachs
// collection.succeeded webhook (api/_bachs-orders.js) settles the order, and 'status' also asks Bachs directly so a missed webhook
// cannot leave a paid customer waiting. Bachs's NGN minimum is ₦100 — smaller orders are refused here (the page uses card instead).
const crypto = require('crypto');
const { supabaseAdmin, setCors, requireUser } = require('../_lib');
const B = require('../_bachs');
const O = require('../_bachs-orders');

const MIN_KOBO = 100 * 100;
const site = () => String(process.env.SITE_URL || 'https://www.camplugie.com').trim().replace(/\/+$/, '');

async function loadOrder(sb, type, id) {
  if (type === 'bill') {
    const { data } = await sb.from('bills_transactions').select('id, user_id, is_guest, guest_token, total_amount, status').eq('id', id).maybeSingle();
    return data && { ...data, amount_kobo: Math.round(Number(data.total_amount) * 100), awaiting: data.status === 'AWAITING_PAYMENT' };
  }
  const { data } = await sb.from('vtu_orders').select('id, user_id, is_guest, guest_token, amount_kobo, status').eq('id', id).maybeSingle();
  return data && { ...data, awaiting: data.status === 'awaiting_payment' };
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const sb = supabaseAdmin();
    const { op = 'create', order_type, order_id, guest_token } = req.body || {};
    if (!['vtu', 'bill'].includes(order_type) || !order_id) return res.status(400).json({ error: 'Missing order' });
    const order = await loadOrder(sb, order_type, String(order_id));
    if (!order) return res.status(404).json({ error: 'Order not found' });

    // who may touch this order: the guest holding its secret token, or the signed-in owner
    const tokenOk = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return !!a && !!b && x.length === y.length && crypto.timingSafeEqual(x, y); };
    const guestOk = !!order.is_guest && tokenOk(guest_token, order.guest_token);
    if (!guestOk) {
      if (!(req.headers.authorization || '').trim()) return res.status(401).json({ error: 'Please sign in again.' });
      const user = await requireUser(req, res, sb);
      if (!user) return;
      if (order.user_id !== user.id) return res.status(403).json({ error: 'This order does not belong to you' });
    }

    // ── status ──────────────────────────────────────────────────────────────────────────────────────────────
    if (op === 'status') {
      const { data: rows } = await sb.from('bachs_order_checkouts').select('*').eq('order_type', order_type).eq('order_id', String(order_id)).order('created_at', { ascending: false }).limit(5);
      let list = rows || [], status = list.length ? list[0].status : 'none';
      if (list.some((r) => r.status === 'paid')) status = 'paid';
      else if (B.configured()) {
        for (const r of list.filter((x) => x.status === 'open' || x.status === 'review' || (x.status === 'expired' && Date.now() - new Date(x.created_at) < 6 * 3600 * 1000)).slice(0, 3)) {
          try { const st = await O.reconcileOrderCheckout(sb, r); if (st === 'paid' || st === 'review') { status = st; if (st === 'paid') break; } else if (r === list[0]) status = st === 'open' && r.status === 'expired' ? 'expired' : st; }
          catch (e) { console.error('order-checkout sync failed:', e.message); }
        }
      }
      const fresh = await loadOrder(sb, order_type, String(order_id));
      return res.status(200).json({ status, order_status: fresh && fresh.status });
    }

    // ── create ──────────────────────────────────────────────────────────────────────────────────────────────
    if (!order.awaiting) return res.status(400).json({ error: 'This order is not waiting for payment' });
    const amountKobo = order.amount_kobo;
    if (!Number.isInteger(amountKobo) || amountKobo < MIN_KOBO) return res.status(400).json({ code: 'BELOW_MIN', error: 'Bank transfer starts from ₦100. Please pay by card.' });
    if (!B.configured()) return res.status(503).json({ code: 'TRANSFER_UNAVAILABLE', error: 'Bank transfer is not available right now. Please pay by card.' });

    // the same order asked twice (double tap, page reload): hand back the still-open checkout instead of a second account number
    const { data: open } = await sb.from('bachs_order_checkouts').select('*').eq('order_type', order_type).eq('order_id', String(order_id)).eq('status', 'open').order('created_at', { ascending: false }).limit(1);
    const o = open && open[0];
    if (o && o.checkout_url && o.expires_at && new Date(o.expires_at).getTime() > Date.now() + 2 * 60000 && Number(o.amount_kobo) === amountKobo) {
      return res.status(200).json({ checkout_id: o.checkout_id, checkout_url: o.checkout_url, amount_kobo: amountKobo, expires_at: o.expires_at, reused: true });
    }

    const reference = `ord_${crypto.randomBytes(9).toString('hex')}`;
    const page = order_type === 'bill' ? 'bills.html' : 'topup.html';
    let s;
    try {
      s = await B.createCheckout({
        amountKobo, reference, successUrl: `${site()}/${page}?bachs=done`, cancelUrl: `${site()}/${page}?bachs=cancel`, expiresInMinutes: 30,
        metadata: { purpose: 'order_payment', order_type, order_id: String(order_id), amount_kobo: String(amountKobo) },
      });
    } catch (err) {
      console.error('order-checkout create failed:', err.message);
      return res.status(503).json({ code: 'TRANSFER_UNAVAILABLE', error: 'Bank transfer is not available right now. Please pay by card.' });
    }
    const checkoutId = String(s.checkout_id || s.id || ''), url = String(s.checkout_url || s.url || '');
    if (!checkoutId || !url) { console.error('order-checkout: Bachs answered without an id/url', JSON.stringify(s).slice(0, 300)); return res.status(503).json({ code: 'TRANSFER_UNAVAILABLE', error: 'Bank transfer is not available right now. Please pay by card.' }); }
    const expiresAt = s.expires_at || new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const { error: insErr } = await sb.from('bachs_order_checkouts').insert({ checkout_id: checkoutId, reference, order_type, order_id: String(order_id), amount_kobo: amountKobo, checkout_url: url, status: 'open', expires_at: expiresAt });
    if (insErr) {
      console.error('order-checkout: could not save checkout row (run sql/bachs-order-checkouts.sql):', insErr.message);
      return res.status(503).json({ code: 'TRANSFER_UNAVAILABLE', error: 'Bank transfer is not available right now. Please pay by card.' });
    }
    return res.status(200).json({ checkout_id: checkoutId, checkout_url: url, amount_kobo: amountKobo, expires_at: expiresAt });
  } catch (err) {
    console.error('order-checkout error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};
