// POST { phone, password }   (file name kept so the address the app already calls does not change)
// Phone + password login for accounts whose phone number is linked to a normal email account.
//
// SECURITY: this used to answer with the account's email address to ANYONE who typed a phone number —
// a free list of your users' emails. Now the email never leaves the server: the server checks the
// password itself and hands back a session, or a generic "wrong phone or password" for every kind of
// failure (so it also cannot be used to find out which numbers have accounts). Wrong tries are counted
// per phone number and per connection in public.login_attempts (see security-full.sql).
const { createClient } = require('@supabase/supabase-js');
const { supabaseAdmin, setCors } = require('./_lib');

const WINDOW_MIN = 15, MAX_PER_PHONE = 8, MAX_PER_IP = 40;
const FAIL = { error: 'Wrong phone number or password.' };

const clientIp = (req) => String((req.headers['x-forwarded-for'] || '').split(',')[0] || req.headers['x-real-ip'] || 'unknown').trim().slice(0, 64);

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const digits = String(req.body?.phone || '').replace(/\D/g, '');
    const last10 = digits.slice(-10);
    const password = String(req.body?.password || '');
    if (last10.length < 10 || !password || password.length > 200) return res.status(400).json({ error: 'Enter your phone number and password.' });

    const sb = supabaseAdmin();
    const ip = clientIp(req);
    const since = new Date(Date.now() - WINDOW_MIN * 60 * 1000).toISOString();
    const [{ count: byPhone }, { count: byIp }] = await Promise.all([
      sb.from('login_attempts').select('id', { count: 'exact', head: true }).eq('kind', 'phone').eq('key', last10).gte('created_at', since),
      sb.from('login_attempts').select('id', { count: 'exact', head: true }).eq('kind', 'ip').eq('key', ip).gte('created_at', since),
    ]);
    if ((byPhone || 0) >= MAX_PER_PHONE || (byIp || 0) >= MAX_PER_IP) {
      return res.status(429).json({ error: 'Too many tries. Please wait a few minutes and try again.' });
    }

    const { data } = await sb.from('profiles').select('email, phone_number').eq('has_password', true).ilike('phone_number', `%${last10}`).limit(5);
    const emails = [...new Set((data || [])
      .filter((p) => p.email && String(p.phone_number).replace(/\D/g, '').slice(-10) === last10)
      .map((p) => p.email))];

    if (emails.length === 1) {
      // A throw-away client, so the service-role client above is never signed in as the user.
      const probe = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
      const { data: s, error } = await probe.auth.signInWithPassword({ email: emails[0], password });
      if (!error && s && s.session) {
        return res.status(200).json({ access_token: s.session.access_token, refresh_token: s.session.refresh_token });
      }
    }

    await sb.from('login_attempts').insert([{ kind: 'phone', key: last10 }, { kind: 'ip', key: ip }]);
    if (Math.random() < 0.02) await sb.from('login_attempts').delete().lt('created_at', new Date(Date.now() - 24 * 3600 * 1000).toISOString());   // keep the table small
    return res.status(401).json(FAIL);
  } catch (err) {
    console.error('phone login error:', err.message);
    return res.status(500).json({ error: 'Could not log you in right now. Please try again.' });
  }
};
