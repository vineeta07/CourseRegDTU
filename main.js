// main.js — DTU Seat Monitor. Registers configured courses; never clicks Drop.
//
// Several student logins can run side by side. Each one is an "account": its
// own portal window, its own cookie store (so logins never mix), its own
// in-page watcher and its own course list.

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const {
  createMonitor, buildReaderScript, buildAddCourseScript, buildFastWatcherScript,
  classify, blockedByLowerPriority, PORTAL_URL, FAST_ADD_PREFIX, STOP_FAST_WATCHER_SCRIPT, KEEP_VISIBLE_SCRIPT, MAX_CLICKS_PER_OPENING,
} = require('./monitor');

if (!app) {
  // ELECTRON_RUN_AS_NODE is set (VS Code sets it for its child processes).
  console.error('Electron is running as plain Node. Start with `npm start` (scripts/start.js clears ELECTRON_RUN_AS_NODE).');
  process.exit(1);
}

let win;

// Primary add path: the in-page watcher (DOM click inside the page the moment
// the Register button is enabled). The poll below drives the UI and only clicks itself
// when the watcher is not running (e.g. mid-reload).
const MONITOR_INTERVAL_MS = 150;
const MONITOR_MAX_FAILS = 5;
// If a course still shows an enabled "Register" this long after a click, it was
// ignored: click again, alternating DOM click <-> real mouse click.
const ADD_RETRY_MS = 300;
// After the first DOM click, how long to wait for ANY reaction
// before firing the real-mouse fallback.
const FIRST_FALLBACK_MS = 60;
// Isolated JS world for the watcher: the portal cannot override its console
// or globals, and it cannot see ours.
const WATCHER_WORLD_ID = 1717;
const MAX_ACCOUNTS = 6;
// After a click, if the row is still not registered (and not in progress) this long
// later, the portal refused it: log what it shows.
const NOT_ADDED_AFTER_MS = 3000;
// Read-only: visible error / toast / alert text on the portal page.
const PAGE_MESSAGES_SCRIPT = `(function(){
  var sel='[role=alert],[role=alertdialog],.toast,.alert,.error,.snackbar,[class*=toast],[class*=Toast],[class*=error],[class*=alert],[class*=snack]';
  var chat='[class*=chat],[class*=Chat],[id*=chat],[class*=bot],[class*=assistant],[class*=Assistant]';
  var out=[],els=document.querySelectorAll(sel);
  for(var i=0;i<els.length&&out.length<3;i++){var e=els[i];if(!e.offsetParent&&getComputedStyle(e).position!=='fixed')continue;
    if(e.closest(chat))continue; // the portal's chat assistant is not an error message
    var t=String(e.textContent||'').replace(/\\s+/g,' ').trim();if(t&&t.length<200&&out.indexOf(t)<0)out.push(t);}
  return out.join(' / ').slice(0,250);})()`;

// Keep the authenticated background reader checking at the fastest supported interval.
const BACKGROUND_REFRESH_MS = 1000;
const CLICK_QUIET_MS = 5000;      // no reload this soon after a Register click
const INPUT_QUIET_MS = 5000;      // ...or after you typed in the portal
const RESTORE_WINDOW_MS = 15000;  // how long to keep re-opening sections after a reload
const BACKGROUND_CLICK_WAIT_MS = 3000;
const BACKGROUND_PENDING_WAIT_MS = 15000;
const BACKGROUND_REGISTER_HOLD_MS = 15000;
const MAX_VISIBLE_REFRESH_RETRIES = 6;
// Before a reload: remember which sections are open (their label) and the scroll.
const CAPTURE_VIEW_SCRIPT = `(function(){
  function lab(e){return String(e.textContent||'').replace(/\\s+/g,' ').trim().slice(0,80);}
  var bad=/register|drop|submit|log ?out|sign ?out/i, out=[], els=document.querySelectorAll('[aria-expanded="true"]');
  for(var i=0;i<els.length;i++){var t=lab(els[i]);if(t&&!bad.test(t)&&out.indexOf(t)<0)out.push(t);}
  var ds=document.querySelectorAll('details[open]>summary');
  for(var j=0;j<ds.length;j++){var s=lab(ds[j]);if(s&&!bad.test(s)&&out.indexOf('details:'+s)<0)out.push('details:'+s);}
  return {labels:out,y:window.scrollY||0};})()`;
const EXPAND_BACKGROUND_SECTIONS_SCRIPT = `(function(){
  function label(e){return String(e.textContent||'').replace(/\\s+/g,' ').trim().slice(0,100);}
  var opened=0, controls=document.querySelectorAll('[aria-expanded="false"]');
  for(var i=0;i<controls.length;i++){
    var text=label(controls[i]);
    if(!/slot\\s*e\\d+/i.test(text)&&!/^e\\d+\\b/i.test(text))continue;
    controls[i].click();opened++;
  }
  var summaries=document.querySelectorAll('details:not([open])>summary');
  for(var j=0;j<summaries.length;j++){
    if(!/slot\\s*e\\d+/i.test(label(summaries[j]))&&!/^e\\d+\\b/i.test(label(summaries[j])))continue;
    summaries[j].parentNode.open=true;opened++;
  }
  return opened;
})()`;
// After a reload: re-open those sections (same label only). Returns how many are still missing.
function restoreViewScript(labels, y) {
  return `(function(labels,y){
  function lab(e){return String(e.textContent||'').replace(/\\s+/g,' ').trim().slice(0,80);}
  var bad=/register|drop|submit|log ?out|sign ?out/i, left=0;
  labels.forEach(function(t){
    if(bad.test(t))return;
    if(t.indexOf('details:')===0){var s=t.slice(8),ds=document.querySelectorAll('details>summary');
      for(var j=0;j<ds.length;j++)if(lab(ds[j])===s){ds[j].parentNode.open=true;return;}
      left++;return;}
    if([].some.call(document.querySelectorAll('[aria-expanded="true"]'),function(e){return lab(e)===t;}))return;
    var c=[].filter.call(document.querySelectorAll('[aria-expanded="false"]'),function(e){return lab(e)===t;});
    if(c.length===1)c[0].click();else left++;
  });
  if(!left&&y&&!window.__dtuScrolled){window.__dtuScrolled=1;window.scrollTo(0,y);}
  return left;})(${JSON.stringify(labels)},${Number(y) || 0})`;
}
// Some pages re-fetch data when the window regains focus: nudge between reloads.
const FOCUS_NUDGE_SCRIPT = 'window.dispatchEvent(new Event("focus"));true';

