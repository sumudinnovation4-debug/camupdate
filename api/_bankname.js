// Account-name lookup ("Is this you: JOHN DOE?"). Bachs resolves the name itself when a destination is saved, but we also
// want to show it BEFORE saving. The name comes from Paystack's resolver; Bachs and Paystack mostly share bank codes,
// but where they differ we fall back to matching the bank by NAME.
const { paystack } = require('./_lib');
let psCache = { at: 0, banks: null };
const norm = (n) => String(n || '').toLowerCase().replace(/\b(nigeria|plc|ltd|limited|bank|microfinance|mfb|of)\b/g, '').replace(/[^a-z0-9]/g, '');

async function psBanks() {
  if (psCache.banks && Date.now() - psCache.at < 6 * 3600 * 1000) return psCache.banks;
  const r = await paystack('/bank?country=nigeria&perPage=300&use_cursor=false');
  const list = (r.data || []).filter((b) => b && b.code && b.name);
  if (list.length) psCache = { at: Date.now(), banks: list };
  return list;
}
async function tryResolve(accountNumber, code) {
  try { const r = await paystack(`/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(code)}`); return (r && r.data && r.data.account_name) || null; }
  catch (e) { if (e.network) throw e; return null; }
}
// bank = { code, name } from Bachs's list. Returns the account holder's name, or null if it cannot be confirmed.
async function resolveName(accountNumber, bank) {
  let name = await tryResolve(accountNumber, bank.code);
  if (name) return name;
  const list = await psBanks();
  const want = norm(bank.name);
  const alt = list.find((b) => norm(b.name) === want && String(b.code) !== String(bank.code)) || list.find((b) => want && (norm(b.name).includes(want) || want.includes(norm(b.name))) && String(b.code) !== String(bank.code));
  return alt ? await tryResolve(accountNumber, alt.code) : null;
}
module.exports = { resolveName };
