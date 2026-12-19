// One-time codes (OTP) for Camplugie — sign-up (email OR phone) and wallet withdrawals.
//
// How it works
//   • A 6-digit code is made with crypto.randomInt, valid 10 minutes, and only a salted HMAC of it is stored
//     (table otp_codes) — the code itself is never saved.
//   • At most 5 wrong tries per code, 60 s between sends, 5 sends per hour per address, and a per-IP cap.
//   • Sending a new code cancels the older one. A code works once.
//   • Withdrawal codes are tied to the exact amount AND the saved bank account, so a code sent for ₦1,000 can't be used for ₦100,000.
//   • A person verifies ONE thing: the email (email sign-up / Google) or the phone (phone sign-up). Withdrawal codes go to
//     that same one — never both. What was verified is pinned in verified_contacts (server-only table).
const crypto = require('crypto');
const Z = require('./_zerelay');

const TTL_MIN = 10, MAX_ATTEMPTS = 5, COOLDOWN_S = 60, PER_TARGET_HOUR = 5;
const IP_CAP = { email: 20, sms: 8 };
const SYNTHETIC = '@phone.camplugie.internal';

const secret = () => String(process.env.OTP_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || 'camplugie-otp');
const hmac = (s) => crypto.createHmac('sha256', secret()).update(String(s)).digest('hex');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 24);

function normEmail(raw) {
  const e = String(raw || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 254 && !e.endsWith(SYNTHETIC) ? e : null;
}
// Nigerian numbers: 0803…, 803…, 234803…, +234803… → { e164:'+234803…', local:'0803…', digits:'234803…' }
function normPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('234')) d = d.slice(3);
  else if (d.startsWith('0')) d = d.slice(1);
  if (!/^[789][01]\d{8}$/.test(d)) return null;
  return { e164: '+234' + d, local: '0' + d, digits: '234' + d, last10: d };
}
const syntheticEmail = (p) => p.digits + SYNTHETIC;
const maskEmail = (e) => { const [u, d] = String(e).split('@'); return (u[0] || '') + '•••@' + (d || ''); };
const maskPhone = (p) => p.local.slice(0, 4) + '•••' + p.local.slice(-4);

const ipOf = (req) => String((req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || '')).split(',')[0].trim() || 'unknown';

const fmtNaira = (kobo) => '₦' + (kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });

// ---- message wording ----
function smsText(purpose, code, meta) {
  // Plain, short wording on purpose: the messages that reached a phone through Zerelay were of the form "your otp is 123456";
  // the longer ones with "verification code" / "never share" were rejected. One SMS page (under 160 characters).
  if (purpose === 'withdraw') return `Your Camplugie OTP is ${code} to withdraw ${fmtNaira(meta.amount_kobo)}. It expires in ${TTL_MIN} minutes. Do not share it.`;
  if (purpose === 'pin_reset') return `Your Camplugie OTP is ${code} to reset your PIN. It expires in ${TTL_MIN} minutes. Do not share it.`;
  return `Your Camplugie OTP is ${code}. It expires in ${TTL_MIN} minutes. Do not share it.`;
}
function emailParts(purpose, code, meta, name) {
  const withdraw = purpose === 'withdraw', reset = purpose === 'pin_reset';
  const subject = withdraw ? `Your Camplugie withdrawal code: ${code}` : reset ? `Your Camplugie PIN reset code: ${code}` : `Your Camplugie verification code: ${code}`;
  const lead = withdraw
    ? `Use this code to confirm your withdrawal of <b>${fmtNaira(meta.amount_kobo)}</b> to your bank account.`
    : reset ? `Use this code to reset your Camplugie transaction PIN.` : `Use this code to finish creating your Camplugie account.`;
  const warn = (withdraw || reset)
    ? `If you did not ask for this, someone may have your login. Do not share this code and change your password right away.`
    : `If you did not ask for this, you can ignore this email.`;
  const html = `<div style="margin:0;padding:24px;background:#f4f2fb;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:440px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px 24px;border:1px solid #e6e1f5">
<div style="font-size:20px;font-weight:800;color:#5b21b6;margin-bottom:14px">Camplugie</div>
<p style="font-size:15px;color:#1f1b2e;margin:0 0 6px">Hi${name ? ' ' + String(name).replace(/[<>&"]/g, '') : ''},</p>
<p style="font-size:15px;color:#1f1b2e;line-height:1.5;margin:0 0 18px">${lead}</p>
<div style="font-size:34px;letter-spacing:10px;font-weight:800;color:#1f1b2e;background:#f4f2fb;border-radius:12px;text-align:center;padding:16px 8px;margin:0 0 16px">${code}</div>
<p style="font-size:13px;color:#555;line-height:1.5;margin:0 0 10px">This code expires in ${TTL_MIN} minutes and works once.</p>
<p style="font-size:13px;color:#b42318;line-height:1.5;margin:0">${warn}</p>
</div>
<p style="text-align:center;font-size:11px;color:#8a8499;margin:14px 0 0">Camplugie · info@camplugie.com</p></div>`;
  return { subject, html };
}