function isCoursePage(url) {
  const test = process.env.DTU_TEST_PORTAL_URL;
  if (test && String(url).startsWith(test)) return true;
  try { return /\/student\/courseRegistration\b/i.test(new URL(url).pathname); } catch (_) { return false; }
}

function refreshDebug(acc, event, details) {
  let coursePage = false;
  try {
    const portal = acc && acc.win;
    const wc = portal && !portal.isDestroyed() ? portal.webContents : null;
    if (wc && !wc.isDestroyed()) coursePage = isCoursePage(wc.getURL());
  } catch (_) {}
  try {
    const fields = Object.assign({ login: acc ? acc.label : 'unknown', coursePage }, details || {});
    console.log(`[refresh-debug] ${new Date().toISOString()} ${event} ${JSON.stringify(fields)}`);
  } catch (_) {}
}

// Globally unique, so a message from one account's page can never be taken
// for another account's.
let nextSessionId = 0;

const accounts = new Map(); // accountId -> account

function newAccount(id) {
  return {
    id,
    label: `Login ${id}`,
    win: null,              // the real browser window the USER logs into
    backgroundWin: null,
    backgroundTimer: null,
    backgroundReadSessionId: 0,
    backgroundLastFound: null,
    backgroundReaderFailed: false,
    backgroundReloadLogged: false,
    backgroundClickAt: new Map(),
    backgroundRegisteredAt: new Map(),
    backgroundRegisteredCodes: new Set(),
    timer: null,
    monitor: null,          // monitor.js state machine
    fails: 0,
    checkInProgress: false,
    entries: [],
    codes: [],
    reader: null,
    generation: 0,
    sessionId: 0,
    tickCount: 0,
    watcherAlive: false,
    clickedCodes: new Map(), // code -> { at, reported }: clicked Register, awaiting "Registered"
    lastClickLog: new Map(), // code -> ts, to keep the log short
    addAttempts: new Map(),  // code -> { count, lastAt, lastWarn }
    switchWarned: new Set(), // higher-priority course open in a slot you hold
    downWarned: false,       // "Portal reloading" was shown
    debugTickStarted: false,
    debugTickBlock: null,
    debugReaderState: 'unknown',
    debugReaderFound: null,
    debugMaybeRefreshReached: false,
    debugLastRefreshSkip: null,
    refreshMs: 0,            // auto-refresh period, 0 = off
    lastReloadAt: 0,         // last reload of the page (ours or anyone's): schedules the next
    autoReloadAt: 0,         // last reload the app itself did
    lastNudgeAt: 0,
    lastInputAt: 0,
    restore: null,           // { labels, y, until } after an auto-refresh
  };
}

function getAccount(id) {
  const n = Number(id) || 1;
  if (!accounts.has(n)) accounts.set(n, newAccount(n));
  return accounts.get(n);
}

// Login 1 keeps the default cookie store (existing logins keep working).
// Every other login gets its own persistent store: separate cookies, separate
// session, remembered across restarts.
function partitionFor(id) {
  return id === 1 ? undefined : `persist:dtu-login-${id}`;
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function monitorStatus(acc, type, message) {
  send('monitor-status', { accountId: acc.id, type, message, ts: Date.now() });
}

function liveWebContents(acc) {
  return acc.win && !acc.win.isDestroyed() ? acc.win.webContents : null;
}

function portalTitle(acc) {
  return `${acc.label} - DTU portal - log in as this student and keep this window open`;
}

function trustedClick(wc, x, y) {
  const zoom = wc.getZoomFactor(); // CSS px -> DIP
  const px = Math.round(x * zoom), py = Math.round(y * zoom);
  wc.sendInputEvent({ type: 'mouseMove', x: px, y: py });
  wc.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: 1 });
}

function logClick(acc, code, n, targetWc) {
  const now = Date.now();
  acc.clickedCodes.set(code, { at: now, reported: false, background: !!targetWc && targetWc === backgroundWebContents(acc) });
  if (n === 1) {
    monitorStatus(acc, 'action', `${code}: Register clicked`);
    if (!targetWc || targetWc === liveWebContents(acc)) reportButtonAfterClick(acc, code, acc.sessionId);
  } else if (now - (acc.lastClickLog.get(code) || 0) > 3000) monitorStatus(acc, 'action', `${code}: retry ${n}`);
  else return;
  acc.lastClickLog.set(code, now);
}

// Diagnostic: 1 s after the first click, log what the row's button says, so
// the log shows whether the portal reacted to the click at all. Read-only.
function reportButtonAfterClick(acc, code, sid) {
  setTimeout(async () => {
    const wc = liveWebContents(acc);
    if (!wc || acc.sessionId !== sid || !acc.reader) return;
    let readings;
    try { readings = await wc.executeJavaScript(acc.reader, true); } catch (_) { return; }
    const r = (readings || []).find(x => x && x.code === code);
    if (!r || r.found === false) { monitorStatus(acc, 'info', `${code}: row not visible`); return; }
    const b = r.button || '?';
    let meaning;
    if (b === 'Register') meaning = 'click ignored';
    else if (r.pending || r.added) meaning = 'click accepted';
    else if (r.full) meaning = 'seat taken';
    else if (b === 'Register off') meaning = 'Register now off';
    else meaning = 'unknown state';
    const hidden = acc.win.isMinimized() || !acc.win.isVisible();
    monitorStatus(acc, 'info', `${code}: ${meaning} (${b})` + (hidden ? ', window hidden' : ''));
  }, 1000);
}

