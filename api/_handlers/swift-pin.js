// POST /api/wallet/swift-pin   { order_id, step: 'pickup' | 'delivery', pin }
// Authorization: Bearer <the runner's access token>
//
// Swift PINs used to be stored on the order row that the runner's phone downloads, so a runner could read the
// delivery PIN in devtools and get paid without delivering. The PINs now live in public.swift_order_pins, which only
// the BUYER can read, and every check happens here on the server. Five wrong tries lock that PIN for 30 minutes.
const { supabaseAdmin, setCors, requireUser } = require('../_lib');

const MAX_TRIES = 5, LOCK_MIN = 30;

// Shared with paystack-release.js (the delivery PIN releases the escrow). Returns { ok } or { ok:false, status, error }.
async function checkPin(sb, orderId, step, pin) {
  const col = step === 'pickup' ? 'pickup' : 'delivery';
  const { data: row } = await sb.from('swift_order_pins').select('*').eq('order_id', orderId).maybeSingle();
  let expected = row ? row[`${col}_pin`] : null;
  if (!row) {   // orders made before the upgrade (their PIN is still on the order row until security-full.sql moves it)
    const { data: old } = await sb.from('swift_orders').select('pickup_pin, delivery_pin').eq('id', orderId).maybeSingle();
    expected = old ? old[`${col}_pin`] : null;
  }
  if (!expected) return { ok: false, status: 400, error: 'This order has no PIN set.' };

  const lockedUntil = row && row[`${col}_locked_until`];
  if (lockedUntil && new Date(lockedUntil).getTime() > Date.now()) {
    return { ok: false, status: 429, error: 'Too many wrong tries. Please wait a while, or ask the buyer to confirm delivery in the app.' };
  }
  if (String(pin || '').trim() === String(expected)) {
    if (row && (row[`${col}_attempts`] || lockedUntil)) await sb.from('swift_order_pins').update({ [`${col}_attempts`]: 0, [`${col}_locked_until`]: null }).eq('order_id', orderId);
    return { ok: true };
  }
  if (row) {
    const tries = (row[`${col}_attempts`] || 0) + 1;
    const patch = tries >= MAX_TRIES
      ? { [`${col}_attempts`]: 0, [`${col}_locked_until`]: new Date(Date.now() + LOCK_MIN * 60 * 1000).toISOString() }
      : { [`${col}_attempts`]: tries };
    await sb.from('swift_order_pins').update(patch).eq('order_id', orderId);
  }
  return { ok: false, status: 400, error: `Wrong ${step} PIN.` };
}

async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;
    const { order_id, step, pin } = req.body || {};
    if (!order_id || !['pickup', 'delivery'].includes(step)) return res.status(400).json({ error: 'Missing fields' });
    const { data: order } = await sb.from('swift_orders').select('id, runner_id').eq('id', order_id).maybeSingle();
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.runner_id !== user.id) return res.status(403).json({ error: 'This is not your delivery' });
    const r = await checkPin(sb, order_id, step, pin);
    if (!r.ok) return res.status(r.status).json({ error: r.error });
    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

module.exports = handler;
module.exports.checkPin = checkPin;
