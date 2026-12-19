/* receipt-ui.js — the ONE Camplugie receipt design, used everywhere (wallet, airtime & data, bills).
   White card, app logo, big amount, status pill, dashed divider, detail rows, Share + Download, thank-you footer.

   CPReceiptUI.card({ state, title, amountKobo, rows, token, note })   → HTML string
        state: 'success' | 'pending' | 'failed'     title: "Withdrawal"  (shown as "Withdrawal receipt")
        rows:  [[label, value], …]  (empty values are skipped; a row named Status is drawn with a coloured dot)
        token: optional highlighted block (electricity token) { label, value }
   CPReceiptUI.mount(el, opts)   → puts the card in el and wires Share / Download / tap-to-copy
   CPReceiptUI.bind(root, opts)  → wires an already-inserted card
   CPReceiptUI.blob(opts)        → Promise<PNG Blob> of the same design (used by Share / Download)
   CPReceiptUI.NGN(kobo)         → "₦1,234.00"
   Pure DOM, no libraries. Works in light and dark pages (the card itself is always white, like a printed receipt). */
window.CPReceiptUI = (function () {
  const NGN = (k) => '₦' + (Number(k) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const LOGO = 'icon-192.png';
  const STATE = {
    success: { word: 'Successful', badge: 'ok', pill: '#CFF5D8', ink: '#16A34A', solid: '#22C55E' },
    pending: { word: 'Processing', badge: 'wait', pill: '#FDE9C4', ink: '#B45309', solid: '#F59E0B' },
    failed: { word: 'Failed', badge: 'bad', pill: '#FDD9D9', ink: '#DC2626', solid: '#EF4444' },
  };
  const st = (s) => STATE[s] || STATE.success;
  const keep = (rows) => (rows || []).filter((r) => r && r[1] != null && String(r[1]).trim() !== '');
  const COPYABLE = /^(reference|transaction id|ref)$/i;

  let styled = false;
  function style() {
    if (styled) return; styled = true;
    const s = document.createElement('style');
    s.textContent = `.rcpt{width:100%;max-width:430px;margin:0 auto;display:flex;flex-direction:column;align-items:center;font-family:inherit;color:#16121f;-webkit-tap-highlight-color:transparent}
.rcpt *{box-sizing:border-box}
.rcpt-logo{width:64px;height:64px;border-radius:18px;overflow:hidden;box-shadow:0 10px 24px -10px rgba(91,33,182,.55)}
.rcpt-logo img{width:100%;height:100%;display:block}
.rcpt-brand{margin:12px 0 18px;font-size:27px;font-weight:800;letter-spacing:-.3px;color:var(--text,#16121f)}
.rcpt-card{width:100%;background:#fff;border-radius:28px;box-shadow:0 18px 44px -20px rgba(40,20,90,.35);overflow:hidden;color:#16121f}
.rcpt-top{padding:26px 20px 22px;display:flex;flex-direction:column;align-items:center;text-align:center}
.rcpt-badge{width:66px;height:66px;border-radius:50%;display:flex;align-items:center;justify-content:center;position:relative;animation:rcptpop .45s cubic-bezier(.2,1.4,.4,1) both}
.rcpt-badge::before{content:"";position:absolute;inset:-9px;border-radius:50%;background:currentColor;opacity:.12}
.rcpt-badge.ok{background:#22c55e;color:#22c55e}.rcpt-badge.wait{background:#f59e0b;color:#f59e0b}.rcpt-badge.bad{background:#ef4444;color:#ef4444}
.rcpt-badge svg{width:34px;height:34px;stroke:#fff;fill:none;stroke-width:3.4;stroke-linecap:round;stroke-linejoin:round;position:relative}
@keyframes rcptpop{from{transform:scale(.4);opacity:0}to{transform:scale(1);opacity:1}}
.rcpt-title{margin-top:20px;font-size:15.5px;color:#5b5670}
.rcpt-amt{margin-top:6px;font-size:40px;line-height:1.1;font-weight:800;letter-spacing:-1px;word-break:break-word}
.rcpt-pill{margin-top:14px;display:inline-flex;align-items:center;gap:6px;padding:7px 14px;border-radius:12px;font-size:14px;font-weight:800}
.rcpt-pill i{width:16px;height:16px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;color:#fff}
.rcpt-pill i svg{width:10px;height:10px;stroke:#fff;fill:none;stroke-width:4;stroke-linecap:round;stroke-linejoin:round}
.rcpt-note{margin:14px 6px 0;font-size:13px;line-height:1.5;color:#6f6a82}
.rcpt-tear{border-top:2px dashed #e4e0f0;margin:0 16px}
.rcpt-token{margin:18px 16px 0;padding:14px;border-radius:16px;background:#fef3c7;text-align:center}
.rcpt-token small{display:block;font-size:12px;font-weight:700;color:#b45309}
.rcpt-token b{display:block;margin:6px 0 10px;font-size:19px;letter-spacing:1px;overflow-wrap:anywhere;color:#16121f}
.rcpt-token button{border:0;border-radius:10px;background:#fff;color:#b45309;font:inherit;font-size:12.5px;font-weight:800;padding:7px 14px;cursor:pointer}
.rcpt-rows{padding:6px 16px 10px}
.rcpt-row{display:flex;justify-content:space-between;align-items:center;gap:14px;padding:15px 0;border-bottom:1px solid #eeeaf6;font-size:14.5px}
.rcpt-row:last-child{border-bottom:0}
.rcpt-row span{color:#7a7390;flex:none}
.rcpt-row b{text-align:right;font-weight:700;word-break:break-word;min-width:0}
.rcpt-row b.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13.5px;cursor:pointer}
.rcpt-row b.dot{display:inline-flex;align-items:center;gap:6px}
.rcpt-row b.dot::before{content:"";width:8px;height:8px;border-radius:50%;background:currentColor}
.rcpt-row b.copied::after{content:" ✓ copied";font-weight:700;font-size:11.5px;color:#16a34a;font-family:inherit}
.rcpt-btns{width:100%;display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:18px}
.rcpt-btns button{display:flex;align-items:center;justify-content:center;gap:8px;border:0;border-radius:999px;padding:16px;font:inherit;font-size:16px;font-weight:800;cursor:pointer}
.rcpt-btns svg{width:19px;height:19px;stroke:currentColor;fill:none;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
.rcpt-btns .sh{background:#e9e2fb;color:#6d36e8}.rcpt-btns .dl{background:#6a2ff0;color:#fff}
.rcpt-btns button:disabled{opacity:.6}
.rcpt-foot{margin:18px 0 4px;font-size:13.5px;color:var(--text3,#7a7390);text-align:center}
.rcpt-foot b{color:var(--text2,#5b5670)}`;
    document.head.appendChild(s);
  }

  const CHECK = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const CROSS = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  const CLOCK = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
  const GLYPH = { ok: CHECK, wait: CLOCK, bad: CROSS };
  const UP = '<svg viewBox="0 0 24 24"><path d="M12 15V3"/><path d="M7 8l5-5 5 5"/><path d="M5 14v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/></svg>';
  const DOWN = '<svg viewBox="0 0 24 24"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/></svg>';

  function card(o) {
    style();
    const S = st(o.state), rows = keep(o.rows);
    const tok = o.token && o.token.value ? `<div class="rcpt-token"><small>${esc(o.token.label || 'Your token')}</small><b data-tok>${esc(o.token.value)}</b><button type="button" data-copytok>Copy token</button></div>` : '';
    const body = rows.map(([k, v]) => {
      const isStatus = /^status$/i.test(k);
      const cls = isStatus ? ` class="dot" style="color:${S.solid}"` : COPYABLE.test(k) ? ' class="mono" data-copy' : '';
      return `<div class="rcpt-row"><span>${esc(k)}</span><b${cls}>${esc(v)}</b></div>`;
    }).join('');
    const word = S.word;
    return `<div class="rcpt" data-state="${esc(o.state || 'success')}">
  <div class="rcpt-logo"><img src="${LOGO}" alt=""></div>
  <div class="rcpt-brand">Camplugie</div>
  <div class="rcpt-card">
    <div class="rcpt-top">
      <div class="rcpt-badge ${S.badge}">${GLYPH[S.badge]}</div>
      <div class="rcpt-title">${esc(o.title || 'Transaction')} receipt</div>
      ${o.amountKobo != null ? `<div class="rcpt-amt">${NGN(o.amountKobo)}</div>` : ''}
      <div class="rcpt-pill" style="background:${S.pill};color:${S.ink}"><i style="background:${S.solid}">${S.badge === 'ok' ? CHECK : S.badge === 'bad' ? CROSS : CLOCK}</i>${word}</div>
      ${o.note ? `<div class="rcpt-note">${esc(o.note)}</div>` : ''}
    </div>
    ${rows.length || tok ? '<div class="rcpt-tear"></div>' : ''}${tok}
    ${rows.length ? `<div class="rcpt-rows">${body}</div>` : ''}
  </div>
  ${rows.length && o.state !== 'failed' ? `<div class="rcpt-btns"><button type="button" class="sh" data-share>${UP}Share</button><button type="button" class="dl" data-dl>${DOWN}Download</button></div>` : ''}
  <div class="rcpt-foot">Thank you for using <b>Camplugie</b></div>
</div>`;
  }

  // ---- the same design as a PNG ----
  let logoImg = null;
  function loadLogo() {
    if (logoImg) return logoImg;
    logoImg = new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = LOGO; });
    return logoImg;
  }
  async function blob(o) {
    const S = st(o.state), rows = keep(o.rows), logo = await loadLogo();
    const W = 1080, PAD = 64, CW = W - PAD * 2, ROW = 104, TOP = 560;
    const tokH = o.token && o.token.value ? 230 : 0;
    const H = 400 + TOP + tokH + rows.length * ROW + 150 + 90;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d');
    const rr = (X, Y, w, h, r, col) => { x.fillStyle = col; x.beginPath(); if (x.roundRect) x.roundRect(X, Y, w, h, r); else x.rect(X, Y, w, h); x.fill(); };
    const T = (s, X, Y, size, col, align = 'left', weight = '700', max) => { x.fillStyle = col; x.font = `${weight} ${size}px -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif`; x.textAlign = align; if (max) x.fillText(String(s), X, Y, max); else x.fillText(String(s), X, Y); };
    const fit = (s, size, max, weight = '700') => { x.font = `${weight} ${size}px -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif`; let z = size; while (z > 22 && x.measureText(String(s)).width > max) { z -= 2; x.font = `${weight} ${z}px -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif`; } return z; };
    const glyph = (kind, cx, cy, r, w, col) => {
      x.save(); x.strokeStyle = col; x.lineWidth = w; x.lineCap = 'round'; x.lineJoin = 'round'; x.beginPath();
      if (kind === 'ok') { x.moveTo(cx - r * .5, cy + r * .02); x.lineTo(cx - r * .12, cy + r * .4); x.lineTo(cx + r * .52, cy - r * .36); }
      else if (kind === 'bad') { x.moveTo(cx - r * .42, cy - r * .42); x.lineTo(cx + r * .42, cy + r * .42); x.moveTo(cx + r * .42, cy - r * .42); x.lineTo(cx - r * .42, cy + r * .42); }
      else { x.arc(cx, cy, r * .6, 0, Math.PI * 2); x.moveTo(cx, cy - r * .3); x.lineTo(cx, cy); x.lineTo(cx + r * .22, cy + r * .16); }
      x.stroke(); x.restore();
    };
    // page
    const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#F3EFFC'); g.addColorStop(1, '#FFFFFF'); x.fillStyle = g; x.fillRect(0, 0, W, H);
    // logo + name
    if (logo) { x.save(); x.beginPath(); if (x.roundRect) x.roundRect(W / 2 - 80, 70, 160, 160, 40); else x.rect(W / 2 - 80, 70, 160, 160); x.clip(); x.drawImage(logo, W / 2 - 80, 70, 160, 160); x.restore(); }
    else { rr(W / 2 - 80, 70, 160, 160, 40, '#5B21B6'); }
    T('Camplugie', W / 2, 335, 78, '#16121F', 'center', '800');
    // card
    const cy0 = 400, ch = TOP + tokH + rows.length * ROW + 40;
    x.save(); x.shadowColor = 'rgba(40,20,90,.22)'; x.shadowBlur = 50; x.shadowOffsetY = 20; rr(PAD, cy0, CW, ch, 64, '#FFFFFF'); x.restore();
    const cx = W / 2;
    // badge
    x.fillStyle = S.solid; x.globalAlpha = .13; x.beginPath(); x.arc(cx, cy0 + 120, 92, 0, Math.PI * 2); x.fill(); x.globalAlpha = 1;
    x.fillStyle = S.solid; x.beginPath(); x.arc(cx, cy0 + 120, 66, 0, Math.PI * 2); x.fill();
    glyph(S.badge, cx, cy0 + 120, 66, 11, '#FFFFFF');
    T(`${o.title || 'Transaction'} receipt`, cx, cy0 + 270, 40, '#5B5670', 'center', '500');
    if (o.amountKobo != null) { const a = NGN(o.amountKobo), z = fit(a, 120, CW - 80, '800'); T(a, cx, cy0 + 270 + 20 + z, z, '#16121F', 'center', '800'); }
    // pill
    x.font = '800 38px -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif'; const pw = x.measureText(S.word).width + 120;
    rr(cx - pw / 2, cy0 + 440, pw, 76, 24, S.pill); x.fillStyle = S.solid; x.beginPath(); x.arc(cx - pw / 2 + 46, cy0 + 478, 21, 0, Math.PI * 2); x.fill();
    glyph(S.badge, cx - pw / 2 + 46, cy0 + 478, 21, 4.5, '#FFFFFF'); T(S.word, cx - pw / 2 + 80, cy0 + 491, 38, S.ink, 'left', '800');
    // dashed line
    let y = cy0 + TOP - 10;
    x.setLineDash([14, 12]); x.strokeStyle = '#E4E0F0'; x.lineWidth = 3; x.beginPath(); x.moveTo(PAD + 40, y); x.lineTo(W - PAD - 40, y); x.stroke(); x.setLineDash([]);
    y += 30;
    if (tokH) {
      rr(PAD + 40, y, CW - 80, tokH - 30, 32, '#FEF3C7');
      T(o.token.label || 'Your token', cx, y + 62, 32, '#B45309', 'center', '700');
      const z = fit(o.token.value, 60, CW - 160, '800'); T(o.token.value, cx, y + 150, z, '#16121F', 'center', '800');
      y += tokH;
    }
    // rows
    rows.forEach(([k, v], i) => {
      const my = y + i * ROW + 66;
      T(k, PAD + 48, my, 36, '#7A7390', 'left', '500');
      const isSt = /^status$/i.test(k), vz = fit(v, 38, CW - 96 - 260 - (isSt ? 36 : 0), '700');
      if (isSt) { x.fillStyle = S.solid; x.beginPath(); x.arc(W - PAD - 48 - (x.measureText(String(v)).width) - 22, my - 13, 9, 0, Math.PI * 2); x.fill(); T(v, W - PAD - 48, my, vz, S.solid, 'right', '700'); }
      else T(v, W - PAD - 48, my, vz, '#16121F', 'right', '700');
      if (i < rows.length - 1) { x.strokeStyle = '#EEEAF6'; x.lineWidth = 2; x.beginPath(); x.moveTo(PAD + 48, my + 34); x.lineTo(W - PAD - 48, my + 34); x.stroke(); }
    });
    // footer
    const fy = cy0 + ch + 90;
    x.font = '500 34px -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif'; const a = 'Thank you for using ', aw = x.measureText(a).width;
    x.font = '800 34px -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif'; const bw = x.measureText('Camplugie').width;
    const sx = cx - (aw + bw) / 2; T(a, sx, fy, 34, '#7A7390', 'left', '500'); T('Camplugie', sx + aw, fy, 34, '#4B455C', 'left', '800');
    return new Promise((res) => c.toBlob(res, 'image/png'));
  }

  async function shareOrSave(b, name, share) {
    const file = new File([b], name, { type: 'image/png' });
    const save = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };
    if (share && navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: 'Camplugie receipt' }); } catch (e) { if (e.name !== 'AbortError') save(); } } else save();
  }
  const copyText = async (t) => { try { await navigator.clipboard.writeText(t); } catch (_) { const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); } catch (__) {} ta.remove(); } };

  function bind(root, o) {
    const name = `camplugie-receipt-${String(o.name || Date.now()).replace(/[^\w.-]+/g, '_')}.png`;
    const run = async (btn, share) => { btn.disabled = true; try { shareOrSave(await blob(o), name, share); } finally { setTimeout(() => { btn.disabled = false; }, 600); } };
    const sh = root.querySelector('[data-share]'), dl = root.querySelector('[data-dl]');
    if (sh) sh.onclick = () => run(sh, true);
    if (dl) dl.onclick = () => run(dl, false);
    root.querySelectorAll('[data-copy]').forEach((el) => { el.onclick = async () => { await copyText(el.textContent.replace(/\s*✓ copied$/, '').trim()); el.classList.add('copied'); setTimeout(() => el.classList.remove('copied'), 1500); }; });
    const ct = root.querySelector('[data-copytok]');
    if (ct) ct.onclick = async () => { await copyText(o.token.value); ct.textContent = 'Copied ✓'; setTimeout(() => { ct.textContent = 'Copy token'; }, 1600); };
  }
  function mount(el, o) { el.innerHTML = card(o); bind(el, o); }

  return { card, mount, bind, blob, NGN, esc };
})();
