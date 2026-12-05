// /api/wallet/vtu-plans | vtu-create | vtu-pay | vtu-status    (all POST, signed-in student only)
const { supabaseAdmin, setCors, requireUser, adjustWallet } = require('../_lib');
const aza = require('../_azabazaar');      // airtime
const vtug = require('../_vtugate');       // data (all networks)
const { fulfill } = require('../_vtu');

const PHONE = /^0[789][01]\d{8}$/;
const publicOrder = (o) => o && ({
  id: o.id, kind: o.kind, network: o.network, phone: o.phone, plan_name: o.plan_name, amount_kobo: o.amount_kobo,
  status: o.status, payment_method: o.payment_method, refunded: o.refunded, created_at: o.created_at,
});
const categoryOf = (p) => { const t = `${p.validity} ${p.name}`.toLowerCase();
  if (/(1|one)[ -]?day|24 ?h|daily/.test(t)) return 'Daily';
  if (/(7|seven)[ -]?day|week/.test(t)) return 'Weekly';
  if (/(30|31)[ -]?day|month/.test(t)) return 'Monthly';
  return 'Other'; };

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const sub = String(req.query.action || '').replace(/^vtu-/, '');
  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;
    const body = req.body || {};

    // ---- data plans for a network, with OUR selling price (cost is never sent to the app) ----
    if (sub === 'plans') {
      if (!aza.NETWORKS[body.network]) return res.status(400).json({ error: 'Unknown network' });
      const plans = await vtug.getDataPlans(body.network);
      return res.status(200).json({ plans: plans.map((p) => ({
        code: p.code, name: p.name, validity: p.validity, category: categoryOf(p), price_kobo: aza.sellPriceKobo('data', p.cost_kobo),
      })).sort((a, b) => a.price_kobo - b.price_kobo) });
    }

    // ---- create an order (price is always worked out HERE, never taken from the browser) ----
    if (sub === 'create') {
      const { kind, network, phone } = body;
      if (!['airtime', 'data'].includes(kind)) return res.status(400).json({ error: 'Invalid type' });
      if (!aza.NETWORKS[network]) return res.status(400).json({ error: 'Choose a network' });
      if (!PHONE.test(String(phone || ''))) return res.status(400).json({ error: 'Enter a valid 11-digit Nigerian phone number' });
      let row = { user_id: user.id, kind, network, phone };
      if (kind === 'airtime') {
        const n = Number(body.amount_naira);
        if (!Number.isInteger(n) || n < 50 || n > 50000) return res.status(400).json({ error: 'Airtime must be between ₦50 and ₦50,000' });
        row = { ...row, cost_kobo: n * 100, amount_kobo: aza.sellPriceKobo('airtime', n * 100) };
      } else {
        const plan = (await vtug.getDataPlans(network)).find((p) => p.code === String(body.plan_code));
        if (!plan) return res.status(400).json({ error: 'That data plan is no longer available — please pick another' });
        row = { ...row, plan_code: plan.code, plan_name: `${plan.name}${plan.validity ? ' · ' + plan.validity : ''}`, cost_kobo: plan.cost_kobo, amount_kobo: aza.sellPriceKobo('data', plan.cost_kobo) };
      }
      const { data, error } = await sb.from('vtu_orders').insert(row).select('*').single();
      if (error) return res.status(500).json({ error: `Could not start order: ${error.message}` });
      return res.status(200).json({ order: publicOrder(data) });
    }

    // ---- everything below works on an existing order the caller owns ----
    const { data: order } = await sb.from('vtu_orders').select('*').eq('id', String(body.order_id || '')).maybeSingle();
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.user_id !== user.id) return res.status(403).json({ error: 'This order does not belong to you' });

    if (sub === 'status') return res.status(200).json({ order: publicOrder(order) });

    if (sub === 'pay') {                                  // pay from wallet
      if (order.status !== 'awaiting_payment') return res.status(200).json({ ok: true, already: true, order: publicOrder(order) });
      const { data: claimed } = await sb.from('vtu_orders').update({ status: 'paid', payment_method: 'wallet', updated_at: new Date().toISOString() })
        .eq('id', order.id).eq('status', 'awaiting_payment').select('id');
      if (!claimed || !claimed.length) return res.status(200).json({ ok: true, already: true });
      try { await adjustWallet(sb, user.id, -order.amount_kobo); }
      catch (e) {
        await sb.from('vtu_orders').update({ status: 'awaiting_payment', payment_method: null }).eq('id', order.id);
        if (e.code === 'INSUFFICIENT') return res.status(400).json({ error: `Insufficient wallet balance — you have ₦${((e.balance_kobo || 0) / 100).toLocaleString('en-NG')}, this costs ₦${(order.amount_kobo / 100).toLocaleString('en-NG')}.` });
        throw e;
      }
      await sb.from('wallet_transactions').insert({
        user_id: user.id, type: 'vtu_purchase', amount_kobo: -order.amount_kobo,
        note: `${order.kind === 'airtime' ? 'Airtime' : 'Data'} for ${order.phone}`, reference: `vtu_${order.id}`,
      });
      await fulfill(sb, order.id);
      const { data: fresh } = await sb.from('vtu_orders').select('*').eq('id', order.id).single();
      return res.status(200).json({ ok: true, order: publicOrder(fresh) });
    }
    return res.status(404).json({ error: 'Unknown action' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
