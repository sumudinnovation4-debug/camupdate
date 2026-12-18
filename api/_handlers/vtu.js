// /api/wallet/vtu-plans | vtu-create | vtu-pay | vtu-status | vtu-history      (all POST)
//   plans / create / status → open to GUESTS too (no account needed). pay (wallet) + history need a signed-in user.
const crypto = require('crypto');
const { supabaseAdmin, setCors, requireUser, adjustWallet } = require('../_lib');
const aza = require('../_azabazaar');      // pricing (sellPriceKobo) + network list
const mele = require('../_meledata');      // Mele Data: plan list (ids) — purchases happen in _vtu.js
const { buildCatalog, NETWORK_TITLE, toMB, sourceForMB } = require('../_catalog');
const np = require('../_netprefix');        // phone cleaning + network detection from the number's prefix
const { fulfill } = require('../_vtu');

const PHONE = /^0[789][01]\d{8}$/;   // legacy shape check (kept for the guest receipt number); recipient numbers go through np.checkPhone
const AIRTIME_MIN = 50, AIRTIME_MAX = 50000;
const publicOrder = (o) => o && ({
  id: o.id, txn_ref: o.txn_ref, kind: o.kind, network: o.network, phone: o.phone, plan_name: o.plan_name, amount_kobo: o.amount_kobo, service_fee_kobo: o.service_fee_kobo || 0,
  status: o.status, payment_method: o.payment_method, refunded: o.refunded, is_guest: !!o.is_guest, created_at: o.created_at,
});
const newTxnRef = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const b = crypto.randomBytes(10); return 'CP-' + [...b].map((x) => A[x % A.length]).join(''); };
const tokenOk = (given, real) => { const a = Buffer.from(String(given || '')), b = Buffer.from(String(real || '')); return !!real && a.length === b.length && crypto.timingSafeEqual(a, b); };
const local11 = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? '0' + d.slice(-10) : ''; };

