// Transaction PIN management → /api/wallet/pin      POST { action, ... }   (signed-in user)
//   status                         → { has_pin, locked_minutes? }
//   set        { pin }             → create the PIN (only when none exists yet)
//   change     { current_pin, new_pin }
//   reset-send                     → sends a one-time code to the email/phone the person verified
//   reset      { code, new_pin }   → checks the code, sets the new PIN, clears any lock
const { supabaseAdmin, setCors, requireUser, isSuperAdmin } = require('../_lib');
const PIN = require('../_pin');
const O = require('../_otp');

const reply = (res, r) => { if (r.why) console.error('pin:', r.code, r.why); const { status, why, ok, ...b } = r; return res.status(status || 400).json(b); };

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;
    const b = req.body || {};
    const action = String(b.action || '');

    if (action === 'status') {
      const row = await PIN.getRow(sb, user.id);
      const lockedMin = row && row.locked_until && new Date(row.locked_until).getTime() > Date.now() ? Math.ceil((new Date(row.locked_until).getTime() - Date.now()) / 60000) : 0;
      return res.status(200).json({ has_pin: !!row, locked_minutes: lockedMin || undefined, super_admin: await isSuperAdmin(sb, user) });
    }

    if (action === 'set') {
      if (await PIN.hasPin(sb, user.id)) return res.status(409).json({ error: 'You already have a PIN. Use "Change PIN" instead.', code: 'PIN_EXISTS' });
      const r = await PIN.setPin(sb, user.id, b.pin);
      return r.ok ? res.status(200).json({ ok: true }) : reply(res, r);
    }

    if (action === 'change') {
      const v = await PIN.verify(sb, user.id, b.current_pin);
      if (!v.ok) return reply(res, v);
      const r = await PIN.setPin(sb, user.id, b.new_pin);
      return r.ok ? res.status(200).json({ ok: true }) : reply(res, r);
    }

    if (action === 'reset-send') {
      const dest = await O.withdrawDestination(sb, user);
      if (!dest) return res.status(400).json({ error: 'We need a verified email or phone number on your account to send your code. Please contact support.', code: 'NO_CONTACT' });
      const r = await O.issue(sb, req, {
        purpose: 'pin_reset', target: 'user:' + user.id, userId: user.id, meta: {},
        channel: dest.kind === 'phone' ? 'sms' : 'email',
        to: dest.kind === 'phone' ? O.normPhone(dest.value).local : dest.value,
        name: (user.user_metadata && user.user_metadata.full_name) || null,
      });
      if (!r.ok) return reply(res, r);
      return res.status(200).json({ ok: true, channel: dest.kind, sent_to: dest.kind === 'phone' ? O.maskPhone(O.normPhone(dest.value)) : O.maskEmail(dest.value), resend_in: r.resend_in });
    }

    if (action === 'reset') {
      if (!PIN.okFormat(b.new_pin)) return res.status(400).json({ error: 'Your PIN must be exactly 4 digits.', code: 'PIN_FORMAT' });
      const c = await O.check(sb, { purpose: 'pin_reset', target: 'user:' + user.id, code: b.code, consume: false });
      if (!c.ok) return reply(res, c);
      const r = await PIN.setPin(sb, user.id, b.new_pin);        // validates the new PIN first, so a weak one doesn't burn the code
      if (!r.ok) return reply(res, r);
      await O.check(sb, { purpose: 'pin_reset', target: 'user:' + user.id, code: b.code });   // now consume the code
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    console.error('wallet-pin error:', err.message);
    return res.status(err.setup ? 503 : 500).json({ error: err.setup ? 'PIN is being set up. Please try again shortly.' : 'Something went wrong. Please try again.' });
  }
};
