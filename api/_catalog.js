// The ONLY data plans Camplugie sells. Anything the provider offers that is not in this list is hidden.
// TWO SOURCES (customers never see these words):
//   BIG data  (1GB and up)  → SME (CG as the in-source backup)  — fixed prices in PRICES below, unchanged.
//   SMALL data (under 1GB, plus a 1-day 1GB) → the cheapest suitable plan from ANY provider category (Gifting, Direct, Awoof, Corporate, regular…)
//                                               — sizes in SMALL below, sold AT the provider's cost price (no markup unless GIFTING_MARKUP_NAIRA is set).
// Each plan is bought from the ONE plan chosen when the catalog is built; there is no fallback to a different plan, and big data is never bought through the small lane.
// Customers never see SME / CG / Corporate / Gifting / DataShare — those are only backend delivery types.
// Row format: [size, validity, cost ₦, sell ₦]   validity: D = Daily (1 Day) · W = Weekly (7 Days) · M = Monthly (30 Days)
// The SELL price is fixed here (it is what the customer pays). COST is what Mele Data charges us (kept for admin/profit logs).
const PRICES = {
  mtn: [
    ['1GB','D',360,450],['2.5GB','D',780,900],
    ['1GB','W',360,450],['1.5GB','W',530,650],['3.5GB','W',1250,1450],['6GB','W',1950,2200],
    ['1GB','M',269,340],['2GB','M',528,650],['3GB','M',787,950],['5GB','M',1305,1550],['7GB','M',1820,2100],['10GB','M',2600,2950],['15GB','M',3885,4300],['20GB','M',5180,5600],
  ],
  airtel: [
    ['1GB','D',370,450],
    ['1GB','W',410,500],['1.5GB','W',580,700],['3GB','W',1100,1300],
    ['1GB','M',275,350],['2GB','M',540,650],['3GB','M',795,950],['4GB','M',1060,1250],['8GB','M',2120,2400],['10GB','M',2660,2950],['13GB','M',3445,3800],['18GB','M',4770,5200],['25GB','M',6625,7000],
  ],
  glo: [
    ['1GB','D',330,400],
    ['1.8GB','W',485,600],['3.7GB','W',940,1100],['5.5GB','W',1400,1600],
    ['1.1GB','M',285,350],['2.2GB','M',560,650],['3.25GB','M',830,950],['4.25GB','M',1080,1200],['8.5GB','M',2050,2300],['10.5GB','M',2550,2800],['14.5GB','M',3480,3800],['20GB','M',4800,5200],
  ],
  '9mobile': [
    ['1GB','D',360,515],
    ['1.5GB','W',450,550],['2GB','W',580,700],
    ['2GB','M',430,650],['2.3GB','M',500,750],['3.2GB','M',690,1000],['4.5GB','M',970,1400],['5.2GB','M',1120,1600],['8.4GB','M',1810,2500],['11.4GB','M',2450,3300],['15GB','M',3200,4300],
  ],
};
const CATALOG = Object.fromEntries(Object.entries(PRICES).map(([n, rows]) => [n, rows.map((r) => [r[0], r[1]])]));
const VALIDITY = { D: { category: 'Daily', label: '1 Day' }, W: { category: 'Weekly', label: '7 Days' }, M: { category: 'Monthly', label: '30 Days' } };
const NETWORK_TITLE = { mtn: 'MTN Data', airtel: 'Airtel Data', glo: 'Glo Data', '9mobile': '9mobile Data' };

const toMB = (size) => { const m = String(size).match(/^(\d+(?:\.\d+)?)\s*(GB|MB|TB)$/i); if (!m) return 0; const v = parseFloat(m[1]); const u = m[2].toUpperCase(); return u === 'TB' ? v * 1e6 : u === 'GB' ? v * 1000 : v; };

