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

// Bachs events carry the payment under `data`, but some event versions wrap it once more as `data.object` (the payout events
// already do). Reading only `data` made a wrapped collection.succeeded look like "not a deposit" and it was silently ignored —
// the wallet was never credited. Accept both shapes.
const payloadOf = (ev) => { const d = (ev && ev.data) || {}; return d && typeof d.object === 'object' && d.object ? d.object : d; };
// A funding checkout payment can name its checkout in more than one way (checkout_id, checkout.id, checkout_session_id) and, if
// Bachs leaves the id out, still carries OUR reference (fund_…) or the metadata we set. Reading only `checkout_id` made such an event
// look like "not a checkout" and it was silently ignored — a paid student never got credited. Recognise all of them.
const metaOf = (p) => (p.metadata && typeof p.metadata === 'object' ? p.metadata : null) || (p.checkout && typeof p.checkout === 'object' && p.checkout.metadata) || {};
const refOf = (p) => String(p.reference || (p.checkout && typeof p.checkout === 'object' && p.checkout.reference) || metaOf(p).reference || '');
const checkoutIdOf = (p) => String(p.checkout_id || p.checkout_session_id || (p.checkout && typeof p.checkout === 'object' && (p.checkout.id || p.checkout.checkout_id)) || (p.checkout_session && p.checkout_session.id) || (typeof p.checkout === 'string' ? p.checkout : '') || '');
const isFundingPayment = (p) => !!checkoutIdOf(p) || refOf(p).startsWith('fund_') || metaOf(p).purpose === 'wallet_topup';
// Words Bachs may use for "the money arrived in full". (collection.succeeded itself already says so; a missing status counts too.)
const PAID_WORDS = ['SUCCEEDED', 'SUCCESS', 'COMPLETED', 'PAID'];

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
// If the database function itself fails (missing, outdated, or tripping on a constraint) the same credit is done from here, behind the
// same one-time claim on the deposit row, so a top-up is never left waiting on a database problem. The real error is kept if both fail.
async function creditDeposit(sb, { chargeId, userId, by, resolvedBy }) {
  const { data, error } = await sb.rpc('bachs_credit_deposit', { p_charge_id: chargeId, p_user_id: userId, p_matched_by: by, p_resolved_by: resolvedBy || null });
  if (!error) return String(data || 'credited');
  console.error('bachs_credit_deposit failed, using the fallback:', error.message);
  try { return await creditDepositFallback(sb, { chargeId, userId, by, resolvedBy }); }
  catch (e) { throw new Error(`bachs_credit_deposit failed: ${error.message} | fallback: ${e.message}`); }
}
// The wallet ledger row for a bank-transfer top-up. Normally carries our `reference`; if the database has no `reference` column yet
// (run sql/wallet-reference.sql) the row is written without it, tagged in the note instead, so a top-up is never blocked by the schema.
async function insertTopupLedger(sb, { userId, amountKobo, key }) {
  const ref = `bachs_dep_${key}`;
  let { error } = await sb.from('wallet_transactions').insert({ user_id: userId, type: 'wallet_topup', amount_kobo: amountKobo, note: 'Bank transfer deposit', reference: ref });
  let tagged = false;
  if (error && /reference/i.test(error.message || '')) {
    tagged = true;
    ({ error } = await sb.from('wallet_transactions').insert({ user_id: userId, type: 'wallet_topup', amount_kobo: amountKobo, note: `Bank transfer deposit [ref:dep_${key}]` }));
  }
  const undo = async () => { try { if (tagged) await sb.from('wallet_transactions').delete().eq('user_id', userId).eq('type', 'wallet_topup').like('note', `%[ref:dep_${key}]%`); else await sb.from('wallet_transactions').delete().eq('reference', ref); } catch (_) {} };
  return { error, undo };
}

