// Cable TV + electricity bills (Peyflex) for signed-in users AND guests.
// Same safety pattern as airtime/data (_vtu.js): every step is "claim first, then act", so a double tap,
// a Paystack retry or the webhook arriving together with the browser can never deliver twice or refund twice.
//
//   AWAITING_PAYMENT --(paid)--> PAID --(sent to Peyflex)--> PENDING --> SUCCESS
//                                                                   \--> FAILED --> REFUNDED
//   PENDING that stays PENDING = Peyflex gave no clear answer. We NEVER auto-refund that; admins are notified.
const crypto = require('crypto');
const { adjustWallet, notifySeller, paystack } = require('./_lib');
const pf = require('./_peyflex');

// The one place the bill service fee is set (naira). Override with env BILLS_FEE_NAIRA (0 = no fee).
const envFee = String(process.env.BILLS_FEE_NAIRA == null ? '' : process.env.BILLS_FEE_NAIRA).trim();
const FEE = envFee !== '' && Number.isFinite(Number(envFee)) && Number(envFee) >= 0 ? Math.round(Number(envFee)) : 70;
const CABLE = ['dstv', 'gotv', 'startimes'];
const NAMES = { dstv: 'DStv', gotv: 'GOtv', startimes: 'StarTimes' };

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const need = (ok, msg, status) => { if (!ok) throw bad(msg, status); };
const naira = (n) => '₦' + Number(n).toLocaleString('en-NG');
const kobo = (tx) => Math.round(Number(tx.total_amount) * 100);
const newTxnRef = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; return 'CP-' + [...crypto.randomBytes(10)].map((x) => A[x % A.length]).join(''); };
const tokenOk = (given, real) => { const a = Buffer.from(String(given || '')), b = Buffer.from(String(real || '')); return !!real && a.length === b.length && crypto.timingSafeEqual(a, b); };

// What the browser may see. Never: guest_token, provider responses, paystack reference.
const publicTx = (t) => t && ({
  id: t.id, txn_ref: t.txn_ref, service_type: t.service_type, provider: t.provider, provider_name: NAMES[t.provider] || t.provider,
  iuc_or_meter: t.iuc_or_meter, plan_code: t.plan_code, plan_label: t.plan_label, meter_type: t.meter_type, customer_name: t.customer_name,
  base_amount: Number(t.base_amount), fee: Number(t.fee), total_amount: Number(t.total_amount), phone: t.phone, status: t.status,
  token: t.status === 'SUCCESS' ? t.token : null, payment_method: t.payment_method, refunded: !!t.refunded, is_guest: !!t.is_guest, created_at: t.created_at,
});

// ---------------------------------------------------------------- catalogue / verify / price
const cablePlans = async (id) => { need(CABLE.includes(id), 'Unknown cable provider'); return pf.list(await pf.read(`/api/cable/plans/${id}/`)); };
const powerPlans = async () => pf.list(await pf.read('/api/electricity/plans/?identifier=electricity'));

async function verify(service, b) {
  const acct = String(b.account || '').trim();
  need(/^\d{8,14}$/.test(acct), service === 'cable' ? 'Enter a valid IUC / smartcard number' : 'Enter a valid meter number');
  let d;
  if (service === 'cable') {
    need(CABLE.includes(b.provider), 'Unknown cable provider');
    d = await pf.read('/api/cable/verify/', { method: 'POST', body: { iuc: acct, identifier: b.provider } });
    need(String(d.status).toUpperCase() === 'SUCCESS', d.message || 'Could not verify this IUC number');
  } else {
    need(['prepaid', 'postpaid'].includes(b.type), 'Choose prepaid or postpaid');
    d = await pf.read('/api/electricity/verify/?' + new URLSearchParams({ identifier: 'electricity', meter: acct, plan: String(b.provider), type: b.type }), { auth: false });
    need(String(d.status || '').toUpperCase() !== 'FAILED' && (d.customer_name || (d.data && d.data.customer_name)), d.message || 'Could not verify this meter number');
  }
  const name = String(d.customer_name || (d.data && d.data.customer_name) || 'UNKNOWN').trim();
  return { customer_name: name, warning: /^unknown$/i.test(name) ? 'Name not found. Confirm the number before paying.' : null };
}

// The price ALWAYS comes from Peyflex (cable) or validated input (electricity) — never a total sent by the browser.
async function quote(service, b) {
  if (service === 'cable') {
    const plan = (await cablePlans(b.provider)).find((p) => String(p.plan_code) === String(b.plan));
    need(plan && Number(plan.amount) > 0, 'That package is not available right now. Please pick another.');
    return { base: Number(plan.amount), plan: String(plan.plan_code), label: String(plan.description || plan.display || plan.plan_code).slice(0, 120) };
  }
  const plan = (await powerPlans()).find((p) => p.plan_code === b.provider);
  need(plan, 'Unknown electricity company');
  const amount = Number(b.amount), min = Number(plan.min_amount), max = Number(plan.max_amount);
  need(Number.isInteger(amount) && amount > 0 && amount >= min && amount <= max, `Amount must be between ${naira(min)} and ${naira(max)} for this company`);
  return { base: amount, plan: plan.plan_code, label: String(plan.plan_name || plan.plan_code).slice(0, 120) };
}

