// POST { reference, order_type: 'escrow' | 'food' | 'wallet_topup', order_id }
// Header: Authorization: Bearer <user's Supabase access token>
// Verifies payment with Paystack (never trust the client on the AMOUNT —
// that's always re-checked against Paystack's own record), then flips the
// matching escrow_order/food_order to "paid" — money now sits with the
// platform until release (confirm-received / Swift PIN / vendor delivered).
//
// order_type/order_id come straight from the client instead of being read
// back out of Paystack's `metadata` field. Paystack's inline popup (opened
// via PaystackPop.setup + openIframe) doesn't reliably round-trip metadata
// set during the earlier server-side /transaction/initialize call, so
// reading it back here was causing "Order not found" even on successful
// payments. The client already knows exactly which order it's paying for —
// we re-verify the amount actually charged, that the caller owns the order,
// and that this payment hasn't already been used for something else.
const { paystack, supabaseAdmin, finalizeOrderPaid, setCors, requireUser, isAdminUser, adjustWallet } = require('../_lib');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;

    const { reference, order_type, order_id } = req.body || {};
    if (!reference || !order_type || !order_id) return res.status(400).json({ error: 'Missing reference/order_type/order_id' });
    if (!['escrow', 'food', 'wallet_topup'].includes(order_type)) return res.status(400).json({ error: 'Invalid order_type' });

    const data = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`);
    if (data.data.status !== 'success') {
      return res.status(200).json({ ok: false, status: data.data.status });
    }

    const amountPaid = data.data.amount; // kobo, confirmed by Paystack — this is the number we actually trust

    // One payment can only ever be used ONCE — by one order, or one top-up.
    const usedByOrder = async (exceptId) => {
      for (const t of ['escrow_orders', 'food_orders']) {
        let q = sb.from(t).select('id').eq('paystack_reference', reference);
        if (exceptId) q = q.neq('id', exceptId);
        const { data: rows } = await q.limit(1);
        if (rows && rows.length) return true;
      }
      return false;
    };

    // Wallet top-up has no escrow_order/food_order row — order_id is just
    // the funding user's own id — so it's handled entirely separately from
    // the order-paid flow below.
    if (order_type === 'wallet_topup') {
      const userId = order_id;
      if (userId !== user.id) return res.status(403).json({ error: 'You can only top up your own wallet' });
      // Idempotent on the Paystack reference: verify can get called twice
      // (e.g. a flaky network retry) and must never credit the wallet twice.
      const { data: already } = await sb.from('wallet_transactions').select('id').eq('reference', reference).maybeSingle();
      if (already) return res.status(200).json({ ok: true, already: true });
      if (await usedByOrder(null)) return res.status(400).json({ error: 'This payment has already been used for an order' });

      // Write the ledger row FIRST. If two requests race, only the earliest
      // row wins and the other one backs out, so the wallet is credited once.
      const { data: mine, error: insErr } = await sb.from('wallet_transactions').insert({
        user_id: userId, type: 'wallet_topup', amount_kobo: amountPaid,
        note: 'Wallet funded via card/bank transfer', reference,
      }).select('id, created_at').single();
      if (insErr) return res.status(500).json({ error: `Could not record top-up: ${insErr.message}` });
      const { data: rows } = await sb.from('wallet_transactions').select('id, created_at').eq('reference', reference);
      const winner = (rows || []).slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)))[0];
      if (winner && winner.id !== mine.id) {
        await sb.from('wallet_transactions').delete().eq('id', mine.id);
        return res.status(200).json({ ok: true, already: true });
      }
      try {
        await adjustWallet(sb, userId, amountPaid);
      } catch (e) {
        await sb.from('wallet_transactions').delete().eq('id', mine.id);
        throw e;
      }
      return res.status(200).json({ ok: true });
    }
    const table = order_type === 'escrow' ? 'escrow_orders' : 'food_orders';
    const paidStatus = order_type === 'escrow' ? 'paid_escrow' : 'paid';

    const { data: order, error } = await sb.from(table).select('*').eq('id', order_id).maybeSingle();
    if (error) return res.status(500).json({ error: `Database error looking up order: ${error.message}` });
    if (!order) return res.status(404).json({ error: `Order not found (id ${order_id}) — this usually means the API function's SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY point to a different Supabase project than the one the app writes to.` });
    if (order.buyer_id !== user.id && !(await isAdminUser(sb, user.id))) {
      return res.status(403).json({ error: 'This order does not belong to you' });
    }
    if (order.status !== 'awaiting_payment') return res.status(200).json({ ok: true, already: true });
    if (amountPaid < order.amount_kobo) return res.status(400).json({ error: 'Amount mismatch' });

    const usedElsewhere = async () => {
      if (await usedByOrder(order_id)) return true;
      const { data: topup } = await sb.from('wallet_transactions').select('id').eq('reference', reference).limit(1);
      return !!(topup && topup.length);
    };
    if (await usedElsewhere()) return res.status(400).json({ error: 'This payment has already been used' });

    // Claim the order so only one request can mark it paid (and notify/decrement stock once).
    const { data: claimed } = await sb.from(table).update({
      status: paidStatus, paystack_reference: reference, updated_at: new Date().toISOString(),
    }).eq('id', order_id).eq('status', 'awaiting_payment').select('id');
    if (!claimed || !claimed.length) return res.status(200).json({ ok: true, already: true });

    // Re-check after claiming, in case two orders raced with the same reference.
    if (await usedElsewhere()) {
      await sb.from(table).update({ status: 'awaiting_payment', paystack_reference: null, updated_at: new Date().toISOString() }).eq('id', order_id);
      return res.status(400).json({ error: 'This payment has already been used' });
    }

    await finalizeOrderPaid(sb, order_type, order);

    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