async function creditDepositFallback(sb, { chargeId, userId, by, resolvedBy }) {
  const { adjustWallet } = require('./_lib');
  const now = new Date().toISOString();
  // Claim first: only ONE caller can flip the row to credited, so a retry / replay / double tap can never credit twice.
  const { data: claimed, error: cErr } = await sb.from('bachs_deposits').update({ status: 'credited', user_id: userId, matched_by: by, resolved_by: resolvedBy || null, review_reason: null, credited_at: now, updated_at: now })
    .eq('charge_id', chargeId).neq('status', 'credited').select('amount_kobo, currency');
  if (cErr) throw new Error(`could not claim deposit: ${cErr.message}`);
  if (!claimed || !claimed.length) return 'already';
  const d = claimed[0];
  const undo = async () => { try { await sb.from('bachs_deposits').update({ status: 'review', credited_at: null, updated_at: new Date().toISOString() }).eq('charge_id', chargeId); } catch (_) {} };
  if (d.currency !== 'NGN' || !(Number(d.amount_kobo) > 0)) { await undo(); throw new Error('bad deposit'); }
  const led = await insertTopupLedger(sb, { userId, amountKobo: d.amount_kobo, key: chargeId });
  if (led.error) { await undo(); throw new Error(`ledger: ${led.error.message}`); }
  try { await adjustWallet(sb, userId, Number(d.amount_kobo)); }
  catch (e) { await led.undo(); await undo(); throw new Error(`wallet: ${e.message}`); }
  return 'credited';
}

const toReview = async (sb, chargeId, reason, suggested) => {
  await sb.from('bachs_deposits').update({
    status: 'review', review_reason: reason, user_id: suggested ? suggested.userId : null, matched_by: suggested ? suggested.by : null,
    updated_at: new Date().toISOString(),
  }).eq('charge_id', chargeId).neq('status', 'credited');
};


// ── Checkout deposits (one-time account number per payment — no code, no narration) ──────────────────────────────
// Wallet funding creates a Bachs checkout (api/_handlers/wallet-fund-checkout.js) restricted to NGN_BANK_TRANSFER. Bachs gives
// that payment its own account number, so the checkout_id / our reference in the webhook already says exactly which student paid.
// The deposit row is keyed by the CHECKOUT (not Bachs's charge id), so the webhook and the "I'm back" sync can both run and
// the wallet is still credited only once (bachs_credit_deposit is atomic per row). Camplugie absorbs Bachs's fee: the student
// is credited the full amount received.
const checkoutKey = (checkoutId) => `checkout_${checkoutId}`;

// Records the deposit, then credits it. userId null → review queue (never guessed). Returns 'credited' | 'already' | 'review'.
async function settleCheckoutDeposit(sb, { checkoutId, reference, userId, amountKobo, settlementKobo, feeKobo, providerChargeId, eventId, bt, forceReview }) {
  const key = checkoutKey(checkoutId);
  const dep = {
    charge_id: key, event_id: eventId || null, checkout_id: checkoutId, reference: reference || null, provider_charge_id: providerChargeId || null,
    amount_kobo: amountKobo, currency: 'NGN', settlement_kobo: settlementKobo || null, fee_kobo: feeKobo || null,
    sender_name: (bt && bt.sender_name) || null, sender_bank: (bt && bt.sender_bank) || null, sender_bank_code: (bt && bt.sender_bank_code) || null,
    sender_account_number: (bt && bt.sender_account_number) || null, narration: null, session_id: (bt && bt.session_id) || null,
    user_id: userId || null,
  };
  const { error: insErr } = await sb.from('bachs_deposits').upsert(dep, { onConflict: 'charge_id', ignoreDuplicates: true });
  if (insErr) throw new Error(`Could not record checkout deposit: ${insErr.message}`);
  const { data: row, error: rowErr } = await sb.from('bachs_deposits').select('*').eq('charge_id', key).maybeSingle();
  if (rowErr || !row) throw new Error(`Could not read checkout deposit back: ${rowErr ? rowErr.message : 'missing'}`);
  if (row.status === 'credited') { await markCheckout(sb, checkoutId, 'paid'); return 'already'; }
  if (row.status === 'review') return 'review';

  // The student is known from OUR OWN checkout (or the signed metadata we set), so the money is credited at once — nothing waits for an
  // admin. Only a payment we cannot tie to any student goes to review. (forceReview / limits are deliberately not applied here: a
  // checkout is capped at BACHS_CHECKOUT_MAX_NAIRA, far under Bachs's deposit limits.)
  if (!userId) { await toReview(sb, key, 'no_match'); await markCheckout(sb, checkoutId, 'review'); return 'review'; }
  const out = await creditDeposit(sb, { chargeId: key, userId, by: 'checkout' });
  await markCheckout(sb, checkoutId, 'paid');
  return out;
}
async function markCheckout(sb, checkoutId, status) {
  const patch = { status }; if (status === 'paid') patch.paid_at = new Date().toISOString();
  try { await sb.from('bachs_checkouts').update(patch).eq('checkout_id', checkoutId).neq('status', 'paid'); } catch (_) {}
}

