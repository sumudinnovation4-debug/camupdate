// Combined wallet endpoint — was 4 separate Vercel functions (wallet-pay,
// wallet-withdraw, wallet-p2p-send, admin-wallet-adjust), now one, to stay
// under Vercel's 12-function limit on the Hobby plan.
//
// Logic is untouched, just moved into /api/_handlers (never built as a
// function since the directory name starts with "_"). This file only picks
// which one to run.
//
// Old URL                  -> New URL
// /api/wallet-pay           -> /api/wallet/pay
// /api/wallet-withdraw      -> /api/wallet/withdraw   (paid out through Bachs — see api/_bachs.js)
// (new)                       /api/wallet/withdraw-sync
// (new)                       /api/wallet/fund-checkout (wallet funding), /api/wallet/deposit-account, /api/wallet/admin-deposits   (deposits via the Bachs virtual account)
// /api/wallet-p2p-send      -> /api/wallet/p2p-send
// /api/admin-wallet-adjust  -> /api/wallet/admin-adjust
// (payments.js already updated for p2p-send and withdraw. wallet-pay and
// admin-wallet-adjust had no caller anywhere in the frontend at the time of
// this change, so there's nothing to update for those — just use the new
// paths whenever you do wire them up.)
const { withPriceOverrides } = require('../_prices');
const vtuHandler = require('../_handlers/vtu');
const handlers = {
  pay: require('../_handlers/wallet-pay'),
  withdraw: require('../_handlers/wallet-withdraw'),
  'withdraw-sync': require('../_handlers/wallet-withdraw-sync'),   // settles unclear Bachs payouts (user POST + daily cron GET)
  'pin': require('../_handlers/wallet-pin'),                       // transaction PIN: status / set / change / reset
  'deposit-account': require('../_handlers/wallet-deposit-account'),   // where to send money to fund the wallet (Bachs virtual account + the user's deposit code)
  'fund-checkout': require('../_handlers/wallet-fund-checkout'),   // fund the wallet: Bachs hosted checkout, bank transfer, one-time account number per payment (no code)
  'order-checkout': require('../_handlers/wallet-order-checkout'),   // airtime/data/bills orders paid by bank transfer through a Bachs checkout (guests too)
  'admin-data-prices': require('../_handlers/admin-data-prices'),   // SUPER ADMIN ONLY: edit data prices (admin-prices.html)
  'admin-deposits': require('../_handlers/admin-deposits'),         // SUPER ADMIN ONLY: deposits waiting for review + credit one to a user
  'admin-disburse': require('../_handlers/admin-disburse'),       // SUPER ADMIN ONLY: pay any bank account from the Bachs balance, no code
  'p2p-send': require('../_handlers/wallet-p2p-send'),
  'admin-adjust': require('../_handlers/admin-wallet-adjust'),
  // airtime & data (AzaBazaar) — one handler, picks its job from the action name
  'vtu-plans': withPriceOverrides('vtu-plans', vtuHandler),     // customers see the super-admin's data prices (api/_prices.js)
  'vtu-create': withPriceOverrides('vtu-create', vtuHandler),   // …and the order the server creates carries the same price
  'vtu-pay': vtuHandler,
  'vtu-status': vtuHandler,
  'vtu-history': vtuHandler,
  // cable TV + electricity (Peyflex) — open to guests except bill-pay (wallet) and bill-history
  'bill-cable-providers': require('../_handlers/bills'),
  'bill-cable-plans': require('../_handlers/bills'),
  'bill-cable-verify': require('../_handlers/bills'),
  'bill-electricity-plans': require('../_handlers/bills'),
  'bill-electricity-verify': require('../_handlers/bills'),
  'bill-create': require('../_handlers/bills'),
  'bill-pay': require('../_handlers/bills'),
  'bill-status': require('../_handlers/bills'),
  'bill-history': require('../_handlers/bills'),
  // one-time codes (Zerelay email / SMS) — sign-up and withdrawals
  'otp-send': require('../_handlers/otp'),
  'otp-register': require('../_handlers/otp'),
};

module.exports = async (req, res) => {
  const { action } = req.query;
  const handler = Object.prototype.hasOwnProperty.call(handlers, String(action)) ? handlers[action] : null;   // own keys only: "constructor", "toString"… are not actions
  if (typeof handler !== 'function') return res.status(404).json({ error: 'Not found' });                       // do not list the internal action names
  return handler(req, res);
};
