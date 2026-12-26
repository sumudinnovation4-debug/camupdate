// Shared by /api/paystack/verify (the browser calls it right after the Paystack popup closes)
// and /api/paystack-webhook (Paystack calls it itself on `charge.success`).
//
// WHY THIS EXISTS: before, a payment was only recorded if the buyer's browser survived long
// enough to call /verify. Close the tab, lose signal or let the phone sleep right after paying
// and Paystack HAD the money while the wallet / order never got it. Now either path can settle
// the payment, and both are idempotent, so it can never be applied twice.
const { adjustWallet, finalizeOrderPaid, isAdminUser } = require('./_lib');
const { fulfill } = require('./_vtu');
const { markPaidByPaystack, kobo: billKobo } = require('./_bills');

/**
 * @param sb           Supabase admin client
 * @param reference    Paystack transaction reference
 * @param amountPaid   kobo, taken from Paystack's own record (never from the client)
 * @param order_type   'escrow' | 'food' | 'wallet_topup' | 'vtu' | 'bill'
 * @param order_id     order id (or the funding user's id for 'wallet_topup')
 * @param actor        the signed-in user when called from the browser (ownership is enforced),
 *                     or null when called from the signature-verified webhook
 * @returns { status, body } — an HTTP status and JSON body for the caller to send
 */