// A verified collection.succeeded that carries a checkout_id. Not ours (some other checkout) → 'ignored'.
async function handleCheckoutPayment(sb, ev, eventId) {
  const p = payloadOf(ev);
  const meta = metaOf(p);
  const reference = refOf(p);
  let checkoutId = checkoutIdOf(p);

  let order = null;
  if (checkoutId) ({ data: order } = await sb.from('bachs_checkouts').select('*').eq('checkout_id', checkoutId).maybeSingle());
  if (!order && reference) ({ data: order } = await sb.from('bachs_checkouts').select('*').eq('reference', reference).maybeSingle());
  if (!checkoutId && order) checkoutId = String(order.checkout_id);
  if (!checkoutId && reference) checkoutId = reference;                       // Bachs sent no checkout id: key the deposit by OUR reference
  if (!checkoutId && p.charge_id) checkoutId = `charge_${p.charge_id}`;
  const ours = !!order || reference.startsWith('fund_') || meta.purpose === 'wallet_topup';
  if (!ours || !checkoutId) { console.log('collection.succeeded for a checkout that is not a wallet top-up — ignored:', checkoutId, reference); return 'ignored'; }
  // Bachs's data.status: SUCCEEDED (full amount) | OVERPAID (more arrived: credit what arrived) | ACCEPTED (taken on other terms: a person decides).
  let st = String(p.status || 'SUCCEEDED').toUpperCase();
  if (PAID_WORDS.includes(st)) st = 'SUCCEEDED';
  if (!['SUCCEEDED', 'OVERPAID', 'ACCEPTED'].includes(st)) { console.error('checkout deposit with status', st, 'ignored:', checkoutId); return 'ignored'; }
  if (String(p.currency || '').toUpperCase() !== 'NGN') { console.error('checkout deposit in an unsupported currency ignored:', p.charge_id, p.currency); return 'ignored'; }
  const amount = koboFromDecimal(st === 'OVERPAID' ? (p.received_amount || p.amount) : p.amount);
  if (!amount) throw new Error(`CRITICAL: unusable checkout deposit (checkout_id=${checkoutId}, amount=${p.amount})`);

  // Who paid: our own row first; else the user_id WE put in the metadata (the webhook is signature-verified) if that user exists.
  let userId = order ? order.user_id : null;
  if (!userId && meta.user_id) { const { data: pr } = await sb.from('profiles').select('id').eq('id', String(meta.user_id)).maybeSingle(); if (pr) userId = pr.id; }
  let guessed = null;
  if (!userId) { guessed = await guessCheckoutOwner(sb, { amountKobo: amount, at: Date.now() }); if (guessed) userId = guessed.user_id; }
  if (order && Number(order.amount_kobo) !== amount) console.error(`checkout ${checkoutId}: asked for ${order.amount_kobo} kobo, Bachs collected ${amount} — crediting what was collected`);

  const bt = p.payment_method_details && p.payment_method_details.bank_transfer;
  const settled = await settleCheckoutDeposit(sb, {
    checkoutId, reference, userId, amountKobo: amount, settlementKobo: koboFromDecimal(p.settlement_amount), feeKobo: koboFromDecimal(p.processing_fee),
    providerChargeId: p.charge_id ? String(p.charge_id) : null, eventId, bt, forceReview: st === 'ACCEPTED' && !(order && amount >= Number(order.amount_kobo)) ? 'accepted_other_terms' : null,   // ACCEPTED but the full requested amount arrived on OUR own checkout → credit; anything else → a person decides
  });
  if (guessed && (settled === 'credited' || settled === 'already')) await markCheckout(sb, guessed.checkout_id, 'paid');
  return settled;
}