// ---- reading what VTUGATE calls a plan --------------------------------------------------
const sizeOf = (t) => { const m = String(t).replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(TB|GB|MB)\b/i); return m ? toMB(m[1] + m[2]) : 0; };
const validityOf = (t) => {
  const s = String(t).toLowerCase();
  if (/\b(daily|1\s*days?|24\s*h(ou)?rs?|one\s*day)\b/.test(s)) return 'D';
  if (/\b(weekly|7\s*days?|1\s*week|one\s*week|seven\s*days?)\b/.test(s)) return 'W';
  if (/\b(monthly|30\s*days?|31\s*days?|1\s*month|one\s*month|thirty\s*days?)\b/.test(s)) return 'M';
  return null;
};
// Backend delivery type. Rank: SME (best) → CG → untyped. Everything else (gifting, datashare, awoof…) is never used.
const typeRank = (t) => {
  const s = String(t).toLowerCase();
  // Mele's "Corp Gift" / CG / Corporate is our backend fallback type (rank 1). Everything else special is never sold.
  if (/\bcorp(orate)?\s*gift\b|\bcg\b|corporate/.test(s)) return 1;
  if (/gift|data\s*share|datashare|awoof|direct|coupon|social|night|video|router|\bxtra|\bdg\b|\bhot\b|always\s*on/.test(s)) return 99;
  if (/\bsme\b|sme2|sme\+/.test(s)) return 0;
  return 2;
};


// ---- SMALL data (Gifting source) ------------------------------------------------------------------------
const SMALL = {
  mtn:      ['75MB', '100MB', '110MB', '200MB', '230MB', '500MB'],
  airtel:   ['75MB', '100MB', '200MB', '230MB', '300MB', '500MB'],
  glo:      ['100MB', '200MB', '230MB', '500MB'],
  '9mobile':['100MB', '230MB', '300MB', '500MB'],
};
// Also sold from the small lane on every network: 1GB that lasts 1 day (picked from non-SME categories — the SME 1GB Daily row stays as it is).
const SMALL_1GB_DAILY = true;
const SMALL_MAX_DAYS = 7;                                   // small plans are short-lived (1–7 days)
const BIG_FROM_MB = 1000;                                   // 1GB and up → SME, below → small lane
const sourceForMB = (mb) => (mb > 0 && mb < BIG_FROM_MB ? 'GIFTING' : 'SME');
// Is a plan of this size/validity allowed in the small lane? (under 1GB, or exactly 1GB for 1 day)
const smallLaneOK = (mb, days) => mb > 0 && (mb < BIG_FROM_MB || (mb === BIG_FROM_MB && days === 1));
// small plans sell AT the provider's cost price. Optional markup in ₦ (0–30) via GIFTING_MARKUP_NAIRA.
const giftMarkupKobo = () => { const n = Number(process.env.GIFTING_MARKUP_NAIRA); return Math.round((Number.isFinite(n) ? Math.min(30, Math.max(0, n)) : 0) * 100); };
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
// Which provider plans may be sold as small data? ALL categories (Gifting, Direct, Awoof, Corporate/CG, regular, SME…) except special-purpose
// bundles that only work for one app or time of day, and data-share plans. SME is only a candidate for sizes under 1GB
// (set SMALL_ALLOW_SME=off to leave SME out of the small lane altogether).
const isSmallType = (t, { allowSme = true } = {}) => {
  const s = String(t).toLowerCase();
  if (/social|whatsapp|facebook|instagram|tiktok|youtube|netflix|video|night|router|\bxtra|always\s*on|data\s*share|datashare|coupon|\bdg\b|\bhot\b|\bmifi\b|\bsim\s*swap/.test(s)) return false;
  if (!allowSme && /\bsme\b|sme2|sme\+/.test(s)) return false;
  return true;
};
const isSmeType = (t) => /\bsme\b|sme2|sme\+/.test(String(t).toLowerCase());