// ---------------------------------------------------------------- state helpers
async function setStatus(sb, id, from, patch) {
  const { data } = await sb.from('bills_transactions').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id).in('status', from).select('*');
  return data && data[0] ? data[0] : null;       // null = someone else already moved it
}
async function tellAdmins(sb, title, body) {
  try {
    const { data: admins } = await sb.from('profiles').select('id').eq('is_admin', true);
    for (const a of admins || []) await notifySeller(sb, { sellerId: a.id, type: 'order', title, body }).catch(() => {});
  } catch (_) { /* best effort */ }
}

// Creates the order row (nothing is charged yet). `who` = { user } or { guestPhone }.
async function createOrder(sb, who, service, b) {
  const phone = String(b.phone || '').replace(/\D/g, '');
  need(/^0\d{10}$/.test(phone) && ['070', '080', '081', '090', '091'].includes(phone.slice(0, 3)), 'Enter your 11-digit Nigerian phone number');
  const account = String(b.account || '').trim();
  const { customer_name } = await verify(service, b);        // verified again here: the customer name on the receipt is ours, not the browser's
  const { base, plan, label } = await quote(service, b);
  const bal = await pf.balance();
  if (bal !== null && bal < base) {
    await tellAdmins(sb, 'Fund Peyflex wallet', `A ${naira(base)} bill was blocked: the Peyflex balance is too low.`);
    throw bad('This service is temporarily unavailable. You were not charged.', 503);
  }
  const ownerFilter = who.user ? { col: 'user_id', val: who.user.id } : { col: 'guest_phone', val: who.guestPhone };
  // Same bill paid twice by accident (double tap / page refresh): refuse for 2 minutes.
  const since = new Date(Date.now() - 120 * 1000).toISOString();
  const { data: dupe } = await sb.from('bills_transactions').select('id').eq(ownerFilter.col, ownerFilter.val).eq('iuc_or_meter', account).eq('plan_code', plan).eq('base_amount', base)
    .in('status', ['PAID', 'PENDING', 'SUCCESS']).gte('created_at', since).limit(1);
  need(!(dupe && dupe.length), 'You just paid for this. Check your recent bills below before paying again.');
  let guestToken = null;
  const row = {
    reference: `CAMP-BILL-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`, txn_ref: newTxnRef(),
    service_type: service, provider: String(b.provider), iuc_or_meter: account, plan_code: plan, plan_label: label,
    meter_type: service === 'electricity' ? b.type : null, customer_name,
    base_amount: base, fee: FEE, total_amount: base + FEE, phone, status: 'AWAITING_PAYMENT',
  };
  if (who.user) row.user_id = who.user.id;
  else {
    const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
    const { count } = await sb.from('bills_transactions').select('id', { count: 'exact', head: true }).eq('is_guest', true).eq('guest_phone', who.guestPhone).eq('status', 'AWAITING_PAYMENT').gte('created_at', hourAgo);
    need((count || 0) < 15, 'Too many unpaid orders from this number. Please wait a bit and try again.');
    guestToken = crypto.randomBytes(18).toString('hex');
    Object.assign(row, { user_id: null, is_guest: true, guest_phone: who.guestPhone, guest_token: guestToken, pay_channel: b.pay_channel === 'transfer' ? 'transfer' : 'card' });
  }
  const { data, error } = await sb.from('bills_transactions').insert(row).select('*').single();
  if (error) { console.error('bill order insert failed:', error.message); throw bad('Could not start the order. Please try again.', 500); }
  return { tx: data, guestToken };
}

// ---------------------------------------------------------------- refund (once)
async function refund(sb, tx, reason) {
  const claimed = await setStatus(sb, tx.id, ['PENDING', 'PAID'], { status: 'FAILED', provider_note: String(reason || '').slice(0, 300) });
  if (!claimed) return;
  const amountKobo = kobo(tx);
  try {
    if (!tx.user_id) {
      if (!tx.paystack_reference) throw new Error('No payment reference to refund');
      await paystack('/refund', { method: 'POST', body: JSON.stringify({ transaction: tx.paystack_reference }) });       // guest: back to their card / bank
    } else {
      await adjustWallet(sb, tx.user_id, amountKobo);                                                                    // account: back to the wallet (wallet or card payment)
      await sb.from('wallet_transactions').insert({ user_id: tx.user_id, type: 'refund', amount_kobo: amountKobo, note: `Refund: ${tx.service_type === 'cable' ? 'Cable TV' : 'Electricity'} for ${tx.iuc_or_meter}`, reference: `bill_refund_${tx.id}` });
    }
  } catch (e) {
    await sb.from('bills_transactions').update({ provider_note: `REFUND FAILED: ${e.message}`.slice(0, 300), refunded: false, updated_at: new Date().toISOString() }).eq('id', tx.id);
    await tellAdmins(sb, 'Bill refund needs attention', `Refund of ${naira(tx.total_amount)} (${tx.txn_ref}) failed: ${e.message}`);
    throw e;
  }
  await sb.from('bills_transactions').update({ status: 'REFUNDED', refunded: true, updated_at: new Date().toISOString() }).eq('id', tx.id);
  if (tx.user_id) await notifySeller(sb, { sellerId: tx.user_id, type: 'order', title: 'Bill payment failed — money refunded', body: `We couldn't complete your ${tx.service_type === 'cable' ? 'cable TV' : 'electricity'} payment for ${tx.iuc_or_meter}. ${naira(tx.total_amount)} is back in your wallet.` }).catch(() => {});
}