// A top-up an earlier version parked in the review queue as 'accepted_other_terms' although the full requested amount arrived on the
// student's own checkout: release it (same atomic credit, so it can only happen once). Anything else stays for a person.
// Bachs's payment notice sometimes carries no checkout id / reference / metadata that matches OUR top-up row, so nobody can be named.
// But a checkout's one-time account number only exists for the exact amount we asked for, for ~30 minutes, and only the student who
// started it was given it. So: an unpaid checkout of THIS exact amount, started shortly before the money arrived, by exactly ONE student
// (several checkouts by the same student are fine; two different students with the same amount in the window → a person decides).
// Returns the oldest such checkout row, or null.
async function guessCheckoutOwner(sb, { amountKobo, at }) {
  const t = new Date(at || Date.now()).getTime();
  const { data: rows } = await sb.from('bachs_checkouts').select('*').eq('amount_kobo', amountKobo).neq('status', 'paid').limit(50);
  const near = (rows || []).filter((r) => { const c = new Date(r.created_at).getTime(); return c <= t + 5 * 60000 && c >= t - 180 * 60000; });
  if (!near.length || new Set(near.map((r) => r.user_id)).size !== 1) return null;
  return near.sort((x, y) => new Date(x.created_at) - new Date(y.created_at))[0];
}

async function releaseHeldCheckout(sb, order) {
  const key = checkoutKey(order.checkout_id);
  const { data: row } = await sb.from('bachs_deposits').select('*').eq('charge_id', key).maybeSingle();
  if (row && row.status === 'credited') { await markCheckout(sb, order.checkout_id, 'paid'); return 'paid'; }
  if (row && (row.status !== 'review' || row.review_reason === 'no_match')) return 'review';
  if (row && row.user_id && row.user_id !== order.user_id) return 'review';
  if (row) { await creditDeposit(sb, { chargeId: key, userId: order.user_id, by: 'checkout' }); await markCheckout(sb, order.checkout_id, 'paid'); return 'paid'; }
  // No deposit record at all but our checkout row says the payment arrived and was held: credit it straight from the checkout row.
  const { data: claimed } = await sb.from('bachs_checkouts').update({ status: 'paid', paid_at: new Date().toISOString() }).eq('checkout_id', order.checkout_id).eq('status', 'review').select('checkout_id');
  if (!claimed || !claimed.length) return 'review';
  const { adjustWallet } = require('./_lib');
  const led = await insertTopupLedger(sb, { userId: order.user_id, amountKobo: order.amount_kobo, key });
  if (led.error) { await sb.from('bachs_checkouts').update({ status: 'review', paid_at: null }).eq('checkout_id', order.checkout_id); throw new Error(`ledger: ${led.error.message}`); }
  try { await adjustWallet(sb, order.user_id, Number(order.amount_kobo)); }
  catch (e) { await led.undo(); await sb.from('bachs_checkouts').update({ status: 'review', paid_at: null }).eq('checkout_id', order.checkout_id); throw new Error(`wallet: ${e.message}`); }
  return 'paid';
}
// Releases EVERY checkout top-up an earlier version parked for a person (optionally only one student's), whatever the reason.
// Two passes: (1) our checkout rows marked "review", (2) the held deposit records themselves (what Control Centre → Deposits lists)
// that belong to a checkout and already carry a student. Returns { n, errors }.
async function releaseAllHeldCheckouts(sb, userId) {
  let n = 0; const errors = [];
  const guard = async (label, fn) => { try { if ((await fn()) === 'paid') n++; } catch (e) { console.error('release failed:', label, e.message); errors.push(String(e.message).slice(0, 300)); } };
  let q = sb.from('bachs_checkouts').select('*').eq('status', 'review');
  if (userId) q = q.eq('user_id', userId);
  const { data: rows } = await q.limit(200);
  for (const o of rows || []) await guard(o.checkout_id, () => releaseHeldCheckout(sb, o));

  let dq = sb.from('bachs_deposits').select('charge_id, user_id, checkout_id, review_reason').eq('status', 'review').not('checkout_id', 'is', null).not('user_id', 'is', null);
  if (userId) dq = dq.eq('user_id', userId);
  const { data: held } = await dq.limit(200);
  for (const d of held || []) await guard(d.charge_id, async () => {
    const out = await creditDeposit(sb, { chargeId: d.charge_id, userId: d.user_id, by: 'checkout' });
    await markCheckout(sb, d.checkout_id, 'paid');
    return out === 'credited' || out === 'already' ? 'paid' : out;
  });
  // (3) held payments that could not be tied to ANY student ("could not tell which student"): match them to the student's own checkout.
  const { data: lost } = await sb.from('bachs_deposits').select('charge_id, amount_kobo, created_at, currency').eq('status', 'review').eq('review_reason', 'no_match').not('checkout_id', 'is', null).limit(200);
  for (const d of lost || []) await guard(d.charge_id, async () => {
    if (String(d.currency || 'NGN') !== 'NGN') return 'review';
    const owner = await guessCheckoutOwner(sb, { amountKobo: Number(d.amount_kobo), at: d.created_at });
    if (!owner) return 'review';
    const out = await creditDeposit(sb, { chargeId: d.charge_id, userId: owner.user_id, by: 'checkout' });
    await markCheckout(sb, owner.checkout_id, 'paid');
    return out === 'credited' || out === 'already' ? 'paid' : out;
  });
  return { n, errors };
}