// ---- sending a code ----
// channel: 'email' | 'sms'   to: email address or local 11-digit number   target: what the code is filed under
async function issue(sb, req, { purpose, target, userId = null, channel, to, meta = {}, name = null }) {
  if (!Z.configured()) return { ok: false, status: 503, code: 'OTP_UNAVAILABLE', error: 'Verification is temporarily unavailable. Please try again later.', why: 'ZERELAY_API_KEY not set' };

  const now = Date.now(), hourAgo = new Date(now - 3600e3).toISOString(), ip = hmac('ip|' + ipOf(req)).slice(0, 24);

  const { data: recent, error: rErr } = await sb.from('otp_codes').select('created_at').eq('purpose', purpose).eq('target', target)
    .gte('created_at', hourAgo).order('created_at', { ascending: false }).limit(PER_TARGET_HOUR);
  if (rErr) return { ok: false, status: 503, code: 'OTP_SETUP', error: 'Verification is being set up — please try again shortly.', why: 'otp_codes table missing? run sql/otp-and-cookies.sql — ' + rErr.message };
  if (recent && recent[0]) {
    const wait = COOLDOWN_S - Math.floor((now - new Date(recent[0].created_at).getTime()) / 1000);
    if (wait > 0) return { ok: false, status: 429, code: 'COOLDOWN', retry_after: wait, error: `Please wait ${wait}s before asking for another code.` };
  }
  if (recent && recent.length >= PER_TARGET_HOUR) return { ok: false, status: 429, code: 'TOO_MANY', error: 'Too many codes requested. Please try again in an hour.' };
  const { count: ipCount } = await sb.from('otp_codes').select('id', { count: 'exact', head: true }).eq('ip_hash', ip).eq('channel', channel).gte('created_at', hourAgo);
  if ((ipCount || 0) >= IP_CAP[channel === 'sms' ? 'sms' : 'email']) return { ok: false, status: 429, code: 'TOO_MANY', error: 'Too many codes requested from this connection. Please try again later.' };

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const id = crypto.randomUUID();
  // only the newest code is valid
  await sb.from('otp_codes').update({ consumed_at: new Date().toISOString() }).eq('purpose', purpose).eq('target', target).is('consumed_at', null);
  const { error: insErr } = await sb.from('otp_codes').insert({
    id, purpose, target, user_id: userId, channel, ip_hash: ip, meta,
    code_hash: hmac(`${id}|${purpose}|${target}|${code}`),
    expires_at: new Date(now + TTL_MIN * 60e3).toISOString(),
  });
  if (insErr) return { ok: false, status: 503, code: 'OTP_SETUP', error: 'Verification is being set up — please try again shortly.', why: insErr.message };

  try {
    if (Z.isTestKey()) console.log(`[otp:test-key] nothing sent. ${purpose} code for ${target} is ${code}`);
    else if (channel === 'sms') await Z.sendSms({ to, body: smsText(purpose, code, meta), reference: `otp_${purpose}_${id.slice(0, 8)}`, idemKey: id });
    else { const m = emailParts(purpose, code, meta, name); await Z.sendEmail({ to, subject: m.subject, html: m.html, idemKey: id }); }
  } catch (e) {
    console.error('OTP delivery failed:', e.message);
    await sb.from('otp_codes').delete().eq('id', id);
    return { ok: false, status: 502, code: 'SEND_FAILED', error: channel === 'sms' ? 'We couldn\u2019t send the SMS right now. Please try again in a minute.' : 'We couldn\u2019t send the email right now. Please try again in a minute.', why: e.message };
  }
  return { ok: true, expires_in: TTL_MIN * 60, resend_in: COOLDOWN_S };
}

