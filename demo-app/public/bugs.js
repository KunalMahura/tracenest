/* Bug Lab: each button triggers one kind of real bug for TraceNest to capture. */
(function () {
  var cfg = window.TRACENEST_CONFIG || {};
  var out = document.getElementById('log');
  function log(msg) { out.textContent = new Date().toLocaleTimeString() + '  ' + msg + '\n' + out.textContent; }

  if (!cfg.dsn || !window.TraceNest) {
    document.getElementById('nodsn').hidden = false;
  } else {
    TraceNest.init({
      dsn: cfg.dsn,
      release: cfg.release,
      environment: cfg.environment,
      tracePropagationTargets: ['/api/'], // our own backend gets the traceparent header
    });
    TraceNest.setUser({ id: 'demo-user-' + Math.floor(Math.random() * 5) }); // hashed before sending
    log('TraceNest SDK ' + TraceNest.SDK_VERSION + ' ready (release ' + cfg.release + ')');
  }

  function on(id, fn) { document.getElementById(id).addEventListener('click', fn); }

  on('b-js', function () {
    log('Throwing TypeError…');
    var cart = undefined;
    // eslint-disable-next-line no-unused-vars
    var total = cart.items.length; // TypeError: Cannot read properties of undefined
  });

  on('b-api', function () {
    log('POST /api/bugs/payment…');
    fetch('/api/bugs/payment', { method: 'POST' }).then(function (r) { log('→ HTTP ' + r.status + ' (captured)'); });
  });

  on('b-rej', function () {
    log('Rejecting a promise nobody handles…');
    Promise.reject(new Error('Checkout promise rejected: coupon service unavailable'));
  });

  on('b-500', function () {
    log('GET /api/bugs/crash…');
    fetch('/api/bugs/crash').then(function (r) { log('→ HTTP ' + r.status + ' (browser + server captured, same trace id)'); });
  });

  on('b-timeout', function () {
    log('GET /api/bugs/slow with a 1 s timeout…');
    var c = new AbortController();
    setTimeout(function () { c.abort(); }, 1000);
    fetch('/api/bugs/slow', { signal: c.signal }).catch(function () { log('→ aborted (captured as timeout)'); });
  });

  on('b-console', function () {
    console.error('Cart total mismatch', { expected: 120, got: 118 });
    log('console.error called (captured)');
  });
})();
