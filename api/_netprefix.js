// Nigerian phone number normalising + network detection. ONE source of truth for the server.
// (topup.html carries the same table so the page can react on every keystroke — keep both in step.)
const PREFIXES = {
  mtn:      ['0703', '0706', '0803', '0806', '0810', '0813', '0814', '0816', '0903', '0906', '0913', '0916'],
  airtel:   ['0701', '0708', '0802', '0808', '0812', '0902', '0904', '0907', '0912', '0918'],
  glo:      ['0705', '0805', '0807', '0811', '0815', '0905', '0915'],
  '9mobile':['0809', '0817', '0818', '0909', '0908'],
};
const ALLOWED_3 = ['070', '080', '081', '090', '091'];
const LABEL = { mtn: 'MTN', airtel: 'Airtel', glo: 'Glo', '9mobile': '9mobile' };
const BY_PREFIX = {};
for (const [net, list] of Object.entries(PREFIXES)) for (const p of list) BY_PREFIX[p] = net;

// "+234 803-123-4567" / "2348031234567" / "0803 123 4567"  →  "08031234567" (digits only, max 11)
function normalizePhone(v) {
  const raw = String(v == null ? '' : v).trim();
  let d = raw.replace(/\D/g, '');
  if (d.startsWith('234')) d = '0' + d.slice(3);
  else if (raw.startsWith('+')) d = d;                 // some other country code: left as-is, fails validation below
  return d.slice(0, 11);
}
const isValidPhone = (p) => /^0\d{10}$/.test(p) && ALLOWED_3.includes(p.slice(0, 3));
const detectNetwork = (p) => (String(p || '').length >= 4 ? (BY_PREFIX[String(p).slice(0, 4)] || null) : null);

// Full check used before an order is created. Returns { ok, phone, network, error }.
function checkPhone(v, chosenNetwork) {
  const phone = normalizePhone(v);
  if (phone.length < 11) return { ok: false, phone, error: 'Enter complete 11-digit number' };
  if (!isValidPhone(phone)) return { ok: false, phone, error: 'Enter a valid Nigerian number (070, 080, 081, 090 or 091)' };
  const network = detectNetwork(phone);
  if (!network) return { ok: false, phone, error: 'Unknown network' };
  if (chosenNetwork && chosenNetwork !== network) return { ok: false, phone, network, error: `This number is on ${LABEL[network]}, not ${LABEL[chosenNetwork] || chosenNetwork}. Network mismatch blocked.` };
  return { ok: true, phone, network };
}
module.exports = { PREFIXES, ALLOWED_3, LABEL, normalizePhone, isValidPhone, detectNetwork, checkPhone };
