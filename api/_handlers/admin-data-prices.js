// /api/wallet/admin-data-prices — SUPER ADMIN ONLY. Edit what customers pay for data plans.
//   POST { op:'list',   network }                                   → plans with system price, your price, status
//   POST { op:'set',    network, plan_code, price_naira, confirm? } → set your price for one plan
//   POST { op:'clear',  network, plan_code }                        → back to the system price
//   POST { op:'bulk-off', network, off_naira, confirm }             → take ₦N off every standard plan (small/gifting plans are skipped)
//   POST { op:'clear-all', network }                                → every plan on that network back to the system price
// Price changes take effect immediately for new orders. Orders already created keep the price they were created with.
const { supabaseAdmin, setCors, requireUser } = require('../_lib');
const { loadOverrides, effective } = require('../_prices');
const mele = require('../_meledata');
const { buildCatalog } = require('../_catalog');

const NETWORKS = ['mtn', 'airtel', 'glo', '9mobile'];
const MIN_KOBO = 5000;                      // ₦50
const toKobo = (n) => Math.round(Number(n) * 100);

async function codeReport(network) {
  try {
    const { checks } = buildCatalog(network, await mele.getDataPlans(network));
    return { live: true, checks };
  } catch (e) { return { live: false, error: e.message, checks: [] }; }
}

// The plan list exactly as the customer pipeline builds it, WITHOUT our overrides (we call the original handler directly).
async function systemPlans(network) {
  const vtu = require('./vtu');
  let code = 200, body;
  const r = { setHeader() {}, getHeader() {}, status(c) { code = c; return r; }, json(b) { body = b; return r; }, end() { return r; }, send() { return r; } };
  await vtu({ method: 'POST', headers: {}, query: { action: 'vtu-plans' }, body: { network } }, r);
  if (code >= 400 || !body || !Array.isArray(body.plans)) throw new Error((body && body.error) || 'Could not load plans from the provider');
  return body.plans;
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const sb = supabaseAdmin();
    if (!(req.headers.authorization || '').trim()) return res.status(401).json({ error: 'Please sign in again.' });
    const user = await requireUser(req, res, sb);
    if (!user) return;
    const { data: me } = await sb.from('profiles').select('is_super_admin').eq('id', user.id).maybeSingle();
    if (!me || me.is_super_admin !== true) return res.status(403).json({ error: 'Super admin only' });

    const { op = 'list' } = req.body || {};
    const network = String((req.body || {}).network || '').toLowerCase();
    if (!NETWORKS.includes(network)) return res.status(400).json({ error: 'Choose a network' });
    const log = (row) => sb.from('data_price_log').insert({ network, changed_by: user.id, ...row }).then(() => {}, () => {});

    const plans = await systemPlans(network);
    const rows = await loadOverrides(sb, network);
    const byCode = new Map(plans.map((p) => [String(p.code), p]));

    if (op === 'list') {
      const out = plans.map((p) => {
        const row = rows.get(String(p.code)); const e = effective(row, p.price_kobo);
        return { code: p.code, name: p.name, size: p.size, validity: p.validity, small: !!p.small,
          system_kobo: Number(p.price_kobo), sell_kobo: e.price, status: e.source };   // system | override | paused
      });
      return res.status(200).json({ network, plans: out, mele: await codeReport(network) });
    }

    if (op === 'set') {
      const code = String((req.body || {}).plan_code || ''); const p = byCode.get(code);
      if (!p) return res.status(404).json({ error: 'That plan is not in the provider list right now' });
      const sell = toKobo((req.body || {}).price_naira), base = Number(p.price_kobo);
      if (!Number.isFinite(sell) || sell < MIN_KOBO) return res.status(400).json({ error: 'Enter a price of ₦50 or more' });
      if (!(req.body || {}).confirm) {
        if (sell < base) return res.status(409).json({ code: 'CONFIRM', error: `That is ₦${((base - sell) / 100).toLocaleString()} BELOW the system price (which includes your margin). If your provider cost is higher than ${'₦' + (sell / 100).toLocaleString()} you will lose money on every sale.` });
        if (sell > base * 1.5) return res.status(409).json({ code: 'CONFIRM', error: `That is more than 50% above the system price (₦${(base / 100).toLocaleString()}). Check for a typo.` });
      }
      const old = rows.get(code);
      const { error } = await sb.from('data_price_overrides').upsert({ network, plan_code: code, sell_price_kobo: sell, base_at_set_kobo: base, active: true, updated_by: user.id, updated_at: new Date().toISOString() }, { onConflict: 'network,plan_code' });
      if (error) { console.error('price set failed:', error.message); return res.status(500).json({ error: 'Could not save the price' }); }
      await log({ plan_code: code, old_price_kobo: old ? Number(old.sell_price_kobo) : base, new_price_kobo: sell, system_kobo: base, action: 'set' });
      return res.status(200).json({ ok: true });
    }

    if (op === 'clear') {
      const code = String((req.body || {}).plan_code || '');
      const old = rows.get(code);
      const { error } = await sb.from('data_price_overrides').delete().eq('network', network).eq('plan_code', code);
      if (error) return res.status(500).json({ error: 'Could not reset the price' });
      await log({ plan_code: code, old_price_kobo: old ? Number(old.sell_price_kobo) : null, new_price_kobo: null, system_kobo: byCode.get(code) ? Number(byCode.get(code).price_kobo) : null, action: 'clear' });
      return res.status(200).json({ ok: true });
    }

    if (op === 'bulk-off') {
      if (!(req.body || {}).confirm) return res.status(409).json({ code: 'CONFIRM', error: 'This lowers the price of every standard plan on this network. Small (gifting) plans are not touched.' });
      const off = toKobo((req.body || {}).off_naira);
      if (!Number.isFinite(off) || off <= 0 || off > 100000) return res.status(400).json({ error: 'Enter how many naira to take off' });
      const up = [], logs = [];
      for (const p of plans) {
        if (p.small) continue;
        const base = Number(p.price_kobo), sell = base - off;
        if (sell < MIN_KOBO) continue;
        up.push({ network, plan_code: String(p.code), sell_price_kobo: sell, base_at_set_kobo: base, active: true, updated_by: user.id, updated_at: new Date().toISOString() });
        logs.push({ plan_code: String(p.code), old_price_kobo: base, new_price_kobo: sell, system_kobo: base, action: 'bulk' });
      }
      if (up.length) {
        const { error } = await sb.from('data_price_overrides').upsert(up, { onConflict: 'network,plan_code' });
        if (error) { console.error('bulk price failed:', error.message); return res.status(500).json({ error: 'Could not save the prices' }); }
        await sb.from('data_price_log').insert(logs.map((l) => ({ ...l, network, changed_by: user.id }))).then(() => {}, () => {});
      }
      return res.status(200).json({ ok: true, changed: up.length });
    }

    if (op === 'clear-all') {
      const { error } = await sb.from('data_price_overrides').delete().eq('network', network);
      if (error) return res.status(500).json({ error: 'Could not reset the prices' });
      await log({ plan_code: '*', old_price_kobo: null, new_price_kobo: null, system_kobo: null, action: 'clear' });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Unknown request' });
  } catch (e) {
    console.error('admin-data-prices:', e.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};
