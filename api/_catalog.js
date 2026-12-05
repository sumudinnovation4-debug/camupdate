// The ONLY data plans Camplugie sells. Anything VTUGATE offers that is not in this list is hidden.
// Customers never see SME / CG / Gifting / DataShare — those are just backend delivery types.
// Format per network:  [size, validity]   validity: D = Daily (1 Day) · W = Weekly (7 Days) · M = Monthly (30 Days)
const CATALOG = {
  mtn: [
    ['110MB','D'],['230MB','D'],['500MB','D'],['1GB','D'],['2.5GB','D'],
    ['500MB','W'],['1GB','W'],['1.5GB','W'],['3.5GB','W'],['6GB','W'],
    ['1GB','M'],['2GB','M'],['3GB','M'],['5GB','M'],['7GB','M'],['10GB','M'],['15GB','M'],['20GB','M'],
  ],
  airtel: [
    ['100MB','D'],['300MB','D'],['500MB','D'],['1GB','D'],
    ['500MB','W'],['1GB','W'],['1.5GB','W'],['3GB','W'],
    ['500MB','M'],['1GB','M'],['2GB','M'],['3GB','M'],['4GB','M'],['8GB','M'],['10GB','M'],['13GB','M'],['18GB','M'],['25GB','M'],
  ],
  glo: [
    ['200MB','D'],['500MB','D'],['1GB','D'],
    ['1.8GB','W'],['3.7GB','W'],['5.5GB','W'],
    ['1.1GB','M'],['2.2GB','M'],['3.25GB','M'],['4.25GB','M'],['8.5GB','M'],['10.5GB','M'],['14.5GB','M'],['20GB','M'],
  ],
  '9mobile': [
    ['500MB','D'],['1GB','D'],
    ['1.5GB','W'],['2GB','W'],
    ['2GB','M'],['2.3GB','M'],['3.2GB','M'],['4.5GB','M'],['5.2GB','M'],['8.4GB','M'],['11.4GB','M'],['15GB','M'],
  ],
};
const VALIDITY = { D: { category: 'Daily', label: '1 Day' }, W: { category: 'Weekly', label: '7 Days' }, M: { category: 'Monthly', label: '30 Days' } };
const NETWORK_TITLE = { mtn: 'MTN Data', airtel: 'Airtel Data', glo: 'Glo Data', '9mobile': '9mobile Data' };

const toMB = (size) => { const m = String(size).match(/^(\d+(?:\.\d+)?)\s*(GB|MB|TB)$/i); if (!m) return 0; const v = parseFloat(m[1]); const u = m[2].toUpperCase(); return u === 'TB' ? v * 1e6 : u === 'GB' ? v * 1000 : v; };

// ---- reading what VTUGATE calls a plan --------------------------------------------------
const sizeOf = (t) => { const m = String(t).replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(TB|GB|MB)\b/i); return m ? toMB(m[1] + m[2]) : 0; };
const validityOf = (t) => {
  const s = String(t).toLowerCase();
  if (/\b(daily|1\s*day|24\s*h(ou)?rs?|one\s*day)\b/.test(s)) return 'D';
  if (/\b(weekly|7\s*days?|1\s*week|one\s*week|seven\s*days?)\b/.test(s)) return 'W';
  if (/\b(monthly|30\s*days?|31\s*days?|1\s*month|one\s*month|thirty\s*days?)\b/.test(s)) return 'M';
  return null;
};
// Backend delivery type. Rank: SME (best) → CG → untyped. Everything else (gifting, datashare, awoof…) is never used.
const typeRank = (t) => {
  const s = String(t).toLowerCase();
  if (/gift|data\s*share|datashare|awoof|direct|coupon|social|night|video|router|\bxtra|\bdg\b/.test(s)) return 99;
  if (/\bsme\b|sme2|sme\+/.test(s)) return 0;
  if (/\bcg\b|corporate/.test(s)) return 1;
  return 2;
};

// providerPlans: [{ code, name, type, cost_kobo }]  →  the plans we show for `network`, smallest → biggest within each tab
function buildCatalog(network, providerPlans) {
  const wanted = CATALOG[network] || [];
  const out = []; const unavailable = [];
  for (const [size, v] of wanted) {
    const mb = toMB(size);
    const cands = providerPlans.map((p) => {
      const text = p.search || `${p.name} ${p.type || ''}`;
      return { p, mb: sizeOf(p.name) || sizeOf(text), v: validityOf(text), rank: typeRank(text) };
    }).filter((c) => c.v === v && c.rank < 99 && c.mb && Math.abs(c.mb - mb) / mb <= 0.025)
      .sort((a, b) => a.rank - b.rank || a.p.cost_kobo - b.p.cost_kobo);        // SME before CG, then cheapest
    if (!cands.length) { unavailable.push(`${size} ${VALIDITY[v].category}`); continue; }
    const pick = cands[0].p;
    out.push({ code: pick.code, size, mb, category: VALIDITY[v].category, validity: VALIDITY[v].label, name: `${size} - ${VALIDITY[v].label}`, cost_kobo: pick.cost_kobo });
  }
  const order = { Daily: 0, Weekly: 1, Monthly: 2 };
  out.sort((a, b) => order[a.category] - order[b.category] || a.mb - b.mb);
  return { plans: out, unavailable };
}
module.exports = { CATALOG, NETWORK_TITLE, VALIDITY, buildCatalog, toMB };
