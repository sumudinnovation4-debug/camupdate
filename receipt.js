// Legacy shim: receipts now use receipt-ui.js (CPReceiptUI) everywhere. Kept so an old cached page that still calls
// CPReceipt.add(box) keeps working — it simply does nothing (the page draws its own receipt).
window.CPReceipt = window.CPReceipt || { add() {} };
