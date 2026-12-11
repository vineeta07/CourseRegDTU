// selftest/refresh.electron.js
//
// The hidden page polls quickly; confirmed registration refreshes the visible
// portal so its official course table catches up.
//
// Run:  npm run selftest:refresh

const http = require('http');
const { app, BrowserWindow } = require('electron');

const srv = { loads: 0, loginLoads: 0, registered: false, domClicks: 0, regClicks: 0, drops: 0 };

function page() {
  const seats = srv.registered ? 1 : (srv.loads >= 3 ? 2 : 0);
  const regOff = srv.registered || seats === 0;
  return `<!doctype html><html><body>
  <button id="hdr" aria-expanded="false">Slot E4</button>
  <div id="sec" style="display:none"><table><tbody>
    <tr class="${srv.registered ? 'green' : ''}"><td>Power Electronics</td><td>EV302</td><td>4</td><td>E4</td><td>${seats}</td>
    <td><button class="reg" ${regOff ? 'disabled style="opacity:.5"' : ''}>Register</button></td>
    <td><button class="drop" ${srv.registered ? '' : 'disabled style="opacity:.5"'}>Drop</button></td></tr>
  </tbody></table></div>
  <script>
    // Like a SPA: the section header renders only after a short "fetch".
    document.getElementById('hdr').addEventListener('click', e => {
      const open = e.currentTarget.getAttribute('aria-expanded') === 'true';
      e.currentTarget.setAttribute('aria-expanded', String(!open));
      document.getElementById('sec').style.display = open ? 'none' : '';
    });
    document.addEventListener('click', e => {
      if (e.target.closest('.drop') && !e.target.disabled) { fetch('/drop', { method: 'POST' }); return; }
      const b = e.target.closest('.reg'); if (!b || b.disabled) return;
      if (!e.isTrusted) { fetch('/dom', { method: 'POST' }); return; }
      b.textContent = 'Registering...';
      fetch('/reg', { method: 'POST' }).then(() => {
        b.textContent = 'Register'; b.disabled = true; b.style.opacity = '.5';
        const d = document.querySelector('.drop'); d.disabled = false; d.style.opacity = '1';
      });
    });
  </script></body></html>`;
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/dom') { srv.domClicks++; res.end('ignored'); return; }
  if (req.method === 'POST' && req.url === '/reg') { srv.regClicks++; srv.registered = true; res.end('ok'); return; }
  if (req.method === 'POST' && req.url === '/drop') { srv.drops++; res.end('ok'); return; }
  if (req.url.startsWith('/student/courseRegistration')) { srv.loads++; res.setHeader('Content-Type', 'text/html'); res.end(page()); return; }
  if (req.url.startsWith('/login')) { srv.loginLoads++; res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><body><input id="u"></body>'); return; }
  res.statusCode = 404; res.end();
});

let passed = 0, failed = 0;
function ok(cond, name, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '\n        -> ' + JSON.stringify(detail) : '')); }
}
const wait = ms => new Promise(r => setTimeout(r, ms));

server.listen(0, '127.0.0.1', () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.DTU_TEST_PORTAL_URL = base + '/student/courseRegistration';
  require('../main.js');

  app.whenReady().then(async () => {
    await wait(800);
    const main = BrowserWindow.getAllWindows()[0];
    const ui = s => main.webContents.executeJavaScript(s, true);
    const P = `document.querySelector('.account-card[data-account-id="1"]')`;
    const waitFor = async (fn, ms) => { for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await fn()) return true; return false; };

    const hasIntervalControl = await ui(`${P}.querySelector('.refresh-select') !== null`);
    ok(!hasIntervalControl, 'background interval is fixed; no slower/off selector is exposed', hasIntervalControl);

    await ui(`(() => {
      ${P}.querySelector('.course-list input').value = 'EV302';
      ${P}.querySelector('.start-btn').click();
    })()`);
    await wait(300);
    ok(await ui(`${P}.querySelector('.stop-btn').classList.contains('hidden') === false`), 'monitor starts without an interval setting');

    const portal = () => BrowserWindow.getAllWindows().find(w => w !== main && !w.isDestroyed() && w.getTitle().startsWith('Login 1'));
    const background = () => BrowserWindow.getAllWindows().find(w => w !== main && !w.isDestroyed() && w.getTitle() === 'Background course status');
    await waitFor(async () => portal() && !portal().webContents.isLoading() && background(), 5000);
    const pw = portal();
    const bg = background();
    let visibleNavigations = 0;
    pw.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => {
      if (isMainFrame) visibleNavigations++;
    });
    ok(!!bg && !bg.isVisible(), 'background portal window stays hidden', !!bg && bg.isVisible());
    const sectionExpanded = await waitFor(async () =>
      bg.webContents.executeJavaScript(`document.querySelector('#hdr').getAttribute('aria-expanded') === 'true'`, true), 5000);
    ok(sectionExpanded, 'background page expands collapsed course slots before reading rows');

    const freshState = await waitFor(async () => {
      const state = await ui(`${P}.querySelector('.monitor-state-list').textContent`);
      return /2 seat\(s\) left|ADDED/.test(state);
    }, 10000);
    ok(freshState, 'dashboard shows the latest background-page state', await ui(`${P}.querySelector('.monitor-state-list').textContent`));
    ok(srv.loads >= 3, 'background page reloads to get updated server state', srv.loads);
    const added = await waitFor(async () => /ADDED/.test(await ui(`${P}.querySelector('.monitor-log').textContent`)), 8000);
    ok(added, 'hidden-page Register action is confirmed in the dashboard', await ui(`${P}.querySelector('.monitor-log').textContent`));
    ok(srv.domClicks === 1, 'portal rejects the synthetic hidden-page click', srv.domClicks);
    ok(srv.regClicks === 1, 'hidden page clicks Register exactly once', srv.regClicks);

    const before = srv.loads;
    await wait(1500);
    ok(srv.loads > before, 'background page continues its fixed fast polling', { before, now: srv.loads });
    ok(srv.regClicks === 1, 'stale visible page does not trigger a duplicate Register click', srv.regClicks);
    ok(visibleNavigations === 1, 'visible portal reloads once after registration is confirmed', visibleNavigations);
    ok(await pw.webContents.executeJavaScript("document.querySelector('tr').classList.contains('green')", true), 'visible portal shows the registered state after reload');
    ok(/Background live/.test(await ui(`${P}.querySelector('.monitor-heartbeat').textContent`)), 'interface labels the result as a background check');
    ok(srv.drops === 0, 'background readings never click Drop', srv.drops);

    await pw.webContents.loadURL(base + '/login');
    const courseLoadsBeforePause = srv.loads;
    await wait(3000);
    ok(srv.loads === courseLoadsBeforePause, 'background checks pause when the visible portal leaves Course Registration', { before: courseLoadsBeforePause, now: srv.loads });

    console.log(`\n${passed}/${passed + failed} refresh checks passed.`);
    server.close();
    app.exit(failed ? 1 : 0);
  });
});
