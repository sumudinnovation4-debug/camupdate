/* Camplugie theme — ONE mechanism for every page.
   - Default: follow the phone/computer setting (light or dark).
   - Override: localStorage "cp-theme" = "light" | "dark" (set from Settings → Appearance).
   Loaded synchronously in <head> so the right colours are applied before first paint. */
(function () {
  var root = document.documentElement;
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function stored() { try { var t = localStorage.getItem('cp-theme'); return t === 'dark' || t === 'light' ? t : ''; } catch (e) { return ''; } }
  function apply() {
    var t = stored() || (mq && mq.matches ? 'dark' : 'light');
    root.setAttribute('data-theme', t);
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', t === 'dark' ? '#0E0A1D' : '#7C3AED');
  }
  apply();
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
  else if (mq && mq.addListener) mq.addListener(apply);
  window.addEventListener('storage', function (e) { if (e.key === 'cp-theme') apply(); });
  document.addEventListener('DOMContentLoaded', apply);
  window.CPTheme = {
    get: function () { return stored() || 'system'; },
    set: function (v) { try { if (v === 'light' || v === 'dark') localStorage.setItem('cp-theme', v); else localStorage.removeItem('cp-theme'); } catch (e) {} apply(); }
  };
})();