async function applyCharge(sb, { reference, amountPaid, order_type, order_id, actor, method }) {
  const usedByOrder = async (exceptId) => {
    for (const t of ['escrow_orders', 'food_orders', 'vtu_orders', 'bills_transactions']) {
      let q = sb.from(t).select('id').eq('paystack_reference', reference);
      if (exceptId) q = q.neq('id', exceptId);
      const { data: rows } = await q.limit(1);
      if (rows && rows.length) return true;
    }
    return false;
  };

  // ---- Wallet top-up -------------------------------------------------------------------
  if (order_type === 'wallet_topup') {
    const userId = order_id;
    if (actor && userId !== actor.id) return { status: 403, body: { error: 'You can only top up your own wallet' } };
    const { data: already } = await sb.from('wallet_transactions').select('id').eq('reference', reference).maybeSingle();
    if (already) return { status: 200, body: { ok: true, already: true } };
    if (await usedByOrder(null)) return { status: 400, body: { error: 'This payment has already been used for an order' } };

    // Ledger row FIRST. If two requests race (browser + webhook), the earliest row wins and the
    // other backs out, so the wallet is credited exactly once.
    const { data: mine, error: insErr } = await sb.from('wallet_transactions').insert({
      user_id: userId, type: 'wallet_topup', amount_kobo: amountPaid,
      note: 'Wallet funded via card/bank transfer', reference,
    }).select('id, created_at').single();
    if (insErr) console.error('wallet top-up ledger insert failed:', insErr.message); return { status: 500, body: { error: 'Could not record the top-up. Please contact support.' } };
    const { data: rows } = await sb.from('wallet_transactions').select('id, created_at').eq('reference', reference);
    const winner = (rows || []).slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)))[0];
    if (winner && winner.id !== mine.id) {
      await sb.from('wallet_transactions').delete().eq('id', mine.id);
      return { status: 200, body: { ok: true, already: true } };
    }
    try {
      await adjustWallet(sb, userId, amountPaid);
    } catch (e) {
      await sb.from('wallet_transactions').delete().eq('id', mine.id);
      throw e;
    }
    return { status: 200, body: { ok: true } };
  }

  // ---- Airtime / data (AzaBazaar) ------------------------------------------------------
  if (order_type === 'vtu') {
    const { data: v, error: vErr } = await sb.from('vtu_orders').select('*').eq('id', order_id).maybeSingle();
    if (vErr) { console.error('vtu order lookup failed:', vErr.message); return { status: 500, body: { error: 'Something went wrong. Please try again.' } }; }
    if (!v) return { status: 404, body: { error: 'Order not found' } };
    if (actor && v.user_id !== actor.id) return { status: 403, body: { error: 'This order does not belong to you' } };
    if (v.status !== 'awaiting_payment') return { status: 200, body: { ok: true, already: true, status: v.status } };
    if (amountPaid < v.amount_kobo) return { status: 400, body: { error: 'Amount mismatch' } };
    const { data: dupe } = await sb.from('wallet_transactions').select('id').eq('reference', reference).limit(1);
    if ((dupe && dupe.length) || (await usedByOrder(order_id))) return { status: 400, body: { error: 'This payment has already been used' } };
    const { data: claimedV } = await sb.from('vtu_orders').update({
      status: 'paid', payment_method: method || 'paystack', paystack_reference: reference, updated_at: new Date().toISOString(),
    }).eq('id', order_id).eq('status', 'awaiting_payment').select('id');
    if (!claimedV || !claimedV.length) return { status: 200, body: { ok: true, already: true } };
    await fulfill(sb, order_id);
    const { data: fresh } = await sb.from('vtu_orders').select('status').eq('id', order_id).maybeSingle();
    return { status: 200, body: { ok: true, status: fresh && fresh.status } };
  }

  // ---- Cable TV / electricity bill (Peyflex) — accounts AND guests ------------------------
  if (order_type === 'bill') {
    const { data: b, error: bErr } = await sb.from('bills_transactions').select('*').eq('id', order_id).maybeSingle();
    if (bErr) { console.error('bill lookup failed:', bErr.message); return { status: 500, body: { error: 'Something went wrong. Please try again.' } }; }
    if (!b) return { status: 404, body: { error: 'Order not found' } };
    if (actor && b.user_id !== actor.id) return { status: 403, body: { error: 'This order does not belong to you' } };
    if (b.status !== 'AWAITING_PAYMENT') return { status: 200, body: { ok: true, already: true, status: b.status } };
    if (amountPaid < billKobo(b)) return { status: 400, body: { error: 'Amount mismatch' } };
    const { data: dupeB } = await sb.from('wallet_transactions').select('id').eq('reference', reference).limit(1);
    if ((dupeB && dupeB.length) || (await usedByOrder(order_id))) return { status: 400, body: { error: 'This payment has already been used' } };
    const won = await markPaidByPaystack(sb, b, reference, method);      // claim-first: only one caller (browser or webhook) delivers
    if (!won) return { status: 200, body: { ok: true, already: true } };
    const { data: freshB } = await sb.from('bills_transactions').select('status').eq('id', order_id).maybeSingle();
    return { status: 200, body: { ok: true, status: freshB && freshB.status } };
  }

  // ---- Escrow / food order -------------------------------------------------------------
  const table = order_type === 'escrow' ? 'escrow_orders' : 'food_orders';
  const paidStatus = order_type === 'escrow' ? 'paid_escrow' : 'paid';

  const { data: order, error } = await sb.from(table).select('*').eq('id', order_id).maybeSingle();
  if (error) { console.error('order lookup failed:', error.message); return { status: 500, body: { error: 'Something went wrong. Please try again.' } }; }
  if (!order) { console.error(`order ${order_id} not found — check SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY point at the project the app writes to`); return { status: 404, body: { error: 'Order not found' } }; }
  if (actor && order.buyer_id !== actor.id && !(await isAdminUser(sb, actor.id))) {
    return { status: 403, body: { error: 'This order does not belong to you' } };
  }
  if (order.status !== 'awaiting_payment') return { status: 200, body: { ok: true, already: true } };
  if (amountPaid < order.amount_kobo) return { status: 400, body: { error: 'Amount mismatch' } };

  const usedElsewhere = async () => {
    if (await usedByOrder(order_id)) return true;
    const { data: topup } = await sb.from('wallet_transactions').select('id').eq('reference', reference).limit(1);
    return !!(topup && topup.length);
  };
  if (await usedElsewhere()) return { status: 400, body: { error: 'This payment has already been used' } };

  // Claim the order so only one request can mark it paid (and notify / decrement stock once).
  const { data: claimed } = await sb.from(table).update({
    status: paidStatus, paystack_reference: reference, updated_at: new Date().toISOString(),
  }).eq('id', order_id).eq('status', 'awaiting_payment').select('id');
  if (!claimed || !claimed.length) return { status: 200, body: { ok: true, already: true } };

  if (await usedElsewhere()) {
    await sb.from(table).update({ status: 'awaiting_payment', paystack_reference: null, updated_at: new Date().toISOString() }).eq('id', order_id);
    return { status: 400, body: { error: 'This payment has already been used' } };
  }

  await finalizeOrderPaid(sb, order_type, order);
  return { status: 200, body: { ok: true } };
}

module.exports = { applyCharge };
