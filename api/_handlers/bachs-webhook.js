// POST /api/webhooks/bachs   (rewritten to /api/paystack-webhook in vercel.json; paystack-webhook.js hands Bachs
// deliveries here, together with the RAW body — Bachs signs the exact bytes)
// Set in Bachs: Developer Portal → Webhooks → Add endpoint → https://www.camplugie.com/api/webhooks/bachs
//   Events: payout.paid, payout.failed (plus payout.created / payout.updated / payout.canceled if offered)
//           collection.succeeded  ← wallet DEPOSITS: a funding checkout paid by bank transfer (one-time account number per payment), see api/_deposit.js
//           checkout.expired      ← closes an unpaid funding checkout
//   then copy the endpoint's signing secret into Vercel as BACHS_WEBHOOK_SECRET.
//
// A webhook is only a NUDGE. We never trust its contents for money: when it names one of OUR payouts we ask Bachs
// (GET /v1/payouts/{id}) and settle from that answer, through the same code the withdraw handler uses.
// Deliveries are at-least-once, so each event id is remembered and handled once; a failure returns 500 so Bachs retries.
const { supabaseAdmin } = require('../_lib');
const B = require('../_bachs');
const P = require('../_payout');
const D = require('../_deposit');
const O = require('../_bachs-orders');

module.exports = async (req, res, raw) => {
  try {
    const v = B.verifyWebhook(raw, req.headers, String(process.env.BACHS_WEBHOOK_SECRET || '').trim());
    if (!v.ok) { console.error('bachs webhook rejected:', v.why); return res.status(401).json({ error: 'Invalid signature' }); }

    let ev; try { ev = JSON.parse(raw.toString('utf8')); } catch (_) { return res.status(400).json({ error: 'Bad JSON' }); }
    const type = String(ev.type || ev.event_type || ev.event || '');
    const eventId = String(ev.id || ev.event_id || '');
    const isDeposit = type === 'collection.succeeded';
    if (type === 'checkout.completed') {   // belt and braces: a completed funding checkout → ask Bachs and credit it (same single-credit path)
      const dd = D.payloadOf(ev);
      const cid = String(D.checkoutIdOf(dd) || dd.id || '');
      if (cid) {
        const sbx = supabaseAdmin();
        const { data: order } = await sbx.from('bachs_checkouts').select('*').eq('checkout_id', cid).maybeSingle();
        if (order && order.status !== 'paid') await D.reconcileCheckout(sbx, order);   // a failure → 500 below → Bachs retries
        const { data: oc } = await sbx.from('bachs_order_checkouts').select('*').eq('checkout_id', cid).maybeSingle();   // an airtime/data/bill order checkout
        if (oc && oc.status !== 'paid') await O.reconcileOrderCheckout(sbx, oc);
      }
      return res.status(200).json({ ok: true });
    }
    if (type === 'checkout.expired') {   // a wallet-funding checkout ran out unpaid → close our row (a late payment still credits via collection.succeeded)
      const dd = D.payloadOf(ev);
      const cid = String(D.checkoutIdOf(dd) || dd.id || '');
      if (cid) { try { const sbe = supabaseAdmin(); await sbe.from('bachs_checkouts').update({ status: 'expired' }).eq('checkout_id', cid).eq('status', 'open'); await sbe.from('bachs_order_checkouts').update({ status: 'expired' }).eq('checkout_id', cid).eq('status', 'open'); } catch (_) {} }
      return res.status(200).json({ ok: true });
    }
    if (!isDeposit && !/^payout\./.test(type)) return res.status(200).json({ ignored: true, ok: true });

    const sb = supabaseAdmin();
    if (eventId) {
      const { data: seen } = await sb.from('bachs_events').select('event_id').eq('event_id', eventId).maybeSingle();
      if (seen) return res.status(200).json({ ok: true, duplicate: true });
    }

    if (isDeposit) {
      // Money IN. The webhook is the source of truth for a deposit (nothing to look up — a transfer cannot be "pending"),
      // and it is credited once per charge_id however many times Bachs redelivers.
      let status = await O.tryOrderPayment(sb, ev, eventId);               // an airtime / data / bill order paid by transfer? (null = not one)
      if (status === null) status = await D.handleCollectionSucceeded(sb, ev, eventId);
      if (eventId) { try { await sb.from('bachs_events').insert({ event_id: eventId, type }); } catch (_) {} }
      return res.status(200).json({ ok: true, status });
    }

    const obj = (ev.data && (ev.data.object || ev.data)) || {};
    const payoutId = String(obj.id || obj.payout_id || obj.payout || '');
    const ref = String(obj.reference || obj.metadata?.reference || '');

    // Which of our rows is it? (a withdrawal, or a super-admin disbursement)
    let kind = null, row = null;
    for (const [k, table] of [['withdrawal', 'wallet_withdrawals'], ['disbursement', 'admin_disbursements']]) {
      if (payoutId) { const { data } = await sb.from(table).select('*').eq('provider_ref', payoutId).maybeSingle(); if (data) { kind = k; row = data; break; } }
      if (ref) { const { data } = await sb.from(table).select('*').eq('reference', ref).maybeSingle(); if (data) { kind = k; row = data; break; } }
    }
    if (!row) return res.status(200).json({ ok: true, ignored: true });   // not ours (or it arrived before we saved its id — the sync settles it)

    let status;
    if (kind === 'withdrawal') {
      if (row.provider && row.provider !== 'bachs') return res.status(200).json({ ok: true, ignored: true });
      // A payout can be returned AFTER it looked paid — check those too.
      status = await P.reconcileWithdrawal(sb, row, { allowSuccess: type === 'payout.failed' || type === 'payout.updated' });
    } else status = await P.reconcileDisbursement(sb, row);

    if (eventId) { try { await sb.from('bachs_events').insert({ event_id: eventId, type }); } catch (_) {} }
    return res.status(200).json({ ok: true, status });
  } catch (err) {
    console.error('bachs-webhook error:', err.message);
    return res.status(500).json({ error: 'retry' });   // 5xx → Bachs redelivers; the daily sweep is the backstop
  }
};
