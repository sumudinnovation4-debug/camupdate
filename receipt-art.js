/* receipt-art.js — THE Camplugie receipt. One design, used everywhere (wallet, withdrawals, transfers, airtime & data,
   bills, history). It draws the same card on screen and as the PNG people share or download.
     CPReceiptArt.view({ state, title, amountKobo, rows, note, name, onClose })  → full-screen receipt page
     CPReceiptArt.blob({ state, title, amountKobo, rows })                       → Promise<PNG blob> (same design)
     CPReceiptArt.share(opts) / .download(opts)
   state: 'success' | 'pending' | 'failed'.  rows: [[label, value], …] (empty values are hidden). */
window.CPReceiptArt = (function () {
  const NGN = (k) => '₦' + (Number(k) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ICON_SRC = '/icons/icon-192.png';
  const STATE = {
    success: { pill: 'Successful', pillBg: '#c9f5d3', pillFg: '#16a34a', ring: '#22c55e', halo: 'rgba(34,197,94,.12)' },
    pending: { pill: 'Processing', pillBg: '#fde9c4', pillFg: '#b45309', ring: '#f59e0b', halo: 'rgba(245,158,11,.14)' },
    failed:  { pill: 'Failed',     pillBg: '#fcd5d5', pillFg: '#dc2626', ring: '#ef4444', halo: 'rgba(239,68,68,.12)' },
  };
  const stateOf = (s) => (STATE[s] ? s : 'success');
  const visible = (rows) => (rows || []).filter((r) => r && r[1] != null && String(r[1]).trim() !== '');
  const isMono = (k) => /reference|transaction id|token/i.test(k);
  const pillText = (o) => (o.pillText || STATE[stateOf(o.state)].pill);
  const headline = (o) => (o.title ? (/receipt$/i.test(o.title) ? o.title : o.title + ' receipt') : 'Receipt');

  /* ---------------------------------------------------------------- on-screen page */
  let styled = false;
  function style() {
    if (styled) return; styled = true;
    const st = document.createElement('style');
    st.textContent = `
.cprx{position:fixed;inset:0;z-index:9500;overflow-y:auto;-webkit-overflow-scrolling:touch;background:linear-gradient(180deg,#f3efff 0%,#faf9ff 38%,#fff 100%);color:#14102b;font-family:inherit;padding:calc(env(safe-area-inset-top,0px) + 26px) 18px calc(env(safe-area-inset-bottom,0px) + 28px);display:flex;flex-direction:column;align-items:center}
.cprx *{box-sizing:border-box}
.cprx .x{position:absolute;top:calc(env(safe-area-inset-top,0px) + 14px);right:16px;width:38px;height:38px;border-radius:50%;border:0;background:rgba(91,46,232,.09);color:#5b2ee8;font-size:20px;font-weight:700;line-height:1;cursor:pointer}
.cprx .logo{width:62px;height:62px;border-radius:16px;box-shadow:0 8px 22px rgba(91,46,232,.28);background:#2a1470;display:block}
.cprx .brand{margin:10px 0 18px;font-size:23px;font-weight:800;letter-spacing:-.2px;color:#14102b}
.cprx .card{width:100%;max-width:420px;background:#fff;border-radius:26px;box-shadow:0 14px 44px rgba(60,30,140,.10);padding:26px 20px 8px}
.cprx .top{display:flex;flex-direction:column;align-items:center;text-align:center}
.cprx .halo{width:70px;height:70px;border-radius:50%;display:flex;align-items:center;justify-content:center}
.cprx .dot{width:46px;height:46px;border-radius:50%;display:flex;align-items:center;justify-content:center}
.cprx .dot svg{width:26px;height:26px;stroke:#fff;fill:none;stroke-width:3.4;stroke-linecap:round;stroke-linejoin:round}
.cprx .ttl{margin:14px 0 4px;font-size:15.5px;color:#5b5670}
.cprx .amt{font-size:34px;font-weight:800;letter-spacing:-.5px;line-height:1.15}
.cprx .pill{display:inline-flex;align-items:center;gap:6px;margin:12px 0 4px;padding:6px 14px;border-radius:999px;font-size:14px;font-weight:700}
.cprx .pill svg{width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:3;stroke-linecap:round;stroke-linejoin:round}
.cprx .note{margin:8px 6px 0;font-size:13px;line-height:1.5;color:#6b6684;max-width:320px}
.cprx .tear{position:relative;margin:18px -20px 6px;border-top:1.5px dashed #ddd8ee}
.cprx .tear:before,.cprx .tear:after{content:"";position:absolute;top:-11px;width:20px;height:20px;border-radius:50%;background:#f6f3ff}
.cprx .tear:before{left:-10px}.cprx .tear:after{right:-10px}
.cprx .row{display:flex;justify-content:space-between;align-items:baseline;gap:16px;padding:14px 0;border-bottom:1px solid #eeebf6;font-size:14px}
.cprx .row:last-child{border-bottom:0}
.cprx .row span{color:#6b6684;flex:none}
.cprx .row b{text-align:right;font-weight:700;color:#14102b;word-break:break-word}
.cprx .row b.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;font-weight:600}
.cprx .row b.good{color:#16a34a}.cprx .row b.wait{color:#b45309}.cprx .row b.bad{color:#dc2626}
.cprx .btns{width:100%;max-width:420px;display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:20px}
.cprx .btns button{display:flex;align-items:center;justify-content:center;gap:8px;border:0;border-radius:999px;padding:16px;font:inherit;font-size:16px;font-weight:800;cursor:pointer}
.cprx .btns svg{width:20px;height:20px;stroke:currentColor;fill:none;stroke-width:2.3;stroke-linecap:round;stroke-linejoin:round}
.cprx .sh{background:#e7defb;color:#6d3ce6}.cprx .dl{background:#5b2ee8;color:#fff;box-shadow:0 8px 20px rgba(91,46,232,.32)}
.cprx .thanks{margin:22px 0 4px;font-size:14px;color:#6b6684}.cprx .thanks b{color:#3b3470}
@media (prefers-color-scheme:dark){.cprx{background:linear-gradient(180deg,#1b1340,#120d2b)}.cprx .brand{color:#fff}.cprx .thanks{color:#b5aed3}.cprx .thanks b{color:#fff}.cprx .tear:before,.cprx .tear:after{background:#1a1240}}`;
    document.head.appendChild(st);
  }
  const CHECK = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const CROSS = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  const CLOCK = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
  const ICO = { success: CHECK, pending: CLOCK, failed: CROSS };
  const SHARE_I = '<svg viewBox="0 0 24 24"><path d="M12 15V3M7.5 7.5L12 3l4.5 4.5"/><path d="M5 12v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>';
  const DL_I = '<svg viewBox="0 0 24 24"><path d="M12 3v12M7.5 10.5L12 15l4.5-4.5"/><path d="M5 18v1a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-1"/></svg>';

  function cardHTML(o) {
    const s = stateOf(o.state), c = STATE[s], rows = visible(o.rows);
    const rowHtml = rows.map(([k, v]) => {
      const cls = /^status$/i.test(k) ? (s === 'success' ? 'good' : s === 'pending' ? 'wait' : 'bad') : (isMono(k) ? 'mono' : '');
      return `<div class="row"><span>${esc(k)}</span><b class="${cls}">${esc(v)}</b></div>`;
    }).join('');
    return `<div class="card"><div class="top">
      <div class="halo" style="background:${c.halo}"><div class="dot" style="background:${c.ring}">${ICO[s]}</div></div>
      <div class="ttl">${esc(headline(o))}</div>
      ${o.amountKobo != null ? `<div class="amt">${NGN(o.amountKobo)}</div>` : (o.amountText ? `<div class="amt">${esc(o.amountText)}</div>` : '')}
      <div class="pill" style="background:${c.pillBg};color:${c.pillFg}">${ICO[s]}${esc(pillText(o))}</div>
      ${o.note ? `<p class="note">${esc(o.note)}</p>` : ''}
    </div>${rowHtml ? `<div class="tear"></div>${rowHtml}` : ''}</div>`;
  }

  function view(o) {
    style();
    const el = document.createElement('div'); el.className = 'cprx';
    el.innerHTML = `<button class="x" type="button" aria-label="Close" data-x>×</button>
      <img class="logo" src="${ICON_SRC}" alt="" onerror="this.style.visibility='hidden'">
      <div class="brand">Camplugie</div>${cardHTML(o)}
      ${s_hasRows(o) ? `<div class="btns"><button class="sh" type="button" data-share>${SHARE_I}Share</button><button class="dl" type="button" data-dl>${DL_I}Download</button></div>` : ''}
      <div class="thanks">Thank you for using <b>Camplugie</b></div>`;
    document.body.appendChild(el);
    document.documentElement.style.overflow = 'hidden';
    const close = () => { el.remove(); document.documentElement.style.overflow = ''; if (o.onClose) o.onClose(); };
    el.querySelector('[data-x]').onclick = close;
    const sh = el.querySelector('[data-share]'), dl = el.querySelector('[data-dl]');
    if (sh) sh.onclick = () => share(o);
    if (dl) dl.onclick = () => download(o);
    return { el, close };
  }
  const s_hasRows = (o) => stateOf(o.state) !== 'failed' && visible(o.rows).length > 0;

  /* ---------------------------------------------------------------- PNG (same design, drawn on a canvas) */
  let iconImg = null;
  function loadIcon() {
    if (iconImg) return iconImg;
    iconImg = new Promise((resolve) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = () => resolve(null); i.src = ICON_SRC; });
    return iconImg;
  }
  async function blob(o) {
    const icon = await loadIcon();
    const s = stateOf(o.state), c = STATE[s], rows = visible(o.rows);
    const W = 900, ROW = 84, cardTop = 300, hasRows = rows.length > 0;
    const cardH = 470 + (o.note ? 70 : 0) + (hasRows ? 70 + rows.length * ROW : 30);
    const H = cardTop + cardH + 170;
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const x = cv.getContext('2d');
    const rr = (X, Y, w, h, r) => { x.beginPath(); if (x.roundRect) x.roundRect(X, Y, w, h, r); else x.rect(X, Y, w, h); };
    const txt = (t, X, Y, size, col, weight, align, max, mono) => {
      x.fillStyle = col; x.textAlign = align || 'left';
      x.font = `${weight || 'normal'} ${size}px ${mono ? 'Menlo, Consolas, monospace' : 'system-ui, Roboto, Arial, Helvetica, sans-serif'}`;
      x.fillText(String(t), X, Y, max || 700);
    };
    // page
    const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#f3efff'); g.addColorStop(0.4, '#faf9ff'); g.addColorStop(1, '#ffffff');
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    // logo + name
    x.save(); x.shadowColor = 'rgba(91,46,232,.30)'; x.shadowBlur = 36; x.shadowOffsetY = 12; rr(W / 2 - 60, 58, 120, 120, 30); x.fillStyle = '#2a1470'; x.fill(); x.restore();
    if (icon) { x.save(); rr(W / 2 - 60, 58, 120, 120, 30); x.clip(); x.drawImage(icon, W / 2 - 60, 58, 120, 120); x.restore(); }
    txt('Camplugie', W / 2, 250, 46, '#14102b', '800', 'center');
    // card
    x.save(); x.shadowColor = 'rgba(60,30,140,.12)'; x.shadowBlur = 50; x.shadowOffsetY = 16; rr(50, cardTop, W - 100, cardH, 46); x.fillStyle = '#fff'; x.fill(); x.restore();
    const cx = W / 2; let y = cardTop + 100;
    x.beginPath(); x.arc(cx, y, 66, 0, 7); x.fillStyle = c.halo; x.fill();
    x.beginPath(); x.arc(cx, y, 46, 0, 7); x.fillStyle = c.ring; x.fill();
    x.strokeStyle = '#fff'; x.lineWidth = 9; x.lineCap = 'round'; x.lineJoin = 'round'; x.beginPath();
    if (s === 'success') { x.moveTo(cx - 17, y + 1); x.lineTo(cx - 5, y + 13); x.lineTo(cx + 18, y - 12); }
    else if (s === 'failed') { x.moveTo(cx - 14, y - 14); x.lineTo(cx + 14, y + 14); x.moveTo(cx + 14, y - 14); x.lineTo(cx - 14, y + 14); }
    else { x.arc(cx, y, 22, 0, 7); x.moveTo(cx, y - 11); x.lineTo(cx, y + 1); x.lineTo(cx + 10, y + 7); }
    x.stroke();
    y += 118; txt(headline(o), cx, y, 29, '#5b5670', '500', 'center', 700);
    y += 84; txt(o.amountKobo != null ? NGN(o.amountKobo) : (o.amountText || ''), cx, y, 78, '#14102b', '800', 'center', 700);
    y += 40; const label = pillText(o); const pw = 70 + label.length * 17;
    rr(cx - pw / 2, y, pw, 58, 29); x.fillStyle = c.pillBg; x.fill();
    txt(label, cx + (s === 'success' ? 14 : 0), y + 39, 27, c.pillFg, '700', 'center', pw - 70);
    if (s === 'success') { x.strokeStyle = c.pillFg; x.lineWidth = 4.5; x.beginPath(); x.moveTo(cx - pw / 2 + 24, y + 30); x.lineTo(cx - pw / 2 + 32, y + 38); x.lineTo(cx - pw / 2 + 47, y + 21); x.stroke(); }
    y += 58;
    if (o.note) { y += 52; txt(String(o.note).slice(0, 80), cx, y, 24, '#6b6684', 'normal', 'center', 700); }
    if (hasRows) {
      y += 52; x.setLineDash([12, 9]); x.strokeStyle = '#ddd8ee'; x.lineWidth = 2; x.beginPath(); x.moveTo(50, y); x.lineTo(W - 50, y); x.stroke(); x.setLineDash([]);
      x.fillStyle = '#f6f3ff'; x.beginPath(); x.arc(50, y, 14, 0, 7); x.fill(); x.beginPath(); x.arc(W - 50, y, 14, 0, 7); x.fill();
      y += 56;
      rows.forEach(([k, v], i) => {
        const col = /^status$/i.test(k) ? c.pillFg : '#14102b';
        txt(k, 96, y, 27, '#6b6684', 'normal', 'left', 260);
        txt(v, W - 96, y, 28, col, isMono(k) ? '600' : '700', 'right', 480, isMono(k));
        if (i < rows.length - 1) { x.strokeStyle = '#eeebf6'; x.lineWidth = 2; x.beginPath(); x.moveTo(96, y + 32); x.lineTo(W - 96, y + 32); x.stroke(); }
        y += ROW;
      });
    }
    const fy = cardTop + cardH + 96;
    const FAM = 'system-ui, Roboto, Arial, Helvetica, sans-serif';
    x.font = `normal 27px ${FAM}`; const a = 'Thank you for using', aw = x.measureText(a).width + 9;
    x.font = `700 27px ${FAM}`; const bw = x.measureText('Camplugie').width, sx = W / 2 - (aw + bw) / 2;
    txt(a, sx, fy, 27, '#6b6684', 'normal', 'left'); txt('Camplugie', sx + aw, fy, 27, '#3b3470', '700', 'left');
    return new Promise((resolve) => cv.toBlob(resolve, 'image/png'));
  }

  function fileName(o) { return `camplugie-receipt-${String(o.name || Date.now()).replace(/[^\w.-]+/g, '_')}.png`; }
  function saveBlob(b, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
  async function share(o) {
    const b = await blob(o), name = fileName(o), file = new File([b], name, { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'Camplugie receipt' }); return; } catch (e) { if (e && e.name === 'AbortError') return; }
    }
    saveBlob(b, name);
  }
  async function download(o) { saveBlob(await blob(o), fileName(o)); }

  return { view, blob, share, download, cardHTML, NGN, esc };
})();
