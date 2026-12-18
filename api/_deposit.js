// Wallet deposits through the Camplugie Bachs VIRTUAL ACCOUNT — the only way money comes in through Bachs.
//
// How it works (Bachs docs: guides/virtual-accounts/overview):
//   • Camplugie has ONE permanent NGN account number at Bachs (not one per student). Anyone can bank-transfer to it.
//   • Each transfer arrives as a `collection.succeeded` webhook (checkout_id = null, virtual_account.type = "permanent").
//     The webhook is the source of truth — there is no client-side event and no "top up" API.
//   • Bachs does not say WHICH student paid, so we match. Every user has a personal deposit CODE (CP7K2M9Q) to put in the
//     transfer narration. Order: 1) code in the narration, 2) a sender bank account already tied to exactly one user,
//     3) otherwise → review queue (never guessed).
//   • Nothing is credited that Bachs may be holding: a deposit over the single / daily limit goes to review too.
//   • Crediting is one Postgres function (bachs_credit_deposit) — atomic and keyed by charge_id, so it happens once.
const crypto = require('crypto');
const B = require('./_bachs');

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no I, L, O, 0, 1 — easy to read out and type

// "250000.00" → 25000000 (kobo). Integer maths on the decimal string; null if it is not a plain amount.
function koboFromDecimal(v) {
  const m = /^(\d{1,15})(?:\.(\d{1,2}))?$/.exec(String(v == null ? '' : v).trim());
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0') || 0);
}
const nairaLimitKobo = (name, dflt) => { const n = Number(String(process.env[name] || '').trim()); return Math.round((n > 0 ? n : dflt) * 100); };
// Bachs's default limits are NGN 5,000,000 for one deposit and for a UTC day. Match yours if Bachs raised them.
const singleLimitKobo = () => nairaLimitKobo('BACHS_DEPOSIT_LIMIT_NAIRA', 5000000);
const dailyLimitKobo = () => nairaLimitKobo('BACHS_DEPOSIT_DAILY_LIMIT_NAIRA', 5000000);

// ── The virtual account ──────────────────────────────────────────────────────────────────────────────────────────
const shape = (r) => ({ id: r.va_id || r.id, account_number: r.account_number, account_name: r.account_name, bank_name: r.bank_name, bank_code: r.bank_code, status: r.status });

// Get (or create, the first time) the platform's NGN virtual account. Cached in bachs_virtual_accounts per mode, so a
// sandbox number can never be shown once the live key is in.
async function ensureVirtualAccount(sb, currency = 'NGN') {
  const live = B.isLive();
  const { data: row, error } = await sb.from('bachs_virtual_accounts').select('*').eq('currency', currency).eq('live', live).maybeSingle();
  if (error) throw new Error(`Could not read virtual account cache: ${error.message}`);
  if (row) return shape(row);

  let va = null;
  try { va = B.normalizeVirtualAccount(await B.getVirtualAccount(currency)); }
  catch (e) { if (!(e && e.name === 'BachsError' && e.status === 404)) throw e; }   // 404 = no number yet → create it
  if (!va) va = B.normalizeVirtualAccount(await B.createVirtualAccount({ currency, bankCode: String(process.env.BACHS_VA_BANK_CODE || '').trim() || undefined }));
  if (!va) throw new B.BachsError('Bachs did not return an account number', { unknown: true });

  const { error: upErr } = await sb.from('bachs_virtual_accounts').upsert({
    currency, live, va_id: va.id, account_number: va.account_number, account_name: va.account_name,
    bank_name: va.bank_name, bank_code: va.bank_code, status: va.status,
  }, { onConflict: 'currency,live' });
  if (upErr) console.error('virtual account cache write failed:', upErr.message);   // not fatal: we simply ask Bachs again next time
  return va;
}

