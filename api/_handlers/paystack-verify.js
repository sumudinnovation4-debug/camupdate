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
const { paystack, supabaseAdmin, setCors, requireUser } = require('../_lib');
const { applyCharge } = require('../_charge');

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
    if (!['escrow', 'food', 'wallet_topup', 'vtu'].includes(order_type)) return res.status(400).json({ error: 'Invalid order_type' });

    const data = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`);
    if (data.data.status !== 'success') {
      return res.status(200).json({ ok: false, status: data.data.status });
    }

    // amount confirmed by Paystack — this is the number we actually trust
    const out = await applyCharge(sb, { reference, amountPaid: data.data.amount, order_type, order_id, actor: user });
    return res.status(out.status).json(out.body);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