// Fallback clicker, used by the poll only while the in-page watcher is not
// running (e.g. right after a reload). DOM click only: it acts on the exact
// Register element, so it can never land on a different button. Real mouse clicks
// are only sent by the watcher, which guards them (see fastWatcherInPage).
async function attemptAdd(acc, code, slot, targetWc) {
  const wc = targetWc || liveWebContents(acc);
  if (!wc || backgroundRegistrationHeld(acc, code)) return false;
  const rec = acc.addAttempts.get(code) || { count: 0, lastAt: 0, lastWarn: 0 };
  if (Date.now() - rec.lastAt < ADD_RETRY_MS) return false;
  // Same limit as the watcher: a few clicks per opening, then wait 30 s.
  if (rec.count >= MAX_CLICKS_PER_OPENING) { if (Date.now() - rec.lastAt < 30000) return false; rec.count = 0; }
  rec.count++; rec.lastAt = Date.now();
  acc.addAttempts.set(code, rec);

  const res = await wc.executeJavaScript(buildAddCourseScript(code, slot, 'domclick'), true);

  if (!res || !res.found) {
    rec.lastAt = 0; rec.count--; // nothing was clicked, so retry on the next tick
    if (res && res.added) return false;
    if (Date.now() - rec.lastWarn < 10000) return false;
    rec.lastWarn = Date.now();
    monitorStatus(acc, 'warn', `${code}: Register button not found`);
    console.log(`[${acc.label}][${code}] Register not found`, JSON.stringify(res)); // details in the terminal only
    return false;
  }
  if (res.disabled) return false;
  logClick(acc, code, rec.count, targetWc);
  if (targetWc && targetWc === backgroundWebContents(acc)) {
    const sessionId = acc.sessionId;
    setTimeout(async () => {
      if (!acc.timer || acc.sessionId !== sessionId || backgroundWebContents(acc) !== targetWc) return;
      try {
        const located = await targetWc.executeJavaScript(buildAddCourseScript(code, slot, 'locate'), true);
        if (!located || !located.found || located.disabled || located.covered) return;
        trustedClick(targetWc, located.x, located.y);
        refreshDebug(acc, 'background trusted Register fallback', { course: code });
      } catch (e) {
        refreshDebug(acc, 'background trusted Register fallback failed', { errorName: e && e.name || 'Error' });
      }
    }, FIRST_FALLBACK_MS);
  }
  return true;
}

function configuredFor(acc, code) {
  return acc.entries.find(e => e.code === code);
}

async function installFastWatcher(acc) {
  const wc = liveWebContents(acc);
  if (!wc || !acc.monitor || acc.backgroundClickAt.size) return false;
  const entries = acc.entries.filter(e => !backgroundRegistrationHeld(acc, e.code));
  if (!entries.length) return false;
  try {
    const r = await wc.executeJavaScriptInIsolatedWorld(WATCHER_WORLD_ID,
      [{ code: buildFastWatcherScript(entries, acc.sessionId, ADD_RETRY_MS, FIRST_FALLBACK_MS) }], true);
    acc.watcherAlive = !!(r && r.installed);
  } catch (_) { acc.watcherAlive = false; }
  return acc.watcherAlive;
}

async function fastWatcherAlive(acc) {
  const wc = liveWebContents(acc);
  if (!wc || acc.backgroundClickAt.size) return false;
  try {
    return !!(await wc.executeJavaScriptInIsolatedWorld(WATCHER_WORLD_ID,
      [{ code: '!!(window.__dtuFast&&window.__dtuFast.sid===' + acc.sessionId + ')' }], true));
  } catch (_) { return false; }
}

function onConsoleMessage(acc, event, level, message) {
  // Electron <=34 passes (event, level, message, ...); newer versions put it on event.
  const msg = typeof message === 'string' ? message : (event && event.message) || '';
  if (!msg.startsWith(FAST_ADD_PREFIX) || !acc.monitor) return;
  let r;
  try { r = JSON.parse(msg.slice(FAST_ADD_PREFIX.length)); } catch (_) { return; }
  if (!r || r.sid !== acc.sessionId) return;
  const configured = configuredFor(acc, r.code);
  if (!configured) return; // allowlist: only courses the user entered for THIS login
  const wc = liveWebContents(acc);
  if (r.kind === 'added') {
    if (acc.clickedCodes.delete(r.code)) monitorStatus(acc, 'good', `${r.code}: ADDED ✓`);
    return;
  }
  if (r.kind === 'waiting') {
    monitorStatus(acc, 'info', `${r.code}: open, waiting for ${r.behind} (same slot, higher priority)`);
    return;
  }
  if (r.kind === 'capped') {
    monitorStatus(acc, 'warn', `${r.code}: no response after ${r.n} clicks, pausing 30 s`);
    return;
  }
  if (r.kind === 'blocked') {
    monitorStatus(acc, 'warn', `${r.code}: click blocked, retrying`);
    return;
  }
  if (r.kind === 'trusted') {
    if (!wc) return;
    if (acc.win.isMinimized() || !acc.win.isVisible()) {
      // No on-screen target for a real mouse event: DOM click instead.
      wc.executeJavaScript(buildAddCourseScript(configured.code, configured.slot, 'domclick'), true).catch(() => {});
    } else {
      trustedClick(wc, r.x, r.y);
    }
  }
  logClick(acc, r.code, r.n); // 'dom': the watcher already clicked inside the page
}

