// Airtime / data / bills receipts. CPReceipt.add(box, { title }) reads the receipt already built on the page and opens the
// standard Camplugie receipt (receipt-art.js) — the same design as wallet, transfer and withdrawal receipts.
window.CPReceipt = {
  _cur: null,
  add(box, opts) {
    if (!window.CPReceiptArt || !box) return;
    opts = opts || {};
    const text = (el) => (el ? el.innerText.trim() : '');
    const res = box.querySelector('.tu-res');
    const state = res && res.classList.contains('bad') ? 'failed' : res && res.classList.contains('wait') ? 'pending' : 'success';
    const totalEl = box.querySelector('.tu-row.total b'), amtEl = box.querySelector('.tu-res .amt');
    const amountText = text(totalEl) || text(amtEl);
    const id = text(box.querySelector('#txnText'));
    const tok = text(box.querySelector('#tokText'));
    const rows = [...box.querySelectorAll('.tu-row, .b-card > div')].map((r) => [text(r.firstElementChild), text(r.lastElementChild)])
      .filter(([k, v]) => k && v && !['Total', 'Amount'].includes(k));
    if (id) rows.unshift(['Transaction ID', id]);
    if (tok) rows.push(['Token', tok]);
    if (!rows.some(([k]) => /^status$/i.test(k))) rows.push(['Status', { success: 'Successful', pending: 'Processing', failed: 'Failed' }[state]]);
    const demo = /demo only/i.test(box.innerText);
    const o = { state, title: opts.title || 'Receipt', amountText, rows, name: id || Date.now(), pillText: demo ? 'Demo only' : undefined };
    const open = () => { if (this._cur && this._cur.el) this._cur.el.remove(); this._cur = window.CPReceiptArt.view(o); };
    const again = document.createElement('button'); again.type = 'button'; again.textContent = 'View receipt';
    again.style.cssText = 'display:block;width:100%;margin:14px 0;padding:14px;border-radius:16px;border:1.5px solid var(--brand);background:var(--brand-soft);color:var(--text);font:inherit;font-weight:800';
    again.onclick = open; box.appendChild(again);
    open();
  },
};
