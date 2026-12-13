// Shared withdrawal bookkeeping for Kuda payouts — used by the withdraw handler, the Kuda webhook, and the
// pending-withdrawal sync. Money rules:
//   • the wallet is only ever refunded ONCE per withdrawal (a marker row is written first), and
//   • it is only refunded when we KNOW the transfer failed. "Don't know" stays pending until a Kuda status
//     query settles it — a pending payout is annoying, a double payout is a loss.
const { adjustWallet, notifySeller } = require('./_lib');
const { transferStatus } = require('./_kuda');

// Keeps the original request/response of every Kuda money call (Kuda's own advice). Table has no RLS policies,
// so only the service role can read it. Best effort — never blocks a withdrawal.
async function audit(sb, { reference, service, response, httpStatus, note }) {
  try {
    await sb.from('kuda_requests').insert({ reference, service_type: service, http_status: httpStatus ?? null, response: response ?? null, note: note || null });
  } catch (_) {}
}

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

// Asks Kuda what really happened to a withdrawal and settles it. Returns 'success' | 'failed' | 'pending'.
async function reconcileWithdrawal(sb, wd, { allowSuccess = false, timeoutMs } = {}) {
  if (!(wd.status === 'pending' || (allowSuccess && wd.status === 'success'))) return wd.status;
  let t;
  try { t = await transferStatus(wd.reference, { timeoutMs }); }
  catch (e) { console.error('Kuda status query failed:', wd.reference, e.message); return wd.status; }
  await audit(sb, { reference: wd.reference, service: 'TRANSACTION_STATUS_QUERY', response: t.r.raw, httpStatus: t.r.httpStatus, note: t.state });
  try { await sb.from('wallet_withdrawals').update({ last_checked_at: new Date().toISOString() }).eq('reference', wd.reference); } catch (_) {}
  if (t.state === 'success') { if (wd.status === 'pending') await markSuccess(sb, wd, 'confirmed by status query'); return 'success'; }
  if (t.state === 'failed') { await refundWithdrawal(sb, wd, `status query: ${t.r.code || t.r.message || 'failed'}`); return 'failed'; }
  return wd.status; // still pending / unknown — leave it, try again later
}

module.exports = { audit, refundWithdrawal, markSuccess, reconcileWithdrawal };
