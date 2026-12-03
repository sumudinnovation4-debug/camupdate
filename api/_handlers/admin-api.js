// POST /api/admin/<action>      (Authorization: Bearer <signed-in user's token>)
//
// The Control Centre (console.html) talks ONLY to this file. Every request is checked on the
// server: the caller must be a real signed-in admin, powerful actions need a SUPER admin, and
// every change is written to admin_audit_log. The browser never gets direct write access.
const {
  supabaseAdmin, setCors, paystack, adjustWallet, notifySeller, pushToUsers,
} = require('../_lib');

const SUPER_EMAILS = () => String(process.env.SUPER_ADMIN_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const PAGE = 25;
const clean = (q) => String(q || '').replace(/[%,()*\\]/g, ' ').trim().slice(0, 60);
const naira = (k) => '₦' + (k / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function audit(sb, ctx, action, targetType, targetId, details) {
  try {
    await sb.from('admin_audit_log').insert({
      admin_id: ctx.user.id, admin_email: ctx.profile.email || ctx.user.email || null,
      action, target_type: targetType || null, target_id: targetId ? String(targetId) : null, details: details || {},
    });
  } catch (e) { console.error('audit log failed (is sql/admin-control-centre.sql applied?):', e.message); }
}

async function count(sb, table, mod) {
  try {
    let q = sb.from(table).select('id', { count: 'exact', head: true });
    if (mod) q = mod(q);
    const { count: c, error } = await q;
    return error ? null : (c ?? 0);
  } catch (_) { return null; }
}

async function getSetting(sb, key, fallback) {
  try {
    const { data } = await sb.from('app_settings').select('value').eq('key', key).maybeSingle();
    return data && data.value !== undefined && data.value !== null ? data.value : fallback;
  } catch (_) { return fallback; }
}

const need = (cond, msg) => { if (!cond) throw new HttpError(400, msg); };

const actions = {
  // ------------------------------------------------------------------ who am I
  async me(ctx) {
    return { id: ctx.user.id, email: ctx.profile.email, name: ctx.profile.full_name || ctx.profile.username, super: ctx.isSuper };
  },

  // ------------------------------------------------------------------ overview
  async overview({ sb, isSuper }) {
    const now = Date.now(), d7 = new Date(now - 7 * 864e5).toISOString(), d14 = new Date(now - 14 * 864e5).toISOString();
    const [users, users7, banned, listings, posts, groups, reportsOpen, disputesOpen, ambPending, runnersPending, feedbackCount] = await Promise.all([
      count(sb, 'profiles'), count(sb, 'profiles', q => q.gte('created_at', d7)), count(sb, 'profiles', q => q.eq('is_banned', true)),
      count(sb, 'listings', q => q.eq('is_available', true)), count(sb, 'posts'), count(sb, 'groups'),
      count(sb, 'reports', q => q.eq('status', 'open')), count(sb, 'swift_disputes', q => q.eq('status', 'open')),
      count(sb, 'ambassadors', q => q.eq('status', 'pending')), count(sb, 'swift_runner_applications', q => q.eq('status', 'pending')),
      count(sb, 'feedback'),
    ]);

    // orders: last 5,000 of each kind is plenty for headline numbers (flagged if capped)
    const orders = [];
    let capped = false;
    for (const [kind, table] of [['escrow', 'escrow_orders'], ['food', 'food_orders']]) {
      const { data } = await sb.from(table).select('amount_kobo,status,created_at').order('created_at', { ascending: false }).limit(5000);
      if (data && data.length === 5000) capped = true;
      (data || []).forEach(o => orders.push({ ...o, kind }));
    }
    const unpaid = new Set(['awaiting_payment', 'cancelled', 'canceled', 'expired']);
    const paid = orders.filter(o => !unpaid.has(o.status));
    const byStatus = {};
    orders.forEach(o => { byStatus[`${o.kind}:${o.status}`] = (byStatus[`${o.kind}:${o.status}`] || 0) + 1; });
    const gmv = paid.reduce((s, o) => s + (o.amount_kobo || 0), 0);

    // 14-day series
    const days = [];
    for (let i = 13; i >= 0; i--) days.push(new Date(now - i * 864e5).toISOString().slice(0, 10));
    const sOrders = Object.fromEntries(days.map(d => [d, 0])), sGmv = Object.fromEntries(days.map(d => [d, 0])), sUsers = Object.fromEntries(days.map(d => [d, 0]));
    paid.forEach(o => { const d = String(o.created_at).slice(0, 10); if (d in sOrders) { sOrders[d]++; sGmv[d] += o.amount_kobo || 0; } });
    const { data: newUsers } = await sb.from('profiles').select('created_at').gte('created_at', d14).order('created_at', { ascending: false }).limit(5000);
    (newUsers || []).forEach(u => { const d = String(u.created_at).slice(0, 10); if (d in sUsers) sUsers[d]++; });

    const out = {
      counts: { users, users7, banned, listings, posts, groups, reportsOpen, disputesOpen, ambPending, runnersPending, feedbackCount, orders: orders.length, paidOrders: paid.length },
      gmv_kobo: gmv, commission_kobo: Math.round(gmv * 0.05), ordersCapped: capped, byStatus,
      series: { days, orders: days.map(d => sOrders[d]), gmv_kobo: days.map(d => sGmv[d]), users: days.map(d => sUsers[d]) },
    };

    if (isSuper) {
      // Money we owe users (their in-app wallets) vs. what Paystack actually holds.
      let owed = 0, wallets = 0;
      for (let p = 0; p < 40; p++) {
        const { data } = await sb.from('wallets').select('balance_kobo').range(p * 1000, p * 1000 + 999);
        if (!data || !data.length) break;
        data.forEach(w => { owed += w.balance_kobo || 0; wallets++; });
        if (data.length < 1000) break;
      }
      out.wallets = { owed_kobo: owed, count: wallets };
      try { const b = await paystack('/balance'); out.paystack_balance = (b.data || []).map(x => ({ currency: x.currency, balance_kobo: x.balance })); }
      catch (e) { out.paystack_error = e.message; }
    }
    return out;
  },

  // ------------------------------------------------------------------ users
  async users({ sb, body }) {
    const page = Math.max(0, parseInt(body.page, 10) || 0), q = clean(body.q);
    let query = sb.from('profiles').select('*', { count: 'exact' }).order('created_at', { ascending: false }).range(page * PAGE, page * PAGE + PAGE - 1);
    if (q) query = query.or(`username.ilike.%${q}%,full_name.ilike.%${q}%,email.ilike.%${q}%`);
    const f = body.filter;
    if (f === 'banned') query = query.eq('is_banned', true);
    if (f === 'admins') query = query.eq('is_admin', true);
    if (f === 'verified') query = query.eq('is_verified', true);
    const { data, count: total, error } = await query;
    if (error) throw new HttpError(500, error.message);
    const ids = (data || []).map(u => u.id);
    const { data: ws } = ids.length ? await sb.from('wallets').select('user_id,balance_kobo').in('user_id', ids) : { data: [] };
    const bal = Object.fromEntries((ws || []).map(w => [w.user_id, w.balance_kobo]));
    return {
      total, page, pageSize: PAGE,
      users: (data || []).map(u => ({
        id: u.id, username: u.username, full_name: u.full_name, email: u.email, avatar_url: u.avatar_url, university_id: u.university_id,
        is_admin: !!u.is_admin, is_super_admin: !!u.is_super_admin, is_verified: !!u.is_verified, is_banned: !!u.is_banned,
        ban_reason: u.ban_reason || null, is_ambassador: !!u.is_ambassador, created_at: u.created_at, balance_kobo: bal[u.id] ?? 0,
      })),
    };
  },

  async user({ sb, body }) {
    need(body.user_id, 'user_id required');
    const { data: p } = await sb.from('profiles').select('*').eq('id', body.user_id).maybeSingle();
    if (!p) throw new HttpError(404, 'User not found');
    const [{ data: w }, { data: txs }, listings, orders, posts, reports] = await Promise.all([
      sb.from('wallets').select('balance_kobo').eq('user_id', p.id).maybeSingle(),
      sb.from('wallet_transactions').select('type,amount_kobo,note,created_at').eq('user_id', p.id).order('created_at', { ascending: false }).limit(15),
      count(sb, 'listings', q => q.eq('seller_id', p.id)),
      count(sb, 'escrow_orders', q => q.or(`buyer_id.eq.${p.id},seller_id.eq.${p.id}`)),
      count(sb, 'posts', q => q.eq('author_id', p.id)),
      count(sb, 'reports', q => q.eq('reported_user_id', p.id)),
    ]);
    const { password, ...safe } = p;
    return { profile: safe, balance_kobo: w?.balance_kobo ?? 0, transactions: txs || [], counts: { listings, orders, posts, reportsAgainst: reports } };
  },

  async 'user-update'(ctx) {
    const { sb, body, user } = ctx;
    need(body.user_id, 'user_id required');
    const patch = {};
    for (const k of ['is_banned', 'is_verified']) if (typeof body[k] === 'boolean') patch[k] = body[k];
    if (typeof body.ban_reason === 'string') patch.ban_reason = body.ban_reason.trim().slice(0, 300) || null;
    for (const k of ['is_admin', 'is_super_admin']) if (typeof body[k] === 'boolean') { if (!ctx.isSuper) throw new HttpError(403, 'Only a super admin can change admin roles'); patch[k] = body[k]; }
    need(Object.keys(patch).length, 'Nothing to change');
    if (patch.is_banned === true && !patch.ban_reason) throw new HttpError(400, 'Give a reason when banning someone');
    if (patch.is_banned === false) patch.ban_reason = null;

    const { data: target } = await sb.from('profiles').select('id,email,username,is_admin,is_super_admin').eq('id', body.user_id).maybeSingle();
    if (!target) throw new HttpError(404, 'User not found');
    if (target.id === user.id && (patch.is_banned === true || patch.is_admin === false || patch.is_super_admin === false)) throw new HttpError(400, "You can't lock yourself out");
    if ((target.is_admin || target.is_super_admin) && !ctx.isSuper) throw new HttpError(403, 'Only a super admin can act on another admin');
    if (target.is_super_admin && target.id !== user.id && (patch.is_banned === true || patch.is_super_admin === false || patch.is_admin === false)) throw new HttpError(403, 'A super admin account can only be changed by that person');
    if (patch.is_super_admin === true) patch.is_admin = true;

    const { error } = await sb.from('profiles').update(patch).eq('id', target.id);
    if (error) throw new HttpError(500, error.message);
    await audit(sb, ctx, patch.is_banned === true ? 'user.ban' : patch.is_banned === false ? 'user.unban' : 'user.update', 'user', target.id, { patch, email: target.email });
    if (patch.is_banned === true) await notifySeller(sb, { sellerId: target.id, type: 'order', title: 'Account suspended', body: patch.ban_reason });
    return { ok: true };
  },

  async 'wallet-adjust'(ctx) {
    if (!ctx.isSuper) throw new HttpError(403, 'Super admin only');
    const { sb, body } = ctx;
    need(body.user_id, 'user_id required');
    need(Number.isInteger(body.amount_kobo) && body.amount_kobo !== 0 && Math.abs(body.amount_kobo) <= 500000000, 'amount_kobo must be a non-zero whole number (max ₦5,000,000)');
    need(body.reason && String(body.reason).trim().length >= 5, 'A reason (5+ characters) is required');
    const reason = String(body.reason).trim().slice(0, 200);
    const { data: w } = await sb.from('wallets').select('balance_kobo').eq('user_id', body.user_id).maybeSingle();
    if ((w?.balance_kobo || 0) + body.amount_kobo < 0) throw new HttpError(400, `That would take the wallet below zero (it holds ${naira(w?.balance_kobo || 0)})`);
    await adjustWallet(sb, body.user_id, body.amount_kobo);           // atomic, same helper every payment uses
    await sb.from('wallet_transactions').insert({
      user_id: body.user_id, type: 'admin_adjustment', amount_kobo: body.amount_kobo,
      note: `Manual ${body.amount_kobo > 0 ? 'credit' : 'debit'} by Camplugie admin: ${reason}`,
    });
    await audit(sb, ctx, 'wallet.adjust', 'user', body.user_id, { amount_kobo: body.amount_kobo, reason });
    return { ok: true };
  },

  // ------------------------------------------------------------------ orders & money
  async orders({ sb, body }) {
    const kind = body.kind === 'food' ? 'food_orders' : 'escrow_orders';
    const page = Math.max(0, parseInt(body.page, 10) || 0);
    let q = sb.from(kind).select('*', { count: 'exact' }).order('created_at', { ascending: false }).range(page * PAGE, page * PAGE + PAGE - 1);
    if (body.status && body.status !== 'all') q = q.eq('status', String(body.status).slice(0, 40));
    const { data, count: total, error } = await q;
    if (error) throw new HttpError(500, error.message);
    const ids = [...new Set((data || []).flatMap(o => [o.buyer_id, o.seller_id]).filter(Boolean))];
    const { data: ps } = ids.length ? await sb.from('profiles').select('id,username,full_name').in('id', ids) : { data: [] };
    const nm = Object.fromEntries((ps || []).map(p => [p.id, p.full_name || p.username || p.id.slice(0, 6)]));
    return {
      total, page, pageSize: PAGE, kind: body.kind === 'food' ? 'food' : 'escrow',
      orders: (data || []).map(o => ({
        id: o.id, status: o.status, amount_kobo: o.amount_kobo, buyer: nm[o.buyer_id] || '—', seller: nm[o.seller_id] || '—',
        reference: o.paystack_reference || null, payment_method: o.payment_method || null, created_at: o.created_at,
        title: o.title || o.item_title || o.listing_title || null,
      })),
    };
  },

  async transactions({ sb, body }) {
    const page = Math.max(0, parseInt(body.page, 10) || 0);
    let q = sb.from('wallet_transactions').select('*', { count: 'exact' }).order('created_at', { ascending: false }).range(page * PAGE, page * PAGE + PAGE - 1);
    if (body.type && body.type !== 'all') q = q.eq('type', String(body.type).slice(0, 40));
    const { data, count: total, error } = await q;
    if (error) throw new HttpError(500, error.message);
    const ids = [...new Set((data || []).map(t => t.user_id))];
    const { data: ps } = ids.length ? await sb.from('profiles').select('id,username,full_name').in('id', ids) : { data: [] };
    const nm = Object.fromEntries((ps || []).map(p => [p.id, p.full_name || p.username || p.id.slice(0, 6)]));
    return { total, page, pageSize: PAGE, transactions: (data || []).map(t => ({ id: t.id, user: nm[t.user_id] || '—', user_id: t.user_id, type: t.type, amount_kobo: t.amount_kobo, note: t.note, created_at: t.created_at })) };
  },

  async paystack(ctx) {
    if (!ctx.isSuper) throw new HttpError(403, 'Super admin only');
    const out = {};
    try { const b = await paystack('/balance'); out.balance = (b.data || []).map(x => ({ currency: x.currency, balance_kobo: x.balance })); } catch (e) { out.balance_error = e.message; }
    try {
      const t = await paystack('/transfer?perPage=30');
      out.transfers = (t.data || []).map(x => ({ reference: x.reference, amount_kobo: x.amount, status: x.status, reason: x.reason, recipient: x.recipient?.details?.account_name || x.recipient?.name || null, bank: x.recipient?.details?.bank_name || null, created_at: x.createdAt, failures: x.failures || null }));
    } catch (e) { out.transfers_error = e.message; }
    return out;
  },

  // ------------------------------------------------------------------ moderation
  async reports({ sb, body }) {
    const status = body.status === 'resolved' ? 'resolved' : 'open';
    const { data, error } = await sb.from('reports').select('*').eq('status', status).order('created_at', { ascending: false }).limit(60);
    if (error) throw new HttpError(500, error.message);
    const ids = [...new Set((data || []).flatMap(r => [r.reporter_id, r.reported_user_id]).filter(Boolean))];
    const { data: ps } = ids.length ? await sb.from('profiles').select('id,username,full_name,is_banned').in('id', ids) : { data: [] };
    const by = Object.fromEntries((ps || []).map(p => [p.id, p]));
    return { reports: (data || []).map(r => ({ id: r.id, reason: r.reason, created_at: r.created_at, status: r.status, resolution_note: r.resolution_note || null,
      reporter: by[r.reporter_id]?.full_name || by[r.reporter_id]?.username || '—', reported_id: r.reported_user_id,
      reported: by[r.reported_user_id]?.full_name || by[r.reported_user_id]?.username || '—', reported_banned: !!by[r.reported_user_id]?.is_banned })) };
  },

  async 'report-update'(ctx) {
    const { sb, body, user } = ctx;
    need(body.report_id, 'report_id required');
    const { error } = await sb.from('reports').update({
      status: body.status === 'open' ? 'open' : 'resolved', resolved_by: user.id, resolved_at: new Date().toISOString(),
      resolution_note: String(body.note || '').slice(0, 300) || null,
    }).eq('id', body.report_id);
    if (error) throw new HttpError(500, error.message);
    await audit(sb, ctx, 'report.' + (body.status === 'open' ? 'reopen' : 'resolve'), 'report', body.report_id, { note: body.note || null });
    return { ok: true };
  },

  async content({ sb, body }) {
    const page = Math.max(0, parseInt(body.page, 10) || 0), q = clean(body.q);
    if (body.kind === 'posts') {
      let query = sb.from('posts').select('id,content,author_id,created_at,university_id', { count: 'exact' }).order('created_at', { ascending: false }).range(page * PAGE, page * PAGE + PAGE - 1);
      if (q) query = query.ilike('content', `%${q}%`);
      const { data, count: total, error } = await query;
      if (error) throw new HttpError(500, error.message);
      return { kind: 'posts', total, page, pageSize: PAGE, items: await withAuthors(sb, data, 'author_id', r => ({ id: r.id, text: r.content, created_at: r.created_at })) };
    }
    let query = sb.from('listings').select('id,title,price,seller_id,is_available,status,created_at', { count: 'exact' }).order('created_at', { ascending: false }).range(page * PAGE, page * PAGE + PAGE - 1);
    if (q) query = query.ilike('title', `%${q}%`);
    const { data, count: total, error } = await query;
    if (error) throw new HttpError(500, error.message);
    return { kind: 'listings', total, page, pageSize: PAGE, items: await withAuthors(sb, data, 'seller_id', r => ({ id: r.id, text: r.title, price: r.price, live: !!r.is_available, created_at: r.created_at })) };
  },

  async 'content-remove'(ctx) {
    const { sb, body } = ctx;
    need(body.id, 'id required');
    if (body.kind === 'posts') {
      const { error } = await sb.from('posts').delete().eq('id', body.id);
      if (error) throw new HttpError(500, error.message);
    } else {
      const { error } = await sb.from('listings').update({ is_available: false, status: 'removed' }).eq('id', body.id);
      if (error) throw new HttpError(500, error.message);
    }
    await audit(sb, ctx, `${body.kind === 'posts' ? 'post' : 'listing'}.remove`, body.kind === 'posts' ? 'post' : 'listing', body.id, { reason: body.reason || null });
    return { ok: true };
  },

  // ------------------------------------------------------------------ broadcast
  async broadcast(ctx) {
    if (!ctx.isSuper) throw new HttpError(403, 'Super admin only');
    const { sb, body } = ctx;
    const title = String(body.title || '').trim().slice(0, 80), text = String(body.body || '').trim().slice(0, 300);
    need(title && text, 'Title and message are required');
    let q = sb.from('profiles').select('id').or('is_banned.is.null,is_banned.eq.false');
    if (body.audience === 'university') { need(body.university_id, 'Pick a university'); q = q.eq('university_id', body.university_id); }
    if (body.audience === 'test') q = sb.from('profiles').select('id').eq('id', ctx.user.id);
    const ids = [];
    for (let p = 0; p < 100; p++) {
      const { data } = await q.range(p * 1000, p * 1000 + 999);
      if (!data || !data.length) break;
      data.forEach(r => ids.push(r.id));
      if (data.length < 1000) break;
    }
    need(ids.length, 'No one matches that audience');
    const url = body.url ? String(body.url).slice(0, 200) : null;
    for (let i = 0; i < ids.length; i += 500) {
      const rows = ids.slice(i, i + 500).map(id => ({ user_id: id, type: 'announcement', title, body: text, is_read: false, data: url ? { url } : {} }));
      const { error } = await sb.from('notifications').insert(rows);
      if (error) throw new HttpError(500, `Sent to ${i} people, then failed: ${error.message}`);
    }
    let push = null;
    try { push = await pushToUsers(sb, ids, { type: 'announcement', title, body: text, url: url || '/notifications.html', tag: 'announcement' }); } catch (e) { push = { error: e.message }; }
    await audit(sb, ctx, 'broadcast.send', 'audience', body.audience || 'all', { title, recipients: ids.length });
    return { ok: true, recipients: ids.length, push: push && { sent: push.sent, failed: push.failed, skipped: push.skipped || null } };
  },

  // ------------------------------------------------------------------ settings & audit
  async 'settings-get'(ctx) {
    if (!ctx.isSuper) throw new HttpError(403, 'Super admin only');
    return {
      withdrawals_enabled: (await getSetting(ctx.sb, 'withdrawals_enabled', true)) !== false,
      min_withdrawal_naira: Number(await getSetting(ctx.sb, 'min_withdrawal_naira', 100)) || 100,
    };
  },
  async 'settings-set'(ctx) {
    if (!ctx.isSuper) throw new HttpError(403, 'Super admin only');
    const { sb, body, user } = ctx;
    const next = {};
    if (typeof body.withdrawals_enabled === 'boolean') next.withdrawals_enabled = body.withdrawals_enabled;
    if (body.min_withdrawal_naira !== undefined) {
      const n = Number(body.min_withdrawal_naira);
      need(Number.isFinite(n) && n >= 100 && n <= 1000000, 'Minimum withdrawal must be between ₦100 and ₦1,000,000');
      next.min_withdrawal_naira = Math.round(n);
    }
    need(Object.keys(next).length, 'Nothing to change');
    for (const [key, value] of Object.entries(next)) {
      const { error } = await sb.from('app_settings').upsert({ key, value, updated_by: user.id, updated_at: new Date().toISOString() });
      if (error) throw new HttpError(500, `${error.message} — has sql/admin-control-centre.sql been run?`);
    }
    await audit(sb, ctx, 'settings.update', 'settings', null, next);
    return { ok: true };
  },
  async audit(ctx) {
    if (!ctx.isSuper) throw new HttpError(403, 'Super admin only');
    const page = Math.max(0, parseInt(ctx.body.page, 10) || 0);
    const { data, count: total, error } = await ctx.sb.from('admin_audit_log').select('*', { count: 'exact' }).order('created_at', { ascending: false }).range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new HttpError(500, `${error.message} — has sql/admin-control-centre.sql been run?`);
    return { total, page, pageSize: PAGE, entries: data || [] };
  },
};

async function withAuthors(sb, rows, key, shape) {
  const ids = [...new Set((rows || []).map(r => r[key]).filter(Boolean))];
  const { data: ps } = ids.length ? await sb.from('profiles').select('id,username,full_name').in('id', ids) : { data: [] };
  const nm = Object.fromEntries((ps || []).map(p => [p.id, p.full_name || p.username || '—']));
  return (rows || []).map(r => ({ ...shape(r), author: nm[r[key]] || '—', author_id: r[key] }));
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const action = String(req.query?.action || '');
    const fn = actions[action];
    if (!fn) return res.status(404).json({ error: `Unknown admin action "${action}"` });

    const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Not signed in' });
    const sb = supabaseAdmin();
    const { data: au, error: aerr } = await sb.auth.getUser(token);
    const user = au && au.user;
    if (aerr || !user) return res.status(401).json({ error: 'Session expired — sign in again' });
    const { data: profile } = await sb.from('profiles').select('*').eq('id', user.id).maybeSingle();
    if (!profile || !profile.is_admin || profile.is_banned) return res.status(403).json({ error: 'Admin access required' });
    const isSuper = !!profile.is_super_admin || SUPER_EMAILS().includes(String(profile.email || user.email || '').toLowerCase());

    // admin.html moderators (is_admin) are scoped to ONE campus. This API is platform-wide,
    // so it is for super admins only.
    if (!isSuper) return res.status(403).json({ error: 'Control Centre is for the Camplugie super admin only' });

    const out = await fn({ sb, user, profile, isSuper, body: req.body || {}, req });
    return res.status(200).json(out);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('admin api error:', err.message);
    return res.status(status).json({ error: err.message });
  }
};