function createWindow() {
  win = new BrowserWindow({
    width: 760,
    height: 760,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
    icon: path.join(__dirname, 'assets', 'dtulogo.png'),
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  // Closing the app window must also close every portal, even hidden ones,
  // or an invisible window would keep the app running.
  // Done in 'close' (before teardown): destroying the child from the parent's
  // 'closed' handler races Electron's own child teardown and can hang the app.
  win.on('close', () => {
    for (const acc of accounts.values()) {
      if (acc.timer) stopMonitor(acc);
      if (acc.win && !acc.win.isDestroyed()) acc.win.destroy();
    }
  });
  win.on('closed', () => { win = null; });
}

function createMonitorWindow(acc) {
  const index = [...accounts.keys()].sort((a, b) => a - b).indexOf(acc.id);
  acc.win = new BrowserWindow({
    // No `parent`: a child window is hidden whenever the app window is
    // minimised, which would disable the real-mouse click. The app window's
    // 'close' handler still closes every portal.
    width: 1150, height: 880,
    // Stagger the windows so several logins do not sit exactly on top of each other.
    x: 60 + 40 * Math.max(0, index), y: 40 + 40 * Math.max(0, index),
    title: portalTitle(acc),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      partition: partitionFor(acc.id),
      // Keep timers, rendering and the watcher at full speed even when this
      // window is behind the app window.
      backgroundThrottling: false,
    },
  });
  const portal = acc.win;
  const wc = portal.webContents;
  wc.on('did-start-loading', () => refreshDebug(acc, 'did-start-loading'));
  wc.on('did-finish-load', () => refreshDebug(acc, 'did-finish-load'));
  wc.on('did-fail-load', (_event, errorCode, _description, failedUrl, isMainFrame) => {
    if (isMainFrame) refreshDebug(acc, 'did-fail-load', { errorCode, coursePage: isCoursePage(failedUrl) });
  });
  wc.on('did-navigate', (_event, url, httpResponseCode) => {
    refreshDebug(acc, 'did-navigate', { httpResponseCode, coursePage: isCoursePage(url) });
  });
  // Keep our title, so it is always clear which student this window belongs to.
  portal.on('page-title-updated', e => { e.preventDefault(); portal.setTitle(portalTitle(acc)); });
  wc.on('console-message', (...args) => onConsoleMessage(acc, ...args));
  // Typing in the portal (e.g. logging in) holds off the auto-refresh.
  wc.on('before-input-event', () => { acc.lastInputAt = Date.now(); });
  // A full reload wipes the watcher; put it back as soon as the DOM exists.
  wc.on('did-start-navigation', (e, url, isInPlace, isMainFrame) => {
    // Only a full main-frame navigation wipes the watcher. Iframe and in-page
    // (SPA) navigations must not, or the poll would click alongside it.
    const mainFrame = e && typeof e.isMainFrame === 'boolean' ? e.isMainFrame : isMainFrame === true;
    const sameDoc = e && typeof e.isSameDocument === 'boolean' ? e.isSameDocument : isInPlace === true;
    if (mainFrame && !sameDoc) {
      refreshDebug(acc, 'did-start-navigation', { coursePage: isCoursePage(url) });
      acc.watcherAlive = false;
      acc.lastReloadAt = Date.now();
    }
  });
  wc.on('dom-ready', () => {
    wc.executeJavaScript(KEEP_VISIBLE_SCRIPT, true).catch(() => {});
    if (acc.monitor) installFastWatcher(acc);
  });
  portal.on('closed', () => {
    if (acc.win === portal) acc.win = null;
    if (acc.timer) {
      stopMonitor(acc);
      monitorStatus(acc, 'warn', 'Portal closed - stopped');
    }
  });
  // Test hook only (selftest/e2e.electron.js); normal runs always use the real portal.
  portal.loadURL(process.env.DTU_TEST_PORTAL_URL || PORTAL_URL);
}

function backgroundWebContents(acc) {
  const portal = acc.backgroundWin;
  return portal && !portal.isDestroyed() && !portal.webContents.isDestroyed() ? portal.webContents : null;
}

function sendBackgroundState(acc, details) {
  send('monitor-state', Object.assign({
    accountId: acc.id,
    state: acc.monitor ? acc.monitor.getState() : {},
    found: 0,
    total: acc.codes.length,
    ts: Date.now(),
    background: true,
  }, details || {}));
}

function backgroundStateFor(acc, readings) {
  const state = acc.monitor ? acc.monitor.getState() : {};
  for (const code of acc.codes) {
    const reading = (readings || []).find(r => r && String(r.code).toUpperCase() === code);
    if (!reading || reading.found === false) {
      state[code] = Object.assign({}, state[code], { status: 'unknown', seats: 0, button: 'not found' });
    }
  }
  return state;
}

async function expandBackgroundCourseSections(acc, wc) {
  try {
    const opened = await wc.executeJavaScript(EXPAND_BACKGROUND_SECTIONS_SCRIPT, true);
    if (opened) refreshDebug(acc, 'background course sections expanded', { count: opened });
    return opened;
  } catch (e) {
    refreshDebug(acc, 'background course section expansion failed', { errorName: e && e.name || 'Error' });
    return 0;
  }
}

function backgroundClickActive(acc, code, now = Date.now()) {
  const action = acc.backgroundClickAt.get(code);
  if (!action) return false;
  const waitMs = action.pending ? BACKGROUND_PENDING_WAIT_MS : BACKGROUND_CLICK_WAIT_MS;
  if (now - action.at < waitMs) return true;
  acc.backgroundClickAt.delete(code);
  return false;
}

function backgroundRegistrationHeld(acc, code, now = Date.now()) {
  const at = acc.backgroundRegisteredAt.get(code);
  if (!at) return false;
  if (now - at < BACKGROUND_REGISTER_HOLD_MS) return true;
  acc.backgroundRegisteredAt.delete(code);
  return false;
}

async function updateVisiblePortalAfterRegistration(acc, code, retry = 0) {
  const wc = liveWebContents(acc);
  if (!wc || !isCoursePage(wc.getURL())) {
    monitorStatus(acc, 'warn', `${code}: registered in background; visible portal is not on Course Registration`);
    return;
  }
  const inputQuietFor = Date.now() - acc.lastInputAt;
  if (inputQuietFor < INPUT_QUIET_MS) {
    if (retry >= MAX_VISIBLE_REFRESH_RETRIES) {
      monitorStatus(acc, 'warn', `${code}: registration confirmed, but portal input is active; stopped refresh retries`);
      return;
    }
    setTimeout(() => {
      if (acc.timer) updateVisiblePortalAfterRegistration(acc, code, retry + 1);
    }, INPUT_QUIET_MS - inputQuietFor);
    return;
  }
  if (wc.isLoading()) {
    if (retry >= MAX_VISIBLE_REFRESH_RETRIES) {
      monitorStatus(acc, 'warn', `${code}: registration confirmed, but visible portal is still loading; stopped refresh retries`);
      return;
    }
    setTimeout(() => {
      if (acc.timer) updateVisiblePortalAfterRegistration(acc, code, retry + 1);
    }, 500);
    return;
  }
  try {
    const readings = await wc.executeJavaScript(acc.reader, true);
    const visibleReading = (readings || []).find(r => r && r.code === code);
    if (visibleReading && visibleReading.added) {
      monitorStatus(acc, 'good', `${code}: registered; visible portal already reflects it`);
      return;
    }
    const view = await wc.executeJavaScript(CAPTURE_VIEW_SCRIPT, true);
    acc.restore = {
      labels: view && Array.isArray(view.labels) ? view.labels : [],
      y: view && Number(view.y) || 0,
      until: Date.now() + RESTORE_WINDOW_MS,
      seenAt: 0,
    };
    acc.autoReloadAt = Date.now();
    refreshDebug(acc, 'visible reload after background registration', { course: code });
    monitorStatus(acc, 'info', `${code}: registered; refreshing visible portal to show the change`);
    wc.reload();
  } catch (e) {
    refreshDebug(acc, 'visible reload after registration failed', { errorName: e && e.name || 'Error' });
    monitorStatus(acc, 'warn', `${code}: registered, but visible portal could not be refreshed`);
  }
}

async function expandBackgroundSlot(acc, wc, slot) {
  if (!slot) return false;
  for (const label of [`Slot ${slot}`, slot]) {
    try {
      if (await wc.executeJavaScript(restoreViewScript([label], 0), true) === 0) return true;
    } catch (e) {
      refreshDebug(acc, 'background slot expansion failed', { errorName: e && e.name || 'Error' });
      return false;
    }
  }
  refreshDebug(acc, 'background slot header not found', { slot });
  return false;
}

async function pauseVisibleFastWatcher(acc) {
  if (!acc.watcherAlive) return;
  const visible = liveWebContents(acc);
  if (visible) {
    try {
      await visible.executeJavaScriptInIsolatedWorld(WATCHER_WORLD_ID, [{ code: STOP_FAST_WATCHER_SCRIPT }]);
    } catch (e) {
      refreshDebug(acc, 'visible watcher pause failed', { errorName: e && e.name || 'Error' });
    }
  }
  acc.watcherAlive = false;
}

function hasActiveBackgroundClick(acc) {
  for (const code of acc.backgroundClickAt.keys()) {
    if (backgroundClickActive(acc, code)) return true;
  }
  return false;
}

function scheduleBackgroundReload(acc, delay) {
  if (acc.backgroundTimer) clearTimeout(acc.backgroundTimer);
  acc.backgroundTimer = null;
  if (!acc.timer || !acc.refreshMs || !backgroundWebContents(acc)) return;
  const sessionId = acc.sessionId;
  acc.backgroundTimer = setTimeout(() => {
    acc.backgroundTimer = null;
    if (!acc.timer || acc.sessionId !== sessionId) return;
    const wc = backgroundWebContents(acc);
    const visible = liveWebContents(acc);
    if (!wc || !visible) return;
    if (!isCoursePage(visible.getURL())) {
      sendBackgroundState(acc, { state: backgroundStateFor(acc, []), coursePage: false, paused: true });
      scheduleBackgroundReload(acc, Math.max(acc.refreshMs, 1000));
      return;
    }
    if (!isCoursePage(wc.getURL())) {
      wc.loadURL(process.env.DTU_TEST_PORTAL_URL || PORTAL_URL).catch(() => {
        sendBackgroundState(acc, { state: backgroundStateFor(acc, []), coursePage: false, reloading: true });
        scheduleBackgroundReload(acc, Math.max(acc.refreshMs, 5000));
      });
      return;
    }
    if (wc.isLoading()) {
      scheduleBackgroundReload(acc, 250);
      return;
    }
    if (hasActiveBackgroundClick(acc)) {
      readBackgroundPage(acc);
      return;
    }
    if (!acc.backgroundReloadLogged) {
      refreshDebug(acc, 'background reload invoked', { refreshMs: acc.refreshMs });
      acc.backgroundReloadLogged = true;
    }
    wc.reload();
  }, Math.max(0, delay));
}

async function readBackgroundPage(acc) {
  const wc = backgroundWebContents(acc);
  const visible = liveWebContents(acc);
  const sessionId = acc.sessionId;
  if (!acc.timer || !wc || !visible || acc.backgroundReadSessionId === sessionId) return;
  if (!isCoursePage(visible.getURL())) {
    sendBackgroundState(acc, { state: backgroundStateFor(acc, []), coursePage: false, paused: true });
    scheduleBackgroundReload(acc, Math.max(acc.refreshMs, 1000));
    return;
  }
  acc.backgroundReadSessionId = sessionId;
  try {
    const expanded = await expandBackgroundCourseSections(acc, wc);
    if (expanded) await new Promise(resolve => setTimeout(resolve, 250));
    const readings = await wc.executeJavaScript(acc.reader, true);
    if (!acc.timer || acc.sessionId !== sessionId || acc.backgroundWin === null) return;
    const found = (readings || []).filter(r => r && r.found).length;
    acc.monitor.update(readings || []);
    await registerBackgroundAvailability(acc, readings || [], wc);
    const coursePage = isCoursePage(wc.getURL());
    if (!coursePage) {
      refreshDebug(acc, 'background page is not course registration');
    } else if (acc.backgroundReaderFailed || acc.backgroundLastFound !== found) {
      refreshDebug(acc, 'background reader success', { found, total: acc.codes.length });
    }
    acc.backgroundReaderFailed = !coursePage;
    acc.backgroundLastFound = found;
    sendBackgroundState(acc, { state: backgroundStateFor(acc, readings), found, coursePage, reloading: false });
  } catch (e) {
    if (!acc.timer || acc.sessionId !== sessionId) return;
    if (!acc.backgroundReaderFailed) {
      refreshDebug(acc, 'background reader failure', { errorName: e && e.name || 'Error' });
    }
    acc.backgroundReaderFailed = true;
    acc.backgroundReloadLogged = false;
    sendBackgroundState(acc, { state: backgroundStateFor(acc, []), coursePage: isCoursePage(wc.getURL()), reloading: true });
  } finally {
    if (acc.backgroundReadSessionId === sessionId) {
      acc.backgroundReadSessionId = 0;
      scheduleBackgroundReload(acc, acc.backgroundReaderFailed ? Math.max(acc.refreshMs, 5000) : acc.refreshMs);
    }
  }
}

async function registerBackgroundAvailability(acc, readings, wc) {
  const blocked = new Set(blockedByLowerPriority(readings).map(r => r.code));
  const slotTaken = new Set();
  for (const reading of readings) {
    if (!reading || reading.found === false) continue;
    const code = String(reading.code || '').toUpperCase();
    if (reading.added) {
      acc.backgroundClickAt.delete(code);
      acc.backgroundRegisteredAt.set(code, Date.now());
      await pauseVisibleFastWatcher(acc);
      if (acc.clickedCodes.delete(code)) monitorStatus(acc, 'good', `${code}: ADDED ✓`);
      acc.addAttempts.delete(code);
      if (!acc.backgroundRegisteredCodes.has(code)) {
        acc.backgroundRegisteredCodes.add(code);
        await updateVisiblePortalAfterRegistration(acc, code);
      }
      continue;
    }
    // Keep confirmed registration sticky through missing/ambiguous row reads.
    // Reset only when the portal explicitly shows the course is open again.
    if (reading.full || classify(reading) === 'available') acc.backgroundRegisteredCodes.delete(code);
    if (reading.full) {
      acc.addAttempts.delete(code);
      acc.backgroundClickAt.delete(code);
    }
    if (reading.pending) {
      const action = acc.backgroundClickAt.get(code);
      const click = acc.clickedCodes.get(code);
      if (click && click.background && !click.reported && Date.now() - click.at >= BACKGROUND_PENDING_WAIT_MS) {
        click.reported = true;
        monitorStatus(acc, 'warn', `${code}: background registration is still pending`);
      }
      if (action && Date.now() - action.at >= BACKGROUND_PENDING_WAIT_MS) {
        acc.backgroundClickAt.delete(code);
      } else if (action) action.pending = true;
      continue;
    }
    if (backgroundRegistrationHeld(acc, code)) continue;
    if (classify(reading) !== 'available') {
      const click = acc.clickedCodes.get(code);
      if (click && click.background && !click.reported && Date.now() - click.at > NOT_ADDED_AFTER_MS) {
        click.reported = true;
        monitorStatus(acc, 'warn', `${code}: background Register not confirmed (${reading.button || '?'})`);
      }
      continue;
    }

    const slot = String(reading.slot || '').toUpperCase();
    if (slot && slotTaken.has(slot)) continue;
    if (slot) slotTaken.add(slot);
    const configured = configuredFor(acc, code);
    if (!configured || blocked.has(code)) continue;
    const readSlot = String(reading.slot || '').trim().toUpperCase();
    if (configured.slot && readSlot && configured.slot !== readSlot) continue;

    const now = Date.now();
    if (backgroundClickActive(acc, code, now)) continue;
    const recentClick = acc.clickedCodes.get(code);
    if (recentClick && now - recentClick.at < NOT_ADDED_AFTER_MS) continue;

    await pauseVisibleFastWatcher(acc);
    if (slot) await expandBackgroundSlot(acc, wc, slot);
    acc.backgroundClickAt.set(code, { at: now, pending: false });
    try {
      const clicked = await attemptAdd(acc, configured.code, configured.slot, wc);
      if (!clicked) acc.backgroundClickAt.delete(code);
    } catch (e) {
      acc.backgroundClickAt.delete(code);
      monitorStatus(acc, 'warn', `${code}: background Register attempt failed (${e && e.name || 'Error'})`);
    }
  }
}

function createBackgroundMonitorWindow(acc) {
  if (backgroundWebContents(acc) || !acc.refreshMs) return;
  const background = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    width: 1150,
    height: 880,
    title: 'Background course status',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      partition: partitionFor(acc.id),
      backgroundThrottling: false,
    },
  });
  acc.backgroundWin = background;
  background.webContents.on('did-finish-load', async () => {
    try { await background.webContents.executeJavaScript(KEEP_VISIBLE_SCRIPT, true); }
    catch (e) { refreshDebug(acc, 'background visibility setup failed', { errorName: e && e.name || 'Error' }); }
    await readBackgroundPage(acc);
  });
  background.webContents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
    if (!isMainFrame || !acc.timer) return;
    if (!acc.backgroundReaderFailed) {
      refreshDebug(acc, 'background navigation failed', { errorCode });
    }
    acc.backgroundReaderFailed = true;
    acc.backgroundReloadLogged = false;
    sendBackgroundState(acc, { state: backgroundStateFor(acc, []), coursePage: false, reloading: true });
    scheduleBackgroundReload(acc, Math.max(acc.refreshMs, 5000));
  });
  background.on('closed', () => {
    if (acc.backgroundWin !== background) return;
    acc.backgroundWin = null;
    if (acc.timer && acc.refreshMs) {
      monitorStatus(acc, 'warn', 'Background status page closed - reopening');
      sendBackgroundState(acc, { state: backgroundStateFor(acc, []), coursePage: false, reloading: true });
      if (acc.backgroundTimer) clearTimeout(acc.backgroundTimer);
      acc.backgroundTimer = setTimeout(() => {
        acc.backgroundTimer = null;
        if (acc.timer && !backgroundWebContents(acc)) createBackgroundMonitorWindow(acc);
      }, 1000);
    }
  });
  sendBackgroundState(acc, { state: backgroundStateFor(acc, []), coursePage: false, reloading: true });
  background.loadURL(process.env.DTU_TEST_PORTAL_URL || PORTAL_URL).catch(() => {
    if (acc.backgroundWin !== background || !acc.timer) return;
    sendBackgroundState(acc, { coursePage: false, reloading: true });
    scheduleBackgroundReload(acc, Math.max(acc.refreshMs, 5000));
  });
}

