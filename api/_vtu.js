// Airtime & data orders: fulfil (call AzaBazaar), refund, and settle from the webhook.
// Every step is "claim first, then act" so a double tap, a Paystack retry or a webhook arriving
// at the same time can never deliver twice or refund twice.
const { adjustWallet, notifySeller } = require('./_lib');
const aza = require('./_azabazaar');   // airtime
const vtug = require('./_vtugate');    // data

const naira = (kobo) => '₦' + (kobo / 100).toLocaleString('en-NG');
const label = (o) => (o.kind === 'airtime' ? `${naira(o.amount_kobo)} airtime` : (o.plan_name || 'data'));

async function setStatus(sb, id, from, patch) {
  const { data } = await sb.from('vtu_orders').update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', id).in('status', from).select('*');
  return data && data[0] ? data[0] : null;          // null = someone else already moved it
}

// Money back to the student's wallet, once. Works for wallet AND card payments.
async function refund(sb, order, reason) {
  const claimed = await setStatus(sb, order.id, ['paid', 'processing'], { status: 'failed', provider_note: String(reason || '').slice(0, 300), refunded: true });
  if (!claimed) return;
  try {
    await adjustWallet(sb, order.user_id, order.amount_kobo);
    await sb.from('wallet_transactions').insert({
      user_id: order.user_id, type: 'refund', amount_kobo: order.amount_kobo,
      note: `Refund: ${label(order)} for ${order.phone} could not be delivered`, reference: `vtu_refund_${order.id}`,
    });
  } catch (e) {
    // Could not credit → put it back so it shows up for a retry/admin instead of silently losing money.
    await sb.from('vtu_orders').update({ status: 'processing', refunded: false, provider_note: `REFUND FAILED: ${e.message}`.slice(0, 300) }).eq('id', order.id);
    throw e;
  }
  await notifySeller(sb, { sellerId: order.user_id, type: 'order', title: 'Top-up failed — money refunded',
    body: `We couldn't deliver ${label(order)} to ${order.phone}. ${naira(order.amount_kobo)} is back in your wallet.` }).catch(() => {});
}

async function markSuccess(sb, order, ref, note) {
  const done = await setStatus(sb, order.id, ['paid', 'processing'], { status: 'success', provider_ref: ref || order.provider_ref || null, provider_note: note || null });
  if (done) await notifySeller(sb, { sellerId: order.user_id, type: 'order', title: 'Top-up successful ✅',
    body: `${label(order)} was sent to ${order.phone}.` }).catch(() => {});
  return done;
}

// Called once an order is paid (wallet debit done, or Paystack confirmed).
async function fulfill(sb, orderId) {
  const order = await setStatus(sb, orderId, ['paid'], { status: 'processing' });
  if (!order) return;                                   // already being handled / finished
  const isData = order.kind !== 'airtime';
  const prov = isData ? vtug : aza;                    // data → VTUGATE, airtime → AzaBazaar
  let r;
  try {
    r = isData
      ? await vtug.buyData({ phone: order.phone, planCode: order.plan_code, networkKey: order.network, reference: order.id })
      : await aza.buyAirtime({ phone: order.phone, amountNaira: order.amount_kobo / 100, networkKey: order.network, reference: order.id });
  } catch (e) {
    if (e.config) return refund(sb, order, 'Service not configured'); // our setup problem → nothing was sent
    await sb.from('vtu_orders').update({ provider_note: `No answer from provider: ${e.message}`.slice(0, 300), updated_at: new Date().toISOString() }).eq('id', order.id);
    return;                                             // uncertain: stay "processing"; the webhook decides
  }
  let out = prov.interpret(r);
  // VTUGATE has no webhook wired in here, so if it says "pending" ask it again a few times before waiting.
  for (let i = 0; isData && out.outcome === 'pending' && i < 3; i++) {
    await new Promise((ok) => setTimeout(ok, 2500));
    try { out = vtug.interpret(await vtug.transactionStatus({ reference: order.id })); } catch (_) { break; }
  }
  if (out.ref) await sb.from('vtu_orders').update({ provider_ref: out.ref }).eq('id', order.id);
  if (out.outcome === 'success') return markSuccess(sb, order, out.ref, out.note);
  if (out.outcome === 'failed') return refund(sb, order, out.note);
  await sb.from('vtu_orders').update({ provider_note: out.note || 'Waiting for provider', updated_at: new Date().toISOString() }).eq('id', order.id);
}

// Provider webhook → settle. Matches on OUR reference (the order id we sent) or the provider's.
async function settleFromWebhook(sb, { reference, providerRef, state, note }) {
  let q = sb.from('vtu_orders').select('*');
  q = /^[0-9a-f-]{36}$/i.test(reference || '') ? q.eq('id', reference) : q.eq('provider_ref', providerRef || reference || '');
  const { data: order } = await q.maybeSingle();
  if (!order) return { ignored: true };
  if (['success', 'failed'].includes(order.status)) return { already: true };
  if (state === 'success') { await markSuccess(sb, order, providerRef, note); return { ok: true }; }
  if (state === 'failed')  { await refund(sb, order, note || 'Provider reported failure'); return { ok: true, refunded: true }; }
  return { ignored: true };
}

module.exports = { fulfill, refund, settleFromWebhook, naira };
