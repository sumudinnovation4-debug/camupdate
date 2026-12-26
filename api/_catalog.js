// The ONLY data plans Camplugie sells = Mele Data's SME and Corporate-Gifting (CG) bundles.
// Source of truth: Mele's "Live Plan IDs & Pricing" table (api.meledata.ng developer docs).
//   • SELL PRICE = Mele's reseller price + a flat base fee (default ₦40, env VTU_DATA_BASE_FEE_NAIRA).
//   • If Mele's live plan list (GET /data/plans) answers for a plan, ITS price is used (so we never sell at a stale price);
//     otherwise the price from the table below is used. Either way the fee is added on top.
//   • Gifting / Always-ON / HOT / Social / SME2 bundles are never sold.
//   • Customers only ever see names like "1GB - 30 Days" (SME / CG / ids never reach the browser).
// Row: [size, days, Mele price ₦, type 'SME' | 'CG', Mele plan id]
// A size + validity that Mele offers as BOTH SME and CG is one plan here: SME is tried first, CG is the backup.
const ROWS = {
  mtn: [
    ['500MB', 7, 299, 'SME', 546], ['500MB', 30, 299, 'SME', 646],
    ['1GB', 7, 399, 'SME', 530], ['1GB', 30, 500, 'SME', 604],
    ['2GB', 7, 800, 'SME', 531], ['2GB', 30, 900, 'SME', 605],
    ['3GB', 7, 1200, 'SME', 539], ['3GB', 30, 1300, 'SME', 606],
    ['5GB', 30, 1599, 'SME', 529], ['10GB', 30, 3398, 'SME', 591], ['20GB', 30, 7200, 'SME', 617],
  ],
  airtel: [
    ['200MB', 2, 150, 'SME', 625], ['600MB', 2, 230, 'SME', 619], ['2GB', 2, 600, 'SME', 454],
    ['1GB', 1, 400, 'SME', 626],
    ['300MB', 7, 240, 'CG', 637], ['500MB', 7, 350, 'CG', 638], ['1GB', 7, 580, 'CG', 639], ['1.5GB', 7, 650, 'SME', 628],
    ['5GB', 7, 1700, 'SME', 455], ['8GB', 7, 2500, 'SME', 627], ['18GB', 7, 5500, 'SME', 594],
    ['2GB', 30, 1300, 'CG', 640], ['3GB', 30, 1700, 'CG', 641], ['4GB', 30, 2490, 'SME', 622], ['5GB', 30, 2650, 'CG', 642],
    ['10GB', 30, 3600, 'SME', 449], ['10GB', 30, 4400, 'CG', 643], ['15GB', 30, 6850, 'CG', 644], ['20GB', 30, 8900, 'CG', 645],
  ],
  glo: [
    ['500MB', 30, 250, 'CG', 596], ['1GB', 30, 399, 'CG', 597], ['2GB', 30, 820, 'CG', 598],
    ['3GB', 30, 1200, 'CG', 599], ['5GB', 30, 1980, 'CG', 600], ['10GB', 30, 4200, 'CG', 601],
  ],
  '9mobile': [
    ['500MB', 30, 250, 'CG', 629], ['1GB', 30, 490, 'CG', 630], ['1.5GB', 30, 740, 'SME', 631], ['2GB', 30, 980, 'CG', 632],
    ['3GB', 30, 1480, 'CG', 633], ['4GB', 30, 1980, 'SME', 634], ['5GB', 30, 2480, 'CG', 635], ['10GB', 30, 4850, 'CG', 636],
  ],
};
const NETWORK_TITLE = { mtn: 'MTN Data', airtel: 'Airtel Data', glo: 'Glo Data', '9mobile': '9mobile Data' };

const toMB = (size) => { const m = String(size).match(/^(\d+(?:\.\d+)?)\s*(GB|MB|TB)$/i); if (!m) return 0; const v = parseFloat(m[1]); const u = m[2].toUpperCase(); return u === 'TB' ? v * 1e6 : u === 'GB' ? v * 1000 : v; };
const daysOf = (t) => {
  const s = String(t).toLowerCase();
  let m = s.match(/(\d+)\s*days?\b|\b(\d+)d\b/); if (m) return Number(m[1] || m[2]);
  m = s.match(/(\d+)\s*weeks?\b/); if (m) return Number(m[1]) * 7;
  m = s.match(/(\d+)\s*months?\b/); if (m) return Number(m[1]) * 30;
  if (/\b(daily|24\s*h(ou)?rs?|one\s*day)\b/.test(s)) return 1;
  if (/\b(weekly|one\s*week|seven\s*days?)\b/.test(s)) return 7;
  if (/\b(monthly|one\s*month|thirty\s*days?)\b/.test(s)) return 30;
  return null;
};
const dayLabel = (d) => `${d} ${d === 1 ? 'Day' : 'Days'}`;
const categoryOf = (days) => (days <= 3 ? 'Daily' : days <= 14 ? 'Weekly' : 'Monthly');
const baseFeeKobo = () => { const n = Number(process.env.VTU_DATA_BASE_FEE_NAIRA); return Math.round((Number.isFinite(n) && n >= 0 ? n : 40) * 100); };