function stopBackgroundMonitor(acc) {
  if (acc.backgroundTimer) clearTimeout(acc.backgroundTimer);
  acc.backgroundTimer = null;
  acc.backgroundReadSessionId = 0;
  acc.backgroundClickAt.clear();
  acc.backgroundRegisteredAt.clear();
  acc.backgroundRegisteredCodes.clear();
  const background = acc.backgroundWin;
  acc.backgroundWin = null;
  if (background && !background.isDestroyed()) background.destroy();
}

// Only one copy of the app may run.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(createWindow);
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

function stopMonitor(acc) {
  if (acc.timer) { clearInterval(acc.timer); acc.timer = null; }
  stopBackgroundMonitor(acc);
  acc.sessionId = ++nextSessionId; // invalidates any message still in flight
  const wc = liveWebContents(acc);
  if (wc) wc.executeJavaScriptInIsolatedWorld(WATCHER_WORLD_ID, [{ code: STOP_FAST_WATCHER_SCRIPT }]).catch(() => {});
  if (wc && !acc.win.isVisible()) acc.win.show(); // never leave it stranded hidden
  acc.monitor = null;
  acc.checkInProgress = false;
  acc.entries = [];
  acc.codes = [];
  acc.reader = null;
  acc.generation++;
  acc.addAttempts = new Map();
  acc.clickedCodes = new Map();
  acc.lastClickLog = new Map();
  acc.switchWarned = new Set();
  acc.watcherAlive = false;
  acc.restore = null;
  acc.downWarned = false;
  send('monitor-stopped', { accountId: acc.id });
  return { success: true };
}

