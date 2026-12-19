// POST { phone }
// Used by auth.html when someone logs in with a phone number + password and
// no phone-based account exists: finds the real email they linked to that
// phone during onboarding, so the page can sign them in with email + password.
// (This endpoint was called by auth.html but missing from the project, so
// phone login failed for those accounts.)
const { supabaseAdmin, setCors } = require('./_lib');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const digits = String(req.body?.phone || '').replace(/\D/g, '');
    const last10 = digits.slice(-10);
    if (last10.length < 10) return res.status(400).json({ error: 'Enter a valid phone number' });

    const sb = supabaseAdmin();
    // Onboarding saves the number as typed (08012345678, +234 801…, 234801…),
    // so match on the last 10 digits.
    const { data, error } = await sb.from('profiles').select('email, phone_number')
      .eq('has_password', true).ilike('phone_number', `%${last10}`).limit(5);
    if (error) return res.status(500).json({ error: 'Could not look up that number right now' });

    const matches = (data || []).filter((p) => p.email && String(p.phone_number).replace(/\D/g, '').slice(-10) === last10);
    const emails = [...new Set(matches.map((p) => p.email))];
    if (emails.length !== 1) return res.status(404).json({ error: 'No account found for that phone number' });

    return res.status(200).json({ email: emails[0] });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
