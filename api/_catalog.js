// The ONLY data plans Camplugie sells. Anything the provider offers that is not in this list is hidden.
// TWO SOURCES (customers never see these words):
//   BIG data  (1GB and up)  → SME (CG as the in-source backup)  — fixed prices in PRICES below, unchanged.
//   SMALL data (under 1GB)  → GIFTING / DIRECT plans            — sizes in SMALL below, price = provider price + a small markup.
// A plan is never bought from the other source: small data is never bought through SME, big data never through Gifting.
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
  mtn:      ['75MB', '110MB', '200MB', '230MB', '500MB'],
  airtel:   ['75MB', '100MB', '200MB', '300MB', '500MB'],
  glo:      ['200MB', '500MB'],
  '9mobile':['300MB', '500MB'],
};
const SMALL_MAX_DAYS = 7;                                   // small plans are short-lived (1–7 days)
const BIG_FROM_MB = 1000;                                   // 1GB and up → SME, below → Gifting
const sourceForMB = (mb) => (mb > 0 && mb < BIG_FROM_MB ? 'GIFTING' : 'SME');
// markup on top of the provider's price for small plans: ₦10–₦30 (env GIFTING_MARKUP_NAIRA, default ₦20)
const giftMarkupKobo = () => { const n = Number(process.env.GIFTING_MARKUP_NAIRA); return Math.round((Number.isFinite(n) ? Math.min(30, Math.max(10, n)) : 20) * 100); };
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
// Is this provider plan a Gifting / Direct plan? SME is never accepted. Glo's "CG" counts as its gifting type.
const isGiftType = (t, network) => {
  const s = String(t).toLowerCase();
  if (/\bsme\b|sme2|sme\+/.test(s)) return false;
  if (/\bcorp(orate)?\s*gift\b|\bcg\b|corporate/.test(s)) return network === 'glo';
  if (/awoof|coupon|social|night|video|router|\bxtra|always\s*on|data\s*share|datashare|\bdg\b|\bhot\b/.test(s)) return false;
  return /\bgift(ing|ed)?\b|\bdirect\b/.test(s);
};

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

  // SMALL data: Gifting/Direct plans only (never SME), validity 1–7 days, price = provider price + markup.
  for (const size of SMALL[network] || []) {
    const mb = toMB(size);
    const hits = providerPlans.filter((p) => p.available !== false && p.cost_kobo > 0).map((p) => {
      const text = p.search || `${p.name} ${p.type || ''}`;
      return { p, mb: sizeOf(p.name) || sizeOf(text), days: daysOf(text), gift: isGiftType(text, network) };
    }).filter((c) => c.gift && c.days && c.days <= SMALL_MAX_DAYS && c.mb && Math.abs(c.mb - mb) / mb <= 0.025);
    if (!hits.length) { unavailable.push(`${size} small`); continue; }
    const byDays = {};
    for (const c of hits) if (!byDays[c.days] || c.p.cost_kobo < byDays[c.days].p.cost_kobo) byDays[c.days] = c;     // cheapest per validity
    for (const c of Object.values(byDays)) {
      out.push({
        key: `${network}-${size}-d${c.days}`, size, mb, category: 'Daily', validity: dayLabel(c.days), name: `${size} - ${dayLabel(c.days)}`,
        code_sme: null, code_cg: null, code_gift: c.p.code,
        cost_kobo: c.p.cost_kobo, sell_kobo: Math.ceil((c.p.cost_kobo + giftMarkupKobo()) / 100) * 100,
        source: 'GIFTING', provider_name: 'meledata', days: c.days,
      });
    }
  }
  const order = { Daily: 0, Weekly: 1, Monthly: 2 };
  out.sort((a, b) => order[a.category] - order[b.category] || a.mb - b.mb || (a.days || 0) - (b.days || 0));
  return { plans: out, unavailable };
}
module.exports = { PRICES, SMALL, CATALOG, NETWORK_TITLE, VALIDITY, buildCatalog, toMB, sourceForMB, isGiftType, daysOf };