async function monitorTick(acc) {
  if (!acc.debugTickStarted) {
    refreshDebug(acc, 'monitorTick started');
    acc.debugTickStarted = true;
  }
  if (acc.checkInProgress || !liveWebContents(acc)) {
    const reason = acc.checkInProgress ? 'already-running' : 'no-live-webcontents';
    if (acc.debugTickBlock !== reason) refreshDebug(acc, 'monitorTick blocked', { reason });
    acc.debugTickBlock = reason;
    return;
  }
  const checkMonitor = acc.monitor;
  if (!checkMonitor || !acc.reader) {
    const reason = !checkMonitor ? 'no-monitor' : 'no-reader';
    if (acc.debugTickBlock !== reason) refreshDebug(acc, 'monitorTick blocked', { reason });
    acc.debugTickBlock = reason;
    return;
  }
  if (acc.debugTickBlock) refreshDebug(acc, 'monitorTick resumed', { previousReason: acc.debugTickBlock });
  acc.debugTickBlock = null;
  acc.checkInProgress = true;
  const currentGeneration = acc.generation;
  try {
    // Every ~1.5 s make sure the fast watcher is still installed.
    if (acc.tickCount++ % 10 === 0) {
      acc.watcherAlive = await fastWatcherAlive(acc);
      if (!acc.watcherAlive) await installFastWatcher(acc);
    }

    let readings;
    const refreshing = acc.autoReloadAt > 0 && Date.now() - acc.autoReloadAt < RESTORE_WINDOW_MS;
    try {
      readings = await acc.win.webContents.executeJavaScript(acc.reader, true);
      acc.fails = 0;
    } catch (e) {
      acc.fails++;
      if (acc.debugReaderState !== 'failed' || acc.fails === MONITOR_MAX_FAILS) {
        refreshDebug(acc, 'reader failure', { consecutiveFailures: acc.fails });
      }
      acc.debugReaderState = 'failed';
      acc.debugMaybeRefreshReached = false;
      acc.debugLastRefreshSkip = null;
      // Page reloading / navigating / network blip. Never give up on our own:
      // a slow reload must not silently end monitoring. Keep retrying and say so.
      // (Our own auto-refresh is expected: only warn if it takes too long.)
      if (acc.fails >= MONITOR_MAX_FAILS && !refreshing && !acc.downWarned) {
        acc.downWarned = true;
        monitorStatus(acc, 'warn', 'Portal reloading - waiting');
      }
      if (!acc.refreshMs) {
        send('monitor-state', { accountId: acc.id, state: checkMonitor.getState(), found: 0, total: acc.codes.length, ts: Date.now(), reloading: !refreshing, refreshing });
      }
      return;
    }
    if (acc.downWarned) { acc.downWarned = false; monitorStatus(acc, 'info', 'Portal back'); }
    if (acc.monitor !== checkMonitor || acc.generation !== currentGeneration) return;

    const alerts = checkMonitor.update(readings);
    const found = (readings || []).filter(r => r && r.found).length;
    if (acc.debugReaderState !== 'ok' || acc.debugReaderFound !== found) {
      refreshDebug(acc, 'reader success', { found, total: acc.codes.length });
    }
    acc.debugReaderState = 'ok';
    acc.debugReaderFound = found;

    // After an auto-refresh, re-open the sections that were open before.
    // Once courses are back on the page, give missing sections 3 s more at most.
    if (acc.restore) {
      if (found && !acc.restore.seenAt) acc.restore.seenAt = Date.now();
      if (Date.now() > acc.restore.until || (acc.restore.seenAt && Date.now() - acc.restore.seenAt > 3000)) acc.restore = null;
      else {
        let left = 1;
        try { left = await acc.win.webContents.executeJavaScript(restoreViewScript(acc.restore.labels, acc.restore.y), true); } catch (_) {}
        if (left === 0) acc.restore = null;
      }
    }
    if (!acc.refreshMs) {
      send('monitor-state', { accountId: acc.id, state: checkMonitor.getState(), found, total: acc.codes.length, ts: Date.now(), refreshing: refreshing && found === 0 });
    }
    for (const a of alerts) monitorStatus(acc, 'info', `${a.code}: ${a.seats} seat open`);

    // Readings come in priority order (the order of the course list).
    warnHigherPriorityOpen(acc, readings || []);
    const slotTaken = new Set(); // one course per slot: highest priority first
    for (const reading of (readings || [])) {
      if (acc.generation !== currentGeneration) break;
      if (!reading || reading.found === false) continue;
      const rSlot = String(reading.slot || '').toUpperCase();
      if (classify(reading) === 'available' && rSlot) {
        if (slotTaken.has(rSlot)) continue; // a higher-priority course has this slot
        slotTaken.add(rSlot);
      }
      if (classify(reading) !== 'available') {
        // Clicked, but a few seconds later the row is neither added nor in
        // flight: the portal refused it. Say what the row and page show.
        const click = acc.clickedCodes.get(reading.code);
        const waited = click ? Date.now() - click.at : 0;
        if (click && !click.background && !click.reported && !reading.added && (reading.pending ? waited > 15000 : waited > NOT_ADDED_AFTER_MS)) {
          click.reported = true;
          let msg = '';
          try { msg = await acc.win.webContents.executeJavaScript(PAGE_MESSAGES_SCRIPT, true); } catch (_) {}
          monitorStatus(acc, 'warn', `${reading.code}: NOT added (${reading.button || '?'})` + (msg ? ` - ${msg}` : ''));
        }
        if (reading.added) acc.backgroundClickAt.delete(reading.code);
        if (reading.added) acc.backgroundRegisteredAt.set(reading.code, Date.now());
        if (reading.added && acc.clickedCodes.delete(reading.code)) monitorStatus(acc, 'good', `${reading.code}: ADDED ✓`);
        if (reading.added || reading.full) acc.addAttempts.delete(reading.code); // opening over
        if (reading.full || reading.added) checkMonitor.resetCode(reading.code);
        continue;
      }
      // The watcher already clicks within ~1 ms of the button appearing; the
      // poll only clicks when the watcher is missing (page mid-reload).
      if (acc.watcherAlive) continue;
      if (backgroundClickActive(acc, reading.code)) continue;
      if (backgroundRegistrationHeld(acc, reading.code)) continue;
      const configured = configuredFor(acc, reading.code);
      if (!configured) continue;
      const readSlot = String(reading.slot || '').trim().toUpperCase();
      if (configured.slot && readSlot && configured.slot !== readSlot) continue;
      if (!liveWebContents(acc)) break;
      try {
        await attemptAdd(acc, configured.code, configured.slot);
      } catch (e) {
        monitorStatus(acc, 'warn', `${reading.code}: add error: ${e && e.message}`);
      }
    }
    if (acc.generation === currentGeneration) await maybeRefresh(acc, readings || [], found);
  } finally {
    acc.checkInProgress = false;
  }
}

