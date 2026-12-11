/*
 * Bug Lab: a static demo page served by the dashboard (Vercel), opened from
 * the dashboard's "Bug Lab" page as /bug-lab.html?dsn=…&release=…
 *
 * It loads the browser SDK (/tracenest.min.js, copied here by sdk/scripts/build.js)
 * with the signed-in user's own project DSN, so a demo needs nothing installed.
 */
(function () {
  var params = new URLSearchParams(location.search);
  var dsn = params.get('dsn');
  var release = params.get('release') || 'demo@1.0.0';
  var out = document.getElementById('log');

  function log(msg) { out.textContent = new Date().toLocaleTimeString() + '  ' + msg + '\n' + out.textContent; }
  function pill(id, text, ok) { var el = document.getElementById(id); el.textContent = text; el.className = 'pill ' + (ok ? 'ok' : 'bad'); }

  var api = null;
  try { var u = new URL(dsn); api = u.protocol + '//' + u.host; } catch (_) { /* no / bad DSN */ }

  if (!dsn || !api || !window.TraceNest) {
    document.getElementById('nodsn').hidden = false;
    pill('s-sdk', window.TraceNest ? 'SDK: loaded' : 'SDK: not loaded', !!window.TraceNest);
    document.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
    return;
  }

  var client = TraceNest.init({
    dsn: dsn,
    release: release,
    environment: 'demo',
    tracePropagationTargets: [api + '/api/demo/'], // only the demo backend gets traceparent
  });
  // A stable pseudo-user per browser, so "users affected" counts something real (hashed before sending).
  var uid = localStorage.getItem('bugLabUser') || ('visitor-' + Math.random().toString(36).slice(2, 8));
  try { localStorage.setItem('bugLabUser', uid); } catch (_) { /* private mode */ }
  TraceNest.setUser({ id: uid });

  pill('s-sdk', 'SDK ' + TraceNest.SDK_VERSION + ': ready', !!client);
  pill('s-project', 'project: ' + new URL(dsn).pathname.slice(1).slice(0, 10) + '…', true);
  pill('s-release', 'release: ' + release, true);
  log('TraceNest SDK ready. Events go to ' + api);

  var dsnUrl = new URL(dsn);
  var projectId = dsnUrl.pathname.split('/').filter(Boolean).pop();
  var demoQuery = '?project=' + encodeURIComponent(projectId) + '&key=' + encodeURIComponent(decodeURIComponent(dsnUrl.username));

  var bugs = {
    js: function () {
      log('Throwing TypeError…');
      var cart; // undefined
      setTimeout(function () { return cart.items.length; }); // thrown outside the click handler → window.onerror
    },
    api: function () {
      log('POST checkout…');
      fetch(api + '/api/demo/checkout' + demoQuery, { method: 'POST' })
        .then(function (r) { log('→ HTTP ' + r.status + ' (captured, with backend logs on the same trace)'); });
    },
    rejection: function () {
      log('Rejecting a promise nobody handles…');
      Promise.reject(new Error('Coupon service unavailable: SAVE20 could not be validated'));
    },
    timeout: function () {
      log('Loading slow report with a 1 s timeout…');
      var c = new AbortController();
      setTimeout(function () { c.abort(); }, 1000);
      fetch(api + '/api/demo/slow', { signal: c.signal }).catch(function () { log('→ aborted (captured as a timeout)'); });
    },
    console: function () {
      console.error('Cart total mismatch: expected 499 got 449');
      log('console.error called (captured)');
    },
    group: function () {
      log('Throwing "Order N not found" three times with different N…');
      [1, 2, 3].forEach(function (i) {
        setTimeout(function () {
          TraceNest.captureException(new Error('Order ' + Math.floor(1000 + Math.random() * 9000) + ' not found'));
        }, i * 150);
      });
      setTimeout(function () { log('→ 3 events sent; check Issues: ONE issue with count 3'); }, 700);
    },
  };

  document.querySelectorAll('button[data-bug]').forEach(function (b) {
    b.addEventListener('click', function () { bugs[b.getAttribute('data-bug')](); });
  });
})();