// ---------------------------------------------------------------- deliver (called once the order is PAID)
async function deliver(sb, id) {
  const tx = await setStatus(sb, id, ['PAID'], { status: 'PENDING' });
  if (!tx) return;                                       // already being handled / finished
  const cable = tx.service_type === 'cable';
  let reply = { http: 0, data: null };
  try {
    reply = await pf.call(cable ? '/api/cable/subscribe/' : '/api/electricity/subscribe/', {
      method: 'POST', ms: 40000,
      body: cable ? { identifier: tx.provider, plan: tx.plan_code, iuc: tx.iuc_or_meter, phone: tx.phone }
        : { identifier: 'electricity', meter: tx.iuc_or_meter, plan: tx.plan_code, amount: String(Math.round(Number(tx.base_amount))), type: tx.meter_type, phone: tx.phone },
    });
  } catch (e) {
    if (e.status === 503) return refund(sb, tx, 'Bills not configured');            // PEYFLEX_TOKEN missing: nothing was sent
    reply.data = { error: e.message };                                                // timeout / network: unknown → stays PENDING
  }
  const out = pf.outcome(reply, cable ? null : tx.meter_type);
  const patch = { peyflex_reference: String((reply.data && (reply.data.reference || reply.data.transaction_id)) || '') || null, peyflex_response_json: reply.data, provider_note: out.message || null };
  if (out.status === 'SUCCESS') {
    const done = await setStatus(sb, id, ['PENDING'], { ...patch, status: 'SUCCESS', token: out.token });
    if (done && done.user_id) await notifySeller(sb, { sellerId: done.user_id, type: 'order', title: 'Bill payment successful ✅', body: `${cable ? 'Cable TV' : 'Electricity'} for ${done.iuc_or_meter} was paid.${out.token ? ' Token: ' + out.token : ''}` }).catch(() => {});
    return done;
  }
  if (out.status === 'FAILED') {
    await sb.from('bills_transactions').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id);
    if (/insufficient/i.test(out.message || '')) await tellAdmins(sb, 'Fund Peyflex wallet', `A ${naira(tx.base_amount)} bill failed because the Peyflex balance is too low. The customer was refunded.`);
    return refund(sb, tx, out.message || 'Provider reported failure');
  }
  await sb.from('bills_transactions').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id);
  await tellAdmins(sb, 'Bill needs a manual check', `${tx.txn_ref}: ${cable ? 'cable' : 'electricity'} ${tx.iuc_or_meter} (${naira(tx.base_amount)}) got no clear answer from Peyflex. Check the Peyflex dashboard before refunding.`);
}

// ---------------------------------------------------------------- pay
async function payWithWallet(sb, user, tx) {
  if (!tx.user_id || tx.user_id !== user.id) throw bad('Please sign in to pay from your wallet', 401);
  if (tx.status !== 'AWAITING_PAYMENT') return { already: true };
  const claimed = await setStatus(sb, tx.id, ['AWAITING_PAYMENT'], { status: 'PAID', payment_method: 'wallet' });
  if (!claimed) return { already: true };
  const amountKobo = kobo(tx);
  try { await adjustWallet(sb, user.id, -amountKobo); }
  catch (e) {
    await sb.from('bills_transactions').update({ status: 'AWAITING_PAYMENT', payment_method: null, updated_at: new Date().toISOString() }).eq('id', tx.id);
    if (e.code === 'INSUFFICIENT') throw bad(`Insufficient wallet balance. You have ${naira((e.balance_kobo || 0) / 100)}, this costs ${naira(tx.total_amount)}.`);
    throw e;
  }
  await sb.from('wallet_transactions').insert({ user_id: user.id, type: 'vtu_purchase', amount_kobo: -amountKobo, note: `${tx.service_type === 'cable' ? 'Cable TV' : 'Electricity'} for ${tx.iuc_or_meter}`, reference: `bill_${tx.id}` });
  await deliver(sb, tx.id);
  return { ok: true };
}

// Called by _charge.js once Paystack has confirmed the money (browser verify OR webhook).
async function markPaidByPaystack(sb, tx, reference, method) {
  const claimed = await setStatus(sb, tx.id, ['AWAITING_PAYMENT'], { status: 'PAID', payment_method: method || 'paystack', paystack_reference: reference });
  if (!claimed) return false;
  await deliver(sb, tx.id);
  return true;
}

module.exports = { FEE, CABLE, NAMES, bad, need, naira, kobo, tokenOk, publicTx, cablePlans, powerPlans, verify, quote, createOrder, deliver, refund, payWithWallet, markPaidByPaystack };
