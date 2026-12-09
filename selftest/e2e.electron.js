// selftest/e2e.electron.js
//
// End-to-end: runs the REAL main.js + UI against a mock portal page.
//  1. Two student logins, started through the app's own UI buttons.
//     Login 1 watches EV302 (on the page); Login 2 watches XX999 (not on it).
//  2. The two portal windows have separate cookies.
//  3. The visible portal page briefly breaks (reads fail): monitoring must
//     recover, while the dashboard continues using the hidden background page.
//  4. The page recovers and a seat opens: Login 1 adds EV302 exactly once;
//     Login 2 clicks nothing (it never touches a course not on ITS list).
//  5. Remove Login 2: its portal closes, Login 1 keeps running.
//  6. Hide the portal, close the app window: the app must fully quit.
//
// Run:  npm run selftest:e2e

const { app, BrowserWindow } = require('electron');

const PORTAL = `<!doctype html><html><body><table><tbody>
  <tr><td>Power Electronics</td><td>EV302</td><td>4</td><td>E4</td><td class="left">0</td>
  <td><button class="f-btn" disabled>Register</button></td><td><button class="drop" disabled>Drop</button></td></tr></tbody></table>
<script>
  window.clicks = 0; window.drops = 0;
  document.addEventListener('click', e => {
    if (e.target.closest('.drop')) { window.drops++; return; }
    const b = e.target.closest('.f-btn'); if (!b || b.textContent !== 'Register' || b.disabled) return;
    window.clicks++; b.textContent = 'Registering...'; setTimeout(() => {
      b.textContent = 'Registered'; b.disabled = true; b.closest('tr').querySelector('.drop').disabled = false;
    }, 50);
  });
  // ~1.5 s after load: page "breaks" (no <body>, every read throws) for 2 s,
  // then comes back with a seat open.
  setTimeout(() => {
    const body = document.body; document.documentElement.removeChild(body);
    setTimeout(() => {
      document.documentElement.appendChild(body);
      body.querySelector('.left').textContent = '5'; body.querySelector('.f-btn').disabled = false;
    }, 2000);
  }, 1500);
</script></body></html>`;
process.env.DTU_TEST_PORTAL_URL = 'data:text/html;charset=utf-8,' + encodeURIComponent(PORTAL);

let passed = 0, failed = 0, finished = false;
function ok(cond, name, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '\n        -> ' + JSON.stringify(detail) : '')); }
}
const wait = ms => new Promise(r => setTimeout(r, ms));

require('../main.js');
if (process.env.E2E_TRACE) {
  ['window-all-closed', 'before-quit', 'will-quit', 'quit'].forEach(ev => app.on(ev, () => console.log('EVENT', ev)));
  setInterval(() => console.log('TICK', BrowserWindow.getAllWindows().map(w => w.isDestroyed() ? 'destroyed' : (w.isVisible() ? 'visible' : 'hidden')).join(',')), 1000).unref();
}

app.on('will-quit', () => {
  if (finished) return;
  finished = true;
  ok(true, 'app quit by itself after closing the window (hidden portal did not keep it alive)');
  console.log(`\n${passed}/${passed + failed} end-to-end checks passed.`);
  process.exitCode = failed ? 1 : 0;
});

