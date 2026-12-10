/*! Camplugie — pwa.js
 *  ONE file that gives every page:
 *    1. the animated launch splash (once per app launch)
 *    2. a slim top loading bar between pages
 *    3. CPLoader  – overlay / spinner / skeleton helpers you can call from any page
 *    4. service-worker registration + "app updated" toast
 *    5. install prompt (Android/Chrome) and "Add to Home Screen" hint (iPhone)
 *    6. CamplugiePWA.share() – native share sheet with a WhatsApp fallback
 *
 *  Add this to the <head> of every page (tools/patch-html.js does it for you):
 *      <script src="/pwa.js"></script>
 */
(function () {
  'use strict';
  if (window.__cpPwa) return;
  window.__cpPwa = true;

  var doc = document, root = doc.documentElement;
  var page = (location.pathname.replace(/\/+$/, '').split('/').pop() || 'index').replace(/\.html$/, '') || 'index';

  /* ---------- settings you may want to tweak ---------- */
  var APK_URL       = '/downloads/camplugie.apk';
  var SPLASH_MIN_MS = 1500;   // splash always plays at least this long
  var SPLASH_MAX_MS = 6000;   // …and never blocks the app longer than this
  var NO_SPLASH = ['offline', 'call', 'group-call', 'turn-test', 'admin', 'ambassador', 'download', 'preview'];
  var NO_PROMPT = ['offline', 'call', 'group-call', 'turn-test', 'admin', 'ambassador', 'download', 'preview',
                   'auth', 'onboarding', 'verify-email', 'banned', 'chat-thread', 'group-thread',
                   'create', 'cart', 'wallet', 'orders', 'swift', 'listing'];
  var NO_TOAST  = ['call', 'group-call'];

  /* ---------- tiny helpers ---------- */
  function has(list) { return list.indexOf(page) !== -1; }
  function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) {} return null; }
  function sess(k, v)  { try { if (v === undefined) return sessionStorage.getItem(k); sessionStorage.setItem(k, v); } catch (e) {} return null; }
  function isStandalone() {
    return (window.matchMedia && matchMedia('(display-mode: standalone)').matches) ||
           window.navigator.standalone === true ||
           (doc.referrer || '').indexOf('android-app://') === 0;
  }
  function isIOS() {
    return /iphone|ipad|ipod/i.test(navigator.userAgent) ||
           (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  function isAndroid() { return /android/i.test(navigator.userAgent); }
  function inAppBrowser() { return /FBAN|FBAV|Instagram|Line\/|Twitter|MicroMessenger|TikTok/i.test(navigator.userAgent); }
  function addStyle(id, css) {
    if (doc.getElementById(id)) return;
    var s = doc.createElement('style'); s.id = id; s.textContent = css;
    (doc.head || root).appendChild(s);
  }

  /* =====================================================================
   *  CSS  (all class names are prefixed cps- / cp- so they can't clash)
   * ===================================================================== */
  var SPLASH_CSS = [
    '#cp-splash{position:fixed;top:0;right:0;bottom:0;left:0;width:100%;height:100%;z-index:2147483600;display:flex;align-items:center;justify-content:center;',
    'background:radial-gradient(circle at 18% -8%,rgba(124,58,237,.42),transparent 44%),radial-gradient(circle at 92% 108%,rgba(56,189,248,.18),transparent 42%),linear-gradient(180deg,#0E0A1D,#090714);',
    'transition:opacity .5s ease,transform .5s ease}',
    '#cp-splash.cps-out{opacity:0;transform:scale(1.04);pointer-events:none}',
    '.cps-inner{display:flex;flex-direction:column;align-items:center;gap:20px;padding-bottom:5vh}',
    '.cps-mark{width:52vw;max-width:220px;height:auto;overflow:visible}',
    '.cps-word{width:64vw;max-width:250px;height:auto;overflow:visible}',
    '.cps-bar{width:32vw;max-width:116px;height:3px;border-radius:3px;background:rgba(167,139,250,.16);overflow:hidden;opacity:0;animation:cps-fade .4s ease .9s forwards}',
    '.cps-bar i{display:block;height:100%;width:45%;border-radius:3px;background:linear-gradient(90deg,#A78BFA,#38BDF8);animation:cps-slide 1.15s ease-in-out infinite}',
    '.cps-float{animation:cps-float 3.2s ease-in-out 1.6s infinite}',
    '.cps-rm{stroke-dasharray:1 1.02;stroke-dashoffset:1.01;animation:cps-draw .75s cubic-bezier(.6,0,.25,1) .05s forwards}',
    '.cps-tail,.cps-shield,.cps-plug,.cps-cap,.cps-node,.cps-dot,.cps-spark{transform-box:fill-box;transform-origin:center}',
    '.cps-tail{transform-origin:78% 6%;opacity:0;animation:cps-tail .35s cubic-bezier(.3,1.5,.5,1) .5s forwards}',
    '.cps-shield{opacity:0;animation:cps-pop .6s cubic-bezier(.3,1.4,.5,1) .2s forwards}',
    '.cps-hex{stroke-dasharray:1 1.02;stroke-dashoffset:1.01;animation:cps-draw .5s ease .55s forwards}',
    '.cps-node{opacity:0;animation:cps-node .4s cubic-bezier(.3,1.6,.5,1) calc(.62s + var(--i)*.06s) forwards,cps-pulse 2.4s ease-in-out calc(1.7s + var(--i)*.2s) infinite;animation-fill-mode:forwards,none}',
    '.cps-plug{opacity:0;animation:cps-plug .55s cubic-bezier(.3,1.3,.5,1) .5s forwards}',
    '.cps-spark{opacity:0;animation:cps-spark .6s ease-out .95s forwards}',
    '.cps-cap{opacity:0;animation:cps-cap .55s cubic-bezier(.3,1.5,.5,1) .7s forwards}',
    '.cps-stroke{stroke-dasharray:1 1.02;stroke-dashoffset:1.01;animation:cps-draw .45s cubic-bezier(.5,0,.2,1) calc(.75s + var(--i)*.04s) forwards}',
    '.cps-dot{transform:scale(0);animation:cps-dot .35s cubic-bezier(.3,1.7,.5,1) calc(.85s + var(--i)*.04s) forwards}',
    '@keyframes cps-draw{to{stroke-dashoffset:0}}',
    '@keyframes cps-pop{0%{opacity:0;transform:scale(.55)}65%{opacity:1;transform:scale(1.06)}100%{opacity:1;transform:scale(1)}}',
    '@keyframes cps-tail{0%{opacity:0;transform:scale(0)}100%{opacity:1;transform:scale(1)}}',
    '@keyframes cps-node{0%{opacity:0;transform:scale(0)}100%{opacity:1;transform:scale(1)}}',
    '@keyframes cps-pulse{0%,100%{transform:scale(1)}50%{transform:scale(1.28)}}',
    '@keyframes cps-plug{0%{opacity:0;transform:translate(52px,-52px) rotate(10deg)}60%{opacity:1;transform:translate(-5px,5px)}100%{opacity:1;transform:none}}',
    '@keyframes cps-spark{0%{opacity:.95;transform:scale(.3)}100%{opacity:0;transform:scale(2.4)}}',
    '@keyframes cps-cap{0%{opacity:0;transform:translateY(-40px) rotate(-6deg)}65%{opacity:1;transform:translateY(5px)}100%{opacity:1;transform:none}}',
    '@keyframes cps-dot{to{transform:scale(1)}}',
    '@keyframes cps-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-5px)}}',
    '@keyframes cps-fade{to{opacity:1}}',
    '@keyframes cps-slide{0%{transform:translateX(-110%)}100%{transform:translateX(250%)}}',
    '@media (prefers-reduced-motion:reduce){#cp-splash *{animation:none!important}',
    '.cps-rm,.cps-hex,.cps-stroke{stroke-dashoffset:0}.cps-tail,.cps-shield,.cps-plug,.cps-cap,.cps-node{opacity:1}',
    '.cps-dot{transform:none}.cps-bar{opacity:1}.cps-bar i{width:100%}}'
  ].join('');

  var UI_CSS = [
    /* top loading bar */
    '#cp-topbar{position:fixed;top:0;left:0;right:0;height:3px;z-index:2147483500;pointer-events:none;opacity:0;transition:opacity .25s}',
    '#cp-topbar.on{opacity:1}',
    '#cp-topbar i{display:block;height:100%;width:0;background:linear-gradient(90deg,#A78BFA,#7C6CFF,#38BDF8);box-shadow:0 0 10px rgba(124,108,255,.7);border-radius:0 3px 3px 0;transition:width .35s ease}',
    /* spinner */
    '.cp-spinner{display:inline-block;width:var(--s,28px);height:var(--s,28px);border-radius:50%;box-sizing:border-box;',
    'border:calc(var(--s,28px)/9) solid rgba(167,139,250,.2);border-top-color:#A78BFA;border-right-color:#38BDF8;animation:cp-spin .75s linear infinite;vertical-align:middle}',
    '.cp-spinner.sm{--s:16px}.cp-spinner.lg{--s:44px}',
    '.cp-dots{display:inline-flex;gap:5px;align-items:center}.cp-dots i{width:7px;height:7px;border-radius:50%;background:linear-gradient(135deg,#A78BFA,#38BDF8);animation:cp-bounce 1s ease-in-out infinite}',
    '.cp-dots i:nth-child(2){animation-delay:.15s}.cp-dots i:nth-child(3){animation-delay:.3s}',
    /* skeletons */
    '.cp-skeleton,.cp-skel-line,.cp-skel-circle,.cp-skel-block{background:linear-gradient(90deg,var(--surface2,#1A1729) 25%,var(--surface3,#242039) 50%,var(--surface2,#1A1729) 75%);background-size:200% 100%;animation:cp-shimmer 1.4s linear infinite;border-radius:10px}',
    '.cp-skel-line{height:12px;margin:8px 0}.cp-skel-line.w60{width:60%}.cp-skel-line.w40{width:40%}',
    '.cp-skel-circle{width:44px;height:44px;border-radius:50%;flex:none}.cp-skel-block{height:150px;border-radius:16px}',
    '.cp-skel-card{display:flex;gap:12px;align-items:center;padding:14px;border-radius:16px;background:var(--surface,#12101D);border:1px solid var(--border,rgba(255,255,255,.06));margin:10px 0}',
    '.cp-skel-card>div:not(.cp-skel-circle){flex:1}',
    /* overlay */
    '#cp-overlay{position:fixed;top:0;right:0;bottom:0;left:0;z-index:2147483400;display:flex;flex-direction:column;gap:14px;align-items:center;justify-content:center;',
    'background:rgba(9,7,20,.72);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);opacity:0;pointer-events:none;transition:opacity .2s;color:#F8F6FF;font:600 14px/1.4 system-ui,-apple-system,sans-serif;text-align:center;padding:24px}',
    '#cp-overlay.on{opacity:1;pointer-events:auto}',
    /* toast */
    '#cp-toast{position:fixed;left:50%;bottom:calc(92px + env(safe-area-inset-bottom,0px));transform:translate(-50%,20px);z-index:2147483300;display:flex;gap:14px;align-items:center;',
    'background:rgba(26,23,41,.96);color:#F8F6FF;border:1px solid rgba(167,139,250,.28);border-radius:14px;padding:11px 16px;font:600 13.5px/1.3 system-ui,-apple-system,sans-serif;',
    'box-shadow:0 10px 30px rgba(0,0,0,.45);opacity:0;pointer-events:none;transition:all .28s ease;max-width:calc(100vw - 32px)}',
    '#cp-toast.on{opacity:1;transform:translate(-50%,0);pointer-events:auto}',
    '#cp-toast button{background:none;border:0;color:#A78BFA;font:700 13.5px system-ui,sans-serif;cursor:pointer;padding:2px 0}',
    /* install banner */
    '#cp-install{position:fixed;left:12px;right:12px;bottom:calc(88px + env(safe-area-inset-bottom,0px));z-index:2147483200;display:flex;align-items:center;gap:12px;',
    'padding:12px 12px 12px 14px;border-radius:20px;color:#F8F6FF;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;',
    'background:linear-gradient(135deg,rgba(38,28,86,.96),rgba(18,16,29,.96));border:1px solid rgba(167,139,250,.32);',
    '-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);box-shadow:0 18px 44px rgba(0,0,0,.5),0 0 0 1px rgba(124,58,237,.12);',
    'transform:translateY(30px);opacity:0;transition:all .38s cubic-bezier(.2,.9,.3,1.1);max-width:460px;margin:0 auto}',
    '#cp-install.on{transform:none;opacity:1}',
    '#cp-install img{width:46px;height:46px;border-radius:12px;flex:none}',
    '#cp-install .t{flex:1;min-width:0}#cp-install .t b{display:block;font-size:14.5px;margin-bottom:2px}',
    '#cp-install .t span{display:block;font-size:12.5px;color:#C9C3DE;line-height:1.35}',
    '#cp-install .t svg{width:14px;height:14px;vertical-align:-2px;margin:0 1px}',
    '#cp-install .go{background:linear-gradient(135deg,#7C3AED,#4F8DF7);color:#fff;border:0;border-radius:12px;padding:10px 16px;font:700 13.5px system-ui,sans-serif;cursor:pointer;flex:none}',
    '#cp-install .x{background:none;border:0;color:#8D86AA;font-size:18px;cursor:pointer;padding:4px 6px;flex:none}',
    '@keyframes cp-spin{to{transform:rotate(360deg)}}@keyframes cp-shimmer{to{background-position:-200% 0}}',
    '@keyframes cp-bounce{0%,80%,100%{transform:scale(.6);opacity:.5}40%{transform:scale(1);opacity:1}}'
  ].join('');

  var MARK_SVG = "<svg class=\"cps-mark\" viewBox=\"0 0 512 512\" aria-hidden=\"true\"><defs><linearGradient id=\"s-ring\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0\" stop-color=\"#A47AFF\"/><stop offset=\".45\" stop-color=\"#7C5CFF\"/><stop offset=\"1\" stop-color=\"#5444FA\"/></linearGradient><radialGradient id=\"s-navy\" cx=\".5\" cy=\".28\" r=\".95\"><stop offset=\"0\" stop-color=\"#2E2278\"/><stop offset=\".55\" stop-color=\"#171046\"/><stop offset=\"1\" stop-color=\"#0E0A1D\"/></radialGradient></defs><g class=\"cps-float\"><g class=\"cps-shield\"><rect width=\"512\" height=\"512\" rx=\"112\" fill=\"url(#s-ring)\"/><rect x=\"28\" y=\"28\" width=\"456\" height=\"456\" rx=\"84\" fill=\"url(#s-navy)\"/></g><image class=\"cps-cap\" href=\"data:image/png;base64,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\" x=\"176\" y=\"146\" width=\"159\" height=\"232\"/></g></svg>";
  var WORD_SVG = "<svg class=\"cps-word\" viewBox=\"-8 -70 341 100\" aria-hidden=\"true\"><defs><linearGradient id=\"s-gw\" gradientUnits=\"userSpaceOnUse\" x1=\"0\" y1=\"0\" x2=\"325\" y2=\"0\"><stop offset=\"0\" stop-color=\"#B77DFF\"/><stop offset=\".5\" stop-color=\"#C9C3FF\"/><stop offset=\"1\" stop-color=\"#5FD3F7\"/></linearGradient></defs><g fill=\"none\" stroke=\"url(#s-gw)\" stroke-width=\"8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M 27.9 -30.7 A 16 16 0 1 0 27.9 -9.3\" class=\"cps-stroke\" style=\"--i:0\" pathLength=\"1\"/><path d=\"M 55 -36 A 16 16 0 1 0 55 -4 A 16 16 0 1 0 55 -36\" class=\"cps-stroke\" style=\"--i:1\" pathLength=\"1\"/><path d=\"M 71 -36 V -4\" class=\"cps-stroke\" style=\"--i:1\" pathLength=\"1\"/><path d=\"M 83 -36 V -4\" class=\"cps-stroke\" style=\"--i:2\" pathLength=\"1\"/><path d=\"M 83 -24 A 12 12 0 0 1 107 -24 V -4\" class=\"cps-stroke\" style=\"--i:2\" pathLength=\"1\"/><path d=\"M 107 -24 A 12 12 0 0 1 131 -24 V -4\" class=\"cps-stroke\" style=\"--i:2\" pathLength=\"1\"/><path d=\"M 143 -36 V 20\" class=\"cps-stroke\" style=\"--i:3\" pathLength=\"1\"/><path d=\"M 159 -36 A 16 16 0 1 1 159 -4 A 16 16 0 1 1 159 -36\" class=\"cps-stroke\" style=\"--i:3\" pathLength=\"1\"/><path d=\"M 189 -60 V -4\" class=\"cps-stroke\" style=\"--i:4\" pathLength=\"1\"/><path d=\"M 201 -36 V -16 A 12 12 0 0 0 225 -16\" class=\"cps-stroke\" style=\"--i:5\" pathLength=\"1\"/><path d=\"M 225 -36 V -4\" class=\"cps-stroke\" style=\"--i:5\" pathLength=\"1\"/><path d=\"M 253 -36 A 16 16 0 1 0 253 -4 A 16 16 0 1 0 253 -36\" class=\"cps-stroke\" style=\"--i:6\" pathLength=\"1\"/><path d=\"M 269 -36 V 4 C 269 16 263 22 251 22\" class=\"cps-stroke\" style=\"--i:6\" pathLength=\"1\"/><path d=\"M 281 -36 V -4\" class=\"cps-stroke\" style=\"--i:7\" pathLength=\"1\"/><circle cx=\"281.0\" cy=\"-54\" r=\"5.4\" stroke=\"none\" fill=\"url(#s-gw)\" class=\"cps-dot\" style=\"--i:7\"/><path d=\"M 293 -20 H 325 A 16 16 0 1 0 321 -9\" class=\"cps-stroke\" style=\"--i:8\" pathLength=\"1\"/></g></svg>";

  /* =====================================================================
   *  1. LAUNCH SPLASH
   * ===================================================================== */
  var splashEl = null;
  function startSplash(force) {
    if (splashEl) return;
    if (!force) {
      if (has(NO_SPLASH) || sess('cp_splash') || /[?&]nosplash\b/.test(location.search)) return;
      if (window.CPSnap && window.CPSnap.hasSaved) return;   // WhatsApp-style: show the last screen instead of the logo splash
    }
    addStyle('cps-css', SPLASH_CSS);
    splashEl = doc.createElement('div');
    splashEl.id = 'cp-splash';
    splashEl.setAttribute('role', 'status');
    splashEl.setAttribute('aria-label', 'Loading Camplugie');
    splashEl.innerHTML = '<div class="cps-inner">' + MARK_SVG + WORD_SVG + '<div class="cps-bar"><i></i></div></div>';
    root.appendChild(splashEl);

    var t0 = Date.now(), finished = false, el = splashEl;
    function finish() {
      if (finished) return; finished = true;
      el.classList.add('cps-out');
      if (!force) sess('cp_splash', '1');          // only counts once it has fully played
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); if (splashEl === el) splashEl = null; }, 550);
    }
    function ready() { setTimeout(finish, force ? SPLASH_MIN_MS + 600 : Math.max(0, SPLASH_MIN_MS - (Date.now() - t0))); }
    if (force || doc.readyState !== 'loading') ready(); else doc.addEventListener('DOMContentLoaded', ready);   // don't wait for slow images
    if (!force) setTimeout(finish, SPLASH_MAX_MS);
  }

  /* =====================================================================
   *  2. TOP LOADING BAR
   * ===================================================================== */
  var barEl, barTimer, barPct = 0;
  var Bar = {
    start: function () {
      if (!barEl) { barEl = doc.createElement('div'); barEl.id = 'cp-topbar'; barEl.innerHTML = '<i></i>'; root.appendChild(barEl); }
      clearInterval(barTimer); barPct = 12;
      barEl.firstChild.style.width = barPct + '%'; barEl.classList.add('on');
      barTimer = setInterval(function () { barPct += (90 - barPct) * 0.08; barEl.firstChild.style.width = barPct + '%'; }, 250);
      clearTimeout(Bar._safety); Bar._safety = setTimeout(Bar.done, 12000);
    },
    done: function () {
      if (!barEl) return; clearInterval(barTimer);
      barEl.firstChild.style.width = '100%';
      setTimeout(function () { barEl.classList.remove('on'); setTimeout(function () { barEl.firstChild.style.width = '0'; }, 300); }, 220);
    }
  };

  /* =====================================================================
   *  3. CPLoader  (use from any page)
   * ===================================================================== */
  var overlayEl, overlayCount = 0;
  var CPLoader = {
    show: function (msg) {
      overlayCount++;
      if (!overlayEl) {
        overlayEl = doc.createElement('div'); overlayEl.id = 'cp-overlay'; overlayEl.setAttribute('role', 'alert');
        overlayEl.innerHTML = '<span class="cp-spinner lg"></span><div class="msg"></div>';
        (doc.body || root).appendChild(overlayEl);
      }
      overlayEl.querySelector('.msg').textContent = msg || '';
      requestAnimationFrame(function () { overlayEl.classList.add('on'); });
    },
    hide: function () { overlayCount = Math.max(0, overlayCount - 1); if (!overlayCount && overlayEl) overlayEl.classList.remove('on'); },
    hideAll: function () { overlayCount = 0; if (overlayEl) overlayEl.classList.remove('on'); },
    wrap: function (promise, msg) {
      CPLoader.show(msg);
      return Promise.resolve(promise).then(function (v) { CPLoader.hide(); return v; }, function (e) { CPLoader.hide(); throw e; });
    },
    spinner: function (size) { return '<span class="cp-spinner" style="--s:' + (size || 28) + 'px"></span>'; },
    skeletonCards: function (n) {
      var h = ''; n = n || 4;
      while (n--) h += '<div class="cp-skel-card"><div class="cp-skel-circle"></div><div><div class="cp-skel-line"></div><div class="cp-skel-line w60"></div></div></div>';
      return h;
    },
    bar: Bar
  };
  window.CPLoader = CPLoader;

  /* toast */
  var toastEl, toastTimer;
  function toast(msg, actionLabel, action, ms) {
    if (!toastEl) { toastEl = doc.createElement('div'); toastEl.id = 'cp-toast'; (doc.body || root).appendChild(toastEl); }
    toastEl.innerHTML = '';
    var s = doc.createElement('span'); s.textContent = msg; toastEl.appendChild(s);
    if (actionLabel) { var b = doc.createElement('button'); b.textContent = actionLabel; b.onclick = function () { toastEl.classList.remove('on'); action && action(); }; toastEl.appendChild(b); }
    requestAnimationFrame(function () { toastEl.classList.add('on'); });
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { toastEl.classList.remove('on'); }, ms || 6000);
  }

  /* =====================================================================
   *  4. SERVICE WORKER
   * ===================================================================== */
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    var hadController = !!navigator.serviceWorker.controller, notified = false;
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function (e) { console.warn('[pwa] SW registration failed', e); });
    });
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!hadController) { hadController = true; return; }          // very first install – nothing to announce
      if (notified || has(NO_TOAST)) return; notified = true;
      toast('Camplugie was updated', 'Refresh', function () { location.reload(); }, 12000);
    });
  }

  /* =====================================================================
   *  5. INSTALL
   * ===================================================================== */
  var deferred = null, listeners = [];
  function state() {
    return { canInstall: !!deferred, standalone: isStandalone(), ios: isIOS(), android: isAndroid(),
             installed: isStandalone() || store('cp_installed') === '1', inApp: inAppBrowser() };
  }
  function notify() { var s = state(); listeners.forEach(function (fn) { try { fn(s); } catch (e) {} }); }

  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferred = e; notify(); scheduleBanner(); });
  window.addEventListener('appinstalled', function () {
    deferred = null; store('cp_installed', '1'); removeBanner(); notify();
    toast('Camplugie is installed 🎉');
  });
  try { if (window.matchMedia) matchMedia('(display-mode: standalone)').addEventListener('change', notify); } catch (e) {}

  function install() {
    if (!deferred) return Promise.resolve({ outcome: 'unavailable' });
    var d = deferred; deferred = null;
    d.prompt();
    return d.userChoice.then(function (r) { notify(); return r; });
  }

  var bannerEl, bannerTimer;
  function snoozed() {
    var until = +store('cp_install_snooze') || 0;
    return Date.now() < until;
  }
  function removeBanner() { if (bannerEl) { bannerEl.classList.remove('on'); var b = bannerEl; setTimeout(function () { b.parentNode && b.parentNode.removeChild(b); }, 400); bannerEl = null; } }
  function dismissBanner() {
    var n = (+store('cp_install_dismissed') || 0) + 1; store('cp_install_dismissed', String(n));
    store('cp_install_snooze', String(Date.now() + (n >= 3 ? 30 : 7) * 864e5));
    removeBanner();
  }
  var SHARE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="#A78BFA" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M8 7l4-4 4 4"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>';
  function showBanner() {
    if (bannerEl || isStandalone() || store('cp_installed') === '1' || snoozed() || has(NO_PROMPT) || inAppBrowser()) return;
    var ios = isIOS();
    if (!ios && !deferred) return;
    bannerEl = doc.createElement('div'); bannerEl.id = 'cp-install'; bannerEl.setAttribute('role', 'dialog');
    bannerEl.innerHTML = '<img src="/icons/icon-96.png" alt="" width="46" height="46"><div class="t"><b>Install Camplugie</b><span>' +
      (ios ? 'Tap ' + SHARE_ICON + ' then <b style="display:inline;font-size:inherit">Add to Home Screen</b>' : 'Full-screen, faster, and one tap from your home screen.') +
      '</span></div>' + (ios ? '' : '<button class="go">Install</button>') + '<button class="x" aria-label="Close">&#10005;</button>';
    (doc.body || root).appendChild(bannerEl);
    var go = bannerEl.querySelector('.go');
    if (go) go.onclick = function () { removeBanner(); install(); };
    bannerEl.querySelector('.x').onclick = dismissBanner;
    requestAnimationFrame(function () { requestAnimationFrame(function () { bannerEl && bannerEl.classList.add('on'); }); });
  }
  function scheduleBanner() {
    if (bannerTimer || isStandalone() || has(NO_PROMPT)) return;
    if (!sess('cp_visit_counted')) { sess('cp_visit_counted', '1'); store('cp_visits', String((+store('cp_visits') || 0) + 1)); }
    var returning = (+store('cp_visits') || 0) >= 2;
    bannerTimer = setTimeout(showBanner, returning ? 8000 : 25000);
  }

  /* =====================================================================
   *  5b. WEB PUSH — real device notifications (messages, sales, orders…)
   *      Pairs with the 'push' listener already in sw.js and the
   *      push_subscriptions table (see sql/camplugie-safety-and-push.sql).
   * ===================================================================== */
  // Public key only — safe to ship client-side. Its private half lives in
  // the VAPID_PRIVATE_KEY env var on the server and never appears in code.
  var VAPID_PUBLIC_KEY = 'BKzdCP0WJwslEi9pHpmV2ZYEKP0p4EXIoCA4IabQSl97ronS7f3QJ0fdBs-mn_aN_MbYf9CFkmXQ_co2lFGGg0E';

  function urlBase64ToUint8Array(base64String) {
    var padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(base64), out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  /* =====================================================================
   *  NATIVE ANDROID APP (Capacitor). Inside the Play Store app the page runs in a WebView,
   *  which has no Web Push — notifications come straight from Google's Firebase (FCM) to the
   *  phone instead, so they arrive even when the app is closed. The native bridge is
   *  injected into the page as window.Capacitor; we talk to its plugins through that.
   * ===================================================================== */
  function isNative() {
    var c = window.Capacitor;
    if (!c) return false;
    try { if (c.isNativePlatform && c.isNativePlatform()) return true; } catch (e) {}
    try { if (c.getPlatform && c.getPlatform() !== 'web') return true; } catch (e) {}
    return typeof c.nativePromise === 'function';          // the injected bridge is present
  }
  // True when this page is open inside the Camplugie Android app (the app adds "CamplugieApp/" to its
  // user-agent) — even if the native bridge failed to attach, so we can say so instead of guessing.
  function inCamplugieApp() { return /CamplugieApp\//.test(navigator.userAgent || ''); }
  function nat(plugin, method, opts) {
    try { return window.Capacitor.nativePromise(plugin, method, opts || {}); }
    catch (e) { return Promise.reject(e); }
  }
  function natOn(plugin, event, cb) { try { return window.Capacitor.addListener(plugin, event, cb); } catch (e) { return null; } }

  var nativeToken = null, nativeWaiters = [], nativeListening = false, nativePermCache = 'prompt';

  var NATIVE_CHANNELS = [
    { id: 'messages', name: 'Messages', description: 'Chats and group chats', importance: 4, visibility: 1, vibration: true, lights: true, lightColor: '#7C3AED' },
    { id: 'calls',    name: 'Calls & lectures', description: 'Incoming calls and lectures', importance: 5, visibility: 1, vibration: true, lights: true, lightColor: '#34D399' },
    { id: 'updates',  name: 'Listings, posts & orders', description: 'New listings, posts and order updates', importance: 3, visibility: 1, vibration: true }
  ];

  // Notification buttons (Reply / Answer / Decline) need a secret that lives on THIS phone. The app keeps
  // the secret; the server only gets its SHA-256 hash, so it can recognise the phone but never read the secret.
  function randomHex(bytes) {
    var a = new Uint8Array(bytes); (window.crypto || window.msCrypto).getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function sha256Hex(text) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    });
  }
  function replySecret() {
    var t = null;
    try { t = localStorage.getItem('cp_reply_token'); } catch (e) {}
    if (!t || t.length < 32) { t = randomHex(32); try { localStorage.setItem('cp_reply_token', t); } catch (e) {} }
    return t;
  }
  // Resolves to the extra columns to save, or null if this build of the app has no notification buttons
  // (then the phone simply keeps getting ordinary notifications — nothing breaks).
  function setupNativeButtons() {
    var secret = replySecret();
    return nat('CamplugieNative', 'setReplyToken', { token: secret, api: location.origin })
      .then(function () { return sha256Hex(secret); })
      .then(function (hash) { return { reply_token_hash: hash, actions: true, app_version: '2' }; })
      .catch(function () { return null; });
  }
  function saveNativeToken(token, userId) {
    if (!token || !userId || !window.sb) return Promise.resolve(false);
    function save(row) { return Promise.resolve(window.sb.from('device_tokens').upsert(row, { onConflict: 'token' })); }
    var base = { user_id: userId, token: token, platform: 'android' };
    return setupNativeButtons().then(function (extra) {
      return save(extra ? Object.assign({}, base, extra) : base).then(function (r) {
        // Database not updated for the buttons yet? Save the plain token instead of failing.
        if (r && r.error && /reply_token_hash|actions|app_version/i.test(r.error.message || '')) return save(base);
        return r;
      });
    }).then(function (r) {
      if (r && r.error) { console.warn('[native] saving device token failed', r.error); return false; }
      return true;
    });
  }

  function handleAppUrl(url) {
    try {
      if (!url) return;
      if (url.indexOf('com.camplugie.app://') === 0) {           // Google sign-in coming back from Chrome
        nat('Browser', 'close').catch(function () {});
        var rest = url.slice('com.camplugie.app://'.length);
        var m = rest.match(/^([^?#]*)([?#].*)?$/);
        var page = (m && m[1] || 'onboarding').replace(/\/+$/, '') || 'onboarding';
        if (!/\.html$/.test(page)) page += '.html';
        location.href = '/' + page + ((m && m[2]) || '');
      } else if (/^https:\/\/(www\.)?camplugie\.com/i.test(url)) {   // a camplugie.com link / a tapped notification
        var u = new URL(url), target = u.pathname + u.search + u.hash;
        if (target !== location.pathname + location.search + location.hash) location.href = target;
      }
    } catch (e) { console.warn('[native] app url', e); }
  }

  // One-time wiring of native events (taps, foreground pushes, token refresh, deep links).
  function nativeListen() {
    if (nativeListening || !isNative()) return; nativeListening = true;
    natOn('PushNotifications', 'registration', function (t) {
      nativeToken = t && t.value;
      var uid = window.CP_USER && window.CP_USER.id;
      (uid ? saveNativeToken(nativeToken, uid) : Promise.resolve(false)).then(function (ok) {
        nativeWaiters.splice(0).forEach(function (w) { w(ok); });
      });
    });
    natOn('PushNotifications', 'registrationError', function (e) {
      console.warn('[native] FCM registration failed', e);
      nativeWaiters.splice(0).forEach(function (w) { w(false); });
    });
    // Tapped a notification (app was closed or in the background) → open what it is about.
    natOn('PushNotifications', 'pushNotificationActionPerformed', function (a) {
      var d = (a && a.notification && a.notification.data) || {};
      if (d.url) location.href = d.url;
    });
    // A push that arrives while the app is open: Android shows nothing, so show a banner —
    // except for calls (the in-app ring screen handles those) or the chat you're already in.
    natOn('PushNotifications', 'pushNotificationReceived', function (n) {
      var d = (n && n.data) || {};
      if (d.type === 'call' || d.type === 'group_call') return;
      try {
        var here = new URL(d.url || '/', location.origin);
        if (here.pathname === location.pathname && here.searchParams.get('id') === new URLSearchParams(location.search).get('id')) return;
      } catch (_) {}
      var title = n.title || d.title || '', body = n.body || d.body || '';
      var text = (title ? title + ': ' : '') + body;
      toast(text.slice(0, 110), d.url ? 'Open' : null, d.url ? function () { location.href = d.url; } : null, 6000);
    });
    natOn('App', 'appUrlOpen', function (e) { handleAppUrl(e && e.url); });
    // The app was started FROM a notification (it wasn't running): open what it was about, once.
    if (!sess('cp_launch_handled')) {
      sess('cp_launch_handled', '1');
      nat('App', 'getLaunchUrl').then(function (r) { if (r && r.url) handleAppUrl(r.url); }, function () {});
    }
  }

  function nativeChannels() {
    return Promise.all(NATIVE_CHANNELS.map(function (c) { return nat('PushNotifications', 'createChannel', c).catch(function () {}); }));
  }
  function nativePerm() {
    return nat('PushNotifications', 'checkPermissions').then(function (r) {
      nativePermCache = r.receive === 'granted' ? 'granted' : r.receive === 'denied' ? 'denied' : 'prompt';
      return nativePermCache;
    }, function () { return 'prompt'; });
  }
  // Asks (if `ask`) for the Android notification permission and registers this phone with Firebase.
  function nativeRegister(user, ask) {
    nativeListen();
    if (user && user.id) window.CP_USER = window.CP_USER || user;
    return nativeChannels().then(nativePerm).then(function (state) {
      if (state === 'prompt' && ask) return nat('PushNotifications', 'requestPermissions').then(function (r) { return r.receive === 'granted' ? 'granted' : r.receive === 'denied' ? 'denied' : 'prompt'; });
      return state;
    }).then(function (state) {
      nativePermCache = state;
      if (state !== 'granted') return false;
      return new Promise(function (resolve) {
        var t = setTimeout(function () { resolve(false); }, 15000);
        nativeWaiters.push(function (ok) { clearTimeout(t); resolve(ok); });
        nat('PushNotifications', 'register').catch(function () { clearTimeout(t); resolve(false); });
      });
    }).catch(function (e) { console.warn('[native] register failed', e); return false; });
  }
  function nativeUnregister() {
    var tok = nativeToken;
    nat('CamplugieNative', 'clearReplyToken').catch(function () {});     // this phone can no longer send replies
    try { localStorage.removeItem('cp_reply_token'); } catch (e) {}
    return Promise.resolve(tok && window.sb ? window.sb.from('device_tokens').delete().eq('token', tok) : null).then(function () { return true; }, function () { return true; });
  }
  // Remembers which of mic / camera / location were granted inside the app (WebViews can't be asked).
  function nativeFlag(id, val) { try { if (val) localStorage.setItem('cp_native_perm_' + id, val); return localStorage.getItem('cp_native_perm_' + id); } catch (e) { return null; } }

  function pushSupported() {
    return isNative() || ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window);
  }
  function pushPermission() { return isNative() ? nativePermCache : (pushSupported() ? Notification.permission : 'unsupported'); }

  // Subscribes THIS device and saves it to push_subscriptions so the server can
  // reach it. `ask` = true shows the browser permission prompt (must be called
  // from a tap); false only (re)registers when permission is already granted.
  // Resolves false (never throws) if declined / unsupported / save fails.
  function saveSubscription(sub, userId) {
    var j = sub.toJSON();
    if (!j.keys) return Promise.resolve(false);
    var row = { user_id: userId, endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, user_agent: (navigator.userAgent || '').slice(0, 200) };
    function save(r0) { return window.sb.from('push_subscriptions').upsert(r0, { onConflict: 'endpoint' }); }
    return save(row).then(function (r) {
      // Older database without the user_agent column yet? Save without it rather than fail.
      if (r && r.error && /user_agent/i.test(r.error.message || '')) { delete row.user_agent; return save(row); }
      return r;
    }).then(function (r) {
      if (r && r.error) { console.warn('[pwa] saving push subscription failed', r.error); return false; }
      return true;
    });
  }

  function subscribePush(userId, ask) {
    if (!pushSupported() || !userId || !window.sb) return Promise.resolve(false);
    if (ask === undefined) ask = true;
    if (isNative()) return nativeRegister({ id: userId }, ask);
    var permP = Notification.permission === 'default' && ask
      ? Notification.requestPermission()
      : Promise.resolve(Notification.permission);
    return permP.then(function (perm) {
      if (perm !== 'granted') return false;
      return navigator.serviceWorker.ready.then(function (reg) {
        var key = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
        function fresh() { return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }); }
        return reg.pushManager.getSubscription().then(function (existing) {
          if (!existing) return fresh();
          // A subscription made with a different VAPID key can never receive our pushes — replace it.
          var cur = existing.options && existing.options.applicationServerKey;
          if (cur && cur.byteLength === key.byteLength && new Uint8Array(cur).every(function (v, i) { return v === key[i]; })) return existing;
          if (!cur) return existing;
          return existing.unsubscribe().then(fresh);
        }).catch(function () {
          return reg.pushManager.getSubscription().then(function (x) { return x ? x.unsubscribe() : null; }).then(fresh);
        });
      }).then(function (sub) { return saveSubscription(sub, userId); });
    }).catch(function (e) { console.warn('[pwa] push subscribe failed', e); return false; });
  }

  // Same report for the Android app: permission → Firebase token → server → real test push.
  function diagnoseNative() {
    var lines = [];
    function add(ok, name, detail) { lines.push({ ok: ok, name: name, detail: detail }); }
    return (async function () {
      add(true, 'This phone', 'Running inside the Camplugie Android app.');
      nativeListen();
      var state = await nativePerm();
      if (state === 'denied') { add(false, 'Permission', 'Notifications are BLOCKED. Open phone Settings → Apps → Camplugie → Notifications → Allow, then try again.'); return lines; }
      if (state !== 'granted') { add(false, 'Permission', 'Not allowed yet. Switch Push notifications off and on, and tap Allow.'); return lines; }
      add(true, 'Permission', 'Allowed.');
      var ok = await nativeRegister(window.CP_USER, false);
      if (!ok || !nativeToken) add(false, 'Firebase', 'This phone could not register with Firebase. Check that google-services.json was added to native/ before the app was built, and that the phone has internet + Google Play services.');
      else add(true, 'Firebase', 'This phone is registered with Google’s push service.');
      try {
        var sess = await window.sb.auth.getSession();
        var token = sess && sess.data && sess.data.session && sess.data.session.access_token;
        var r = await fetch('/api/push-test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ native_token: nativeToken || null, appKey: VAPID_PUBLIC_KEY }) });
        var j = await r.json().catch(function () { return {}; });
        if (j.steps) j.steps.forEach(function (st) { lines.push(st); });
        else add(false, 'Server', j.error || ('The server answered ' + r.status + '.'));
      } catch (e) { add(false, 'Server', 'Could not reach the server: ' + e.message); }
      return lines;
    })();
  }

  // Walks the whole push chain for this phone and returns [{ok,name,detail}] in plain
  // English (used by Settings → "Send test notification"). Also asks the server to check
  // its keys + saved devices and to send a real test push.
  function diagnosePush() {
    var lines = [];
    function add(ok, name, detail) { lines.push({ ok: ok, name: name, detail: detail }); }
    if (isNative()) return diagnoseNative();
    return (async function () {
      if (inCamplugieApp()) {
        add(false, 'App connection', 'The Camplugie app is open, but its native link is NOT connected to this page, so notifications cannot be set up. ' +
          'Page address: ' + location.origin + ' · Capacitor: ' + typeof window.Capacitor + ' · androidBridge: ' + typeof window.androidBridge + ' · app: ' + ((navigator.userAgent.match(/CamplugieApp\/[\d.]+/) || ['?'])[0]) +
          '. Send this line to Claude.');
        return lines;
      }
      if (!pushSupported()) {
        add(false, 'This phone', 'This browser can’t receive push notifications. On iPhone, first add Camplugie to your Home Screen and open it from there.');
        return lines;
      }
      add(true, 'This phone', isStandalone() ? 'Push is supported (running as the installed app).' : 'Push is supported (running in the browser — install the app for app-style alerts).');
      if (Notification.permission === 'denied') {
        add(false, 'Permission', 'Notifications are BLOCKED for Camplugie. Open your phone Settings → Apps → Camplugie (or Chrome → Site settings) → Notifications → Allow. Then try again.');
        return lines;
      }
      if (Notification.permission !== 'granted') {
        add(false, 'Permission', 'Not allowed yet. Switch Push notifications off and on, and tap Allow when the phone asks.');
        return lines;
      }
      add(true, 'Permission', 'Allowed.');

      var sub = null;
      try {
        var reg = await navigator.serviceWorker.getRegistration();
        if (!reg || !reg.active) add(false, 'App worker', 'The background worker is not running yet. Close the app fully, reopen it, and try again.');
        else { add(true, 'App worker', 'Running.'); sub = await reg.pushManager.getSubscription(); }
      } catch (e) { add(false, 'App worker', 'Could not read the background worker: ' + e.message); }
      if (!sub) add(false, 'Subscription', 'This phone has not registered for push yet. Switch Push notifications off and on in Settings.');
      else add(true, 'Subscription', 'This phone is registered with the push service.');

      try {
        var sess = await window.sb.auth.getSession();
        var token = sess && sess.data && sess.data.session && sess.data.session.access_token;
        var r = await fetch('/api/push-test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ endpoint: sub && sub.endpoint, appKey: VAPID_PUBLIC_KEY }),
        });
        var j = await r.json().catch(function () { return {}; });
        if (r.status === 404) add(false, 'Server', 'The test endpoint was not found. Upload api/push-test.js to GitHub and let Vercel redeploy.');
        else if (j.steps) j.steps.forEach(function (st) { lines.push(st); });
        else add(false, 'Server', j.error || ('The server answered ' + r.status + '. Check the Vercel logs for /api/push-test.'));
      } catch (e) { add(false, 'Server', 'Could not reach the server: ' + e.message); }

      // How long did the most recent alerts actually take? (recorded by the service worker)
      try {
        var cache = await caches.open('cp-push-log');
        var m = await cache.match('/__pushlog');
        var list = m ? await m.json() : [];
        if (list.length) {
          var secs = function (ms) { return ms == null ? '?' : (ms < 1000 ? '<1' : Math.round(ms / 1000)) + 's'; };
          var l = list[0], slow = list.some(function (x) { return x.phoneMs > 30000; });
          add(!slow, 'Delivery speed', 'Last alert (“' + l.title + '”): our server took ' + secs(l.serverMs) + ', then the push service + your phone took ' + secs(l.phoneMs) + '.' +
            (slow ? ' Your phone is holding alerts back — open “Alerts arriving late?” below and set Camplugie + Chrome to Unrestricted battery.' : ''));
        }
      } catch (e) { /* no log yet */ }
      return lines;
    })();
  }

  // Unsubscribes this device and removes its row so the server stops
  // trying to push to it.
  function unsubscribePush() {
    if (isNative()) return nativeUnregister();
    if (!pushSupported()) return Promise.resolve(false);
    return navigator.serviceWorker.ready.then(function (reg) {
      return reg.pushManager.getSubscription();
    }).then(function (sub) {
      if (!sub) return true;
      var endpoint = sub.endpoint;
      return sub.unsubscribe().then(function () {
        return window.sb ? window.sb.from('push_subscriptions').delete().eq('endpoint', endpoint) : null;
      }).then(function () { return true; });
    }).catch(function (e) { console.warn('[pwa] push unsubscribe failed', e); return false; });
  }

  /* =====================================================================
   *  6. SHARE
   * ===================================================================== */
  function copy(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return new Promise(function (res) {
      var t = doc.createElement('textarea'); t.value = text; t.style.cssText = 'position:fixed;opacity:0'; doc.body.appendChild(t); t.select();
      try { doc.execCommand('copy'); } catch (e) {} doc.body.removeChild(t); res();
    });
  }
  function share(o) {
    o = o || {};
    var d = { title: o.title || 'Camplugie', text: o.text || 'Buy, sell and get things delivered on campus with Camplugie 🎓🔌', url: o.url || (location.origin + '/download.html') };
    function fallback() { window.open('https://wa.me/?text=' + encodeURIComponent(d.text + ' ' + d.url), '_blank', 'noopener'); }
    if (navigator.share) return navigator.share(d).catch(function (e) { if (!e || e.name !== 'AbortError') fallback(); });
    fallback(); return Promise.resolve();
  }

  /* =====================================================================
   *  BOOT
   * ===================================================================== */
  addStyle('cp-ui-css', UI_CSS);
  var willSplash = !(has(NO_SPLASH) || sess('cp_splash') || /[?&]nosplash\b/.test(location.search));
  if (willSplash) startSplash(); else { Bar.start(); }
  window.addEventListener('load', function () { Bar.done(); scheduleBanner(); });
  window.addEventListener('pageshow', function (e) { if (e.persisted) { Bar.done(); CPLoader.hideAll(); } });

  // slim bar while jumping between pages
  doc.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
    var u; try { u = new URL(a.href, location.href); } catch (_) { return; }
    if (u.origin !== location.origin || /\.(apk|aab|zip|pdf)$/i.test(u.pathname)) return;
    if (u.pathname === location.pathname && u.search === location.search) return;
    Bar.start();
  }, true);

  /* =====================================================================
   *  APP PERMISSIONS — one friendly screen that asks for everything the app uses
   *  (notifications, microphone, camera, location), once, with a tap per prompt.
   *  Browsers/Android only show a permission prompt after a tap, so this can't be
   *  done silently. "Photos & files" needs no permission: the phone's own picker
   *  only ever shares the files the person chooses.
   * ===================================================================== */
  var PERMS = [
    { id: 'notifications', icon: '🔔', title: 'Notifications', why: 'Messages, calls, lectures, new listings and posts — even when the app is closed.' },
    { id: 'microphone',    icon: '🎤', title: 'Microphone',    why: 'Voice and video calls, lectures and voice notes.' },
    { id: 'camera',        icon: '📷', title: 'Camera',        why: 'Video calls, lectures, and photos for your listings and posts.' },
    { id: 'geolocation',   icon: '📍', title: 'Location',      why: 'Drop pickup and delivery pins and find Swift runners near you.' },
    { id: 'files',         icon: '🗂️', title: 'Photos & files', why: 'Always on — Camplugie only opens the photos and files you pick yourself.', always: true },
  ];
  var permsEl = null;

  function permState(id) {
    if (id === 'files') return Promise.resolve('always');
    if (isNative()) {                                   // inside the app, ask Android (notifications) or use what we remember
      if (id === 'notifications') return nativePerm();
      return Promise.resolve(nativeFlag(id) === 'granted' ? 'granted' : 'prompt');
    }
    if (id === 'notifications') {
      if (!('Notification' in window)) return Promise.resolve('unsupported');
      return Promise.resolve({ granted: 'granted', denied: 'denied', 'default': 'prompt' }[Notification.permission]);
    }
    if (!navigator.permissions || !navigator.permissions.query) return Promise.resolve('prompt');
    return navigator.permissions.query({ name: id }).then(function (r) { return r.state; }, function () { return 'prompt'; });
  }

  function askMedia(kind) {            // 'microphone' | 'camera' — one prompt covers whichever is still missing
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return Promise.resolve(false);
    var want = kind === 'camera' ? { video: true } : { audio: true };
    return navigator.mediaDevices.getUserMedia(want).then(function (st) { st.getTracks().forEach(function (t) { t.stop(); }); return true; }, function () { return false; });
  }
  function askLocation() {
    return new Promise(function (resolve) {
      if (!navigator.geolocation) return resolve(false);
      navigator.geolocation.getCurrentPosition(function () { resolve(true); }, function () { resolve(false); }, { timeout: 12000, maximumAge: 600000 });
    });
  }
  function askPerm(id, user) {
    if (id === 'notifications') return subscribePush(user.id, true);
    var p = (id === 'microphone' || id === 'camera') ? askMedia(id) : id === 'geolocation' ? askLocation() : Promise.resolve(true);
    return p.then(function (ok) { if (ok && isNative()) nativeFlag(id, 'granted'); return ok; });
  }

  addStyle('cp-perms-css', [
    '#cp-perms-bd{position:fixed;top:0;right:0;bottom:0;left:0;z-index:2147483300;background:rgba(5,3,14,.66);opacity:0;transition:opacity .25s}',
    '#cp-perms-bd.on{opacity:1}',
    '#cp-perms{position:fixed;left:0;right:0;bottom:0;z-index:2147483301;max-width:520px;margin:0 auto;max-height:75vh;overflow-y:auto;',
    'background:#14102B;color:#F8F6FF;border:1px solid rgba(255,255,255,.1);border-bottom:0;border-radius:24px 24px 0 0;',
    'padding:18px 18px calc(18px + env(safe-area-inset-bottom,0px));font-family:system-ui,-apple-system,sans-serif;',
    'transform:translateY(100%);transition:transform .32s cubic-bezier(.2,.8,.2,1);box-shadow:0 -20px 50px rgba(0,0,0,.5)}',
    '#cp-perms.on{transform:none}',
    '#cp-perms h3{margin:2px 0 4px;font-size:19px}#cp-perms .sub{margin:0 0 14px;color:#C9C3DE;font-size:13px;line-height:1.45}',
    '#cp-perms .row{display:flex;align-items:center;gap:12px;padding:11px 0;border-top:1px solid rgba(255,255,255,.07)}',
    '#cp-perms .ic{width:40px;height:40px;border-radius:12px;background:rgba(124,58,237,.18);display:flex;align-items:center;justify-content:center;font-size:20px;flex:none}',
    '#cp-perms .tx{flex:1;min-width:0}#cp-perms .tx b{display:block;font-size:14.5px}#cp-perms .tx span{display:block;font-size:12px;color:#A59FC2;line-height:1.35;margin-top:2px}',
    '#cp-perms .st{flex:none;font-size:11.5px;font-weight:800;padding:5px 10px;border-radius:999px;background:rgba(255,255,255,.08);color:#C9C3DE}',
    '#cp-perms .st.ok{background:rgba(52,211,153,.16);color:#34D399}#cp-perms .st.no{background:rgba(251,113,133,.16);color:#FB7185}',
    '#cp-perms .hint{font-size:11.5px;color:#FB7185;margin:4px 0 0}',
    '#cp-perms .btns{display:flex;gap:10px;margin-top:14px}',
    '#cp-perms .btns button{flex:1;border:0;border-radius:14px;padding:13px;font:800 14px system-ui,sans-serif;cursor:pointer}',
    '#cp-perms .all{background:linear-gradient(135deg,#7C3AED,#4F8DF7);color:#fff}#cp-perms .later{background:rgba(255,255,255,.08);color:#C9C3DE;flex:.55!important}'
  ].join(''));

  function closePermSheet() {
    if (!permsEl) return;
    var el = permsEl, bd = doc.getElementById('cp-perms-bd');
    permsEl = null; store('cp_perms_v1', String(Date.now()));
    el.classList.remove('on'); if (bd) bd.classList.remove('on');
    setTimeout(function () { el.remove(); if (bd) bd.remove(); }, 380);
  }
  function paintPermSheet(user) {
    if (!permsEl) return Promise.resolve();
    return Promise.all(PERMS.map(function (p) { return permState(p.id); })).then(function (states) {
      var rows = PERMS.map(function (p, i) {
        var st = states[i], cls = (st === 'granted' || st === 'always') ? 'ok' : st === 'denied' ? 'no' : '';
        var label = st === 'always' ? 'Always on' : st === 'granted' ? 'Allowed ✓' : st === 'denied' ? 'Blocked' : st === 'unsupported' ? 'Not available' : 'Not yet';
        return '<div class="row"><div class="ic">' + p.icon + '</div><div class="tx"><b>' + p.title + '</b><span>' + p.why + '</span>' +
          (st === 'denied' ? '<div class="hint">Blocked — open your phone Settings → Apps → Camplugie → Permissions to allow it.</div>' : '') +
          '</div><div class="st ' + cls + '">' + label + '</div></div>';
      }).join('');
      var pending = states.some(function (st) { return st === 'prompt'; });
      permsEl.innerHTML = '<h3>Set up Camplugie</h3><p class="sub">Allow these once so calls, lectures and alerts work like WhatsApp — even when the app is closed.</p>' + rows +
        '<div class="btns">' + (pending ? '<button class="later" id="cpPermLater">Not now</button><button class="all" id="cpPermAll">Allow all</button>' : '<button class="all" id="cpPermDone">Done</button>') + '</div>';
      var all = permsEl.querySelector('#cpPermAll'), later = permsEl.querySelector('#cpPermLater'), done = permsEl.querySelector('#cpPermDone');
      if (later) later.onclick = closePermSheet;
      if (done) done.onclick = closePermSheet;
      if (all) all.onclick = function () {
        all.disabled = true; all.textContent = 'Asking…';
        var chain = Promise.resolve();
        PERMS.forEach(function (p, i) {
          chain = chain.then(function () { return permState(p.id); }).then(function (st) { return st === 'prompt' ? askPerm(p.id, user) : null; }).then(function () { return paintPermSheet(user); });
        });
        chain.then(function () { try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {} });
      };
    });
  }
  function openPermSheet(user) {
    user = user || window.CP_USER; if (!user || permsEl) return;
    var bd = doc.createElement('div'); bd.id = 'cp-perms-bd'; bd.onclick = closePermSheet;
    permsEl = doc.createElement('div'); permsEl.id = 'cp-perms'; permsEl.setAttribute('role', 'dialog');
    (doc.body || root).appendChild(bd); (doc.body || root).appendChild(permsEl);
    paintPermSheet(user).then(function () { requestAnimationFrame(function () { requestAnimationFrame(function () { bd.classList.add('on'); permsEl && permsEl.classList.add('on'); }); }); });
  }
  // Shows once, automatically, the first time someone signs in on this phone.
  function maybeShowPermSheet(user) {
    if (store('cp_perms_v1') || has(NO_PUSH_PROMPT) || inAppBrowser()) return;
    if (isIOS() && !isStandalone()) return;                  // iPhone only allows push once installed to the Home Screen
    Promise.all(PERMS.map(function (p) { return permState(p.id); })).then(function (states) {
      if (!states.some(function (st) { return st === 'prompt'; })) { store('cp_perms_v1', String(Date.now())); return; }
      setTimeout(function () { openPermSheet(user); }, isStandalone() ? 3000 : 8000);
    });
  }

  // Fires on every protected page (each one dispatches 'cp-ready' after
  // loading the session + profile). Keeps this device's subscription alive
  // silently when permission was already granted, and otherwise offers a
  // friendly one-tap "Turn on notifications" card (browsers only allow the
  // permission prompt from a tap, so it can't be fired automatically).
  var NO_PUSH_PROMPT = ['offline', 'call', 'group-call', 'turn-test', 'download', 'preview',
                        'auth', 'onboarding', 'verify-email', 'banned', 'admin', 'settings', 'chat-thread', 'group-thread'];
  var pushBannerEl;
  function removePushBanner() { if (pushBannerEl) { var b = pushBannerEl; b.classList.remove('on'); setTimeout(function () { b.parentNode && b.parentNode.removeChild(b); }, 400); pushBannerEl = null; } }
  function showPushBanner(user) {
    if (pushBannerEl || !pushSupported() || Notification.permission !== 'default') return;
    pushBannerEl = doc.createElement('div'); pushBannerEl.id = 'cp-install'; pushBannerEl.setAttribute('role', 'dialog');
    pushBannerEl.innerHTML = '<img src="/icons/icon-96.png" alt="" width="46" height="46"><div class="t"><b>Turn on notifications</b>' +
      '<span>Get new messages, orders and delivery updates the moment they happen.</span></div>' +
      '<button class="go">Turn on</button><button class="x" aria-label="Not now">&#10005;</button>';
    (doc.body || root).appendChild(pushBannerEl);
    pushBannerEl.querySelector('.go').onclick = function () {
      removePushBanner();
      subscribePush(user.id, true).then(function (ok) {
        if (ok) {
          try { window.sb.from('profiles').update({ push_enabled: true }).eq('id', user.id).then(function () {}, function () {}); } catch (e) {}
          toast('Notifications are on 🔔');
        } else if (Notification.permission === 'denied') {
          toast('Notifications are blocked — enable them for Camplugie in your phone settings.');
        } else {
          toast('Couldn’t turn notifications on for this device. Check your connection and try again from Settings.');
        }
      });
    };
    pushBannerEl.querySelector('.x').onclick = function () {
      var n = (+store('cp_push_dismissed') || 0) + 1; store('cp_push_dismissed', String(n));
      store('cp_push_snooze', String(Date.now() + (n >= 3 ? 30 : 3) * 864e5));
      removePushBanner();
    };
    requestAnimationFrame(function () { requestAnimationFrame(function () { pushBannerEl && pushBannerEl.classList.add('on'); }); });
  }

  doc.addEventListener('cp-ready', function (e) {
    var profile = e.detail && e.detail.profile, user = e.detail && e.detail.user;
    if (!user) return;
    window.CP_USER = window.CP_USER || user;
    maybeShowPermSheet(user);                                           // one friendly "allow everything" screen, once
    if (isNative()) {                                                   // Android app: keep this phone registered with Firebase
      nativeListen();
      if (!profile || profile.push_enabled !== false) nativePerm().then(function (st) { if (st === 'granted') nativeRegister(user, false); });
      return;
    }
    if (!pushSupported()) return;
    var enabled = !profile || profile.push_enabled !== false;      // null/undefined = on by default
    if (!enabled) return;

    if (Notification.permission === 'granted') {
      // Re-register at most once per session per device (cheap, self-healing).
      if (!sess('cp_push_synced')) { sess('cp_push_synced', '1'); subscribePush(user.id, false); }
      return;
    }
    if (Notification.permission !== 'default') return;               // denied: respect it
    if (has(NO_PUSH_PROMPT) || inAppBrowser()) return;
    if (isIOS() && !isStandalone()) return;                           // iPhone only allows push once installed to the Home Screen
    if (!store('cp_perms_v1')) return;                                // the setup screen above asks for notifications first
    if (Date.now() < (+store('cp_push_snooze') || 0)) return;
    setTimeout(function () { showPushBanner(user); }, isStandalone() ? 4000 : 12000);
  });

  if (isNative()) nativeListen();

  // Messages from the service worker.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', function (e) {
      var d = e.data || {};
      if (d.type === 'cp-navigate' && d.url) location.href = d.url;
      if (d.type === 'cp-push-resubscribe' && window.CP_USER) subscribePush(window.CP_USER.id, false);
      if (d.type === 'cp-push') { try { doc.dispatchEvent(new CustomEvent('cp-push', { detail: d.payload })); } catch (_) {} }
    });
  }

  /* =====================================================================
   *  OFFLINE MODE (WhatsApp-style). The service worker saves what you view; this part makes the
   *  rest of the app behave: it stays signed in with no signal, shows a small "offline" badge,
   *  and wipes everything saved when you sign out.
   * ===================================================================== */

  // The sign-in Supabase keeps on the phone. With no signal its token can't be refreshed, which would
  // make every page think you are signed out and bounce you to the login screen. Offline, we hand
  // pages the saved sign-in instead (it is the same person, on the same phone).
  function storedSession() {
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (/^sb-.+-auth-token$/.test(k)) {
          var j = JSON.parse(localStorage.getItem(k));
          if (j && j.access_token && j.user) return j;
        }
      }
    } catch (e) {}
    return null;
  }
  function clearOffline() {
    try { if (window.CPSnap) window.CPSnap.clearAll(); } catch (e) {}   // saved last-screens too
    try { if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage('CP_CLEAR_OFFLINE'); } catch (e) {}
    return Promise.resolve();
  }
  // Runs just BEFORE a sign-out: stop alerts for this account on this phone, forget saved offline data.
  function beforeSignOut() {
    var done = Promise.all([unsubscribePush().catch(function () {}), clearOffline()]);
    var cap = new Promise(function (r) { setTimeout(r, 2500); });                 // never let this hold up signing out
    return Promise.race([done, cap]).then(function () {}, function () {});
  }
  function wrapSupabase(lib) {
    if (!lib || lib.__cpWrapped || typeof lib.createClient !== 'function') return lib;
    var orig = lib.createClient;
    lib.__cpWrapped = true;
    lib.createClient = function () {
      var client = orig.apply(this, arguments);
      try {
        var auth = client.auth, getSession = auth.getSession.bind(auth), signOut = auth.signOut.bind(auth);
        auth.getSession = function () {
          return getSession().then(function (r) {
            if (r && r.data && r.data.session) return r;
            var offline = !navigator.onLine || (r && r.error && /fetch|network|timeout|load failed/i.test(String(r.error.message || r.error)));
            var saved = offline ? storedSession() : null;
            return saved ? { data: { session: saved }, error: null } : r;
          }, function (e) {
            var saved = !navigator.onLine ? storedSession() : null;
            if (saved) return { data: { session: saved }, error: null };
            throw e;
          });
        };
        auth.signOut = function () {
          var args = arguments;
          return beforeSignOut().then(function () { return signOut.apply(null, args); });
        };
      } catch (e) { console.warn('[pwa] offline sign-in helper not attached', e); }
      return client;
    };
    return lib;
  }
  // Pages load the Supabase library AFTER this file, so wait for it to appear.
  if (window.supabase) wrapSupabase(window.supabase);
  else {
    var _supabaseLib;
    try {
      Object.defineProperty(window, 'supabase', {
        configurable: true,
        get: function () { return _supabaseLib; },
        set: function (v) { _supabaseLib = wrapSupabase(v); }
      });
    } catch (e) {}
  }

  // The little "offline" badge (top, centred) + "Back online — Refresh".
  addStyle('cp-offline-css', [
    '#cp-offline{position:fixed;top:calc(env(safe-area-inset-top,0px) + 6px);left:50%;transform:translate(-50%,-140%);z-index:2147483200;',
    'background:rgba(30,22,58,.96);color:#E9E4FF;border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:6px 13px;',
    'font:700 12px system-ui,-apple-system,sans-serif;display:flex;align-items:center;gap:7px;pointer-events:none;',
    'box-shadow:0 6px 20px rgba(0,0,0,.4);transition:transform .3s cubic-bezier(.2,.8,.2,1);white-space:nowrap}',
    '#cp-offline.on{transform:translate(-50%,0)}',
    '#cp-offline i{width:8px;height:8px;border-radius:50%;background:#FBBF24;display:inline-block}'
  ].join(''));
  var offlineEl = null, wasOffline = false;
  function setOffline(on) {
    if (on) {
      if (!offlineEl) { offlineEl = doc.createElement('div'); offlineEl.id = 'cp-offline'; offlineEl.innerHTML = '<i></i>Offline · showing saved content'; (doc.body || root).appendChild(offlineEl); }
      requestAnimationFrame(function () { offlineEl && offlineEl.classList.add('on'); });
      wasOffline = true;
    } else {
      if (offlineEl) offlineEl.classList.remove('on');
      if (wasOffline) { wasOffline = false; toast('Back online', 'Refresh', function () { location.reload(); }, 6000); }
    }
  }
  window.addEventListener('offline', function () { setOffline(true); });
  window.addEventListener('online', function () { setOffline(false); });
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', function () { if (!navigator.onLine) setOffline(true); });
  else if (!navigator.onLine) setOffline(true);

  window.CamplugiePWA = {
    apkUrl: APK_URL,
    install: install,
    state: state,
    onChange: function (fn) { listeners.push(fn); try { fn(state()); } catch (e) {} },
    share: share,
    copy: copy,
    toast: toast,
    showBanner: showBanner,
    playSplash: function () { startSplash(true); },
    push: {
      supported: pushSupported,
      permission: pushPermission,
      subscribe: subscribePush,
      diagnose: diagnosePush,
      publicKey: VAPID_PUBLIC_KEY,
      unsubscribe: unsubscribePush
    },
    permissions: { open: function () { openPermSheet(window.CP_USER); } },
    beforeSignOut: beforeSignOut
  };
})();
