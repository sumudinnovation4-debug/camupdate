// POST { order_type: 'escrow' | 'food', order_id, pin? }
// Header: Authorization: Bearer <user's Supabase access token>
// "Releases" a paid order: credits the seller's in-app WALLET with the full
// amount. The seller then withdraws from the wallet to their bank whenever
// they want (see wallet-withdraw.js) — that's the one place commission is
// taken, exactly like P2P transfers already work (see wallet-p2p-send.js).
//
// Who may release (checked here, not in the browser):
//   1. The BUYER of the order ("Confirm received"), for items, Swift and food.
//   2. (removed) A food vendor can NOT release their own order — only the buyer's "Confirm received" pays them.
//   3. A Swift RUNNER, only by sending the buyer's correct delivery PIN (checked on the server, 5 tries).
//   4. An admin.
const { computeCommission, supabaseAdmin, payAmbassadorCommission, setCors, requireUser, isAdminUser, adjustWallet } = require('../_lib');
const { checkPin } = require('./swift-pin');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;

    const { order_type, order_id, pin } = req.body || {};
    if (!order_type || !order_id) return res.status(400).json({ error: 'Missing fields' });
    if (!['escrow', 'food'].includes(order_type)) return res.status(400).json({ error: 'Invalid order_type' });
    const table = order_type === 'escrow' ? 'escrow_orders' : 'food_orders';
    const paidStatus = order_type === 'escrow' ? 'paid_escrow' : 'paid';
    // A food order is "paid" until the vendor marks it delivered, then "delivered" until the buyer confirms — both can be released.
    const releasable = order_type === 'food' ? ['paid', 'delivered'] : ['paid_escrow'];

    const { data: order, error } = await sb.from(table).select('*').eq('id', order_id).maybeSingle();
    if (error) return res.status(500).json({ error: `Database error looking up order: ${error.message}` });
    if (!order) return res.status(404).json({ error: 'Order not found' });

    // --- who is allowed to release this order? ---
    let allowed = order.buyer_id === user.id;
    if (!allowed && order_type === 'escrow' && order.kind === 'swift' && order.seller_id === user.id && order.swift_order_id && pin) {
      const { data: swift } = await sb.from('swift_orders').select('runner_id').eq('id', order.swift_order_id).maybeSingle();
      if (swift && swift.runner_id === user.id) {
        const r = await checkPin(sb, order.swift_order_id, 'delivery', pin);
        if (!r.ok) return res.status(r.status).json({ error: r.error });
        allowed = true;
      }
    }
    if (!allowed) allowed = await isAdminUser(sb, user.id);
    if (!allowed) return res.status(403).json({ error: 'You are not allowed to release this order' });

    if (order.status === 'released') return res.status(200).json({ ok: true, already: true });
    if (!releasable.includes(order.status)) {
      return res.status(400).json({ error: `Order is "${order.status}", not ready for release` });
    }

    // Claim the release first: only ONE request can flip paid -> released, so
    // the seller can never be credited twice for the same order.
    const { data: claimed } = await sb.from(table).update({
      status: 'released', updated_at: new Date().toISOString(),
    }).eq('id', order_id).in('status', releasable).select('id');
    if (!claimed || !claimed.length) return res.status(200).json({ ok: true, already: true });
    const priorStatus = order.status;

    // Credit the FULL amount — commission is deferred to withdrawal time.
    try {
      await adjustWallet(sb, order.seller_id, order.amount_kobo);
    } catch (e) {
      await sb.from(table).update({ status: priorStatus, updated_at: new Date().toISOString() }).eq('id', order_id);
      throw e;
    }

    await sb.from('wallet_transactions').insert({
      user_id: order.seller_id, type: 'escrow_release', amount_kobo: order.amount_kobo,
      related_order_id: order_type === 'escrow' ? order_id : null,
      related_food_order_id: order_type === 'food' ? order_id : null,
      note: 'Order payout — full amount credited to wallet (commission taken when you withdraw to your bank)',
    });

    // Informational only — the real commission is deducted in wallet-withdraw.js.
    const { commission } = computeCommission(order.amount_kobo);
    await sb.from('receipts').insert({
      escrow_order_id: order_type === 'escrow' ? order_id : null,
      food_order_id: order_type === 'food' ? order_id : null,
      buyer_id: order.buyer_id, seller_id: order.seller_id,
      amount_kobo: order.amount_kobo, commission_kobo: commission,
    });

    try {
      await payAmbassadorCommission(sb, { buyerId: order.buyer_id, amountKobo: order.amount_kobo, orderType: order_type, orderId: order_id });
    } catch (err) {
      console.error('payAmbassadorCommission failed:', err.message);
    }

    return res.status(200).json({ ok: true, credited_kobo: order.amount_kobo });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
