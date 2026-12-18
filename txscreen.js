/* txscreen.js — a full-screen, bank-style transaction page.
   CPTx.run({ title, amountKobo, to, send, poll, rows, onClose })
     Shows an animated "Processing…" page while send() runs, then a Successful page with a receipt (share / download as an
     image). If the bank has not confirmed yet it shows "Processing" and keeps checking in the background, switching to
     Successful or Failed by itself. send() resolves { status:'success'|'pending', ... } or throws (→ Failed page).
       rows(result)  → [[label, value], …] for the receipt
       poll(result)  → 'success' | 'failed' | 'pending'   (called every few seconds while pending)
   CPTx.view({ state, title, amountKobo, rows, note })  — the same page for an old transaction (history → "Receipt").
   Pure DOM, no libraries. Sits underneath the PIN pop-up (payments.js) so PIN always comes first. */
window.CPTx = (function () {
  const NGN = (k) => '₦' + (Number(k) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let styled = false;
  function style() {
    if (styled) return; styled = true;
    const st = document.createElement('style');
    st.textContent = `.cptx{position:fixed;inset:0;z-index:9000;overflow-y:auto;background:linear-gradient(180deg,#2a1470 0%,#14102b 55%,#0e0a22 100%);color:#f4f2fb;font-family:inherit;display:flex;flex-direction:column;align-items:center;padding:56px 18px 28px;-webkit-overflow-scrolling:touch}
.cptx *{box-sizing:border-box}.cptx h2{margin:18px 0 4px;font-size:21px;text-align:center}.cptx .sub{margin:0;font-size:13.5px;opacity:.75;text-align:center;line-height:1.5;max-width:320px}
.cptx .amt{font-size:34px;font-weight:800;margin:12px 0 2px;letter-spacing:.5px}.cptx .ic{width:96px;height:96px;display:flex;align-items:center;justify-content:center}
.cptx .spin{width:84px;height:84px;border-radius:50%;border:6px solid rgba(255,255,255,.14);border-top-color:#f5c518;animation:cptxspin 1s linear infinite}
@keyframes cptxspin{to{transform:rotate(360deg)}}
.cptx .steps{display:flex;gap:8px;margin:18px 0 0;font-size:12px}.cptx .steps span{padding:5px 10px;border-radius:99px;background:rgba(255,255,255,.1);opacity:.55;transition:.3s}.cptx .steps span.on{background:#f5c518;color:#1a1530;opacity:1;font-weight:700}
.cptx .badge{width:96px;height:96px;border-radius:50%;display:flex;align-items:center;justify-content:center;animation:cptxpop .45s cubic-bezier(.2,1.4,.4,1) both}
.cptx .badge.ok{background:#16a34a}.cptx .badge.bad{background:#dc2626}.cptx .badge.wait{background:#d97706}
.cptx .badge svg{width:50px;height:50px;stroke:#fff;fill:none;stroke-width:3.4;stroke-linecap:round;stroke-linejoin:round}
.cptx .badge.ok path{stroke-dasharray:40;stroke-dashoffset:40;animation:cptxdraw .5s .25s ease forwards}
@keyframes cptxdraw{to{stroke-dashoffset:0}}@keyframes cptxpop{from{transform:scale(.4);opacity:0}to{transform:scale(1);opacity:1}}
.cptx .card{width:100%;max-width:400px;margin:22px 0 0;background:#fff;color:#16121f;border-radius:20px;padding:6px 18px}
.cptx .row{display:flex;justify-content:space-between;gap:14px;padding:12px 0;border-bottom:1px dashed #e2deef;font-size:13.5px}.cptx .row:last-child{border:0}
.cptx .row span{color:#7a7390;flex:none}.cptx .row b{text-align:right;word-break:break-word;font-weight:700}
.cptx .btns{width:100%;max-width:400px;display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:16px}
.cptx button{border:0;border-radius:14px;padding:14px;font-size:14.5px;font-weight:800;cursor:pointer;font-family:inherit}
.cptx .go{grid-column:1/-1;background:#f5c518;color:#1a1530}.cptx .soft{background:rgba(255,255,255,.14);color:#fff}
.cptx .note{max-width:400px;margin-top:14px;font-size:12.5px;opacity:.7;text-align:center;line-height:1.5}`;
    document.head.appendChild(st);
  }

  const ICON = {
    ok: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    bad: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    wait: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  };
  const rowsHTML = (rows) => '<div class="card">' + rows.filter((r) => r && r[1] != null && r[1] !== '').map(([k, v]) => `<div class="row"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('') + '</div>';

  // ---- receipt as an image (canvas), shared or saved ----
  function receiptBlob({ title, amountKobo, state, rows }) {
    return new Promise((resolve) => {
      const list = rows.filter((r) => r && r[1] != null && r[1] !== '');
      const c = document.createElement('canvas'), x = c.getContext('2d');
      c.width = 720; c.height = 430 + list.length * 66 + 60;
      const fill = (col, X, Y, W, H, r = 0) => { x.fillStyle = col; x.beginPath(); if (x.roundRect) x.roundRect(X, Y, W, H, r); else x.rect(X, Y, W, H); x.fill(); };
      const write = (s, X, Y, size, col, align = 'left', max = 600) => { x.fillStyle = col; x.font = `bold ${size}px sans-serif`; x.textAlign = align; x.fillText(String(s), X, Y, max); };
      fill('#5B21B6', 0, 0, 720, c.height); fill('#fff', 32, 120, 656, c.height - 190, 32);
      write('Camplugie', 360, 78, 42, '#fff', 'center');
      write(title, 360, 190, 30, '#4B455C', 'center');
      if (amountKobo != null) write(NGN(amountKobo), 360, 262, 60, '#16121F', 'center');
      const chip = state === 'success' ? ['Successful', '#16a34a'] : state === 'pending' ? ['Processing', '#d97706'] : ['Failed', '#dc2626'];
      fill(chip[1], 270, 288, 180, 44, 22); write(chip[0], 360, 319, 24, '#fff', 'center');
      let y = 392;
      x.setLineDash([10, 8]); x.strokeStyle = '#D9D5E6'; x.beginPath(); x.moveTo(60, y - 30); x.lineTo(660, y - 30); x.stroke();
      list.forEach(([k, v]) => { write(k, 60, y, 23, '#7A7390', 'left', 230); write(v, 660, y, 25, '#16121F', 'right', 360); y += 66; });
      write('Thank you for using Camplugie', 360, c.height - 24, 23, '#fff', 'center');
      c.toBlob(resolve, 'image/png');
    });
  }
  async function shareOrSave(blob, name, share) {
    const file = new File([blob], name, { type: 'image/png' });
    const save = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };
    if (share && navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: 'Camplugie receipt' }); } catch (e) { if (e.name !== 'AbortError') save(); } } else save();
  }

  // ---- the page ----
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
    const head = o.state === 'success' ? `${o.title} successful` : o.state === 'pending' ? `${o.title} processing` : `${o.title} failed`;
    const sub = o.note || (o.state === 'success' ? 'Your transaction was completed.' : o.state === 'pending' ? 'Your bank has not confirmed yet. We will update this page and notify you — you don’t need to do anything.' : 'This transaction could not be completed.');
    pg.el.innerHTML = `<div class="badge ${o.state === 'success' ? 'ok' : o.state === 'pending' ? 'wait' : 'bad'}">${ICON[o.state === 'success' ? 'ok' : o.state === 'pending' ? 'wait' : 'bad']}</div>
      <h2>${esc(head)}</h2><div class="amt">${o.amountKobo != null ? NGN(o.amountKobo) : ''}</div><p class="sub">${esc(sub)}</p>
      ${o.rows && o.rows.length ? rowsHTML(o.rows) : ''}
      <div class="btns">${o.state !== 'failed' && o.rows && o.rows.length ? '<button class="soft" data-share>Share receipt</button><button class="soft" data-dl>Download</button>' : ''}<button class="go" data-done>Done</button></div>
      ${o.state === 'pending' ? '<p class="note">You can close this page. The status also shows in your history.</p>' : ''}`;
    const done = () => { pg.close(); if (onClose) onClose(); };
    pg.el.querySelector('[data-done]').onclick = done;
    const mk = () => receiptBlob({ title: o.title + ' receipt', amountKobo: o.amountKobo, state: o.state, rows: o.rows || [] });
    const sh = pg.el.querySelector('[data-share]'), dl = pg.el.querySelector('[data-dl]');
    const name = `camplugie-receipt-${(o.name || Date.now())}.png`;
    if (sh) sh.onclick = async () => shareOrSave(await mk(), name, true);
    if (dl) dl.onclick = async () => shareOrSave(await mk(), name, false);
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
      const rcpt = err && err.data && err.data.receipt;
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

  // Receipt for something that already happened (history → "Receipt")
  function view({ state, title, amountKobo, rows, note, name }) {
    const pg = open();
    showState(pg, { state: state || 'success', title, amountKobo, rows, note, name }, null);
  }

  return { run, view, NGN };
})();
