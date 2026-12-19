/* txscreen.js — a full-screen, bank-style transaction page.
   CPTx.run({ title, amountKobo, to, send, poll, rows, onClose })
     Shows an animated "Processing…" page while send() runs, then the Camplugie receipt (receipt-ui.js) with Share / Download.
     If the bank has not confirmed yet it shows "Processing" and keeps checking in the background, switching to
     Successful or Failed by itself. send() resolves { status:'success'|'pending', ... } or throws (→ Failed page).
       rows(result)  → [[label, value], …] for the receipt
       poll(result)  → 'success' | 'failed' | 'pending'   (called every few seconds while pending)
   CPTx.view({ state, title, amountKobo, rows, note, name })  — the same receipt page for an old transaction (history → tap a row).
   Needs receipt-ui.js loaded first. Sits underneath the PIN pop-up (payments.js) so PIN always comes first. */
window.CPTx = (function () {
  const R = () => window.CPReceiptUI;
  const NGN = (k) => '₦' + (Number(k) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let styled = false;
  function style() {
    if (styled) return; styled = true;
    const st = document.createElement('style');
    st.textContent = `.cptx{position:fixed;inset:0;z-index:9000;overflow-y:auto;background:linear-gradient(180deg,#f3effc 0%,#fff 70%);color:#16121f;font-family:inherit;display:flex;flex-direction:column;align-items:center;padding:calc(34px + env(safe-area-inset-top,0px)) 18px calc(28px + env(safe-area-inset-bottom,0px));-webkit-overflow-scrolling:touch}
.cptx *{box-sizing:border-box}
.cptx h2{margin:22px 0 4px;font-size:21px;text-align:center}.cptx .sub{margin:0;font-size:13.5px;color:#6f6a82;text-align:center;line-height:1.5;max-width:320px}
.cptx .amt{font-size:34px;font-weight:800;margin:12px 0 2px;letter-spacing:-.5px}.cptx .ic{width:96px;height:96px;display:flex;align-items:center;justify-content:center;margin-top:60px}
.cptx .spin{width:84px;height:84px;border-radius:50%;border:6px solid #e4dcf8;border-top-color:#6a2ff0;animation:cptxspin 1s linear infinite}
@keyframes cptxspin{to{transform:rotate(360deg)}}
.cptx .steps{display:flex;gap:8px;margin:18px 0 0;font-size:12px}.cptx .steps span{padding:5px 10px;border-radius:99px;background:#ece7f8;color:#6f6a82;opacity:.7;transition:.3s}.cptx .steps span.on{background:#6a2ff0;color:#fff;opacity:1;font-weight:700}
.cptx .done{width:100%;max-width:430px;margin-top:12px;border:0;border-radius:999px;padding:16px;font:inherit;font-size:16px;font-weight:800;cursor:pointer;background:transparent;color:#6a2ff0}
.cptx .note{max-width:400px;margin-top:6px;font-size:12.5px;color:#6f6a82;text-align:center;line-height:1.5}`;
    document.head.appendChild(st);
  }

  function open() {
    style();
    const el = document.createElement('div'); el.className = 'cptx'; document.body.appendChild(el);
    document.documentElement.style.overflow = 'hidden';
    const timers = [];
    return { el, timers, close() { timers.forEach(clearInterval); el.remove(); document.documentElement.style.overflow = ''; } };
  }

  function showProcessing(pg, { title, amountKobo, to }) {
    pg.el.innerHTML = `<div class="ic"><div class="spin"></div></div><h2>Processing…</h2><div class="amt">${amountKobo != null ? NGN(amountKobo) : ''}</div>
      <p class="sub">${to ? esc(title) + ' to <b>' + esc(to) + '</b>.<br>' : ''}Please don’t close this page.</p>
      <div class="steps"><span class="on">Verifying</span><span>Sending</span><span>Confirming</span></div>`;
    let i = 0; const dots = pg.el.querySelectorAll('.steps span');
    pg.timers.push(setInterval(() => { i = Math.min(i + 1, 2); dots.forEach((d, n) => d.classList.toggle('on', n <= i)); }, 1400));
  }

  // final / pending / failed page. `o` = { state, title, amountKobo, rows, note, name }
  function showState(pg, o, onClose) {
    pg.timers.forEach(clearInterval); pg.timers.length = 0;
    const note = o.note || (o.state === 'pending' ? 'Your bank has not confirmed yet. We will update this page and notify you — you don’t need to do anything.' : o.state === 'failed' ? 'This transaction could not be completed.' : '');
    const opts = { state: o.state, title: o.title, amountKobo: o.amountKobo, rows: o.rows || [], note, name: o.name };
    pg.el.innerHTML = R().card(opts) + '<button type="button" class="done" data-done>Done</button>' + (o.state === 'pending' ? '<p class="note">You can close this page. The status also shows in your transaction list.</p>' : '');
    R().bind(pg.el, opts);
    pg.el.scrollTop = 0;
    pg.el.querySelector('[data-done]').onclick = () => { pg.close(); if (onClose) onClose(); };
  }

  async function run({ title, amountKobo, to, send, poll, rows, onClose, failNote, handleError }) {
    const pg = open();
    showProcessing(pg, { title, amountKobo, to });
    const minShow = new Promise((r) => setTimeout(r, 1800));      // let people see it working, like a bank app
    let result;
    try { result = await send(); }
    catch (err) {
      if (handleError && handleError(err)) { pg.close(); return { state: 'failed', error: err, handled: true }; }   // the page showed it somewhere better
      await minShow;
      showState(pg, { state: 'failed', title, amountKobo, note: (err && err.message) ? err.message + (err.data && err.data.refunded ? ' Your money is back in your wallet.' : '') : (failNote || undefined), rows: [] }, onClose);
      return { state: 'failed', error: err };
    }
    await minShow;
    const rw = () => (rows ? rows(result) : []);
    if (result && result.status === 'pending') {
      showState(pg, { state: 'pending', title, amountKobo, rows: rw().map(([k, v]) => (k === 'Status' ? [k, 'Processing'] : [k, v])), name: result.reference }, onClose);
      if (poll) {   // keep checking quietly; flip the page when the bank answers
        let n = 0;
        const t = setInterval(async () => {
          if (!document.body.contains(pg.el) || ++n > 24) return clearInterval(t);
          let s = 'pending'; try { s = await poll(result); } catch (_) {}
          if (s === 'success') { clearInterval(t); showState(pg, { state: 'success', title, amountKobo, rows: rw(), name: result.reference }, onClose); }
          else if (s === 'failed') { clearInterval(t); showState(pg, { state: 'failed', title, amountKobo, note: 'The bank could not complete this. Your money is back in your wallet.', rows: [] }, onClose); }
        }, 4000);
        pg.timers.push(t);
      }
      return { state: 'pending', result };
    }
    showState(pg, { state: 'success', title, amountKobo, rows: rw(), name: result && result.reference }, onClose);
    return { state: 'success', result };
  }

  // Receipt for something that already happened (history → tap a row)
  function view({ state, title, amountKobo, rows, note, name }) {
    const pg = open();
    showState(pg, { state: state || 'success', title, amountKobo, rows, note, name }, null);
  }

  return { run, view, NGN };
})();
