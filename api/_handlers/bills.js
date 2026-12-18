// /api/wallet/bill-*   (all POST) — cable TV + electricity through Peyflex.
//   OPEN TO GUESTS (no account):  bill-cable-providers, bill-cable-plans, bill-electricity-plans,
//                                 bill-cable-verify, bill-electricity-verify, bill-create, bill-status
//   ACCOUNT ONLY:                 bill-pay (wallet), bill-history
//   Card / bank-transfer payment goes through the normal Paystack routes with order_type 'bill'.
const { supabaseAdmin, setCors, requireUser } = require('../_lib');
const np = require('../_netprefix');
const B = require('../_bills');

// Signed-in user if a valid token came with the request; otherwise null (a guest). Never sends a 401 itself.
async function optionalUser(req, sb) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  try { const { data } = await sb.auth.getUser(token); return (data && data.user) || null; } catch (_) { return null; }
}
const local11 = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? '0' + d.slice(-10) : ''; };

// Best-effort throttle for the open lookups (serverless: per warm instance). Stops a bot hammering our Peyflex quota.
const hits = new Map();
function throttled(req, limit = 40, windowMs = 10 * 60 * 1000) {
  const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || 'x').split(',')[0].trim();
  const now = Date.now(), arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > limit;
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const action = String(req.query.action || ''), b = req.body || {};
  try {
    const sb = supabaseAdmin();

    // ---------- open to everyone: catalogue + verify ----------
    if (action === 'bill-cable-providers') return res.json({ providers: B.CABLE.map((id) => ({ identifier: id, name: B.NAMES[id] })) });
    if (action === 'bill-cable-plans') return res.json({ fee: B.FEE, plans: await B.cablePlans(b.provider) });
    if (action === 'bill-electricity-plans') return res.json({ fee: B.FEE, plans: await B.powerPlans() });
    if (action === 'bill-cable-verify' || action === 'bill-electricity-verify') {
      if (throttled(req)) return res.status(429).json({ error: 'Too many checks. Please wait a few minutes and try again.' });
      return res.json({ fee: B.FEE, ...(await B.verify(action.includes('cable') ? 'cable' : 'electricity', b)) });
    }

    // ---------- create an order (price is worked out HERE; nothing is charged yet) ----------
    if (action === 'bill-create') {
      if (throttled(req, 20)) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
      const service = b.service === 'cable' ? 'cable' : b.service === 'electricity' ? 'electricity' : null;
      B.need(service, 'Choose electricity or cable TV');
      const user = await optionalUser(req, sb);
      let who;
      if (user) who = { user };
      else {
        const guestPhone = np.normalizePhone(b.phone);
        B.need(np.isValidPhone(guestPhone), 'Enter your 11-digit phone number so we can send your receipt');
        who = { guestPhone };
      }
      const { tx, guestToken } = await B.createOrder(sb, who, service, b);
      return res.json({ order: B.publicTx(tx), ...(guestToken ? { guest_token: guestToken } : {}) });
    }

    // ---------- history (accounts): my bills + guest bills placed with the phone number on my profile ----------
    if (action === 'bill-history') {
      const user = await requireUser(req, res, sb); if (!user) return;
      const { data: mine } = await sb.from('bills_transactions').select('*').eq('user_id', user.id).neq('status', 'AWAITING_PAYMENT').order('created_at', { ascending: false }).limit(50);
      let guest = [];
      const { data: prof } = await sb.from('profiles').select('phone_number').eq('id', user.id).maybeSingle();
      const p11 = local11(prof && prof.phone_number);
      if (p11) { const { data: g } = await sb.from('bills_transactions').select('*').eq('is_guest', true).eq('guest_phone', p11).neq('status', 'AWAITING_PAYMENT').order('created_at', { ascending: false }).limit(30); guest = g || []; }
      const all = [...(mine || []), ...guest].sort((x, y) => String(y.created_at).localeCompare(String(x.created_at))).slice(0, 60);
      return res.json({ transactions: all.map(B.publicTx) });
    }

    // ---------- everything below works on an existing order ----------
    if (action === 'bill-status' || action === 'bill-pay') {
      const { data: tx } = await sb.from('bills_transactions').select('*').eq('id', String(b.order_id || '')).maybeSingle();
      if (!tx) return res.status(404).json({ error: 'Order not found' });
      const user = await optionalUser(req, sb);
      const mine = (user && tx.user_id === user.id) || (tx.is_guest && B.tokenOk(b.guest_token, tx.guest_token));
      if (!mine) return res.status(403).json({ error: 'This order does not belong to you' });
      if (action === 'bill-status') return res.json({ order: B.publicTx(tx) });
      if (!user) return res.status(401).json({ error: 'Please sign in to pay from your wallet' });
      if (tx.status === 'AWAITING_PAYMENT' && tx.user_id === user.id && !(await require('../_pin').gate(sb, user, b.pin, res))) return;   // transaction PIN (wallet only)
      const out = await B.payWithWallet(sb, user, tx);
      const { data: fresh } = await sb.from('bills_transactions').select('*').eq('id', tx.id).single();
      return res.json({ ...out, order: B.publicTx(fresh) });
    }
    return res.status(404).json({ error: 'Unknown bills action' });
  } catch (e) {
    console.error('bills:', action, e.message);
    return res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Check your bill history before retrying.' });
  }
};