// ---- checking a code ----
// expectMeta: every key must match what was stored when the code was sent (used for withdrawals).
async function check(sb, { purpose, target, code, expectMeta = null, consume = true }) {
  const bad = (status, c, error, extra = {}) => ({ ok: false, status, code: c, error, ...extra });
  code = String(code || '').replace(/\D/g, '');
  if (code.length !== 6) return bad(400, 'OTP_INVALID', 'Enter the 6-digit code.');

  let row = null, attempts = 0;
  for (let i = 0; i < 6; i++) {
    const { data, error } = await sb.from('otp_codes').select('*').eq('purpose', purpose).eq('target', target)
      .is('consumed_at', null).order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (error) return bad(503, 'OTP_SETUP', 'Verification is being set up — please try again shortly.', { why: error.message });
    row = data;
    if (!row) return bad(400, 'OTP_EXPIRED', 'That code has expired or was already used. Ask for a new one.');
    if (new Date(row.expires_at).getTime() < Date.now()) return bad(400, 'OTP_EXPIRED', 'That code has expired. Ask for a new one.');
    if (row.attempts >= MAX_ATTEMPTS) return bad(429, 'OTP_LOCKED', 'Too many wrong tries. Ask for a new code.');
    // count this try first (compare-and-swap, so parallel guesses can't dodge the limit)
    const { data: up } = await sb.from('otp_codes').update({ attempts: row.attempts + 1 }).eq('id', row.id).eq('attempts', row.attempts).select('attempts');
    if (up && up.length) { attempts = up[0].attempts; break; }
    row = null;
  }
  if (!row) return bad(503, 'OTP_BUSY', 'Please try again.');

  const want = Buffer.from(row.code_hash, 'hex');
  const got = Buffer.from(hmac(`${row.id}|${purpose}|${target}|${code}`), 'hex');
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) {
    const left = MAX_ATTEMPTS - attempts;
    return bad(400, 'OTP_INVALID', left > 0 ? `Wrong code. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong tries. Ask for a new code.', { attempts_left: Math.max(left, 0) });
  }
  if (expectMeta) {
    const m = row.meta || {};
    for (const k of Object.keys(expectMeta)) if (String(m[k]) !== String(expectMeta[k])) return bad(400, 'OTP_MISMATCH', 'This code was sent for a different withdrawal. Please ask for a new code.');
  }
  if (consume) {
    const { data: used } = await sb.from('otp_codes').update({ consumed_at: new Date().toISOString() }).eq('id', row.id).is('consumed_at', null).select('id');
    if (!used || !used.length) return bad(400, 'OTP_EXPIRED', 'That code was already used. Ask for a new one.');
  }
  return { ok: true };
}

// ---- withdrawals ----
const withdrawOtpRequired = () => String(process.env.WITHDRAW_OTP_REQUIRED || 'true').trim().toLowerCase() !== 'false';

// Where a user's withdrawal code goes: the ONE thing they verified. Server-side record first; otherwise the account's real
// email (Google / email sign-ups) or, for phone sign-ups, the number inside their phone login.
async function withdrawDestination(sb, user) {
  try {
    const { data: vc } = await sb.from('verified_contacts').select('kind,value').eq('user_id', user.id).maybeSingle();
    if (vc && vc.value) return { kind: vc.kind, value: vc.value, pin: false };
  } catch (_) {}
  const email = String(user.email || '').toLowerCase();
  if (email.endsWith(SYNTHETIC)) { const d = email.split('@')[0]; return /^234\d{10}$/.test(d) ? { kind: 'phone', value: '+' + d, pin: true } : null; }
  if (email) return { kind: 'email', value: email, pin: true };
  return null;
}
async function pinContact(sb, userId, dest) {
  if (!dest || !dest.pin) return;
  try { await sb.from('verified_contacts').upsert({ user_id: userId, kind: dest.kind, value: dest.value }, { onConflict: 'user_id' }); } catch (_) {}
}
const withdrawMeta = (amount_kobo, account_number) => ({ amount_kobo: Number(amount_kobo), acct: sha(account_number) });

async function sendWithdrawCode(sb, req, user, { amount_kobo, account_number }) {
  const dest = await withdrawDestination(sb, user);
  if (!dest) return { ok: false, status: 400, code: 'NO_CONTACT', error: 'We need a verified email or phone number on your account to send your code. Please contact support.' };
  const meta = withdrawMeta(amount_kobo, account_number);
  const r = await issue(sb, req, {
    purpose: 'withdraw', target: 'user:' + user.id, userId: user.id, meta,
    channel: dest.kind === 'phone' ? 'sms' : 'email',
    to: dest.kind === 'phone' ? normPhone(dest.value).local : dest.value,
    name: (user.user_metadata && user.user_metadata.full_name) || null,
  });
  if (!r.ok) return r;
  return { ...r, channel: dest.kind, sent_to: dest.kind === 'phone' ? maskPhone(normPhone(dest.value)) : maskEmail(dest.value) };
}
async function checkWithdrawCode(sb, user, { code, amount_kobo, account_number }) {
  const r = await check(sb, { purpose: 'withdraw', target: 'user:' + user.id, code, expectMeta: withdrawMeta(amount_kobo, account_number) });
  if (r.ok) { try { await pinContact(sb, user.id, await withdrawDestination(sb, user)); } catch (_) {} }
  return r;
}

module.exports = { issue, check, normEmail, normPhone, syntheticEmail, maskEmail, maskPhone, withdrawOtpRequired, withdrawDestination, sendWithdrawCode, checkWithdrawCode, SYNTHETIC };
