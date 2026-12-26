// Super-admin data prices.
//   • An OVERRIDE is a fixed selling price you set for one plan (table data_price_overrides). It replaces the system price
//     (provider price + margin) for that plan, for everyone — guests and accounts, wallet, card and bank transfer alike.
//   • Safety: if the provider's price goes UP after you set yours, the override pauses itself and customers get the system
//     price again until you review it — so a price change at the provider can never silently make you sell at a loss.
//   • withPriceOverrides() wraps the existing airtime/data handler (api/_handlers/vtu.js) WITHOUT editing it:
//       vtu-plans  → the plan list the customer sees carries your prices
//       vtu-create → the order the server creates is re-priced to match (fails closed: if it cannot be re-priced, no order)
//     To switch the whole feature off, remove the two withPriceOverrides(...) wrappers in api/wallet/[action].js.
const { supabaseAdmin } = require('./_lib');

async function loadOverrides(sb, network) {
  const { data, error } = await sb.from('data_price_overrides')
    .select('network, plan_code, sell_price_kobo, base_at_set_kobo').eq('network', network).eq('active', true);
  if (error) { console.error('data_price_overrides read failed:', error.message); return new Map(); }   // unreadable → system prices
  return new Map((data || []).map((r) => [String(r.plan_code), r]));
}

// What to charge for a plan, given the system price right now.
function effective(row, baseKobo) {
  const base = Number(baseKobo);
  if (!row) return { price: base, source: 'system' };
  if (base > Number(row.base_at_set_kobo)) return { price: base, source: 'paused' };   // provider price rose → pause
  return { price: Number(row.sell_price_kobo), source: 'override' };
}

// Lets a handler run and hands us its JSON answer instead of sending it, so we can adjust it first.
function capture(res) {
  let code = 200, body, captured = false;
  const px = new Proxy(res, {
    get(t, p) {
      if (p === 'status') return (c) => { code = c; return px; };
      if (p === 'json') return (b) => { body = b; captured = true; return px; };
      if (p === 'end' || p === 'send') return (...a) => { res.status(code); return res[p](...a); };   // non-JSON answers pass straight through
      const v = t[p];
      return typeof v === 'function' ? v.bind(t) : v;
    },
    set(t, p, v) { t[p] = v; return true; },
  });
  return { px, result: () => ({ code, body, captured }) };
}

const net = (req) => String((req.body || {}).network || '').toLowerCase();

async function patchPlans(req, body) {
  if (!body || !Array.isArray(body.plans)) return body;
  const rows = await loadOverrides(supabaseAdmin(), net(req));
  if (!rows.size) return body;
  return { ...body, plans: body.plans.map((p) => {
    const e = effective(rows.get(String(p.code)), p.price_kobo);
    return e.source === 'override' ? { ...p, price_kobo: e.price } : p;
  }) };
}

async function patchCreated(req, code, body) {
  const b = req.body || {};
  if (code >= 400 || !body || !body.order || b.kind !== 'data' || !b.plan_code) return body;
  const sb = supabaseAdmin();
  const { data: row, error } = await sb.from('data_price_overrides')
    .select('sell_price_kobo, base_at_set_kobo').eq('network', net(req)).eq('plan_code', String(b.plan_code)).eq('active', true).maybeSingle();
  if (error) throw new Error('override lookup failed: ' + error.message);
  const e = effective(row, body.order.amount_kobo);
  if (e.source !== 'override' || e.price === Number(body.order.amount_kobo)) return body;
  const { error: uErr, data: upd } = await sb.from('vtu_orders').update({ amount_kobo: e.price })
    .eq('id', body.order.id).eq('status', 'awaiting_payment').select('id');
  if (uErr || !upd || !upd.length) throw new Error('could not re-price order ' + body.order.id + ': ' + (uErr ? uErr.message : 'no row'));
  return { ...body, order: { ...body.order, amount_kobo: e.price } };
}

function withPriceOverrides(action, handler) {
  return async (req, res) => {
    if (req.method !== 'POST') return handler(req, res);
    const cap = capture(res);
    await handler(req, cap.px);
    const { code, body, captured } = cap.result();
    if (!captured) return;                                   // the handler answered by itself (OPTIONS, empty reply…)
    let out = body;
    if (action === 'vtu-plans') {
      try { out = await patchPlans(req, body); } catch (e) { console.error('price overrides (plans):', e.message); out = body; }   // show system prices
    } else if (action === 'vtu-create') {
      try { out = await patchCreated(req, code, body); } catch (e) {
        console.error('price overrides (create):', e.message);
        return res.status(500).json({ error: 'Could not set the price for this plan. Please try again.' });                       // never leave a wrongly-priced order
      }
    }
    return res.status(code).json(out);
  };
}

module.exports = { withPriceOverrides, loadOverrides, effective };