// Kept only so old orders (placed before this update) still pass the delivery checks. Nothing is sold from a "small lane" any more.
const sourceForMB = () => 'SME';
const smallLaneOK = () => true;

// ---- matching our table to Mele's live list ------------------------------------------------
// A plan id is only trusted if the live plan under it has the same size, validity and type. Otherwise we look for the
// live plan that does match, and if there is none the plan is not sold (never send a wrong bundle).
const liveMB = (p) => { const m = String(p.search || p.name || '').match(/(\d+(?:\.\d+)?)\s*(TB|GB|MB)\b/i); return m ? toMB(m[1] + m[2]) : 0; };
const liveType = (p) => {
  const t = `${p.type || ''} ${p.name || ''}`.toLowerCase();
  if (/sme\s*2|data\s*share|hot|social|always/.test(t)) return 'OTHER';
  if (/corp|\bc\.?\s?g\b/.test(t)) return 'CG';
  if (/\bsme\b/.test(t)) return 'SME';
  if (/gift/.test(t)) return 'OTHER';
  return null;
};
const sameSize = (a, b) => a > 0 && Math.abs(a - b) / b < 0.03;      // 1GB listed as 1024MB is still 1GB
function matchLive(live, id, size, days, type) {
  const fits = (p, strict) => {
    const d = daysOf(p.search || ''), t = liveType(p), mb = liveMB(p);
    if (strict) return sameSize(mb, toMB(size)) && d === days && t === type;
    return (!mb || sameSize(mb, toMB(size))) && (d === null || d === days) && (!t || t === type);
  };
  const own = live.get(String(id));
  if (own && fits(own, false)) return own;
  const others = [...live.values()].filter((p) => p.available !== false && fits(p, true));
  return others.sort((a, b) => a.cost_kobo - b.cost_kobo)[0] || null;
}

// providerPlans (from Mele, may be empty if Mele didn't answer): [{ code, name, type, cost_kobo, available }]
//   → the plans we show for `network`, smallest → biggest inside each tab.
function buildCatalog(network, providerPlans) {
  const live = new Map((providerPlans || []).map((p) => [String(p.code), p]));
  const fee = baseFeeKobo();
  const bySizeDays = new Map(); const unavailable = []; const checks = [];
  for (const [size, days, price, type, id] of ROWS[network] || []) {
    // Mele answered → use only an id that really is this bundle. Mele silent → fall back to the table.
    const lp = live.size ? matchLive(live, id, size, days, type) : null;
    const code = lp ? String(lp.code) : String(id);
    if (live.size) checks.push({ plan: `${size} ${dayLabel(days)}`, type, table_id: String(id), live_id: lp ? code : null, status: !lp ? 'missing' : code === String(id) ? 'match' : 'remapped' });
    if (live.size && (!lp || lp.available === false)) { unavailable.push(`${size} ${dayLabel(days)}`); continue; }
    const cost = lp && lp.cost_kobo > 0 ? lp.cost_kobo : price * 100;
    const key = `${network}-${size}-d${days}`;
    let e = bySizeDays.get(key);
    if (!e) { e = { key, size, mb: toMB(size), days, category: categoryOf(days), validity: dayLabel(days), name: `${size} - ${dayLabel(days)}`, code_sme: null, code_cg: null, cost_kobo: null, sell_kobo: null, source: 'SME', provider_name: 'meledata' }; bySizeDays.set(key, e); }
    if (type === 'SME') e.code_sme = code; else { e.code_cg = code; e.cg_cost = cost; }
    if (type === 'SME' || e.cost_kobo == null) { e.cost_kobo = cost; e.sell_kobo = cost + fee; }      // SME is the primary: it sets the price; CG-only plans use the CG price
  }
  // A CG backup that would cost us MORE than the customer paid is dropped (SME is then the only source for that plan).
  for (const e of bySizeDays.values()) { if (e.code_sme && e.code_cg && e.cg_cost > e.sell_kobo) e.code_cg = null; delete e.cg_cost; }
  const order = { Daily: 0, Weekly: 1, Monthly: 2 };
  const plans = [...bySizeDays.values()].sort((a, b) => order[a.category] - order[b.category] || a.days - b.days || a.mb - b.mb);
  return { plans, unavailable, checks };
}
module.exports = { ROWS, NETWORK_TITLE, buildCatalog, toMB, daysOf, sourceForMB, smallLaneOK, baseFeeKobo };
