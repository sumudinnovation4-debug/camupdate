// OTP endpoints, served through api/wallet/[action].js (no extra Vercel function):
//   POST /api/wallet/otp-send      { purpose, email | phone | amount_kobo }
//        purpose 'signup_email'  → code goes to the email           (no login needed)
//        purpose 'signup_phone'  → code goes to the phone by SMS    (no login needed)
//        purpose 'withdraw'      → code goes to the ONE thing the user verified (login needed)
//   POST /api/wallet/otp-register  { purpose, email | phone, code, password, full_name }
//        checks the code, THEN creates the account on the server (already confirmed). The password is never
//        accepted by Supabase before the code is right.
const { supabaseAdmin, setCors, requireUser, isSuperAdmin } = require('../_lib');
const O = require('../_otp');

const reply = (res, r) => {
  if (r.why) console.error('otp:', r.code, r.why);
  const { status, why, ok, ...body } = r;
  return res.status(status || 400).json({ error: body.error, ...body });
};

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const sb = supabaseAdmin();
    const action = String(req.query.action || '');
    const b = req.body || {};
    if (action === 'otp-send') return await send(sb, req, res, b);
    if (action === 'otp-register') return await register(sb, req, res, b);
    return res.status(404).json({ error: 'Unknown action' });
  } catch (err) {
    console.error('otp handler error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};

async function isTaken(sb, kind, norm) {
  try {
    if (kind === 'email') {
      const { data } = await sb.from('profiles').select('id').ilike('email', norm).limit(1);
      return !!(data && data.length);
    }
    const { data } = await sb.from('profiles').select('id,phone_number').ilike('phone_number', '%' + norm.last10).limit(5);
    return !!(data || []).find((p) => String(p.phone_number).replace(/\D/g, '').slice(-10) === norm.last10);
  } catch (_) { return false; }   // the account-creation step still refuses duplicates
}

async function send(sb, req, res, b) {
  const purpose = String(b.purpose || '');

  if (purpose === 'signup_email') {
    const email = O.normEmail(b.email);
    if (!email) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (await isTaken(sb, 'email', email)) return res.status(409).json({ error: 'That email already has an account. Log in instead.', code: 'EXISTS' });
    const r = await O.issue(sb, req, { purpose, target: email, channel: 'email', to: email, name: String(b.full_name || '').slice(0, 60) || null });
    return r.ok ? res.json({ ok: true, sent_to: O.maskEmail(email), channel: 'email', expires_in: r.expires_in, resend_in: r.resend_in }) : reply(res, r);
  }

  if (purpose === 'signup_phone') {
    const p = O.normPhone(b.phone);
    if (!p) return res.status(400).json({ error: 'Enter a valid Nigerian phone number, e.g. 0803 123 4567.' });
    if (await isTaken(sb, 'phone', p)) return res.status(409).json({ error: 'That number already has an account. Log in instead.', code: 'EXISTS' });
    const r = await O.issue(sb, req, { purpose, target: p.e164, channel: 'sms', to: p.local });
    return r.ok ? res.json({ ok: true, sent_to: O.maskPhone(p), channel: 'sms', expires_in: r.expires_in, resend_in: r.resend_in }) : reply(res, r);
  }

  if (purpose === 'withdraw') {
    const user = await requireUser(req, res, sb);
    if (!user) return;
    const amount_kobo = Number(b.amount_kobo);
    if (!Number.isInteger(amount_kobo) || amount_kobo <= 0) return res.status(400).json({ error: 'Enter a valid amount.' });
    // Codes are off server-wide, or the caller is the super admin (decided on the server from the verified token) → no code step.
    if (!O.withdrawOtpRequired() || await isSuperAdmin(sb, user)) return res.json({ ok: true, otp_required: false });
    const { data: rec } = await sb.from('payout_recipients').select('account_number').eq('user_id', user.id).maybeSingle();
    if (!rec || !rec.account_number) return res.status(400).json({ error: 'Add a payout bank account first.' });
    const { data: w } = await sb.from('wallets').select('balance_kobo').eq('user_id', user.id).maybeSingle();
    if (((w && w.balance_kobo) || 0) < amount_kobo) return res.status(400).json({ error: 'Insufficient wallet balance' });
    const r = await O.sendWithdrawCode(sb, req, user, { amount_kobo, account_number: rec.account_number });
    return r.ok ? res.json({ ok: true, otp_required: true, channel: r.channel, sent_to: r.sent_to, expires_in: r.expires_in, resend_in: r.resend_in }) : reply(res, r);
  }

  return res.status(400).json({ error: 'Unknown purpose' });
}

async function register(sb, req, res, b) {
  const purpose = String(b.purpose || '');
  const password = String(b.password || '');
  const full_name = String(b.full_name || '').trim().slice(0, 80);
  if (password.length < 8) return res.status(400).json({ error: 'Password needs to be at least 8 characters.' });
  if (!full_name) return res.status(400).json({ error: 'Please enter your name.' });

  let kind, target, loginEmail, phoneNorm = null;
  if (purpose === 'signup_email') {
    kind = 'email'; target = O.normEmail(b.email);
    if (!target) return res.status(400).json({ error: 'Enter a valid email address.' });
    loginEmail = target;
  } else if (purpose === 'signup_phone') {
    kind = 'phone'; phoneNorm = O.normPhone(b.phone);
    if (!phoneNorm) return res.status(400).json({ error: 'Enter a valid Nigerian phone number.' });
    target = phoneNorm.e164; loginEmail = O.syntheticEmail(phoneNorm);   // same hidden login address the app already uses for phone accounts
  } else return res.status(400).json({ error: 'Unknown purpose' });

  const v = await O.check(sb, { purpose, target, code: b.code });
  if (!v.ok) return reply(res, v);

  const { data, error } = await sb.auth.admin.createUser({
    email: loginEmail, password, email_confirm: true,
    user_metadata: { full_name, ...(phoneNorm ? { phone: phoneNorm.e164 } : {}) },
  });
  if (error || !data || !data.user) {
    const m = String((error && error.message) || '');
    if (/already|registered|exists/i.test(m)) return res.status(409).json({ error: kind === 'email' ? 'That email already has an account. Log in instead.' : 'That number already has an account. Log in instead.', code: 'EXISTS' });
    console.error('createUser failed:', m);
    return res.status(500).json({ error: 'We couldn\u2019t create your account. Please try again.' });
  }
  const uid = data.user.id;
  try { await sb.from('verified_contacts').upsert({ user_id: uid, kind, value: target }, { onConflict: 'user_id' }); } catch (e) { console.error('verified_contacts:', e.message); }
  try {
    const patch = { full_name, has_password: true };
    if (phoneNorm) patch.phone_number = phoneNorm.e164; else patch.email = target;
    const { error: pErr } = await sb.from('profiles').update(patch).eq('id', uid);
    if (pErr) console.error('profile patch:', pErr.message);
  } catch (e) { console.error('profile patch:', e.message); }
  return res.json({ ok: true, login_email: loginEmail, verified: kind });
}