// providerPlans: [{ code, name, type, cost_kobo, available }]  →  the plans we show for `network`, smallest → biggest within each tab.
// For every plan in our price table we find the provider's SME plan and its CG/Corporate plan (same size + validity).
//   code_sme / code_cg : provider plan ids (backend only — never sent to the browser)
//   If neither exists / both are disabled the plan is hidden. Price and cost always come from PRICES, not from the provider.
function buildCatalog(network, providerPlans) {
  const rows = PRICES[network] || [];
  const out = []; const unavailable = [];
  for (const [size, v, cost, sell] of rows) {
    const mb = toMB(size);
    const cands = providerPlans.filter((p) => p.available !== false).map((p) => {
      const text = p.search || `${p.name} ${p.type || ''}`;
      return { p, mb: sizeOf(p.name) || sizeOf(text), v: validityOf(text), rank: typeRank(text) };
    }).filter((c) => c.v === v && c.rank < 99 && c.mb && Math.abs(c.mb - mb) / mb <= 0.025);
    const best = (rank) => cands.filter((c) => c.rank === rank).sort((a, b) => a.p.cost_kobo - b.p.cost_kobo)[0];
    const sme = best(0), cg = best(1) || best(2);
    if (!sme && !cg) { unavailable.push(`${size} ${VALIDITY[v].category}`); continue; }
    out.push({
      key: `${network}-${size}-${v}`, size, mb, category: VALIDITY[v].category, validity: VALIDITY[v].label, name: `${size} - ${VALIDITY[v].label}`,
      code_sme: sme ? sme.p.code : null, code_cg: cg ? cg.p.code : null,
      cost_kobo: cost * 100, sell_kobo: sell * 100,
      source: 'SME', provider_name: 'meledata', days: v === 'D' ? 1 : v === 'W' ? 7 : 30,
    });
  }

  // SMALL data: cheapest suitable plan from any category, validity 1–7 days (1GB: exactly 1 day), sold at cost.
  const wants = (SMALL[network] || []).map((size) => ({ size, mb: toMB(size), maxDays: SMALL_MAX_DAYS, only1: false }));
  if (SMALL_1GB_DAILY) wants.push({ size: '1GB', mb: 1000, maxDays: 1, only1: true });
  const allowSme = String(process.env.SMALL_ALLOW_SME || '').toLowerCase() !== 'off';
  for (const w of wants) {
    const hits = providerPlans.filter((p) => p.available !== false && p.cost_kobo > 0).map((p) => {
      const text = p.search || `${p.name} ${p.type || ''}`;
      return { p, text, mb: sizeOf(p.name) || sizeOf(text), days: daysOf(text) };
    }).filter((c) => c.days && c.days <= w.maxDays && (!w.only1 || c.days === 1) && c.mb && Math.abs(c.mb - w.mb) / w.mb <= 0.025
        && isSmallType(c.text, { allowSme: allowSme && !w.only1 }));     // the 1GB-daily row never comes from SME (SME 1GB Daily is already sold as is)
    if (!hits.length) { unavailable.push(`${w.size} small`); continue; }
    const byDays = {};
    for (const c of hits) if (!byDays[c.days] || c.p.cost_kobo < byDays[c.days].p.cost_kobo) byDays[c.days] = c;     // cheapest per validity
    for (const c of Object.values(byDays)) {
      out.push({
        key: `${network}-${w.size}-d${c.days}`, size: w.size, mb: w.mb, category: 'Daily', validity: dayLabel(c.days), name: `${w.size} - ${dayLabel(c.days)}`,
        code_sme: null, code_cg: null, code_gift: c.p.code,
        cost_kobo: c.p.cost_kobo, sell_kobo: Math.ceil((c.p.cost_kobo + giftMarkupKobo()) / 100) * 100,
        source: 'GIFTING', provider_name: 'meledata', provider_type: c.p.type || null, days: c.days,
      });
    }
  }
  // Same size + validity offered twice (1GB / 1 Day): show only the cheaper one.
  for (const g of out.filter((x) => x.source === 'GIFTING' && x.mb === 1000)) {
    const i = out.findIndex((x) => x.source === 'SME' && x.mb === 1000 && x.days === g.days);
    if (i >= 0) { if (g.sell_kobo < out[i].sell_kobo) out.splice(i, 1); else out.splice(out.indexOf(g), 1); }
  }
  const order = { Daily: 0, Weekly: 1, Monthly: 2 };
  out.sort((a, b) => order[a.category] - order[b.category] || a.mb - b.mb || (a.days || 0) - (b.days || 0));
  return { plans: out, unavailable };
}
module.exports = { PRICES, SMALL, CATALOG, NETWORK_TITLE, VALIDITY, buildCatalog, toMB, sourceForMB, smallLaneOK, isSmallType, isSmeType, daysOf };