// The visible portal stays static during checks; the hidden page refreshes it
// only after confirming a registration.
async function maybeRefresh(acc, readings, found) {
  if (!acc.debugMaybeRefreshReached) {
    refreshDebug(acc, 'maybeRefresh reached', { found, total: acc.codes.length, refreshMs: BACKGROUND_REFRESH_MS });
    acc.debugMaybeRefreshReached = true;
  }
  const reason = 'visible-page-kept-static-until-registration-confirmed';
  if (acc.debugLastRefreshSkip !== reason) {
    refreshDebug(acc, 'refresh skipped', { reason });
    acc.debugLastRefreshSkip = reason;
  }
}

// A higher-priority course has seats, but you hold a lower-priority course
// from your list in the same slot, so the portal greys its Register out.
// Switching needs a Drop, which the app never does: tell the user once per opening.
function warnHigherPriorityOpen(acc, readings) {
  const blocked = blockedByLowerPriority(readings);
  for (const code of [...acc.switchWarned]) if (!blocked.some(b => b.code === code)) acc.switchWarned.delete(code);
  for (const b of blocked) {
    if (acc.switchWarned.has(b.code)) continue;
    acc.switchWarned.add(b.code);
    monitorStatus(acc, 'warn', `${b.code} open (${b.seats}) - you hold ${b.held} in ${b.slot}. Drop it yourself to switch`);
  }
}

