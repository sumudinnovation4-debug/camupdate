// Airtime / data / cable TV / electricity orders paid by BANK TRANSFER through a Bachs hosted checkout (one-time account number
// for exactly that order) — the same rail wallet funding uses, but the money settles an ORDER instead of crediting a wallet.
// Guests and account holders both. Delivery of the airtime/data/bill itself is unchanged (api/_vtu.js, api/_bills.js): this file
// only decides "this order is paid" and then calls the same applyCharge the Paystack path uses, so it can never double-deliver.
//
//   tryOrderPayment(sb, ev, eventId)  — called first by the Bachs webhook for every collection.succeeded. Returns a status string
//                                       when the payment belongs to an order checkout, or null when it does not (wallet funding etc.).
//   reconcileOrderCheckout(sb, row)   — asks Bachs about one checkout and settles it if paid (used when the page polls).
const B = require('./_bachs');
const D = require('./_deposit');
const { applyCharge } = require('./_charge');

const GUESS_WINDOW_MIN = 180;

async function settleOrderCheckout(sb, row, { amountKobo, chargeId }) {
  const now = new Date().toISOString();
  // Claim first: only ONE caller (webhook, page poll, redelivery) can flip the row to paid, so an order is settled once.
  const { data: claimed, error: cErr } = await sb.from('bachs_order_checkouts').update({ status: 'paid', paid_at: now, charge_id: chargeId || null, paid_kobo: amountKobo })
    .eq('checkout_id', row.checkout_id).neq('status', 'paid').select('checkout_id');
  if (cErr) throw new Error(`could not claim order checkout: ${cErr.message}`);
  if (!claimed || !claimed.length) return 'already';
  let out;
  try {
    out = await applyCharge(sb, { reference: `bachs_${row.checkout_id}`, amountPaid: Number(amountKobo), order_type: row.order_type, order_id: row.order_id, actor: null, method: 'bachs' });
  } catch (e) {
    await sb.from('bachs_order_checkouts').update({ status: 'open', paid_at: null, paid_kobo: null }).eq('checkout_id', row.checkout_id);   // retry on redelivery / next poll
    throw e;
  }
  if (out.status >= 400) {
    // e.g. the customer paid LESS than the order costs: nothing is delivered, a person decides (refund or top up). Kept visible.
    await sb.from('bachs_order_checkouts').update({ status: 'review', note: String((out.body && out.body.error) || 'could not apply').slice(0, 300) }).eq('checkout_id', row.checkout_id);
    console.error('order checkout needs review:', row.checkout_id, row.order_type, row.order_id, out.body && out.body.error);
    return 'review';
  }
  return 'paid';
}

async function findOrderCheckout(sb, p) {
  const cid = D.checkoutIdOf(p), ref = D.refOf(p), meta = D.metaOf(p);
  let row = null;
  if (cid) ({ data: row } = await sb.from('bachs_order_checkouts').select('*').eq('checkout_id', cid).maybeSingle());
  if (!row && ref) ({ data: row } = await sb.from('bachs_order_checkouts').select('*').eq('reference', ref).maybeSingle());
  if (!row && meta.purpose === 'order_payment' && meta.order_id) {
    const { data } = await sb.from('bachs_order_checkouts').select('*').eq('order_id', String(meta.order_id)).order('created_at', { ascending: false }).limit(1);
    row = data && data[0];
  }
  return row || null;
}

// The payment names nothing we can look up (no checkout id, reference or metadata): match it to the ONE open order checkout of that
// exact amount started in the last 3 hours. Two candidates → ambiguous → null (the page poll asks Bachs per checkout instead).
async function guessOpenOrderCheckout(sb, amountKobo) {
  const since = Date.now() - GUESS_WINDOW_MIN * 60000;
  const { data } = await sb.from('bachs_order_checkouts').select('*').eq('status', 'open').eq('amount_kobo', amountKobo).limit(20);
  const near = (data || []).filter((r) => new Date(r.created_at).getTime() >= since);
  return near.length === 1 ? near[0] : null;
}