// Signed-in user if a valid token came with the request; otherwise null (a guest). Never sends a 401 itself.
async function optionalUser(req, sb) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  try { const { data } = await sb.auth.getUser(token); return (data && data.user) || null; } catch (_) { return null; }
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const sub = String(req.query.action || '').replace(/^vtu-/, '');
  try {
    const sb = supabaseAdmin();
    const body = req.body || {};

    // ---- data plans: ONLY the plans in our catalogue, one per size, clean names, our selling price (cost never sent) ----
    if (sub === 'plans') {
      if (!aza.NETWORKS[body.network]) return res.status(400).json({ error: 'Unknown network' });
      let live = []; try { live = await mele.getDataPlans(body.network); } catch (e) { console.error('[vtu] live plans unavailable, using price list:', e.message); }
      const { plans, unavailable } = buildCatalog(body.network, live);
      if (!plans.length) return res.status(200).json({ title: NETWORK_TITLE[body.network], plans: [], unavailable, notice: 'No plans are available for this network right now. Please try again shortly.' });
      // Only clean names + fixed sell price go to the browser. Provider ids and SME/CG types never leave the server.
      return res.status(200).json({
        title: NETWORK_TITLE[body.network],
        plans: plans.map((p) => ({ code: p.key, size: p.size, name: p.name, validity: p.validity, category: p.category, price_kobo: p.sell_kobo, small: p.source === 'GIFTING' })),   // 'small' is only a flag for the page's wording — the source name never leaves the server
        unavailable,        // sizes in our price list that Mele doesn't currently offer (hidden from customers)
      });
    }

    // ---- create an order (price is always worked out HERE, never taken from the browser) ----
    if (sub === 'create') {
      const user = await optionalUser(req, sb);
      const { kind } = body;
      if (!['airtime', 'data'].includes(kind)) return res.status(400).json({ error: 'Invalid type' });
      // The network is decided by the NUMBER, never by the button the user tapped. A mismatch is refused before any order/payment exists.
      const chk = np.checkPhone(body.phone, aza.NETWORKS[body.network] ? body.network : null);
      if (!chk.ok) return res.status(400).json({ error: chk.error, code: 'PHONE_NETWORK' });
      const network = chk.network, phone = chk.phone;
      let row = { kind, network, phone, txn_ref: newTxnRef() };
      let guestToken = null;
      if (user) row.user_id = user.id;
      else {
        const buyer = np.normalizePhone(body.buyer_phone);
        if (!np.isValidPhone(buyer)) return res.status(400).json({ error: 'Enter your phone number (11 digits) so we can send your receipt' });
        const since = new Date(Date.now() - 3600 * 1000).toISOString();
        const { count } = await sb.from('vtu_orders').select('id', { count: 'exact', head: true }).eq('is_guest', true).eq('guest_phone', buyer).eq('status', 'awaiting_payment').gte('created_at', since);
        if ((count || 0) >= 15) return res.status(429).json({ error: 'Too many unpaid orders from this number. Please wait a bit and try again.' });
        guestToken = crypto.randomBytes(18).toString('hex');
        row = { ...row, user_id: null, is_guest: true, guest_phone: buyer, guest_token: guestToken };
      }
      // Guests choose how they pay: card or bank transfer. Both are free of any Camplugie fee.
      const channel = user ? null : (body.pay_channel === 'transfer' ? 'transfer' : 'card');
      if (kind === 'airtime') {
        const n = Number(body.amount_naira);
        if (!Number.isInteger(n) || n < AIRTIME_MIN || n > AIRTIME_MAX) return res.status(400).json({ error: `Airtime must be between ₦${AIRTIME_MIN} and ₦${AIRTIME_MAX.toLocaleString('en-NG')}` });
        const face = n * 100;
        const fee = 0;                                    // no service fee for anyone — the only fee in the app is the wallet withdrawal fee
        // Sold at FACE VALUE. Our profit is Mele's discount, so cost_kobo is just a log of what we expect to pay.
        row = { ...row, face_kobo: face, service_fee_kobo: fee, pay_channel: channel, cost_kobo: Math.round(face * (1 - mele.discountFor(network))), amount_kobo: face + fee, provider: 'meledata' };
      } else {
        let live = []; try { live = await mele.getDataPlans(network); } catch (_) { /* price list still works */ }
        const { plans } = buildCatalog(network, live);
        const plan = plans.find((p) => p.key === String(body.plan_code));
        if (!plan) {
          return res.status(400).json({ error: 'That data plan is no longer available — please pick another' });
        }
        const code = plan.source === 'GIFTING' ? plan.code_gift : (plan.code_sme || plan.code_cg);
        // Every plan carries its source: 'GIFTING' (small) or 'SME' (big). The purchase step only uses the codes of that source.
        row = { ...row, plan_code: code, plan_code_sme: plan.code_sme || null, plan_code_cg: plan.code_cg || null, plan_code_gift: plan.code_gift || null,
          plan_id: plan.key, plan_size: plan.size, plan_validity: plan.validity, source: plan.source, provider_type: plan.provider_type || null, provider_plan_code: code,
          plan_name: plan.name, face_kobo: plan.sell_kobo, service_fee_kobo: 0, pay_channel: channel, cost_kobo: plan.cost_kobo, amount_kobo: plan.sell_kobo, provider: plan.provider_name || 'meledata' };
      }
      const { data, error } = await sb.from('vtu_orders').insert(row).select('*').single();
      if (error) return res.status(500).json({ error: `Could not start order: ${error.message}` });
      return res.status(200).json({ order: publicOrder(data), ...(guestToken ? { guest_token: guestToken } : {}) });
    }

    // ---- order history: my orders + guest orders placed with my phone number ----
    if (sub === 'history') {
      const user = await requireUser(req, res, sb); if (!user) return;
      const { data: mine } = await sb.from('vtu_orders').select('*').eq('user_id', user.id).order('created_at', { ascending: false }).limit(60);
      let guest = [];
      const { data: prof } = await sb.from('profiles').select('phone_number').eq('id', user.id).maybeSingle();
      const p11 = local11(prof && prof.phone_number);
      if (p11) { const { data: g } = await sb.from('vtu_orders').select('*').eq('is_guest', true).eq('guest_phone', p11).order('created_at', { ascending: false }).limit(60); guest = g || []; }
      const all = [...(mine || []), ...guest].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 80);
      return res.status(200).json({ orders: all.map(publicOrder) });
    }

    // ---- everything below works on an existing order ----
    const { data: order } = await sb.from('vtu_orders').select('*').eq('id', String(body.order_id || '')).maybeSingle();
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const user = await optionalUser(req, sb);
    const mineOrder = (user && order.user_id === user.id) || (order.is_guest && tokenOk(body.guest_token, order.guest_token));
    if (!mineOrder) return res.status(403).json({ error: 'This order does not belong to you' });

    if (sub === 'status') return res.status(200).json({ order: publicOrder(order) });

    if (sub === 'pay') {                                  // pay from wallet — accounts only
      if (!user || order.user_id !== user.id) return res.status(401).json({ error: 'Please sign in to pay from your wallet' });
      if (order.status !== 'awaiting_payment') return res.status(200).json({ ok: true, already: true, order: publicOrder(order) });
      if (!(await require('../_pin').gate(sb, user, body.pin, res))) return;   // transaction PIN (wallet only — guests pay by card)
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
