/* Camplugie cookie & storage consent.
   - Shows a small banner on a person's first visit (Accept all / Essential only / Choose).
   - Choice is remembered in the browser (localStorage "cp-consent" + a first-party cookie "cp_consent", 12 months).
   - Categories:  essential (always on: login, security, payments, remembering this choice)
                  preferences (optional: "saved screens" for instant start / offline — see snap.js)
   - We use NO advertising or analytics cookies. If you ever add analytics, load it only when CPConsent.has('analytics').
   API:  CPConsent.has('preferences') · CPConsent.decided() · CPConsent.open()  (re-opens the settings, used by Settings → Cookie settings) */
(function () {
  'use strict';
  var KEY = 'cp-consent', COOKIE = 'cp_consent', VERSION = 1, MONTHS = 12;
  var state = read();

  function read() {
    try { var j = JSON.parse(localStorage.getItem(KEY) || 'null'); if (j && j.v === VERSION) return j; } catch (e) {}
    var m = document.cookie.match(/(?:^|; )cp_consent=([^;]+)/);
    if (m) { try { var c = JSON.parse(decodeURIComponent(m[1])); if (c && c.v === VERSION) return c; } catch (e) {} }
    return null;
  }
  function save(prefs) {
    state = { v: VERSION, preferences: !!prefs, t: Date.now() };
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {}
    try {
      var exp = new Date(); exp.setMonth(exp.getMonth() + MONTHS);
      document.cookie = COOKIE + '=' + encodeURIComponent(JSON.stringify(state)) + '; expires=' + exp.toUTCString() + '; path=/; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');
    } catch (e) {}
    // withdrawing consent for saved screens also deletes the ones already on this phone
    if (!prefs) { try { Object.keys(localStorage).forEach(function (k) { if (k.indexOf('cp-snap:') === 0 || k === 'cp-snap-index') localStorage.removeItem(k); }); } catch (e) {} }
    try { window.dispatchEvent(new CustomEvent('cp-consent', { detail: state })); } catch (e) {}
  }

  window.CPConsent = {
    decided: function () { return !!state; },
    has: function (cat) { return cat === 'essential' ? true : !!(state && state[cat]); },
    open: function () { show(true); },
    acceptAll: function () { save(true); },
    essentialOnly: function () { save(false); }
  };

  var CSS = '' +
    '#cpc-wrap{position:fixed;left:0;right:0;bottom:0;z-index:2147482000;display:flex;justify-content:center;padding:12px 12px calc(12px + env(safe-area-inset-bottom,0px));pointer-events:none;font-family:Satoshi,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}' +
    '#cpc-card{pointer-events:auto;width:100%;max-width:460px;background:var(--surface,#12101D);color:var(--text,#F8F6FF);border:1px solid var(--border,rgba(255,255,255,.12));border-radius:18px;padding:16px 16px 14px;box-shadow:0 12px 40px rgba(0,0,0,.35)}' +
    '#cpc-card h4{margin:0 0 6px;font-size:15px;font-weight:800}' +
    '#cpc-card p{margin:0 0 12px;font-size:12.5px;line-height:1.55;color:var(--text2,#C9C3DE)}' +
    '#cpc-card a{color:var(--brand-dark,#7C3AED);font-weight:700;text-decoration:underline}' +
    '#cpc-btns{display:flex;gap:8px}' +
    '#cpc-btns button{flex:1;border-radius:12px;padding:11px 8px;font:inherit;font-size:13px;font-weight:800;cursor:pointer;border:1px solid var(--border,rgba(255,255,255,.14));background:var(--surface2,#1A1729);color:var(--text,#F8F6FF)}' +
    '#cpc-btns button.pri{background:var(--brand,#7C3AED);border-color:transparent;color:#fff}' +
    '#cpc-more{display:block;width:100%;margin-top:8px;background:none;border:none;color:var(--text3,#8D86AA);font:inherit;font-size:12.5px;font-weight:700;cursor:pointer;padding:6px}' +
    '.cpc-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:10px 0;border-top:1px solid var(--border,rgba(255,255,255,.1))}' +
    '.cpc-row b{font-size:13px;display:block;margin-bottom:2px}.cpc-row span{font-size:11.5px;line-height:1.5;color:var(--text3,#8D86AA)}' +
    '.cpc-sw{position:relative;flex:none;width:44px;height:26px}.cpc-sw input{position:absolute;inset:0;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}' +
    '.cpc-sw i{position:absolute;inset:0;border-radius:999px;background:var(--border,#444);transition:.15s}.cpc-sw i:after{content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#fff;transition:.15s}' +
    '.cpc-sw input:checked+i{background:var(--brand,#7C3AED)}.cpc-sw input:checked+i:after{left:21px}.cpc-sw input:disabled+i{opacity:.55}';

  function el(html) { var d = document.createElement('div'); d.innerHTML = html; return d.firstChild; }

  function show(settings) {
    var old = document.getElementById('cpc-wrap'); if (old) old.remove();
    if (!document.getElementById('cpc-css')) { var st = document.createElement('style'); st.id = 'cpc-css'; st.textContent = CSS; document.head.appendChild(st); }
    var pref = state ? !!state.preferences : true;
    var wrap = el('<div id="cpc-wrap" role="dialog" aria-label="Cookie settings"><div id="cpc-card"></div></div>');
    var card = wrap.firstChild;
    if (!settings) {
      card.innerHTML =
        '<h4>🍪 Cookies &amp; saved data</h4>' +
        '<p>We use cookies and similar storage to keep you signed in and your payments safe. With your OK we also save your last screens so the app opens instantly and works with weak signal. <b>No ads, no tracking.</b> <a href="cookie-policy.html">Cookie policy</a></p>' +
        '<div id="cpc-btns"><button type="button" id="cpc-ess">Essential only</button><button type="button" class="pri" id="cpc-all">Accept all</button></div>' +
        '<button type="button" id="cpc-more">Choose what to allow</button>';
    } else {
      card.innerHTML =
        '<h4>Cookie settings</h4>' +
        '<p style="margin-bottom:6px">Pick what Camplugie may save on this device. You can change this any time in Settings.</p>' +
        '<div class="cpc-row"><div><b>Essential</b><span>Keeps you logged in, protects payments and withdrawals, and remembers this choice. Always on.</span></div><label class="cpc-sw"><input type="checkbox" checked disabled><i></i></label></div>' +
        '<div class="cpc-row"><div><b>Saved screens &amp; speed</b><span>Saves your last screens on this phone so Camplugie opens instantly and still shows something offline.</span></div><label class="cpc-sw"><input type="checkbox" id="cpc-pref"' + (pref ? ' checked' : '') + '><i></i></label></div>' +
        '<div class="cpc-row"><div><b>Advertising &amp; analytics</b><span>Not used. Camplugie does not run ads or tracking.</span></div><label class="cpc-sw"><input type="checkbox" disabled><i></i></label></div>' +
        '<div id="cpc-btns" style="margin-top:12px"><button type="button" id="cpc-ess">Essential only</button><button type="button" class="pri" id="cpc-save">Save choices</button></div>';
    }
    document.body.appendChild(wrap);
    function done(fn) { return function () { fn(); wrap.remove(); }; }
    var $ = function (id) { return document.getElementById(id); };
    if ($('cpc-all')) $('cpc-all').onclick = done(function () { save(true); });
    if ($('cpc-ess')) $('cpc-ess').onclick = done(function () { save(false); });
    if ($('cpc-save')) $('cpc-save').onclick = done(function () { save($('cpc-pref').checked); });
    if ($('cpc-more')) $('cpc-more').onclick = function () { show(true); };
  }

  function init() { if (!state) show(false); }
  if (document.body) init(); else document.addEventListener('DOMContentLoaded', init);
})();