ipcMain.handle('start-monitor', async (event, data) => {
  const id = Number(data && data.accountId) || 1;
  if (!accounts.has(id) && accounts.size >= MAX_ACCOUNTS) {
    return { success: false, error: `At most ${MAX_ACCOUNTS} logins at once.` };
  }
  const acc = getAccount(id);
  const label = String((data && data.label) || '').trim().slice(0, 40);
  if (label) acc.label = label;

  const entries = ((data && data.entries) || []).map(e => ({
    code: String((e && e.code) || '').trim().toUpperCase(),
    slot: String((e && e.slot) || '').trim().toUpperCase(),
  })).filter((e, index, all) => e.code && all.findIndex(x => x.code === e.code) === index);
  const codes = entries.map(e => e.code);
  if (codes.length === 0) return { success: false, error: 'Add at least one course code to monitor.' };
  if (acc.timer) return { success: false, error: 'This login is already being monitored.' };

  acc.monitor = createMonitor(codes);
  acc.sessionId = ++nextSessionId;
  acc.generation++;
  acc.entries = entries;
  acc.codes = codes;
  acc.reader = buildReaderScript(codes);
  acc.fails = 0;
  acc.checkInProgress = false;
  acc.addAttempts = new Map();
  acc.clickedCodes = new Map();
  acc.lastClickLog = new Map();
  acc.watcherAlive = false;
  acc.tickCount = 0;
  acc.debugTickStarted = false;
  acc.debugTickBlock = null;
  acc.debugReaderState = 'unknown';
  acc.debugReaderFound = null;
  acc.debugMaybeRefreshReached = false;
  acc.debugLastRefreshSkip = null;
  acc.refreshMs = BACKGROUND_REFRESH_MS;
  acc.lastReloadAt = Date.now();
  acc.autoReloadAt = 0;
  acc.restore = null;
  acc.downWarned = false;
  acc.backgroundLastFound = null;
  acc.backgroundReaderFailed = false;
  acc.backgroundReloadLogged = false;
  acc.backgroundClickAt = new Map();
  acc.backgroundRegisteredAt = new Map();
  acc.backgroundRegisteredCodes = new Set();

  // Open a real browser window and let the USER log in and pass any security
  // check themselves.
  if (!liveWebContents(acc)) {
    createMonitorWindow(acc);
  } else {
    acc.win.setTitle(portalTitle(acc));
    acc.win.show();
    acc.win.focus();
    installFastWatcher(acc);
  }

  acc.timer = setInterval(() => monitorTick(acc), MONITOR_INTERVAL_MS);
  if (acc.refreshMs) createBackgroundMonitorWindow(acc);
  monitorStatus(acc, 'info', `Watching ${codes.join(', ')} - live background check every ${BACKGROUND_REFRESH_MS / 1000} s`);
  // Two logins on the same course race each other for the same seat.
  for (const other of accounts.values()) {
    if (other === acc || !other.timer) continue;
    const shared = codes.filter(c => other.codes.includes(c));
    if (shared.length) monitorStatus(acc, 'warn', `${shared.join(', ')} also in ${other.label}`);
  }
  return { success: true };
});

ipcMain.handle('stop-monitor', async (event, accountId) => {
  const acc = accounts.get(Number(accountId) || 1);
  if (!acc) return { success: true };
  stopMonitor(acc);
  monitorStatus(acc, 'info', 'Stopped');
  return { success: true };
});

// Removing a login from the app: stop it and close its portal window.
// Its saved cookies stay, so adding it back later keeps the login.
ipcMain.handle('remove-account', async (event, accountId) => {
  const acc = accounts.get(Number(accountId));
  if (!acc) return { success: true };
  if (acc.timer) stopMonitor(acc);
  if (acc.win && !acc.win.isDestroyed()) acc.win.destroy();
  accounts.delete(acc.id);
  return { success: true };
});
