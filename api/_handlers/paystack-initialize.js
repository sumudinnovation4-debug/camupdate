// POST { email, amount_kobo, order_type: 'escrow' | 'food' | 'wallet_topup', order_id }
// Header: Authorization: Bearer <user's Supabase access token>
// For 'wallet_topup', order_id is the funding user's own id (there's no
// escrow_order/food_order row involved — see paystack-verify.js).
// Returns { authorization_url, access_code, reference }
// For orders, the amount charged is checked against the order itself, so a
// payment can never be started for a different price than the order says.
const { paystack, supabaseAdmin, setCors, requireUser } = require('../_lib');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;

    const { email, order_type, order_id } = req.body || {};
    const amount_kobo = Number(req.body?.amount_kobo);
    if (!order_type || !order_id || !Number.isInteger(amount_kobo) || amount_kobo <= 0) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    if (!['escrow', 'food', 'wallet_topup', 'vtu'].includes(order_type)) {
      return res.status(400).json({ error: 'Invalid order_type' });
    }

    if (order_type === 'wallet_topup') {
      if (order_id !== user.id) return res.status(403).json({ error: 'You can only top up your own wallet' });
    } else if (order_type === 'vtu') {
      const { data: v } = await sb.from('vtu_orders').select('user_id, amount_kobo, status').eq('id', order_id).maybeSingle();
      if (!v) return res.status(404).json({ error: 'Order not found' });
      if (v.user_id !== user.id) return res.status(403).json({ error: 'This order does not belong to you' });
      if (v.status !== 'awaiting_payment') return res.status(400).json({ error: 'This order is not waiting for payment' });
      if (v.amount_kobo !== amount_kobo) return res.status(400).json({ error: 'Amount does not match the order' });
    } else {
      const table = order_type === 'escrow' ? 'escrow_orders' : 'food_orders';
      const { data: order } = await sb.from(table).select('buyer_id, amount_kobo, status').eq('id', order_id).maybeSingle();
      if (!order) return res.status(404).json({ error: 'Order not found' });
      if (order.buyer_id !== user.id) return res.status(403).json({ error: 'This order does not belong to you' });
      if (order.status !== 'awaiting_payment') return res.status(400).json({ error: 'This order is not waiting for payment' });
      if (order.amount_kobo !== amount_kobo) return res.status(400).json({ error: 'Amount does not match the order' });
    }

    const data = await paystack('/transaction/initialize', {
      method: 'POST',
      body: JSON.stringify({
        email: user.email || email,
        amount: amount_kobo, // Paystack amount is already in kobo
        metadata: { order_type, order_id },
      }),
    });

    return res.status(200).json({
      authorization_url: data.data.authorization_url,
      access_code: data.data.access_code,
      reference: data.data.reference,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
