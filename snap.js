/* Camplugie "last screen" — WhatsApp-style instant start.
 *
 * WHAT IT DOES
 *  1. While you use a page, the finished screen (feed, chat list, messages, wallet, profile…) is
 *     saved on the phone. Nothing is sent anywhere.
 *  2. Next time you open that page — even after the phone was off, with no signal, or when the
 *     login check is slow — the saved screen is painted in the first frame, exactly as you left
 *     it. The real page loads underneath, and when it has fresh data the saved screen fades away.
 *  3. A signed-in user who is offline (or on a bad connection) is no longer thrown to the login
 *     page just because the token couldn't be refreshed right now.
 *
 * SAFETY
 *  - The saved screen is a picture-like copy placed OUTSIDE the page (after <body>), with every id
 *    and handler removed, so it can never clash with the page's own code.
 *  - Saved per signed-in user; wiped on sign-out; never used for someone else.
 *  - Any error in here is swallowed: worst case the app behaves exactly like before.
 */
(function () {
  'use strict';

  /* ---------------------------------------------------------------- stored login */
  function storedSession() {
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (/^sb-.+-auth-token$/.test(k)) {
          var j = JSON.parse(localStorage.getItem(k));
          if (j && j.access_token && j.user && j.user.id) return j;
        }
      }
    } catch (e) {}
    return null;
  }

  function looksLikeNetworkTrouble(err) {
    if (!navigator.onLine) return true;
    if (!err) return false;
    var name = String(err.name || ''), msg = String(err.message || '');
    if (name === 'AuthRetryableFetchError') return true;
    if (err.status === 0 || err.status >= 500) return true;
    return /network|failed to fetch|fetch failed|timeout|timed out|load failed|offline/i.test(msg);
  }

  // A signed-in person must never be sent to the login page only because the token couldn't be
  // refreshed this second (no signal, tunnel, slow campus WiFi). Real "your login is invalid"
  // answers (refresh token revoked / signed out elsewhere) still come through untouched.
  window.CPSession = {
    stored: storedSession,
    harden: function (sb) {
      try {
        var auth = sb && sb.auth;
        if (!auth || auth.__cpHardened) return;
        auth.__cpHardened = true;
        var orig = auth.getSession.bind(auth);
        auth.getSession = async function () {
          var r = null;
          try { r = await orig(); } catch (e) { r = { data: { session: null }, error: e }; }
          if (r && r.data && r.data.session) return r;
          var s = storedSession();
          if (s && looksLikeNetworkTrouble(r && r.error)) return { data: { session: s }, error: null };
          return r;
        };
      } catch (e) { console.warn('[snap] session guard skipped:', e && e.message); }
    },
  };

  // Available on EVERY page, because sign-out can happen from any of them.
  window.CPSnap = {
    clearAll: function () {
      try {
        var keys = [];
        for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && (k.indexOf('cp-snap:') === 0 || k === 'cp-snap-index')) keys.push(k); }
        keys.forEach(function (k) { localStorage.removeItem(k); });
      } catch (e) {}
    },
  };

  // Opening camplugie.com while signed in: go straight to the app instead of flashing the landing page.
  try {
    var f0 = (location.pathname.split('/').pop() || '').replace(/\.html$/, '');
    if ((f0 === '' || f0 === 'index') && !/[?&](stay|ref)=/.test(location.search) && storedSession()) { location.replace('home.html'); return; }
  } catch (e) {}

  /* ---------------------------------------------------------------- which pages */
  // Pages whose finished screen is worth keeping. (Forms, maps, calls and sign-in are not.)
  var PAGES = ['home', 'market', 'yard', 'notifications', 'profile', 'profile-view', 'wallet', 'orders',
               'cart', 'groups', 'chat-thread', 'group-thread', 'listing', 'settings'];
  var file = (location.pathname.split('/').pop() || '').replace(/\.html$/, '');
  if (PAGES.indexOf(file) === -1) return;

  var sess = storedSession();
  if (!sess) return;                                    // not signed in -> nothing to show or save
  var UID = sess.user.id;

  var PREFIX = 'cp-snap:', INDEX = 'cp-snap-index';
  var KEY = PREFIX + UID + '|' + location.pathname + location.search;
  var MAX_ENTRIES = 14, MAX_CHARS = 450000, KEEP_ITEMS = 30;

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
  function readIndex() { try { return JSON.parse(lsGet(INDEX) || '[]') || []; } catch (e) { return []; } }

  /* ---------------------------------------------------------------- restore */
  var snap = null, overlay = null, revealed = false;
  try { snap = JSON.parse(lsGet(KEY) || 'null'); } catch (e) { snap = null; }
  if (snap && (!snap.html || snap.uid !== UID)) snap = null;
  // The saved screen is an OFFLINE fallback only. When the phone has a connection the real page is shown
  // straight away (a stale copy painted on top made the app look old/broken on launch).
  if (snap && navigator.onLine !== false) snap = null;
  // pwa.js reads this: with a saved screen to show, the branded launch splash is skipped (the last screen IS the launch screen).
  window.CPSnap.hasSaved = !!snap;

  function onBody(fn) {
    if (document.body) { fn(); return; }
    var mo = new MutationObserver(function () { if (document.body) { mo.disconnect(); fn(); } });
    mo.observe(document.documentElement, { childList: true });
  }

  function mount() {
    try {
      var css = document.createElement('style');
      css.id = 'cp-snap-css';
      css.textContent =
        '#cp-snap{position:fixed;top:0;right:0;bottom:0;left:0;z-index:2147483000;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;' +
        'background:var(--bg-gradient),var(--bg,#FAFAFC);color:var(--text);}' +
        '#cp-snap *{pointer-events:none!important;}' +
        '#cp-snap a[href]:not([href^="#"]):not([href=""]){pointer-events:auto!important;}' +
        '#cp-snap-bar{position:fixed;top:0;left:0;right:0;height:2px;z-index:2147483001;overflow:hidden;pointer-events:none;}' +
        '#cp-snap-bar i{position:absolute;top:0;bottom:0;width:35%;background:var(--brand,#7C3AED);border-radius:2px;animation:cpsnap 1.1s ease-in-out infinite;}' +
        '@keyframes cpsnap{0%{left:-35%}100%{left:100%}}';
      overlay = document.createElement('div');
      overlay.id = 'cp-snap';
      overlay.setAttribute('aria-hidden', 'true');
      if (snap.font) overlay.style.fontFamily = snap.font;
      if (snap.size) overlay.style.fontSize = snap.size;
      if (snap.lh) overlay.style.lineHeight = snap.lh;
      overlay.innerHTML = '<div class="' + String(snap.bodyClass || '').replace(/"/g, '') + '">' + snap.html + '</div>';
      var bar = document.createElement('div');
      bar.id = 'cp-snap-bar'; bar.innerHTML = '<i></i>';
      document.documentElement.appendChild(css);
      document.documentElement.appendChild(overlay);
      document.documentElement.appendChild(bar);
      if (snap.stick) overlay.scrollTop = overlay.scrollHeight;
      else if (snap.scroll) overlay.scrollTop = snap.scroll;
    } catch (e) { overlay = null; console.warn('[snap] could not show saved screen:', e && e.message); }
  }
  if (snap) onBody(mount);

  /* ---------------------------------------------------------------- when is the live page ready? */
  var usesCpReady = false, cpReady = false, loaded = false, pending = 0, quietTimer = null, capTimer = null, netFailed = 0, offlineMode = false, offTimer = null;

  var addL = document.addEventListener;
  try {
    document.addEventListener = function (type) { if (type === 'cp-ready') usesCpReady = true; return addL.apply(this, arguments); };
    var realFetch = window.fetch; window.__cpRealFetch = realFetch.bind(window);
    if (typeof realFetch === 'function') {
      window.fetch = function () {
        pending++;
        var p = realFetch.apply(this, arguments);
        var done = function () { pending = Math.max(0, pending - 1); poke(); };
        try { p.then(done, function () { netFailed++; offlineHint(); done(); }); } catch (e) { done(); }
        return p;
      };
    }
  } catch (e) {}
  addL.call(document, 'cp-ready', function () { cpReady = true; poke(); });   // (original fn: our own listener must not count as the page's)

  function eligible() { return loaded && (!usesCpReady || cpReady) && pending === 0; }
  function poke() {
    if (revealed) return;
    clearTimeout(quietTimer);
    if (!eligible()) return;
    quietTimer = setTimeout(function () { if (eligible()) decide(); }, 380);   // everything idle for a moment -> check the live page really is up to date
  }

  // Is the phone really online? Cheap answer first; only if some request failed do we probe the network.
  function checkOnline(cb) {
    if (navigator.onLine === false) return cb(false);
    if (!netFailed) return cb(true);
    var done = false, fin = function (ok) { if (!done) { done = true; cb(ok); } };
    setTimeout(function () { fin(false); }, 4000);
    try { (window.__cpRealFetch || fetch)('/favicon.ico?cp=' + Date.now(), { cache: 'no-store' }).then(function (r) { fin(!!r); }, function () { fin(false); }); }
    catch (e) { fin(true); }
  }
  // Instagram / WhatsApp behaviour: with no signal the page keeps showing your saved posts instead of
  // fading to an empty page. As soon as the signal is back the page reloads itself with fresh data.
  var hintTimer = null;
  function offlineHint() {            // a request failed: if the phone is really offline, say so right away (never reveals the page)
    if (!overlay || revealed || offlineMode || hintTimer) return;
    hintTimer = setTimeout(function () { hintTimer = null; checkOnline(function (ok) { if (!ok && !revealed) stayOffline(); }); }, 900);
  }
  function decide() {
    if (revealed) return;
    if (!overlay) { reveal(); return; }
    checkOnline(function (ok) {
      if (revealed) return;
      if (ok) { netFailed = 0; reveal(); } else stayOffline();
    });
  }
  function stayOffline() {
    if (offlineMode || revealed) return;
    offlineMode = true; clearTimeout(capTimer);
    try {
      var pill = document.createElement('div');
      pill.id = 'cp-snap-off';
      pill.textContent = 'Offline — showing your saved screen';
      pill.style.cssText = 'position:fixed;left:50%;top:calc(env(safe-area-inset-top,0px) + 8px);transform:translateX(-50%);z-index:2147483002;background:#1E1B2E;color:#fff;font:700 12.5px/1 system-ui,sans-serif;padding:9px 14px;border-radius:999px;pointer-events:none;box-shadow:0 6px 18px rgba(0,0,0,.3)';
      document.documentElement.appendChild(pill);
      var bar = document.getElementById('cp-snap-bar'); if (bar) bar.style.display = 'none';
    } catch (e) {}
    var retry = function () { checkOnline(function (ok) { if (ok && !revealed) { try { location.reload(); } catch (e) {} } }); };
    offTimer = setInterval(function () { netFailed = Math.max(netFailed, 1); retry(); }, 6000);
    window.addEventListener('online', function () { setTimeout(function () { netFailed = 1; retry(); }, 800); });
  }

  function reveal() {
    if (revealed) return;
    try { clearInterval(offTimer); var op = document.getElementById('cp-snap-off'); if (op && op.parentNode) op.parentNode.removeChild(op); } catch (e) {}
    revealed = true;
    clearTimeout(quietTimer); clearTimeout(capTimer);
    try {
      if (overlay) {
        // hand the scroll position over so the page doesn't jump
        if (snap && !snap.stick && snap.scroll > 0) { try { window.scrollTo(0, snap.scroll); } catch (e) {} }
        overlay.style.transition = 'opacity .18s ease';
        overlay.style.opacity = '0';
        var o = overlay, b = document.getElementById('cp-snap-bar'), c = document.getElementById('cp-snap-css');
        setTimeout(function () { [o, b, c].forEach(function (n) { if (n && n.parentNode) n.parentNode.removeChild(n); }); }, 220);
        overlay = null;
      }
    } catch (e) {}
    scheduleSave(2500);
  }

  window.addEventListener('load', function () {
    loaded = true; poke();
    // never keep the saved screen forever: if the live page is still busy after 8s, show it anyway
    if (overlay) capTimer = setTimeout(function () { if (!revealed) decide(); }, 8000);
    if (!overlay) scheduleSave(4000);
  });

  // The page keeps changing while it works (new messages, timers): re-check, and keep the saved copy fresh.
  function watch() {
    try {
      var mo = new MutationObserver(function () { if (!revealed && overlay) poke(); else scheduleSave(2500); });
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (e) {}
  }
  onBody(watch);

  /* ---------------------------------------------------------------- save */
  var saveTimer = null;
  function scheduleSave(ms) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      if (window.requestIdleCallback) requestIdleCallback(function () { save(); }, { timeout: 2000 }); else save();
    }, ms);
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') save(); });
  window.addEventListener('pagehide', function () { save(); });

  var BAD = /\bloading(\.\.\.|…)|couldn[’']t load|could not load|failed to (load|fetch)|no internet|you are offline|something went wrong/i;

  function serialize() {
    var body = document.body;
    if (!body || overlay) return null;                                         // never save while the old copy is still showing
    if (document.visibilityState === 'hidden' && !loaded) return null;
    var live = Array.prototype.slice.call(body.querySelectorAll('*'));
    var clone = body.cloneNode(true);
    var copy = Array.prototype.slice.call(clone.querySelectorAll('*'));
    var vw = window.innerWidth, vh = window.innerHeight, drop = [];
    for (var i = 0; i < live.length; i++) {
      var el = live[i], tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' || tag === 'NOSCRIPT' || tag === 'IFRAME' || tag === 'VIDEO' ||
          tag === 'AUDIO' || tag === 'CANVAS' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'OBJECT' || tag === 'TEMPLATE') { drop.push(copy[i]); continue; }
      if (el.hasAttribute('data-nosnap')) { drop.push(copy[i]); continue; }
      var cs = null;
      try { cs = getComputedStyle(el); } catch (e) {}
      if (cs && cs.position === 'fixed') {
        var r = el.getBoundingClientRect();
        var hidden = cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0;
        var big = r.width * r.height > vw * vh * 0.35;                         // modals, sheets, backdrops, full-screen loaders
        if (hidden || big) drop.push(copy[i]);
      }
    }
    drop.forEach(function (n) { if (n && n.parentNode) n.parentNode.removeChild(n); });
    var all = clone.querySelectorAll('*');
    for (var j = 0; j < all.length; j++) {
      var e2 = all[j], attrs = e2.attributes;
      for (var k = attrs.length - 1; k >= 0; k--) {
        var an = attrs[k].name;
        if (an === 'id' || an === 'name' || an === 'for' || an === 'autofocus' || an === 'contenteditable' || an.indexOf('on') === 0) e2.removeAttribute(an);
      }
      if (e2.tagName === 'A') { var h = e2.getAttribute('href') || ''; if (/^\s*javascript:/i.test(h)) e2.removeAttribute('href'); }
      if (e2.tagName === 'INPUT') e2.removeAttribute('value');
    }
    var stick = (document.documentElement.scrollHeight - window.scrollY - vh) < 120 && /chat|thread/.test(file);
    // very long lists: keep the part you'd see first (for chats: the newest messages at the bottom)
    var lists = clone.querySelectorAll('*');
    for (var m = 0; m < lists.length; m++) {
      var L = lists[m];
      if (L.childElementCount > KEEP_ITEMS * 1.5) {
        var kids = Array.prototype.slice.call(L.children);
        (stick ? kids.slice(0, kids.length - KEEP_ITEMS) : kids.slice(KEEP_ITEMS)).forEach(function (n) { L.removeChild(n); });
      }
    }
    var html = clone.innerHTML;
    if (!html || html.length < 400) return null;                                // basically empty page
    if (BAD.test(body.innerText || '')) return null;                         // still loading / error state: keep the good older copy
    if (html.length > MAX_CHARS) return null;
    var bs = getComputedStyle(body);
    return {
      v: 1, uid: UID, t: Date.now(), html: html, bodyClass: body.className || '',
      font: bs.fontFamily, size: bs.fontSize, lh: bs.lineHeight,
      scroll: Math.round(window.scrollY || 0), stick: stick,
    };
  }

  function evict(keep) {
    var idx = readIndex().filter(function (k) { return k !== keep; });
    var victim = idx.pop();                       // oldest
    if (!victim) return false;
    lsDel(victim); lsSet(INDEX, JSON.stringify(idx)); return true;
  }

  function save() {
    try {
      if (overlay) return;
      // cookie choice: saved screens are optional storage — only after the person allowed them
      if (!window.CPConsent || !window.CPConsent.has('preferences')) return;
      var data = serialize();
      if (!data) return;
      var json = JSON.stringify(data);
      var tries = 0;
      while (!lsSet(KEY, json) && tries++ < 8) { if (!evict(KEY)) return; }
      var idx = readIndex().filter(function (k) { return k !== KEY; });
      idx.unshift(KEY);
      while (idx.length > MAX_ENTRIES) lsDel(idx.pop());
      // forget any other account's saved screens on this phone
      idx = idx.filter(function (k) { if (k.indexOf(PREFIX + UID + '|') === 0) return true; lsDel(k); return false; });
      lsSet(INDEX, JSON.stringify(idx));
    } catch (e) { /* never break the page */ }
  }
})();
