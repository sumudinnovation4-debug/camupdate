// Transaction PIN (4 digits) for spending from the wallet: airtime, data, bills, paying for an order with the wallet,
// sending money to another user, and withdrawals. Guests paying straight through Paystack never go through here.
//   • stored as a salted scrypt hash (optionally peppered with TXN_PIN_PEPPER) — the PIN itself is never kept;
//   • every try is counted BEFORE it is checked (compare-and-swap), so parallel guesses cannot dodge the limit;
//   • 5 wrong tries lock the PIN for 30 minutes; a correct PIN clears the counter;
//   • forgetting it is fixed with a one-time code sent to the email/phone the person verified (see wallet-pin.js).
const crypto = require('crypto');

const MAX_TRIES = 5, LOCK_MIN = 30;
const pepper = () => String(process.env.TXN_PIN_PEPPER || '');
const okFormat = (p) => /^\d{4}$/.test(String(p || ''));
const hash = (pin, salt) => crypto.scryptSync(`${pepper()}|${pin}`, Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1 }).toString('hex');
const WEAK = new Set(['0000', '1111', '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999', '1234', '4321', '0123', '1212', '2580']);

async function getRow(sb, userId) {
  const { data, error } = await sb.from('transaction_pins').select('*').eq('user_id', userId).maybeSingle();
  if (error) throw Object.assign(new Error('transaction_pins table missing? run sql/transaction-pin.sql — ' + error.message), { setup: true });
  return data || null;
}
const hasPin = async (sb, userId) => !!(await getRow(sb, userId));

async function setPin(sb, userId, pin) {
  if (!okFormat(pin)) return { ok: false, status: 400, code: 'PIN_FORMAT', error: 'Your PIN must be exactly 4 digits.' };
  if (WEAK.has(String(pin))) return { ok: false, status: 400, code: 'PIN_WEAK', error: 'That PIN is too easy to guess. Choose another one.' };
  const salt = crypto.randomBytes(16).toString('hex');
  const { error } = await sb.from('transaction_pins').upsert({ user_id: userId, pin_hash: hash(String(pin), salt), salt, failed_attempts: 0, locked_until: null, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
  if (error) throw new Error('could not save PIN: ' + error.message);
  return { ok: true };
}

// Checks a PIN. Returns { ok:true } or { ok:false, status, code, error, attempts_left? }.
async function verify(sb, userId, pin) {
  const bad = (status, code, error, extra = {}) => ({ ok: false, status, code, error, ...extra });
  const row = await getRow(sb, userId);
  if (!row) return bad(428, 'PIN_SETUP_REQUIRED', 'Create a 4-digit transaction PIN to continue.');
  if (row.locked_until && new Date(row.locked_until).getTime() > Date.now()) {
    const m = Math.max(1, Math.ceil((new Date(row.locked_until).getTime() - Date.now()) / 60000));
    return bad(423, 'PIN_LOCKED', `Too many wrong PIN tries. Try again in ${m} minute${m === 1 ? '' : 's'}, or reset your PIN.`, { locked_minutes: m });
  }
  if (!okFormat(pin)) return bad(428, 'PIN_REQUIRED', 'Enter your 4-digit transaction PIN.');

  // count this try first; only then look at the answer
  const tries = (row.locked_until ? 0 : row.failed_attempts) + 1;
  const lockNow = tries >= MAX_TRIES;
  const { data: up } = await sb.from('transaction_pins').update({ failed_attempts: tries, locked_until: lockNow ? new Date(Date.now() + LOCK_MIN * 60000).toISOString() : null })
    .eq('user_id', userId).eq('failed_attempts', row.failed_attempts).select('user_id');
  if (!up || !up.length) return bad(429, 'PIN_BUSY', 'Please try again.');

  const want = Buffer.from(row.pin_hash, 'hex'), got = Buffer.from(hash(String(pin), row.salt), 'hex');
  if (want.length === got.length && crypto.timingSafeEqual(want, got)) {
    await sb.from('transaction_pins').update({ failed_attempts: 0, locked_until: null }).eq('user_id', userId);
    return { ok: true };
  }
  if (lockNow) return bad(423, 'PIN_LOCKED', `Too many wrong PIN tries. Locked for ${LOCK_MIN} minutes — or reset your PIN.`, { locked_minutes: LOCK_MIN });
  const left = MAX_TRIES - tries;
  return bad(403, 'PIN_WRONG', `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.`, { attempts_left: left });
}

// Used by every wallet-spending handler. Returns true when the spend may go ahead; otherwise it has already sent the
// answer (428 PIN_REQUIRED / PIN_SETUP_REQUIRED, 403 PIN_WRONG, 423 PIN_LOCKED) and returns false.
async function gate(sb, user, pin, res) {
  try {
    const r = await verify(sb, user.id, pin);
    if (r.ok) return true;
    const { status, ok, ...body } = r;
    res.status(status).json(body);
    return false;
  } catch (e) {
    console.error('PIN check failed:', e.message);
    res.status(503).json({ error: 'PIN check is being set up. Please try again shortly.', code: 'PIN_SETUP' });
    return false;
  }
}

module.exports = { okFormat, hasPin, setPin, verify, gate, getRow, MAX_TRIES, LOCK_MIN };
