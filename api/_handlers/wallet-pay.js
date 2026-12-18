// POST { order_type, order_id }
// Header: Authorization: Bearer <user's Supabase access token>
// Alternative to the card/Paystack flow: pays for an already-created
// food_order/escrow_order straight out of the signed-in buyer's wallet.
// Mirrors exactly what paystack-verify.js does once a card payment succeeds
// (mark paid, notify seller, decrement stock) — the only difference is
// where the money comes from.
const { supabaseAdmin, finalizeOrderPaid, setCors, requireUser, adjustWallet } = require('../_lib');
const PIN = require('../_pin');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;
    const user_id = user.id;

    const { order_type, order_id } = req.body || {};
    if (!order_type || !order_id) return res.status(400).json({ error: 'Missing order_type/order_id' });
    if (!['escrow', 'food'].includes(order_type)) return res.status(400).json({ error: 'Invalid order_type' });

    const table = order_type === 'escrow' ? 'escrow_orders' : 'food_orders';
    const paidStatus = order_type === 'escrow' ? 'paid_escrow' : 'paid';

    const { data: order, error } = await sb.from(table).select('*').eq('id', order_id).maybeSingle();
    if (error) return res.status(500).json({ error: `Database error looking up order: ${error.message}` });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.buyer_id !== user_id) return res.status(403).json({ error: 'This order does not belong to you' });
    if (order.status !== 'awaiting_payment') return res.status(200).json({ ok: true, already: true });

    // Transaction PIN — before anything is claimed or charged.
    if (!(await PIN.gate(sb, user, req.body && req.body.pin, res))) return;

    // Claim the order first so two taps can never pay for it twice.
    const { data: claimed } = await sb.from(table).update({
      status: paidStatus, payment_method: 'wallet', updated_at: new Date().toISOString(),
    }).eq('id', order_id).eq('status', 'awaiting_payment').select('id');
    if (!claimed || !claimed.length) return res.status(200).json({ ok: true, already: true });

    try {
      await adjustWallet(sb, user_id, -order.amount_kobo);
    } catch (e) {
      await sb.from(table).update({ status: 'awaiting_payment', payment_method: null, updated_at: new Date().toISOString() }).eq('id', order_id);
      if (e.code === 'INSUFFICIENT') {
        return res.status(400).json({ error: `Insufficient wallet balance — you have ₦${((e.balance_kobo || 0) / 100).toLocaleString('en-NG')}, this costs ₦${(order.amount_kobo / 100).toLocaleString('en-NG')}.` });
      }
      throw e;
    }
    await sb.from('wallet_transactions').insert({
      user_id, type: 'wallet_purchase', amount_kobo: -order.amount_kobo,
      note: order_type === 'food' ? 'Food order paid from wallet' : 'Purchase paid from wallet',
    });

    await finalizeOrderPaid(sb, order_type, order);
    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
