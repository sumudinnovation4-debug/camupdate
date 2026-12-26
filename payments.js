/* payments.js — shared across cart.html, chat-thread.html, swift.html, wallet.html
   Requires on the page:
     <script src="https://js.paystack.co/v1/inline.js"></script>
     window.sb            -> supabase client (already set up on every page)
     window.CP_PAYSTACK_PUBLIC_KEY -> your pk_test_/pk_live_ key (safe to expose)
   Talks to the Vercel functions in /api — those hold the secret key, this file never does. */

window.CPPay = (function () {
  const API = ''; // same-origin Vercel functions, e.g. '' -> '/api/paystack/initialize'

  // Sends a request. If the server says a transaction PIN is needed (wallet spending only — guests paying by card never
  // get this), the PIN pop-up appears and the SAME request is sent again with the PIN. Withdrawals, airtime, data, bills,
  // paying with the wallet and sending money all go through here, so every page gets the PIN step without changes.
  async function post(path, body, _depth) {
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
    if (!r.ok) {
      const depth = _depth || 0;
      if (path !== 'wallet/pin' && depth < 6 && (data.code === 'PIN_REQUIRED' || data.code === 'PIN_SETUP_REQUIRED' || data.code === 'PIN_WRONG')) {
        const pin = data.code === 'PIN_SETUP_REQUIRED' ? await PINUI.create() : await PINUI.ask({ error: data.code === 'PIN_WRONG' ? data.error : '' });
        if (!pin) { const e = new Error('PIN cancelled'); e.code = 'PIN_CANCELLED'; throw e; }
        return post(path, { ...body, pin }, depth + 1);
      }
      const e = new Error(data.error || 'Request failed'); e.code = data.code; e.detail = data.detail; e.data = data; throw e;
    }
    return data;
  }

  // ───────────────────────── Transaction PIN pop-ups ─────────────────────────
  const PINUI = (function () {
    let styled = false;
    function style() {
      if (styled) return; styled = true;
      const st = document.createElement('style');
      st.textContent = `.cpin-ov{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center;padding:20px;font-family:inherit}
.cpin-card{width:100%;max-width:340px;background:#17142a;color:#f4f2fb;border:1px solid rgba(255,255,255,.12);border-radius:20px;padding:22px 20px;text-align:center}
.cpin-card h3{margin:0 0 6px;font-size:18px}.cpin-sub{margin:0 0 14px;font-size:13px;opacity:.75;line-height:1.45}
.cpin-in{width:100%;box-sizing:border-box;margin:6px 0;padding:13px;border-radius:12px;border:1px solid rgba(255,255,255,.18);background:#0f0d1c;color:#fff;font-size:22px;letter-spacing:12px;text-align:center}
.cpin-in.code{letter-spacing:8px;font-size:20px}.cpin-lbl{display:block;text-align:left;font-size:12px;opacity:.7;margin:8px 2px 0}
.cpin-err{min-height:18px;margin:4px 0 8px;font-size:12.5px;color:#ff8a80}.cpin-ok{color:#8affb0}
.cpin-go{width:100%;padding:13px;border:0;border-radius:12px;background:#f5c518;color:#1a1530;font-weight:800;font-size:15px;cursor:pointer}.cpin-go:disabled{opacity:.55}
.cpin-link{display:block;width:100%;background:none;border:0;color:#b9a8ff;font-size:13px;padding:10px 0 0;cursor:pointer}`;
      document.head.appendChild(st);
    }
    function open(html) { style(); const ov = document.createElement('div'); ov.className = 'cpin-ov'; ov.innerHTML = '<div class="cpin-card">' + html + '</div>'; document.body.appendChild(ov); return ov; }
    const q = (ov, sel) => ov.querySelector(sel);
    const num = (inp, n) => inp.addEventListener('input', () => { inp.value = inp.value.replace(/\D/g, '').slice(0, n); });
    const say = (ov, msg, ok) => { const e = q(ov, '.cpin-err'); e.textContent = msg || ''; e.className = 'cpin-err' + (ok ? ' cpin-ok' : ''); };

    // Enter the PIN → resolves the PIN, or null if cancelled
    function ask({ error } = {}) {
      return new Promise((resolve) => {
        const ov = open('<h3>Enter your PIN</h3><p class="cpin-sub">Confirm this with your 4-digit transaction PIN.</p><input class="cpin-in" type="password" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="••••"><div class="cpin-err"></div><button class="cpin-go">Confirm</button><button class="cpin-link" data-f>Forgot PIN?</button><button class="cpin-link" data-c>Cancel</button>');
        const inp = q(ov, '.cpin-in'); num(inp, 4); say(ov, error); setTimeout(() => inp.focus(), 50);
        const done = (v) => { ov.remove(); resolve(v); };
        const go = () => { if (inp.value.length !== 4) return say(ov, 'Enter your 4 digits.'); done(inp.value); };
        inp.addEventListener('input', () => { if (inp.value.length === 4) go(); });
        q(ov, '.cpin-go').onclick = go; q(ov, '[data-c]').onclick = () => done(null);
        q(ov, '[data-f]').onclick = async () => { ov.remove(); resolve(await reset()); };
      });
    }

    // Two fields (PIN + again). `fields` = extra leading inputs, e.g. the current PIN. Resolves the new PIN or null.
    function form({ title, sub, withCurrent, onSubmit, cancelLabel }) {
      return new Promise((resolve) => {
        const ov = open(`<h3>${title}</h3><p class="cpin-sub">${sub}</p>${withCurrent ? '<label class="cpin-lbl">Current PIN</label><input class="cpin-in" id="a0" type="password" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="••••">' : ''}<label class="cpin-lbl">New 4-digit PIN</label><input class="cpin-in" id="a1" type="password" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="••••"><label class="cpin-lbl">Type it again</label><input class="cpin-in" id="a2" type="password" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="••••"><div class="cpin-err"></div><button class="cpin-go">Save PIN</button><button class="cpin-link" data-c>${cancelLabel || 'Cancel'}</button>`);
        ['#a0', '#a1', '#a2'].forEach((id) => { const i = q(ov, id); if (i) num(i, 4); });
        setTimeout(() => (q(ov, '#a0') || q(ov, '#a1')).focus(), 50);
        const done = (v) => { ov.remove(); resolve(v); };
        q(ov, '[data-c]').onclick = () => done(null);
        const btn = q(ov, '.cpin-go');
        btn.onclick = async () => {
          const cur = q(ov, '#a0') ? q(ov, '#a0').value : null, a = q(ov, '#a1').value, b = q(ov, '#a2').value;
          if (withCurrent && cur.length !== 4) return say(ov, 'Enter your current PIN.');
          if (a.length !== 4) return say(ov, 'Your PIN must be 4 digits.');
          if (a !== b) return say(ov, 'The two PINs do not match.');
          btn.disabled = true; say(ov, '');
          try { await onSubmit({ current: cur, pin: a }); done(a); }
          catch (e) { btn.disabled = false; say(ov, e.message || 'Could not save your PIN.'); }
        };
      });
    }

    // First PIN. Resolves the new PIN, or null if cancelled.
    const create = () => form({ title: 'Create your transaction PIN', sub: 'You will use this 4-digit PIN to confirm wallet payments, airtime, data, bills, transfers and withdrawals. Never share it.', cancelLabel: 'Not now',
      onSubmit: ({ pin }) => post('wallet/pin', { action: 'set', pin }) });

    const change = () => form({ title: 'Change your PIN', sub: 'Enter your current PIN, then choose a new one.', withCurrent: true,
      onSubmit: ({ current, pin }) => post('wallet/pin', { action: 'change', current_pin: current, new_pin: pin }) });

    // Forgot PIN: a one-time code goes to the email/phone the person verified, then they choose a new PIN. Resolves the new PIN or null.
    function reset() {
      return new Promise(async (resolve) => {
        const ov = open('<h3>Reset your PIN</h3><p class="cpin-sub" id="rs">Sending a code…</p><label class="cpin-lbl">6-digit code</label><input class="cpin-in code" id="rc" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="••••••"><label class="cpin-lbl">New 4-digit PIN</label><input class="cpin-in" id="r1" type="password" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="••••"><label class="cpin-lbl">Type it again</label><input class="cpin-in" id="r2" type="password" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="••••"><div class="cpin-err"></div><button class="cpin-go">Reset PIN</button><button class="cpin-link" data-r>Send the code again</button><button class="cpin-link" data-c>Cancel</button>');
        num(q(ov, '#rc'), 6); num(q(ov, '#r1'), 4); num(q(ov, '#r2'), 4);
        const done = (v) => { ov.remove(); resolve(v); };
        const send = async () => { try { const r = await post('wallet/pin', { action: 'reset-send' }); q(ov, '#rs').textContent = 'We sent a code to ' + r.sent_to + '.'; say(ov, ''); } catch (e) { q(ov, '#rs').textContent = 'Could not send a code.'; say(ov, e.message); } };
        q(ov, '[data-c]').onclick = () => done(null); q(ov, '[data-r]').onclick = send; send();
        const btn = q(ov, '.cpin-go');
        btn.onclick = async () => {
          const code = q(ov, '#rc').value, a = q(ov, '#r1').value, b = q(ov, '#r2').value;
          if (code.length !== 6) return say(ov, 'Enter the 6-digit code.');
          if (a.length !== 4) return say(ov, 'Your PIN must be 4 digits.');
          if (a !== b) return say(ov, 'The two PINs do not match.');
          btn.disabled = true; say(ov, '');
          try { await post('wallet/pin', { action: 'reset', code, new_pin: a }); done(a); } catch (e) { btn.disabled = false; say(ov, e.message || 'Could not reset your PIN.'); }
        };
      });
    }

    // The "Transaction PIN" button on the wallet page.
    async function manage() {
      let st = {}; try { st = await post('wallet/pin', { action: 'status' }); } catch (_) {}
      if (!st.has_pin) { const p = await create(); if (p) alert('Your transaction PIN is set.'); return; }
      return new Promise((resolve) => {
        const ov = open('<h3>Transaction PIN</h3><p class="cpin-sub">Your PIN protects wallet payments, airtime, data, bills, transfers and withdrawals.</p><button class="cpin-go" data-ch>Change PIN</button><button class="cpin-link" data-fg>Forgot PIN? Reset with a code</button><button class="cpin-link" data-c>Close</button>');
        const done = () => { ov.remove(); resolve(); };
        q(ov, '[data-c]').onclick = done;
        q(ov, '[data-ch]').onclick = async () => { ov.remove(); const p = await change(); if (p) alert('Your PIN was changed.'); resolve(); };
        q(ov, '[data-fg]').onclick = async () => { ov.remove(); const p = await reset(); if (p) alert('Your PIN was reset.'); resolve(); };
      });
    }
    // Asks for the PIN BEFORE a payment screen opens (so the screen never sits behind the PIN box). Resolves the PIN,
    // '' when this person never needs one (super admin withdrawing), or null if they cancelled.
    async function collect({ skipForSuperAdmin } = {}) {
      let st = {}; try { st = await post('wallet/pin', { action: 'status' }); } catch (_) {}
      if (skipForSuperAdmin && st.super_admin) return '';
      if (st.locked_minutes) throw Object.assign(new Error('Too many wrong PIN tries. Try again in ' + st.locked_minutes + ' minute(s), or reset your PIN from the wallet.'), { code: 'PIN_LOCKED' });
      if (!st.has_pin) return create();
      return ask();
    }
    return { ask, create, change, reset, manage, collect };
  })();

  // --- Airtime & data (AzaBazaar) ---
  const vtuPlans  = (network) => post('wallet/vtu-plans', { network });
  const adminDataPrices = (body) => post('wallet/admin-data-prices', body);   // super admin only
  const vtuCreate = (fields) => post('wallet/vtu-create', fields);
  const vtuPayWithWallet = (orderId) => post('wallet/vtu-pay', { order_id: orderId });
  const vtuStatus = (orderId, guestToken) => post('wallet/vtu-status', { order_id: orderId, guest_token: guestToken });
  const vtuHistory = () => post('wallet/vtu-history', {});
  // Pays an already-created vtu order. Guests AND signed-in accounts use the same two rails:
  // channel 'transfer' → bank transfer through a Bachs checkout (one-time account number); anything else → Paystack popup, CARD ONLY.
  async function vtuPayWithPaystack({ orderId, amountKobo, email, guestToken, channel, ctx }) {
    if (channel === 'transfer' && amountKobo >= 10000) return payOrderWithBachs({ orderType: 'vtu', orderId, guestToken, ctx });
    return collectPayment({ email, amountKobo, orderType: 'vtu', orderId, guestToken, cardOnly: true });
  }

  // --- Cable TV & electricity (Peyflex) — guests need no account; accounts can also pay from the wallet ---
  const billProviders = () => post('wallet/bill-cable-providers', {});
  const billPlans = (service, provider) => post(service === 'cable' ? 'wallet/bill-cable-plans' : 'wallet/bill-electricity-plans', provider ? { provider } : {});
  const billVerify = ({ service, provider, account, type }) => post(service === 'cable' ? 'wallet/bill-cable-verify' : 'wallet/bill-electricity-verify', { provider, account, type });
  const billCreate = (fields) => post('wallet/bill-create', fields);
  const billPayWithWallet = (orderId) => post('wallet/bill-pay', { order_id: orderId });
  const billStatus = (orderId, guestToken) => post('wallet/bill-status', { order_id: orderId, guest_token: guestToken });
  const billHistory = () => post('wallet/bill-history', {});
  async function billPayWithPaystack({ orderId, amountKobo, email, guestToken, channel, ctx }) {
    if (channel === 'transfer' && amountKobo >= 10000) return payOrderWithBachs({ orderType: 'bill', orderId, guestToken, ctx });
    return collectPayment({ email, amountKobo, orderType: 'bill', orderId, guestToken, cardOnly: true });
  }

  // Bank transfer for an airtime / data / bill order: the server makes a Bachs checkout for THIS order (price read from the order).
  // We remember the order on this phone, then send the customer to Bachs's page IN THIS TAB (one-time account number, ~30 min).
  // Bachs sends them back to topup.html / bills.html with ?bachs=done, and that page picks the order up again (resumeBachs) and
  // shows the receipt. Even if they never come back, the server settles the order from Bachs's webhook, so it is still delivered.
  // (A pop-up window is not used: phones block it and the page it left behind showed "Processing" forever.)
  const PENDING_KEY = 'cp_bachs_pending';
  function getPendingBachs() {
    try {
      const p = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
      if (!p || !p.id || Date.now() - Number(p.ts || 0) > 3 * 3600 * 1000) { localStorage.removeItem(PENDING_KEY); return null; }
      return p;
    } catch (_) { return null; }
  }
  function clearPendingBachs() { try { localStorage.removeItem(PENDING_KEY); } catch (_) {} }
  const orderCheckoutStatus = (orderType, orderId, guestToken) => post('wallet/order-checkout', { op: 'status', order_type: orderType, order_id: orderId, ...(guestToken ? { guest_token: guestToken } : {}) });
  async function payOrderWithBachs({ orderType, orderId, guestToken, ctx }) {
    const init = await post('wallet/order-checkout', { op: 'create', order_type: orderType, order_id: orderId, ...(guestToken ? { guest_token: guestToken } : {}) });
    try { localStorage.setItem(PENDING_KEY, JSON.stringify({ type: orderType, id: orderId, token: guestToken || null, ctx: ctx || null, ts: Date.now() })); } catch (_) {}
    location.href = init.checkout_url;
    return new Promise(() => {});          // the page is leaving; it is picked up again when Bachs sends the customer back
  }

  function nairaToKobo(naira) { return Math.round(Number(naira) * 100); }

  // Opens the Paystack popup for an amount that was already fixed server-side
  // (via /api/paystack-initialize), then verifies server-side before resolving.
  // cardOnly: true → the Paystack popup offers cards only (airtime / data / bills — bank transfer for those goes through Bachs).
  async function collectPayment({ email, amountKobo, orderType, orderId, guestToken, cardOnly }) {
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
        ...(cardOnly ? { channels: ['card'] } : init.channels ? { channels: init.channels } : {}),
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
  async function p2pSend({ senderId, receiverId, amountKobo, note, pin }) {
    return post('wallet/p2p-send', { sender_id: senderId, receiver_id: receiverId, amount_kobo: amountKobo, note, ...(pin ? { pin } : {}) });
  }
  async function withdraw({ userId, amountKobo, otpCode, pin }) {
    return post('wallet/withdraw', { user_id: userId, amount_kobo: amountKobo, ...(otpCode ? { otp_code: otpCode } : {}), ...(pin ? { pin } : {}) });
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
  // Where to send money to fund the wallet: Camplugie's Bachs virtual account + this user's personal deposit code.
  // Resolves { account_number, bank_name, account_name, deposit_code, sandbox }. The credit arrives by itself (webhook).
  async function depositAccount() {
    return post('wallet/deposit-account', {});
  }
  // Bank-transfer funding: creates a Bachs checkout for THIS amount. Resolves { checkout_id, checkout_url, amount_kobo, expires_at } —
  // send the student to checkout_url; Bachs shows a one-time account number for exactly this payment (no code to type).
  async function fundCheckout({ amountKobo }) {
    return post('wallet/fund-checkout', { amount_kobo: amountKobo });
  }
  // After the student returns: { status: 'open' | 'paid' | 'expired' | 'review', amount_kobo }. sync asks Bachs directly.
  async function fundCheckoutStatus(checkoutId, sync) {
    let token = null;
    try { const { data } = await window.sb.auth.getSession(); token = data && data.session && data.session.access_token; } catch (_) {}
    const r = await fetch(`${API}/api/wallet/fund-checkout?${checkoutId ? 'checkout_id=' + encodeURIComponent(checkoutId) + '&' : ''}${sync ? 'sync=1' : ''}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Could not check that payment');
    return j;
  }
  // The student's recent bank-transfer top-ups (newest first). sync asks Bachs about any that are not credited yet, so a paid one gets credited now.
  async function fundCheckoutList(sync) {
    let token = null;
    try { const { data } = await window.sb.auth.getSession(); token = data && data.session && data.session.access_token; } catch (_) {}
    const r = await fetch(`${API}/api/wallet/fund-checkout?list=1${sync ? '&sync=1' : ''}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Could not load your top-ups');
    return j;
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
    vtuPlans, adminDataPrices, vtuCreate, vtuPayWithWallet, vtuPayWithPaystack, vtuStatus, vtuHistory,
    billProviders, billPlans, billVerify, billCreate, billPayWithWallet, billPayWithPaystack, billStatus, billHistory,
    resolveAccount, saveBankAccount, listBanks,
    getWalletBalance, fundWallet, depositAccount, fundCheckout, fundCheckoutStatus, fundCheckoutList, payOrderWithBachs, orderCheckoutStatus, getPendingBachs, clearPendingBachs, p2pSend, withdraw, withdrawOtpSend, syncWithdrawals, getTransactions,
    pin: PINUI,
  };
})();
