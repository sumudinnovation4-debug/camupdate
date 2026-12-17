// Shared payout bookkeeping for Bachs — used by the withdraw handler, the super-admin disburse handler, the Bachs
// webhook, and the pending-withdrawal sync. Money rules (unchanged from the Kuda version):
//   • the wallet is only ever refunded ONCE per withdrawal (a marker row is written first), and
//   • it is only refunded when we KNOW the payout failed. "Don't know" stays pending until Bachs settles it —
//     a pending payout is annoying, a double payout is a loss.
// Two modes (BACHS_PAYOUT_MODE):
//   direct  (default) — pay straight from the Camplugie Bachs balance to the user's saved bank account. No Connect, no
//                        per-user Bachs accounts; every job has bachs_account_id = null.
//   connect            — the older 2-step flow through a Bachs connected account per user (needs Connect switched on).
// Bachs-specific rules:
//   • every money call carries a fixed Idempotency-Key derived from our reference, so re-sending the SAME step can
//     never pay twice (Bachs replays the original answer) — but only inside Bachs's idempotency window, so we never
//     replay a step older than REPLAY_WINDOW_MS; anything older is left for a human (logged as CRITICAL);
//   • money moves in 2 steps (platform → user's Bachs account, then account → bank), so a failed payout also
//     SWEEPS the money back to the platform balance.
const { adjustWallet, notifySeller } = require('./_lib');
const B = require('./_bachs');

const directMode = () => String(process.env.BACHS_PAYOUT_MODE || 'direct').trim().toLowerCase() !== 'connect';
const REPLAY_WINDOW_MS = 20 * 60 * 60 * 1000; // stay inside a 24h idempotency window with room to spare
const TABLES = { withdrawal: 'wallet_withdrawals', disbursement: 'admin_disbursements' };

// Keeps the original request/response of every Bachs money call. Table has no RLS policies, so only the service role can read it.
async function audit(sb, { reference, service, response, httpStatus, note }) {
  try { await sb.from('bachs_requests').insert({ reference, service_type: service, http_status: httpStatus ?? null, response: response ?? null, note: note || null }); } catch (_) {}
}
const patch = async (sb, kind, ref, fields) => {
  try { await sb.from(TABLES[kind]).update({ ...fields, updated_at: new Date().toISOString() }).eq('reference', ref); } catch (e) { console.error('payout row update failed:', ref, e.message); }
};

// ── Accounts & destinations ───────────────────────────────────────────────────────────────────────────────────────
const realEmail = (e) => { const x = String(e || '').trim().toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(x) && !x.endsWith('@phone.camplugie.internal') && !x.includes('+') && !x.endsWith('@camplugie.com') ? x : null; };

// The user's Bachs connected account — created on first use. Needs the person's OWN real email (Bachs refuses aliases).
async function getOrCreateAccount(sb, user, name) {
  if (directMode()) return null;   // no connected account needed
  const { data: row } = await sb.from('bachs_accounts').select('account_id').eq('user_id', user.id).maybeSingle();
  if (row && row.account_id) return row.account_id;
  const email = realEmail(user.email);
  if (!email) throw Object.assign(new Error('A real email address is needed on your account to withdraw'), { code: 'NEEDS_EMAIL' });
  const created = await B.createAccount({ email, name, idempotencyKey: `acct:${user.id}` });
  await audit(sb, { reference: `acct:${user.id}`, service: 'CREATE_ACCOUNT', response: created, note: 'ok' });
  if (!created || !created.id) throw new Error('Bachs did not return an account id');
  const { error } = await sb.from('bachs_accounts').upsert({ user_id: user.id, account_id: created.id }, { onConflict: 'user_id' });
  if (error) throw new Error(`could not save Bachs account: ${error.message}`);
  return created.id;
}

// Is that account allowed to be paid out? (payouts capability must be active)
async function requireReady(accountId) {
  if (!accountId) return null;
  const acct = await B.getAccount(accountId);
  const r = B.accountReadiness(acct);
  if (!r.ready) throw Object.assign(new Error(`Bachs account not ready (payouts: ${r.status}${r.due.length ? ', still due: ' + r.due.join(', ') : ''})`), { code: 'ACCOUNT_NOT_READY', due: r.due });
  return acct;
}

