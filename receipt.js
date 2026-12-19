// Share / download a receipt as a PNG. CPReceipt.add(box) reads the receipt already on screen.
window.CPReceipt = {
  add(box) {
    const text = (el) => (el ? el.innerText.trim() : '');
    const rows = [...box.querySelectorAll('.tu-row, .b-card > div')].map((r) => [text(r.firstElementChild), text(r.lastElementChild)]);
    const id = text(box.querySelector('#txnText'));
    let token = ''; const tk = box.querySelector('.b-token');
    if (tk) { const c2 = tk.cloneNode(true); c2.querySelectorAll('small').forEach((s) => s.remove()); token = text(c2).replace(/\s+/g, ' '); }
    if (id) rows.unshift(['Transaction ID', id]);
    if (token) rows.push(['Token', token.replace('Sample token ', '')]);
    const c = document.createElement('canvas'), x = c.getContext('2d');
    const demo = /demo only/i.test(box.innerText), total = box.querySelector('.tu-row.total b');
    const list = rows.filter(([k]) => !['Total', 'Amount', 'Token'].includes(k));
    c.width = 720; c.height = 500 + list.length * 66 + (token ? 140 : 0);
    const fill = (color, X, Y, W, H, rad = 0) => { x.fillStyle = color; x.beginPath(); if (x.roundRect) x.roundRect(X, Y, W, H, rad); else x.rect(X, Y, W, H); x.fill(); };
    const write = (s, X, Y, size, color, align = 'left', max = 600) => { x.fillStyle = color; x.font = `bold ${size}px sans-serif`; x.textAlign = align; x.fillText(s, X, Y, max); };
    fill('#5B21B6', 0, 0, 720, c.height); fill('#fff', 32, 120, 656, c.height - 200, 32);
    write('Camplugie', 360, 78, 42, '#fff', 'center');
    write(text(box.querySelector('h2')) || 'Receipt', 360, 190, 30, '#4B455C', 'center');
    write(total ? total.innerText : '', 360, 265, 60, '#16121F', 'center');
    let y = 310;
    if (token) { fill('#FEF3C7', 60, y, 600, 112, 18); write(demo ? 'Sample token' : 'Token', 360, y + 38, 22, '#B45309', 'center'); write(token.replace('Sample token ', ''), 360, y + 84, 34, '#16121F', 'center', 560); y += 140; }
    x.setLineDash([10, 8]); x.strokeStyle = '#D9D5E6'; x.beginPath(); x.moveTo(60, y); x.lineTo(660, y); x.stroke(); y += 52;
    list.forEach(([k, v]) => { write(k, 60, y, 23, '#7A7390', 'left', 230); write(v, 660, y, 25, '#16121F', 'right', 350); y += 66; });
    write(demo ? 'DEMO ONLY · NOT PROOF OF PAYMENT' : 'Thank you for using Camplugie', 360, c.height - 34, 23, '#fff', 'center');
    const bar = document.createElement('div');
    bar.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:14px 0';
    const name = `camplugie-receipt-${id || Date.now()}.png`;
    const save = (blob) => { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };
    c.toBlob((blob) => {
      const file = new File([blob], name, { type: 'image/png' });
      for (const [label, run] of [
        ['Share receipt', async () => {
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            try { await navigator.share({ files: [file], title: 'Camplugie receipt' }); } catch (e) { if (e.name !== 'AbortError') save(blob); }
          } else save(blob);
        }],
        ['Download', () => save(blob)],
      ]) {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.onclick = run;
        b.style.cssText = 'padding:14px;border-radius:16px;border:1.5px solid var(--brand);background:var(--brand-soft);color:var(--text);font:inherit;font-weight:800';
        bar.appendChild(b);
      }
    });
    box.appendChild(bar);
  },
};
