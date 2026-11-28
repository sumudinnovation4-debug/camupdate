// POST { order_type: 'escrow' | 'food', order_id }
// Header: Authorization: Bearer <user's Supabase access token>
// Cancels an order that was paid but not yet released and refunds the buyer:
// card payments are reversed through Paystack, wallet payments go back into
// the buyer's wallet. Only the order's buyer, its seller/vendor, or an admin
// can do this.
const { paystack, supabaseAdmin, setCors, requireUser, isAdminUser, adjustWallet } = require('../_lib');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;

    const { order_type, order_id } = req.body || {};
    if (!order_type || !order_id) return res.status(400).json({ error: 'Missing fields' });
    if (!['escrow', 'food'].includes(order_type)) return res.status(400).json({ error: 'Invalid order_type' });
    const table = order_type === 'escrow' ? 'escrow_orders' : 'food_orders';

    const { data: order, error } = await sb.from(table).select('*').eq('id', order_id).maybeSingle();
    if (error) return res.status(500).json({ error: `Database error looking up order: ${error.message}` });
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const allowed = order.buyer_id === user.id || order.seller_id === user.id || await isAdminUser(sb, user.id);
    if (!allowed) return res.status(403).json({ error: 'You are not allowed to refund this order' });

    if (!['paid_escrow', 'paid'].includes(order.status)) {
      return res.status(400).json({ error: `Cannot refund an order in status "${order.status}"` });
    }

    // Claim the refund first so it can only ever happen once.
    const priorStatus = order.status;
    const { data: claimed } = await sb.from(table).update({ status: 'refunded', updated_at: new Date().toISOString() })
      .eq('id', order_id).eq('status', priorStatus).select('id');
    if (!claimed || !claimed.length) return res.status(200).json({ ok: true, already: true });

    try {
      if (order.payment_method === 'wallet' || !order.paystack_reference) {
        await adjustWallet(sb, order.buyer_id, order.amount_kobo);
        await sb.from('wallet_transactions').insert({
          user_id: order.buyer_id, type: 'refund', amount_kobo: order.amount_kobo, note: 'Order cancelled — refunded to your wallet',
        });
      } else {
        await paystack('/refund', { method: 'POST', body: JSON.stringify({ transaction: order.paystack_reference }) });
      }
    } catch (e) {
      await sb.from(table).update({ status: priorStatus, updated_at: new Date().toISOString() }).eq('id', order_id);
      throw e;
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
