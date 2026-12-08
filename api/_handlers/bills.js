// /api/wallet/bill-*  (signed-in users, wallet payment). Peyflex only.
const crypto = require('crypto');
const { supabaseAdmin, setCors, requireUser, notifySeller } = require('../_lib');
const pf = require('../_peyflex');
const FEE = 70; // the only place the bill fee is set (naira)
const CABLE = ['dstv', 'gotv', 'startimes'];
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const need = (ok, msg) => { if (!ok) throw bad(msg); };
const PRIVATE = ['peyflex_response_json', 'user_id'];
const clean = (t) => t && Object.fromEntries(Object.entries(t).filter(([k]) => !PRIVATE.includes(k)));

const cablePlans = async (id) => { need(CABLE.includes(id), 'Unknown cable provider'); return pf.list(await pf.read(`/api/cable/plans/${id}/`)); };
const powerPlans = async () => pf.list(await pf.read('/api/electricity/plans/?identifier=electricity'));

async function verify(cable, b) {
  const acct = String(b.account || '');
  need(/^\d{8,14}$/.test(acct), cable ? 'Enter a valid IUC number' : 'Enter a valid meter number');
  let d;
  if (cable) {
    need(CABLE.includes(b.provider), 'Unknown cable provider');
    d = await pf.read('/api/cable/verify/', { method: 'POST', body: { iuc: acct, identifier: b.provider } });
    need(String(d.status).toUpperCase() === 'SUCCESS', d.message || 'Could not verify this IUC');
  } else {
    need(['prepaid', 'postpaid'].includes(b.type), 'Choose prepaid or postpaid');
    d = await pf.read('/api/electricity/verify/?' + new URLSearchParams({ identifier: 'electricity', meter: acct, plan: String(b.provider), type: b.type }), { auth: false });
    need(String(d.status || '').toUpperCase() !== 'FAILED' && (d.customer_name || (d.data && d.data.customer_name)), d.message || 'Could not verify this meter');
  }
  const name = String(d.customer_name || (d.data && d.data.customer_name) || 'UNKNOWN');
  return { customer_name: name, warning: /^unknown$/i.test(name) ? 'Name not found. Confirm the number before paying.' : null };
}

// Price always comes from Peyflex or validated input, never a browser total.
async function quote(cable, b) {
  if (cable) {
    const plan = (await cablePlans(b.provider)).find((p) => String(p.plan_code) === String(b.plan));
    need(plan && Number(plan.amount) > 0, 'That package is not available');
    return { base: Number(plan.amount), plan: String(plan.plan_code) };
  }
  const plan = (await powerPlans()).find((p) => p.plan_code === b.provider);
  need(plan, 'Unknown electricity company');
  const amount = Number(b.amount), min = Number(plan.min_amount), max = Number(plan.max_amount);
  need(Number.isInteger(amount) && amount > 0 && amount >= min && amount <= max, `Amount must be between ₦${min} and ₦${max}`);
  return { base: amount, plan: plan.plan_code };
}

async function buy(sb, user, cable, b) {
  const phone = String(b.phone || ''), account = String(b.account || '');
  need(/^0\d{10}$/.test(phone), 'Enter an 11-digit phone number');
  const { customer_name } = await verify(cable, b);
  const { base, plan } = await quote(cable, b);
  const wallet = await pf.read('/api/wallet/balance/');
  if (!(Number(wallet.wallet_credit) >= base)) {
    const { data: admins } = await sb.from('profiles').select('id').eq('is_admin', true);
    for (const a of admins || []) await notifySeller(sb, { sellerId: a.id, type: 'order', title: 'Fund Peyflex wallet', body: `A ₦${base} bill was blocked: Peyflex balance is too low.` }).catch(() => {});
    throw bad('This service is temporarily unavailable. You were not charged.', 503);
  }
  // One database transaction: duplicate check + debit + PENDING record.
  const { data, error } = await sb.rpc('bill_begin', {
    p_user: user.id, p_service: cable ? 'cable' : 'electricity', p_provider: String(b.provider), p_account: account,
    p_plan: plan, p_name: customer_name, p_base: base, p_fee: FEE, p_phone: phone,
    p_ref: `CAMP-BILL-${user.id}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
  });
  if (error) throw bad(/INSUFFICIENT/.test(error.message) ? `Insufficient wallet balance. You need ₦${base + FEE}.` : 'Could not start payment. You were not charged.');
  if (data.existing) return { duplicate: true, transaction: clean(data.tx) };
  const tx = data.tx;
  let reply = { http: 0, data: null };
  try {
    reply = await pf.call(cable ? '/api/cable/subscribe/' : '/api/electricity/subscribe/', {
      method: 'POST', ms: 30000,
      body: cable ? { identifier: b.provider, plan, iuc: account, phone }
        : { identifier: 'electricity', meter: account, plan, amount: String(base), type: b.type, phone },
    });
  } catch (e) { reply.data = { error: e.message }; } // timeout / network: stays PENDING
  const out = pf.outcome(reply, cable ? null : b.type);
  const done = await sb.rpc('bill_finish', {
    p_id: tx.id, p_status: out.status, p_token: out.token,
    p_peyref: String((reply.data && (reply.data.reference || reply.data.transaction_id)) || '') || null, p_response: reply.data,
  });
  if (done.error) { console.error('bill_finish failed', tx.id, done.error.message, JSON.stringify(reply.data)); return { transaction: clean(tx) }; }
  return { transaction: clean(done.data) };
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const action = String(req.query.action), b = req.body || {}, cable = action.includes('cable');
  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb); if (!user) return;
    if (action === 'bill-cable-providers') return res.json({ providers: pf.list(await pf.read('/api/cable/providers/')) });
    if (action === 'bill-cable-plans') return res.json({ fee: FEE, plans: await cablePlans(b.provider) });
    if (action === 'bill-electricity-plans') return res.json({ fee: FEE, plans: await powerPlans() });
    if (action.endsWith('-verify')) return res.json({ fee: FEE, ...(await verify(cable, b)) });
    if (action.endsWith('-buy')) return res.json(await buy(sb, user, cable, b));
    const { data, error } = await sb.from('bills_transactions').select('*').eq('user_id', user.id).order('created_at', { ascending: false }).limit(50);
    if (error) throw new Error(error.message);
    return res.json({ transactions: data.map(clean) });
  } catch (e) {
    console.error('bills:', action, e.message);
    return res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Check your bill history before retrying.' });
  }
};