// A usable destination for this bank account on this Bachs account. Returns the pd_… id. Polls a few seconds if Bachs is still checking it.
async function makeDestination(sb, accountId, { bankCode, accountNumber, accountName, key }) {
  const d = await B.createDestination(accountId, { bankCode, accountNumber, accountName, idempotencyKey: `dest:${accountId || 'platform'}:${key}` });
  await audit(sb, { reference: `dest:${accountId || 'platform'}:${key}`, service: 'CREATE_DESTINATION', response: d, note: 'ok' });
  if (!d || !d.id) throw new Error('Bachs did not return a destination id');
  let cur = d;
  for (let i = 0; i < 4 && !B.destinationUsable(cur); i++) {
    await new Promise((r) => setTimeout(r, 1500));
    try { cur = await B.getDestination(accountId, d.id); } catch (_) {}
  }
  if (!B.destinationUsable(cur)) throw Object.assign(new Error(`Bachs is still checking this bank account (${cur && (cur.status || cur.state) || 'pending'})`), { code: 'DESTINATION_PENDING' });
  return d.id;
}

// ── Moving the money (idempotent, resumable) ──────────────────────────────────────────────────────────────────────
// Carries a job (withdrawal or disbursement row) as far as it will go. Safe to call again and again.
// Returns { state: 'success' | 'failed' | 'pending', reason? }:
//   failed  → Bachs DEFINITELY refused something (4xx) — nothing is owed to the bank
//   pending → we don't know yet (timeout / 5xx / still processing / too old to replay safely)
async function advance(sb, kind, job) {
  const ref = job.reference;
  const payKobo = Number(job.net_amount != null ? job.net_amount : job.amount_kobo);
  const age = Date.now() - new Date(job.created_at || Date.now()).getTime();
  const canReplay = age < REPLAY_WINDOW_MS;

  // Step 1 — platform balance → the user's Bachs account (connect mode only; direct mode pays from the platform balance)
  if (job.bachs_account_id && !job.transferred) {
    if (!canReplay) { console.error('CRITICAL: transfer outcome unknown and too old to replay safely — check Bachs dashboard for', ref); return { state: 'pending', reason: 'needs manual review' }; }
    try {
      const t = await B.sendToAccount({ accountId: job.bachs_account_id, amountKobo: payKobo, group: ref, idempotencyKey: `xfer:${ref}` });
      await audit(sb, { reference: ref, service: 'TRANSFER_TO_ACCOUNT', response: t, note: 'ok' });
      job.transferred = true; await patch(sb, kind, ref, { transferred: true });
    } catch (e) {
      await audit(sb, { reference: ref, service: 'TRANSFER_TO_ACCOUNT', response: e.raw, httpStatus: e.status, note: e.message });
      return e.unknown ? { state: 'pending', reason: e.message } : { state: 'failed', reason: e.message, error: e };
    }
  }

  // Step 2 — the user's Bachs account → their bank
  if (!job.provider_ref) {
    if (!canReplay) { console.error('CRITICAL: payout outcome unknown and too old to replay safely — check Bachs dashboard for', ref); return { state: 'pending', reason: 'needs manual review' }; }
    try {
      const p = await B.createPayout({ accountId: job.bachs_account_id, destinationId: job.bachs_destination_id, amountKobo: payKobo, reference: ref, idempotencyKey: `payout:${ref}` });
      await audit(sb, { reference: ref, service: 'CREATE_PAYOUT', response: p, note: `status=${p && p.status}` });
      if (p && p.id) { job.provider_ref = p.id; await patch(sb, kind, ref, { provider_ref: p.id, provider_status: String(p.status || '').slice(0, 100) }); }
      const s = B.classifyPayout(p);
      if (s !== 'pending') return s === 'success' ? { state: 'success' } : { state: 'failed', reason: B.payoutFailureText(p) };
      if (!p || !p.id) return { state: 'pending', reason: 'no payout id returned' };
    } catch (e) {
      await audit(sb, { reference: ref, service: 'CREATE_PAYOUT', response: e.raw, httpStatus: e.status, note: e.message });
      return e.unknown ? { state: 'pending', reason: e.message } : { state: 'failed', reason: e.message, error: e };
    }
  }

  // Step 3 — what really happened to it?
  try {
    const p = await B.getPayout(job.bachs_account_id, job.provider_ref, { timeoutMs: 15000 });
    await audit(sb, { reference: ref, service: 'GET_PAYOUT', response: p, note: `status=${p && p.status}` });
    await patch(sb, kind, ref, { last_checked_at: new Date().toISOString(), provider_status: String((p && p.status) || '').slice(0, 100) });
    const s = B.classifyPayout(p);
    if (s === 'success') return { state: 'success' };
    if (s === 'failed') return { state: 'failed', reason: B.payoutFailureText(p) };
  } catch (e) { console.error('payout status query failed:', ref, e.message); }
  return { state: 'pending' };
}