app.whenReady().then(async () => {
  await wait(1000);
  const main = BrowserWindow.getAllWindows()[0];
  const ui = s => main.webContents.executeJavaScript(s, true);
  const panel = n => `document.querySelector('.account-card[data-account-id="${n}"]')`;
  const portalByTitle = name => BrowserWindow.getAllWindows().find(w => w !== main && !w.isDestroyed() && w.getTitle().startsWith(name));

  // Fill both panels and press Start through the real buttons.
  await ui(`(() => {
    ${panel(1)}.querySelector('.account-name').value = 'Alice';
    ${panel(1)}.querySelector('.course-list input').value = 'EV302';
    document.getElementById('add-account').click();
    ${panel(2)}.querySelector('.account-name').value = 'Bob';
    ${panel(2)}.querySelector('.course-list input').value = 'XX999';
    ${panel(1)}.querySelector('.start-btn').click();
    ${panel(2)}.querySelector('.start-btn').click();
  })()`);
  await wait(400);
  const started = await ui(`[1,2].map(n => document.querySelector('.account-card[data-account-id="'+n+'"] .stop-btn').classList.contains('hidden'))`);
  ok(started[0] === false && started[1] === false, 'both logins started from the UI', started);

  const alice = portalByTitle('Alice'), bob = portalByTitle('Bob');
  ok(!!alice && !!bob && alice !== bob, 'each login has its own portal window, titled with its name',
    BrowserWindow.getAllWindows().map(w => w.getTitle()));
  if (alice && bob) {
    ok(alice.webContents.session !== bob.webContents.session, 'the two portal windows use separate cookie stores');
    await alice.webContents.session.cookies.set({ url: 'https://example.invalid/', name: 'who', value: 'alice' });
    const bobCookies = await bob.webContents.session.cookies.get({ name: 'who' });
    ok(bobCookies.length === 0, "Login 1's cookie is not visible to Login 2", bobCookies);
  }

  // Wait for the state itself, not a fixed time: window load time varies.
  const waitFor = async (expr, ms) => { for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await ui(expr)) return true; return false; };
  await wait(2200);
  await waitFor(`/^Background live/.test(${panel(1)}.querySelector('.monitor-heartbeat').textContent)`, 5000);
  const during = await ui(`({ hb: ${panel(1)}.querySelector('.monitor-heartbeat').textContent, log: ${panel(1)}.querySelector('.monitor-log').textContent })`);
  ok(/^(Background live|Background check reconnecting)/.test(during.hb), 'dashboard keeps displaying background status without a visible-page loader', during);
  ok(!/stopped/i.test(during.log), 'monitoring did NOT stop itself during the outage', during.log);

  await waitFor(`/ADDED/.test(${panel(1)}.querySelector('.monitor-log').textContent)`, 8000); // page back, seat opened
  await wait(500); // room for any (wrong) extra click to show up
  const aliceClicks = alice ? await alice.webContents.executeJavaScript('window.clicks', true) : -1;
  const bobClicks = bob ? await bob.webContents.executeJavaScript('window.clicks', true) : -1;
  const after = await ui(`${panel(1)}.querySelector('.monitor-log').textContent`);
  const bobLog = await ui(`${panel(2)}.querySelector('.monitor-log').textContent`);
  ok(aliceClicks === 1, 'after recovery Login 1 clicks its course exactly once', aliceClicks);
  ok(bobClicks === 0, 'Login 2 clicks nothing (EV302 is not on its list)', bobClicks);
  const drops = (alice ? await alice.webContents.executeJavaScript('window.drops', true) : 0) + (bob ? await bob.webContents.executeJavaScript('window.drops', true) : 0);
  ok(drops === 0, 'Drop never clicked in either login', drops);
  ok(/ADDED ✓/.test(after), "Login 1's log shows ADDED ✓", after);
  ok(!/ADDED/.test(bobLog), "Login 1's add does not show up in Login 2's log", bobLog);
  ok(/Portal back/.test(after), 'app log shows the portal came back', after);

  // Remove Login 2 (it is running, so the UI asks first: auto-confirm).
  await ui(`window.confirm = () => true; ${panel(2)}.querySelector('.remove-account').click();`);
  await wait(400);
  ok(!bob || bob.isDestroyed(), "removing Login 2 closes its portal window");
  const stillRunning = await ui(`!${panel(1)}.querySelector('.stop-btn').classList.contains('hidden') && !${panel(2)}`);
  ok(stillRunning, 'Login 1 keeps running after Login 2 is removed');

  setTimeout(() => {
    if (finished) return;
    finished = true;
    ok(false, 'app should have quit within 5 s of closing its window', BrowserWindow.getAllWindows().length + ' window(s) still open');
    console.log(`\n${passed}/${passed + failed} end-to-end checks passed.`);
    app.exit(1);
  }, 5000);
  main.close();
});
