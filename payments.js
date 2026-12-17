/* payments.js — shared across cart.html, chat-thread.html, swift.html, wallet.html
   Requires on the page:
     <script src="https://js.paystack.co/v1/inline.js"></script>
     window.sb            -> supabase client (already set up on every page)
     window.CP_PAYSTACK_PUBLIC_KEY -> your pk_test_/pk_live_ key (safe to expose)
   Talks to the Vercel functions in /api — those hold the secret key, this file never does. */

window.CPPay = (function () {
  const API = ''; // same-origin Vercel functions, e.g. '' -> '/api/paystack/initialize'

  async function post(path, body) {
    // Every money request proves who is asking with the signed-in user's token.
    let token = null;
    try { const { data } = await window.sb.auth.getSession(); token = data && data.session && data.session.access_token; } catch (_) {}
    const r = await fetch(`${API}/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    let data;
    try {
      data = await r.json();
    } catch {
      // The response wasn't JSON at all — almost always means the /api function
      // isn't deployed/reachable (Vercel returned its own HTML 404/500 page
      // instead of our code running). Check: env vars set in Vercel? did the
      // last deploy include the /api folder? check Vercel's function logs.
      throw new Error(`Server didn't return a valid response from /api/${path} (status ${r.status}). The API function likely isn't deployed or crashed before running — check Vercel's deployment logs.`);
    }
    if (!r.ok) { const e = new Error(data.error || 'Request failed'); e.code = data.code; e.detail = data.detail; e.data = data; throw e; }
    return data;
  }

  // --- Airtime & data (AzaBazaar) ---
  const vtuPlans  = (network) => post('wallet/vtu-plans', { network });
  const vtuCreate = (fields) => post('wallet/vtu-create', fields);
  const vtuPayWithWallet = (orderId) => post('wallet/vtu-pay', { order_id: orderId });
  const vtuStatus = (orderId, guestToken) => post('wallet/vtu-status', { order_id: orderId, guest_token: guestToken });
  const vtuHistory = () => post('wallet/vtu-history', {});
  // Pays an already-created vtu order through the Paystack popup (card / bank transfer).
  async function vtuPayWithPaystack({ orderId, amountKobo, email, guestToken }) {
    return collectPayment({ email, amountKobo, orderType: 'vtu', orderId, guestToken });
  }

  // --- Cable TV & electricity (Peyflex) — guests need no account; accounts can also pay from the wallet ---
  const billProviders = () => post('wallet/bill-cable-providers', {});
  const billPlans = (service, provider) => post(service === 'cable' ? 'wallet/bill-cable-plans' : 'wallet/bill-electricity-plans', provider ? { provider } : {});
  const billVerify = ({ service, provider, account, type }) => post(service === 'cable' ? 'wallet/bill-cable-verify' : 'wallet/bill-electricity-verify', { provider, account, type });
  const billCreate = (fields) => post('wallet/bill-create', fields);
  const billPayWithWallet = (orderId) => post('wallet/bill-pay', { order_id: orderId });
  const billStatus = (orderId, guestToken) => post('wallet/bill-status', { order_id: orderId, guest_token: guestToken });
  const billHistory = () => post('wallet/bill-history', {});
  async function billPayWithPaystack({ orderId, amountKobo, email, guestToken }) {
    return collectPayment({ email, amountKobo, orderType: 'bill', orderId, guestToken });
  }

  function nairaToKobo(naira) { return Math.round(Number(naira) * 100); }

  // Opens the Paystack popup for an amount that was already fixed server-side
  // (via /api/paystack-initialize), then verifies server-side before resolving.
  async function collectPayment({ email, amountKobo, orderType, orderId, guestToken }) {
    const init = await post('paystack/initialize', {
      email, amount_kobo: amountKobo, order_type: orderType, order_id: orderId, ...(guestToken ? { guest_token: guestToken } : {}),
    });
    email = init.email || email;            // guests get a server-made placeholder email

    // Paystack's popup script can fail to load (weak network, ad blocker, in-app browser).
    // Load it on demand with retries instead of assuming it is already there.
    const popupReady = await loadPaystack();
    if (!popupReady) return payViaCheckoutPage({ init, orderType, orderId, guestToken });

    return new Promise((resolve, reject) => {
      const handler = PaystackPop.setup({
        key: window.CP_PAYSTACK_PUBLIC_KEY,
        email,
        amount: amountKobo,
        ref: init.reference,
        ...(init.channels ? { channels: init.channels } : {}),
        // Re-state what we are paying for so Paystack's webhook (charge.success) can credit the
        // wallet / order even if this browser tab dies before the verify call below.
        metadata: { order_type: orderType, order_id: orderId },
        onClose: () => reject(new Error('Payment window closed')),
        // NOTE: this must be a plain function, not `async`. Paystack's inline.js
        // rejects async functions here with "Attribute callback must be a valid
        // function" because it checks the function's string form, and async
        // functions serialize differently. The async work happens inside an
        // IIFE instead so the outer callback stays a plain function.
        callback: (response) => {
          (async () => {
            try {
              const verify = await post('paystack/verify', { reference: response.reference, order_type: orderType, order_id: orderId, ...(guestToken ? { guest_token: guestToken } : {}) });
              if (!verify.ok) return reject(new Error('Payment could not be verified'));
              resolve(verify);
            } catch (e) { reject(e); }
          })();
        },
      });
      handler.openIframe();
    });
  }

  // Loads https://js.paystack.co/v1/inline.js if it is not on the page yet. Resolves true/false.
  let paystackLoading = null;
  function loadPaystack() {
    if (window.PaystackPop) return Promise.resolve(true);
    if (paystackLoading) return paystackLoading;
    paystackLoading = new Promise((resolve) => {
      let tries = 0;
      const attempt = () => {
        if (window.PaystackPop) return resolve(true);
        if (tries >= 3) { paystackLoading = null; return resolve(false); }
        tries++;
        const s = document.createElement('script');
        s.src = 'https://js.paystack.co/v1/inline.js' + (tries > 1 ? '?r=' + Date.now() : '');
        let done = false;
        const next = (ok) => {
          if (done) return; done = true; clearTimeout(timer);
          if (ok && window.PaystackPop) return resolve(true);
          try { s.remove(); } catch (_) {}
          setTimeout(attempt, 700 * tries);
        };
        const timer = setTimeout(() => next(false), 8000);
        s.onload = () => next(true);
        s.onerror = () => next(false);
        document.head.appendChild(s);
      };
      attempt();
    });
    return paystackLoading;
  }

  // Last resort when the popup script cannot load at all: open Paystack's own payment page in a
  // new tab and keep checking until the payment goes through (or the tab is closed).
  function payViaCheckoutPage({ init, orderType, orderId, guestToken }) {
    return new Promise((resolve, reject) => {
      const win = init.authorization_url ? window.open(init.authorization_url, '_blank') : null;
      if (!win) return reject(new Error('Could not open the payment window. Please check your internet connection, turn off any ad blocker, and try again.'));
      let finished = false; const started = Date.now();
      const check = async (final) => {
        if (finished) return;
        try {
          const v = await post('paystack/verify', { reference: init.reference, order_type: orderType, order_id: orderId, ...(guestToken ? { guest_token: guestToken } : {}) });
          if (v && v.ok) { finished = true; clearInterval(timer); try { win.close(); } catch (_) {} return resolve(v); }
        } catch (_) { /* keep waiting */ }
        if (final || Date.now() - started > 15 * 60 * 1000) { finished = true; clearInterval(timer); reject(new Error('Payment window closed')); }
      };
      const timer = setInterval(() => { if (win.closed) check(true); else check(false); }, 4000);
    });
  }

  // --- Escrow (haggled marketplace items + Swift deliveries) ---
  async function payEscrowOrder({ escrowOrderId, amountKobo, email }) {
    return collectPayment({ email, amountKobo, orderType: 'escrow', orderId: escrowOrderId });
  }
  async function confirmReceived(escrowOrderId) {
    return post('paystack/release', { order_type: 'escrow', order_id: escrowOrderId });
  }
  async function cancelAndRefundEscrow(escrowOrderId) {
    return post('paystack/refund', { order_type: 'escrow', order_id: escrowOrderId });
  }
  // Called the moment a Swift runner enters the buyer's delivery PIN correctly —
  // auto-releases to the runner, no buyer tap needed.
  async function swiftAutoRelease(escrowOrderId, deliveryPin) {
    return post('paystack/release', { order_type: 'escrow', order_id: escrowOrderId, pin: deliveryPin });
  }

  // Pays for an already-created escrow/food order straight out of the
  // buyer's wallet balance (server checks balance & debits atomically —
  // see /api/_handlers/wallet-pay.js). Same resolved shape as collectPayment
  // so callers don't need to branch on which method was used.
  async function payWithWallet({ userId, orderType, orderId }) {
    return post('wallet/pay', { user_id: userId, order_type: orderType, order_id: orderId });
  }

  let sheetStyleInjected = false;
  function injectSheetStyle() {
    if (sheetStyleInjected) return;
    sheetStyleInjected = true;
    const s = document.createElement('style');
    s.textContent = `
      .cppay-backdrop { position: fixed; top:0;right:0;bottom:0;left:0; background: rgba(8,5,18,.55); z-index: 9998;
        display: flex; align-items: flex-end; justify-content: center; }
      @media (min-width: 481px) { .cppay-backdrop { align-items: center; } }
      .cppay-sheet { width: 100%; max-width: 420px; background: var(--surface, #171429); border: 1px solid var(--border, rgba(255,255,255,.1));
        border-radius: 20px 20px 0 0; padding: 20px 20px calc(env(safe-area-inset-bottom,0px) + 20px);
        font-family: 'Satoshi', -apple-system, BlinkMacSystemFont, sans-serif; color: var(--text, #F8F6FF); }
      @media (min-width: 481px) { .cppay-sheet { border-radius: 20px; padding: 22px; } }
      .cppay-sheet h3 { margin: 0 0 4px; font-size: 17px; font-weight: 700; }
      .cppay-sheet p.cppay-amount { margin: 0 0 16px; font-size: 13px; color: var(--text3, #8D86AA); }
      .cppay-opt { display: flex; align-items: center; justify-content: space-between; width: 100%;
        background: var(--surface2, #1F1B33); border: 1px solid var(--border, rgba(255,255,255,.1)); border-radius: 14px;
        padding: 14px 16px; margin-bottom: 10px; font: inherit; color: inherit; cursor: pointer; text-align: left; }
      .cppay-opt:disabled { opacity: .5; cursor: not-allowed; }
      .cppay-opt b { display: block; font-size: 14.5px; }
      .cppay-opt span { font-size: 12px; color: var(--text3, #8D86AA); }
      .cppay-opt .cppay-chev { font-size: 18px; color: var(--text3, #8D86AA); }
      .cppay-cancel { display: block; width: 100%; text-align: center; background: none; border: none;
        color: var(--text3, #8D86AA); font: inherit; font-size: 13.5px; font-weight: 600; padding: 12px; margin-top: 4px; cursor: pointer; }
    `;
    document.head.appendChild(s);
  }

  // Shows a "Pay from Wallet" vs "Pay with Card/Bank" picker, then runs
  // whichever the person picks. Resolves with the same shape collectPayment
  // resolves with either way; rejects with a plain Error if they cancel.
  function chooseAndPay({ orderType, orderId, amountKobo, email, userId }) {
    injectSheetStyle();
    return new Promise(async (resolve, reject) => {
      let balanceKobo = 0;
      try { balanceKobo = await getWalletBalance(userId); } catch (e) { /* treat as 0 */ }
      const enough = balanceKobo >= amountKobo;

      const backdrop = document.createElement('div');
      backdrop.className = 'cppay-backdrop';
      backdrop.innerHTML = `
        <div class="cppay-sheet">
          <h3>How would you like to pay?</h3>
          <p class="cppay-amount">${fmtNaira(amountKobo)} total</p>
          <button type="button" class="cppay-opt" id="cppayWalletBtn" ${enough ? '' : 'disabled'}>
            <span><b>👛 Pay from Wallet</b><span>${enough ? `Balance: ${fmtNaira(balanceKobo)}` : `Only ${fmtNaira(balanceKobo)} available — top up or pay by card`}</span></span>
            <span class="cppay-chev">›</span>
          </button>
          <button type="button" class="cppay-opt" id="cppayGatewayBtn">
            <span><b>💳 Card / Bank Transfer</b><span>Pay securely via Paystack</span></span>
            <span class="cppay-chev">›</span>
          </button>
          <button type="button" class="cppay-cancel" id="cppayCancelBtn">Cancel</button>
        </div>`;
      document.body.appendChild(backdrop);

      function close() { backdrop.remove(); }
      backdrop.addEventListener('click', (e) => { if (e.target === backdrop) { close(); reject(new Error('Payment cancelled')); } });
      document.getElementById('cppayCancelBtn').addEventListener('click', () => { close(); reject(new Error('Payment cancelled')); });
      document.getElementById('cppayWalletBtn').addEventListener('click', async () => {
        close();
        try { resolve(await payWithWallet({ userId, orderType, orderId })); } catch (e) { reject(e); }
      });
      document.getElementById('cppayGatewayBtn').addEventListener('click', async () => {
        close();
        try { resolve(await collectPayment({ email, amountKobo, orderType, orderId })); } catch (e) { reject(e); }
      });
    });
  }

  // --- Food quick-order (Uber-Eats style, no chat) ---
  async function payFoodOrder({ foodOrderId, amountKobo, email }) {
    return collectPayment({ email, amountKobo, orderType: 'food', orderId: foodOrderId });
  }
  async function releaseFoodOrder(foodOrderId) {
    return post('paystack/release', { order_type: 'food', order_id: foodOrderId });
  }
  async function cancelAndRefundFood(foodOrderId) {
    return post('paystack/refund', { order_type: 'food', order_id: foodOrderId });
  }

  // --- Bank account / payout setup (seller, runner, or vendor) ---
  async function resolveAccount(accountNumber, bankCode) {
    return post('paystack/resolve-account', { account_number: accountNumber, bank_code: bankCode });
  }
  async function listBanks() {
    const r = await post('paystack/banks', {});
    return r.banks || [];
  }
  async function saveBankAccount({ userId, accountNumber, bankCode, bankName }) {
    return post('paystack/create-recipient', { user_id: userId, account_number: accountNumber, bank_code: bankCode, bank_name: bankName });
  }

  // Tops up the caller's own wallet balance via card/bank transfer. Reuses
  // the same Paystack popup + server-side verify as an order payment —
  // paystack-verify.js recognizes order_type 'wallet_topup' and credits
  // the wallet instead of flipping an order to paid.
  async function fundWallet({ userId, email, amountKobo }) {
    return collectPayment({ email, amountKobo, orderType: 'wallet_topup', orderId: userId });
  }

  // --- Wallet + P2P ---
  async function getWalletBalance(userId) {
    const { data, error } = await window.sb.from('wallets').select('balance_kobo').eq('user_id', userId).maybeSingle();
    if (error) throw new Error(error.message || 'Could not load wallet balance');
    return data?.balance_kobo || 0;
  }
  async function p2pSend({ senderId, receiverId, amountKobo, note }) {
    return post('wallet/p2p-send', { sender_id: senderId, receiver_id: receiverId, amount_kobo: amountKobo, note });
  }
  async function withdraw({ userId, amountKobo, otpCode }) {
    return post('wallet/withdraw', { user_id: userId, amount_kobo: amountKobo, ...(otpCode ? { otp_code: otpCode } : {}) });
  }
  // One-time code for a withdrawal: asks the server to send a 6-digit code (email or SMS — whichever the person verified)
  // for exactly this amount. Resolves { otp_required, channel, sent_to, resend_in }.
  async function withdrawOtpSend({ amountKobo }) {
    return post('wallet/otp-send', { purpose: 'withdraw', amount_kobo: amountKobo });
  }
  // Asks the server to settle any of the caller's withdrawals that are still "pending" (Bachs status check).
  async function syncWithdrawals() {
    return post('wallet/withdraw-sync', {});
  }
  async function getTransactions(userId, limit = 30) {
    const { data, error } = await window.sb.from('wallet_transactions').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(limit);
    if (error) throw new Error(error.message || 'Could not load wallet transactions');
    return data || [];
  }

  function fmtNaira(kobo) {
    return '₦' + (kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  return {
    nairaToKobo, fmtNaira,
    payEscrowOrder, confirmReceived, cancelAndRefundEscrow, swiftAutoRelease,
    payFoodOrder, releaseFoodOrder, cancelAndRefundFood,
    payWithWallet, chooseAndPay,
    vtuPlans, vtuCreate, vtuPayWithWallet, vtuPayWithPaystack, vtuStatus, vtuHistory,
    billProviders, billPlans, billVerify, billCreate, billPayWithWallet, billPayWithPaystack, billStatus, billHistory,
    resolveAccount, saveBankAccount, listBanks,
    getWalletBalance, fundWallet, p2pSend, withdraw, withdrawOtpSend, syncWithdrawals, getTransactions,
  };
})();