// "I'm back" sync / safety net: ask Bachs about a checkout we think is still open. Returns its status as our row words it.
// Bachs's checkout object has status open | completed | expired | cancelled and the payment under `charge`. We are tolerant about
// the exact shape: a `completed` checkout is a collected payment; the amount comes from the charge when it is there, otherwise
// from what we asked for (a fixed-price checkout only completes when that amount arrived).
async function reconcileCheckout(sb, order) {
  if (order.status === 'review') return releaseHeldCheckout(sb, order);
  const raw = (await B.getCheckout(order.checkout_id)) || {};
  const c = !raw.status && raw.data && typeof raw.data === 'object' ? raw.data : raw;   // tolerate a { data: {…} } wrapper
  const st = String(c.status || '').toLowerCase();
  const ch = c.charge || c.payment || null;
  const chSt = String((ch && ch.status) || '').toLowerCase();
  const paid = ['completed', 'complete', 'paid', 'succeeded', 'success'].includes(st) || ['succeeded', 'success', 'completed', 'paid', 'overpaid'].includes(chSt);
  if (!paid) {
    if (st === 'expired' || st === 'cancelled' || st === 'canceled') { await sb.from('bachs_checkouts').update({ status: 'expired' }).eq('checkout_id', order.checkout_id).eq('status', 'open'); return 'expired'; }
    return 'open';
  }
  if (chSt === 'accepted') return 'open';   // other terms: wait for the webhook / a person
  const cur = String((ch && ch.currency) || c.currency || 'NGN').toUpperCase();
  if (cur !== 'NGN') { console.error('reconcile: checkout', order.checkout_id, 'is not NGN:', cur); return 'open'; }
  const amount = koboFromDecimal(ch && (ch.received_amount || ch.amount)) || koboFromDecimal(c.amount) || Number(order.amount_kobo);
  if (!amount) return 'open';
  const bt = ch && ch.payment_method_details && ch.payment_method_details.bank_transfer;
  const out = await settleCheckoutDeposit(sb, {
    checkoutId: order.checkout_id, reference: order.reference, userId: order.user_id, amountKobo: amount,
    settlementKobo: koboFromDecimal(ch && ch.settlement_amount), feeKobo: koboFromDecimal(ch && ch.processing_fee),
    providerChargeId: (ch && (ch.charge_id || ch.payment_id || ch.id)) || null, eventId: null, bt,
  });
  return out === 'review' ? 'review' : 'paid';
}

// ── The webhook ────────────────────────────────────────────────────────────────────────────────────────────────────
// `ev` is a verified collection.succeeded event. Returns a short status string; throws on anything that should make
// Bachs retry (database trouble, Bachs unreachable). Safe to call again with the same event.
async function handleCollectionSucceeded(sb, ev, eventId) {
  const p = payloadOf(ev);
  if (isFundingPayment(p)) return handleCheckoutPayment(sb, ev, eventId);   // wallet funding checkout: one-time account number per payment
  const bt = p.payment_method_details && p.payment_method_details.bank_transfer;
  const vaEv = bt && bt.virtual_account;
  // Anything that is not a permanent virtual-account deposit is not ours to credit here.
  if (!bt || !vaEv || vaEv.type !== 'permanent') { console.warn('collection.succeeded ignored (not a checkout and not our permanent account). payload keys:', Object.keys(p).join(',')); return 'ignored'; }
  if (!PAID_WORDS.includes(String(p.status || 'SUCCEEDED').toUpperCase())) return 'ignored';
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
  payloadOf, checkoutIdOf, metaOf, refOf, koboFromDecimal, ensureVirtualAccount, getOrCreateDepositCode, codesIn, matchDeposit, overLimit,
  creditDeposit, handleCollectionSucceeded, handleCheckoutPayment, reconcileCheckout, settleCheckoutDeposit, guessCheckoutOwner, releaseHeldCheckout, releaseAllHeldCheckouts, payerKey, singleLimitKobo, dailyLimitKobo,
};