// ── Deposit codes ──────────────────────────────────────────────────────────────────────────────────────────────────
const newCode = () => 'CP' + Array.from({ length: 6 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');

async function getOrCreateDepositCode(sb, userId) {
  for (let i = 0; i < 6; i++) {
    const { data: row } = await sb.from('deposit_codes').select('code').eq('user_id', userId).maybeSingle();
    if (row && row.code) return row.code;
    const { error } = await sb.from('deposit_codes').insert({ user_id: userId, code: newCode() });
    if (error && !/duplicate|unique|23505/i.test(error.message || '')) throw new Error(`Could not create deposit code: ${error.message}`);
    // duplicate = the user row raced us, or (very rarely) the code collided → read / try a new one
  }
  throw new Error('Could not create a deposit code');
}

// ── Matching ───────────────────────────────────────────────────────────────────────────────────────────────────────
const payerKey = (bankCode, acct) => (acct ? `${String(bankCode || '')}:${String(acct)}` : null);

// Looks for deposit codes inside the narration (banks add spaces, dashes and their own words — only letters+digits count).
function codesIn(narration) {
  const norm = String(narration || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const found = new Set();
  for (let i = 0; i + 8 <= norm.length; i++) {
    if (norm[i] === 'C' && norm[i + 1] === 'P' && /^CP[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{6}$/.test(norm.slice(i, i + 8))) found.add(norm.slice(i, i + 8));
  }
  return [...found];
}

// → { userId, by } | { review: reason } | null (nothing matched)
async function matchDeposit(sb, dep) {
  const codes = codesIn(dep.narration);
  if (codes.length) {
    const { data: rows } = await sb.from('deposit_codes').select('user_id, code').in('code', codes);
    const users = [...new Set((rows || []).map((r) => r.user_id))];
    if (users.length === 1) return { userId: users[0], by: 'code' };
    if (users.length > 1) return { review: 'ambiguous_code' };
  }
  const key = payerKey(dep.sender_bank_code, dep.sender_account_number);
  if (key && String(process.env.BACHS_DEPOSIT_PAYER_MATCH || '').trim().toLowerCase() !== 'off') {
    const { data: rows } = await sb.from('deposit_payers').select('user_id').eq('payer_key', key);
    const users = [...new Set((rows || []).map((r) => r.user_id))];
    if (users.length === 1) return { userId: users[0], by: 'payer' };
    if (users.length > 1) return { review: 'ambiguous_payer' };
  }
  return null;
}

// Bachs holds a deposit over its single or daily limit for manual review but STILL sends the webhook straight away (and
// says nothing about it) — so crediting those blindly would let a student withdraw money we don't have yet.
async function overLimit(sb, dep) {
  if (dep.amount_kobo > singleLimitKobo()) return 'over_limit';
  const startOfDay = new Date(); startOfDay.setUTCHours(0, 0, 0, 0);
  const { data: today } = await sb.from('bachs_deposits').select('amount_kobo').gte('created_at', startOfDay.toISOString()).neq('charge_id', dep.charge_id).limit(5000);
  const soFar = (today || []).reduce((n, r) => n + Number(r.amount_kobo || 0), 0);
  return soFar + dep.amount_kobo > dailyLimitKobo() ? 'over_daily_limit' : null;
}

// Credits through the database function. Returns 'credited' | 'already'.
async function creditDeposit(sb, { chargeId, userId, by, resolvedBy }) {
  const { data, error } = await sb.rpc('bachs_credit_deposit', { p_charge_id: chargeId, p_user_id: userId, p_matched_by: by, p_resolved_by: resolvedBy || null });
  if (error) throw new Error(`bachs_credit_deposit failed: ${error.message}`);
  return String(data || 'credited');
}

const toReview = async (sb, chargeId, reason, suggested) => {
  await sb.from('bachs_deposits').update({
    status: 'review', review_reason: reason, user_id: suggested ? suggested.userId : null, matched_by: suggested ? suggested.by : null,
    updated_at: new Date().toISOString(),
  }).eq('charge_id', chargeId).neq('status', 'credited');
};

// ── The webhook ────────────────────────────────────────────────────────────────────────────────────────────────────
// `ev` is a verified collection.succeeded event. Returns a short status string; throws on anything that should make
// Bachs retry (database trouble, Bachs unreachable). Safe to call again with the same event.
async function handleCollectionSucceeded(sb, ev, eventId) {
  const p = ev.data || {};
  const bt = p.payment_method_details && p.payment_method_details.bank_transfer;
  const vaEv = bt && bt.virtual_account;
  // A checkout payment (checkout_id set), or anything that is not a permanent virtual-account deposit, is not ours to credit here.
  if (p.checkout_id || !bt || !vaEv || vaEv.type !== 'permanent') return 'ignored';
  if (String(p.status || '').toUpperCase() !== 'SUCCEEDED') return 'ignored';
  if (String(p.currency || '').toUpperCase() !== 'NGN') { console.error('deposit in an unsupported currency ignored:', p.charge_id, p.currency); return 'ignored'; }

  const chargeId = String(p.charge_id || (eventId ? `evt_${eventId}` : ''));
  const amount = koboFromDecimal(p.amount);
  if (!chargeId || !amount) throw new Error(`CRITICAL: unusable deposit (charge_id=${p.charge_id}, amount=${p.amount})`);

  const dep = {
    charge_id: chargeId, event_id: eventId || null, amount_kobo: amount, currency: 'NGN',
    settlement_kobo: koboFromDecimal(p.settlement_amount), fee_kobo: koboFromDecimal(p.processing_fee),
    sender_name: bt.sender_name || null, sender_bank: bt.sender_bank || null, sender_bank_code: bt.sender_bank_code || null,
    sender_account_number: bt.sender_account_number || null, narration: bt.narration || null, session_id: bt.session_id || null,
  };
  // Record it FIRST (a second delivery of the same charge changes nothing), then settle from what is stored.
  const { error: insErr } = await sb.from('bachs_deposits').upsert(dep, { onConflict: 'charge_id', ignoreDuplicates: true });
  if (insErr) throw new Error(`Could not record deposit: ${insErr.message}`);
  const { data: row, error: rowErr } = await sb.from('bachs_deposits').select('*').eq('charge_id', chargeId).maybeSingle();
  if (rowErr || !row) throw new Error(`Could not read deposit back: ${rowErr ? rowErr.message : 'missing'}`);
  if (row.status === 'credited') return 'already';
  if (row.status === 'review') return 'review';   // a person decides; a redelivery must not reshuffle it

  // Is this really OUR number? (If not — e.g. a connected account's — never credit our students; a person looks.)
  const ours = await ensureVirtualAccount(sb);
  const sameNumber = String(vaEv.account_number || '') === String(ours.account_number);
  const sameId = !!(vaEv.id && ours.id && String(vaEv.id) === String(ours.id));
  if (!sameNumber && !sameId) { await toReview(sb, chargeId, 'other_account'); return 'review'; }

  const hit = await matchDeposit(sb, dep);
  const hold = await overLimit(sb, dep);
  if (hold) { await toReview(sb, chargeId, hold, hit && hit.userId ? hit : null); return 'review'; }
  if (!hit || hit.review) { await toReview(sb, chargeId, hit ? hit.review : 'no_match'); return 'review'; }

  const out = await creditDeposit(sb, { chargeId, userId: hit.userId, by: hit.by });
  // Remember the sender's account for next time — only when the narration code proved who they are.
  const key = payerKey(dep.sender_bank_code, dep.sender_account_number);
  if (out === 'credited' && hit.by === 'code' && key) {
    try { await sb.from('deposit_payers').upsert({ payer_key: key, user_id: hit.userId, sender_name: dep.sender_name }, { onConflict: 'payer_key,user_id', ignoreDuplicates: true }); } catch (_) {}
  }
  return out;
}

module.exports = {
  koboFromDecimal, ensureVirtualAccount, getOrCreateDepositCode, codesIn, matchDeposit, overLimit,
  creditDeposit, handleCollectionSucceeded, payerKey, singleLimitKobo, dailyLimitKobo,
};
