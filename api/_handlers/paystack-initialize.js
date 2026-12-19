// POST { email, amount_kobo, order_type: 'escrow' | 'food' | 'wallet_topup' | 'vtu' | 'bill', order_id }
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
    const { email, order_type, order_id, guest_token } = req.body || {};
    // Guests (no account) may only pay for their own airtime/data order, proven by the secret token they were given.
    let user = null; let guestOrder = null;
    if ((order_type === 'vtu' || order_type === 'bill') && !(req.headers.authorization || '').trim()) {
      let g = null;
      if (order_type === 'bill') {
        const { data: bg } = await sb.from('bills_transactions').select('id, is_guest, guest_token, guest_phone, total_amount, status, pay_channel').eq('id', order_id || '').maybeSingle();
        g = bg && { ...bg, amount_kobo: Math.round(Number(bg.total_amount) * 100), status: bg.status === 'AWAITING_PAYMENT' ? 'awaiting_payment' : bg.status };
      } else {
        ({ data: g } = await sb.from('vtu_orders').select('id, is_guest, guest_token, guest_phone, amount_kobo, status, pay_channel').eq('id', order_id || '').maybeSingle());
      }
      const gOk = g && g.is_guest && guest_token && String(g.guest_token) === String(guest_token);
      if (!gOk) return res.status(401).json({ error: 'Please sign in again.' });
      guestOrder = g;
    } else {
      user = await requireUser(req, res, sb);
      if (!user) return;
    }
    const amount_kobo = Number(req.body?.amount_kobo);
    if (!order_type || !order_id || !Number.isInteger(amount_kobo) || amount_kobo <= 0) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    if (!['escrow', 'food', 'wallet_topup', 'vtu', 'bill'].includes(order_type)) {
      return res.status(400).json({ error: 'Invalid order_type' });
    }

    if (order_type === 'wallet_topup') {
      if (order_id !== user.id) return res.status(403).json({ error: 'You can only top up your own wallet' });
    } else if ((order_type === 'vtu' || order_type === 'bill') && guestOrder) {
      if (guestOrder.status !== 'awaiting_payment') return res.status(400).json({ error: 'This order is not waiting for payment' });
      if (guestOrder.amount_kobo !== amount_kobo) return res.status(400).json({ error: 'Amount does not match the order' });
    } else if (order_type === 'bill') {
      const { data: bl } = await sb.from('bills_transactions').select('user_id, total_amount, status').eq('id', order_id).maybeSingle();
      if (!bl) return res.status(404).json({ error: 'Order not found' });
      if (bl.user_id !== user.id) return res.status(403).json({ error: 'This order does not belong to you' });
      if (bl.status !== 'AWAITING_PAYMENT') return res.status(400).json({ error: 'This order is not waiting for payment' });
      if (Math.round(Number(bl.total_amount) * 100) !== amount_kobo) return res.status(400).json({ error: 'Amount does not match the order' });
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

    // Guests pick card or bank transfer at checkout (card carries a small fee on small airtime) — lock Paystack to that channel.
    const channels = guestOrder && guestOrder.pay_channel === 'transfer' ? ['bank_transfer'] : guestOrder && guestOrder.pay_channel === 'card' ? ['card'] : undefined;
    const data = await paystack('/transaction/initialize', {
      method: 'POST',
      body: JSON.stringify({
        email: user ? (user.email || email) : `${guestOrder.guest_phone}@guest.camplugie.com`,
        amount: amount_kobo, // Paystack amount is already in kobo
        metadata: { order_type, order_id },
        ...(channels ? { channels } : {}),
      }),
    });

    // Remember what this payment is for. Paystack's popup sometimes drops the metadata above, and a bank transfer can
    // complete after the browser tab is gone — this record lets the payment notification (webhook) credit it anyway.
    try {
      await sb.from('payment_intents').upsert({ reference: data.data.reference, order_type, order_id: String(order_id), user_id: user ? user.id : null, amount_kobo }, { onConflict: 'reference' });
    } catch (e) { console.warn('payment_intents not saved (run security-full.sql):', e.message); }

    return res.status(200).json({
      authorization_url: data.data.authorization_url,
      access_code: data.data.access_code,
      reference: data.data.reference,
      ...(channels ? { channels } : {}),
      email: user ? (user.email || email) : `${guestOrder.guest_phone}@guest.camplugie.com`,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
