import type { HttpRequest, HttpResponse } from '../http.js';

/**
 * GET /admin/dashboard — a single, self-contained, read-only HTML page (phase 7). No build step and
 * no external resources: the operator pastes a tenant id and the admin bearer token, and the page
 * calls the JSON admin endpoints client-side to show readiness, the audit-chain verdict and the
 * audit trail. The token is never embedded server-side; it lives only in the operator's browser tab.
 */
const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>GHSP admin dashboard</title>
  <style>
    body { font: 14px/1.5 system-ui, sans-serif; margin: 2rem; max-width: 60rem; color: #1a1a1a; }
    h1 { font-size: 1.3rem; } h2 { font-size: 1.05rem; margin-top: 1.6rem; }
    input { font: inherit; padding: .35rem .5rem; border: 1px solid #ccc; border-radius: 4px; }
    button { font: inherit; padding: .4rem .8rem; border: 0; border-radius: 4px; background: #2d6cdf; color: #fff; cursor: pointer; }
    table { border-collapse: collapse; width: 100%; margin-top: .5rem; }
    th, td { text-align: left; padding: .3rem .5rem; border-bottom: 1px solid #eee; font-size: 13px; }
    code { background: #f4f4f4; padding: 0 .25rem; border-radius: 3px; }
    .ok { color: #137333; font-weight: 600; } .bad { color: #c5221f; font-weight: 600; }
    .row { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; }
    .muted { color: #666; }
  </style>
</head>
<body>
  <h1>GHSP admin dashboard <span class="muted">(read-only)</span></h1>
  <div class="row">
    <label>Tenant id <input id="tenant" size="38" placeholder="uuid" /></label>
    <label>Admin token <input id="token" type="password" size="24" /></label>
    <button id="load">Load</button>
  </div>
  <p id="status" class="muted"></p>

  <h2>Readiness</h2>
  <pre id="ready" class="muted">—</pre>

  <h2>Audit chain</h2>
  <p id="verify" class="muted">—</p>

  <h2>Audit trail <span class="muted">(newest first)</span></h2>
  <table><thead><tr>
    <th>at</th><th>actor</th><th>action</th><th>target</th><th>outcome</th><th>request_id</th>
  </tr></thead><tbody id="rows"></tbody></table>

  <script>
    const $ = (id) => document.getElementById(id);
    const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
    async function api(path, token) {
      const res = await fetch(path, { headers: { authorization: 'Bearer ' + token } });
      return { status: res.status, body: await res.text() };
    }
    $('load').addEventListener('click', async () => {
      const tenant = encodeURIComponent($('tenant').value.trim());
      const token = $('token').value;
      if (!tenant || !token) { $('status').textContent = 'Enter a tenant id and admin token.'; return; }
      $('status').textContent = 'Loading…';
      try {
        const ready = await fetch('/readyz');
        $('ready').textContent = await ready.text();

        const verify = await api('/admin/audit/verify?tenant_id=' + tenant, token);
        const v = JSON.parse(verify.body);
        $('verify').innerHTML = v.ok
          ? '<span class="ok">intact</span> — ' + v.count + ' rows'
          : '<span class="bad">BROKEN</span> at id ' + esc(v.brokenAtId) + ' (' + v.count + ' rows)';

        const audit = await api('/admin/audit?tenant_id=' + tenant, token);
        const data = JSON.parse(audit.body);
        $('rows').innerHTML = (data.rows || []).map((r) =>
          '<tr><td>' + esc(r.at) + '</td><td>' + esc(r.actor) + '</td><td>' + esc(r.action) +
          '</td><td>' + esc(r.target) + '</td><td>' + esc(r.outcome) + '</td><td>' + esc(r.request_id) + '</td></tr>'
        ).join('');
        $('status').textContent = audit.status === 200 ? '' : 'Error: HTTP ' + audit.status;
      } catch (e) {
        $('status').textContent = 'Error: ' + e;
      }
    });
  </script>
</body>
</html>
`;

export function handleDashboard(_req: HttpRequest, _deps?: unknown): HttpResponse {
  return {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      // No inline-script-blocking CSP here, but lock down framing/sniffing.
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
    },
    body: DASHBOARD_HTML,
  };
}