async function tryOrderPayment(sb, ev, eventId) {
  const p = D.payloadOf(ev);
  let row = await findOrderCheckout(sb, p);
  const named = !!(D.checkoutIdOf(p) || D.refOf(p) || D.metaOf(p).purpose);
  const amountGuess = () => D.koboFromDecimal(String(p.status || '').toUpperCase() === 'OVERPAID' ? (p.received_amount || p.amount) : p.amount);
  if (!row && !named) {
    const bt = p.payment_method_details && p.payment_method_details.bank_transfer;
    const permanent = bt && bt.virtual_account && bt.virtual_account.type === 'permanent';
    // Matching an unnamed payment to "the one open order of that amount" can give one customer's money to ANOTHER customer's order,
    // so it is OFF unless BACHS_ALLOW_AMOUNT_GUESS=1. Hosted-checkout payments always name their checkout; the page poll settles the rest.
    if (!permanent && process.env.BACHS_ALLOW_AMOUNT_GUESS === '1') row = await guessOpenOrderCheckout(sb, amountGuess());
  }
  if (!row) return null;

  let st = String(p.status || 'SUCCEEDED').toUpperCase();
  if (['SUCCEEDED', 'SUCCESS', 'COMPLETED', 'PAID'].includes(st)) st = 'SUCCEEDED';
  if (!['SUCCEEDED', 'OVERPAID', 'ACCEPTED'].includes(st)) { console.error('order checkout payment with status', st, 'ignored:', row.checkout_id); return 'ignored'; }
  if (String(p.currency || 'NGN').toUpperCase() !== 'NGN') { console.error('order checkout in an unsupported currency ignored:', row.checkout_id, p.currency); return 'ignored'; }
  const amount = D.koboFromDecimal(st === 'OVERPAID' ? (p.received_amount || p.amount) : p.amount);
  if (!amount) throw new Error(`CRITICAL: unusable order payment (checkout ${row.checkout_id}, amount=${p.amount})`);
  if (st === 'ACCEPTED' && amount < Number(row.amount_kobo)) { await sb.from('bachs_order_checkouts').update({ status: 'review', note: 'accepted on other terms, short of the order amount' }).eq('checkout_id', row.checkout_id).neq('status', 'paid'); return 'review'; }
  return settleOrderCheckout(sb, row, { amountKobo: amount, chargeId: p.charge_id ? String(p.charge_id) : null });
}

async function reconcileOrderCheckout(sb, row) {
  if (row.status === 'paid') return 'paid';
  const raw = (await B.getCheckout(row.checkout_id)) || {};
  const c = !raw.status && raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const st = String(c.status || '').toLowerCase();
  const ch = c.charge || c.payment || null;
  const chSt = String((ch && ch.status) || '').toLowerCase();
  const paid = ['completed', 'complete', 'paid', 'succeeded', 'success'].includes(st) || ['succeeded', 'success', 'completed', 'paid', 'overpaid'].includes(chSt);
  if (!paid) {
    if (st === 'expired' || st === 'cancelled' || st === 'canceled') { await sb.from('bachs_order_checkouts').update({ status: 'expired' }).eq('checkout_id', row.checkout_id).eq('status', 'open'); return 'expired'; }
    return row.status === 'review' ? 'review' : 'open';
  }
  if (chSt === 'accepted') return 'open';
  const cur = String((ch && ch.currency) || c.currency || 'NGN').toUpperCase();
  if (cur !== 'NGN') return 'open';
  const amount = D.koboFromDecimal(ch && (ch.received_amount || ch.amount)) || D.koboFromDecimal(c.amount) || Number(row.amount_kobo);
  if (!amount) return 'open';
  const out = await settleOrderCheckout(sb, row, { amountKobo: amount, chargeId: (ch && (ch.charge_id || ch.payment_id || ch.id)) || null });
  return out === 'review' ? 'review' : 'paid';
}

module.exports = { tryOrderPayment, reconcileOrderCheckout, settleOrderCheckout };