// Takes a failed payout's money back from the user's Bachs account to the platform balance (once).
async function sweepIfNeeded(sb, kind, job) {
  if (!job.transferred || job.swept || !job.bachs_account_id) return;
  try {
    const t = await B.sweepBack({ accountId: job.bachs_account_id, amountKobo: Number(job.net_amount != null ? job.net_amount : job.amount_kobo), group: job.reference, idempotencyKey: `sweep:${job.reference}` });
    await audit(sb, { reference: job.reference, service: 'SWEEP_BACK', response: t, note: 'ok' });
    job.swept = true; await patch(sb, kind, job.reference, { swept: true });
  } catch (e) {
    // Not fatal for the user (they are refunded regardless) — the sync retries it. Money is parked in the user's Bachs account until then.
    await audit(sb, { reference: job.reference, service: 'SWEEP_BACK', response: e.raw, httpStatus: e.status, note: e.message });
    console.error('sweep-back failed (will retry):', job.reference, e.message);
  }
}

// ── Withdrawal endings ────────────────────────────────────────────────────────────────────────────────────────────
async function refundWithdrawal(sb, wd, why) {
  const tag = `[ref:${wd.reference}]`;
  const amount = Math.abs(Number(wd.withdrawal_amount));
  const { data: done } = await sb.from('wallet_transactions').select('id')
    .eq('type', 'refund').eq('user_id', wd.user_id).like('note', `%${tag}%`).limit(1);
  if (!(done && done.length)) {
    const { error: markErr } = await sb.from('wallet_transactions').insert({
      user_id: wd.user_id, type: 'refund', amount_kobo: amount,
      note: `Withdrawal of ₦${(amount / 100).toFixed(2)} could not be completed — money returned to your wallet ${tag}`,
    });
    if (markErr) throw new Error(markErr.message);
    try { await adjustWallet(sb, wd.user_id, amount); }
    catch (e) { await sb.from('wallet_transactions').delete().eq('user_id', wd.user_id).eq('type', 'refund').like('note', `%${tag}%`); throw e; }
    try {
      await notifySeller(sb, { sellerId: wd.user_id, type: 'order', title: 'Withdrawal returned to wallet',
        body: `Your withdrawal of ₦${(amount / 100).toLocaleString('en-NG')} couldn't be completed, so the money is back in your wallet. You can try again.` });
    } catch (_) {}
  }
  try { await sb.from('wallet_withdrawals').update({ status: 'failed', provider_status: String(why || '').slice(0, 200), updated_at: new Date().toISOString() }).eq('reference', wd.reference); } catch (_) {}
  await sweepIfNeeded(sb, 'withdrawal', wd);
  console.error('Withdrawal failed & refunded:', wd.reference, why);
}

async function markSuccess(sb, wd, note) {
  let first = false;
  try {
    const { data } = await sb.from('wallet_withdrawals').update({ status: 'success', provider_status: note || 'success', updated_at: new Date().toISOString() })
      .eq('reference', wd.reference).eq('status', 'pending').select('id');
    first = !!(data && data.length);
  } catch (_) {}
  if (first) {
    const net = Number(wd.net_amount) || 0;
    try { await notifySeller(sb, { sellerId: wd.user_id, type: 'order', title: 'Withdrawal sent 💸', body: `₦${(net / 100).toLocaleString('en-NG')} is on its way to your bank account.` }); } catch (_) {}
  }
}

// ── Disbursement endings (super admin) ────────────────────────────────────────────────────────────────────────────
async function finishDisbursement(sb, d, state, why) {
  if (state === 'success') { await patch(sb, 'disbursement', d.reference, { status: 'success', note: why || 'paid' }); return; }
  if (state === 'failed') {
    await patch(sb, 'disbursement', d.reference, { status: 'failed', note: String(why || 'failed').slice(0, 300) });
    await sweepIfNeeded(sb, 'disbursement', d);
  }
}

// Asks Bachs what really happened to a pending job and settles it. Returns 'success' | 'failed' | 'pending'.
async function reconcileWithdrawal(sb, wd, { allowSuccess = false } = {}) {
  if (!(wd.status === 'pending' || (allowSuccess && wd.status === 'success'))) return wd.status;
  const r = await advance(sb, 'withdrawal', wd);
  if (r.state === 'success') { if (wd.status === 'pending') await markSuccess(sb, wd, 'confirmed by Bachs'); return 'success'; }
  if (r.state === 'failed') { await refundWithdrawal(sb, wd, `Bachs: ${r.reason || 'failed'}`); return 'failed'; }
  return wd.status;
}
async function reconcileDisbursement(sb, d) {
  if (d.status !== 'pending') return d.status;
  const r = await advance(sb, 'disbursement', d);
  if (r.state !== 'pending') await finishDisbursement(sb, d, r.state, r.reason);
  return r.state === 'pending' ? 'pending' : r.state;
}

module.exports = { audit, realEmail, getOrCreateAccount, requireReady, makeDestination, advance, sweepIfNeeded, refundWithdrawal, markSuccess, finishDisbursement, reconcileWithdrawal, reconcileDisbursement, REPLAY_WINDOW_MS };
