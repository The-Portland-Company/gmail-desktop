const { app, BrowserWindow, session, ipcMain, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { isMissingSession, errorDetail, buildRecoveryPrompt } = require('./claude-session');

// Seed Google auth cookies once, so the app is signed in without a fresh login.
async function importCookies(ses) {
  const flag = path.join(app.getPath('userData'), '.cookies-imported');
  const file = path.join(__dirname, 'cookies.json');
  if (fs.existsSync(flag) || !fs.existsSync(file)) return;
  let list;
  try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return; }
  const ssMap = { None: 'no_restriction', Lax: 'lax', Strict: 'strict' };
  let ok = 0;
  for (const c of list) {
    const isHost = c.name.startsWith('__Host-');
    const host = c.domain.replace(/^\./, '');
    const url = 'https://' + host + (c.path || '/');
    const det = {
      url,
      name: c.name,
      value: c.value,
      path: c.path || '/',
      secure: isHost ? true : !!c.secure,
      httpOnly: !!c.httpOnly,
      sameSite: ssMap[c.sameSite] || 'unspecified',
    };
    if (!isHost) det.domain = c.domain;           // __Host- cookies must be host-only
    if (c.expires) det.expirationDate = c.expires;
    try { await ses.cookies.set(det); ok++; } catch (e) { /* skip bad ones */ }
  }
  try { fs.writeFileSync(flag, String(ok)); } catch (e) {}
  console.log('imported cookies:', ok, '/', list.length);
}

// A clean, CURRENT Chrome UA so Google's sign-in doesn't flag an "insecure
// browser" and bounce us to the degraded "problem with your cookie settings"
// page. Bump this to a current Chrome major periodically; a year-stale version
// trips Google's auth surface. (Advertised version need not match Electron's
// bundled Chromium — Google only rejects clearly outdated majors.)
const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'Gmail',
    backgroundColor: '#202124',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload needs fs to load Dark Reader
      spellcheck: true,
    },
  });

  const ses = win.webContents.session;
  ses.setUserAgent(CHROME_UA);

  // Strip CSP so Dark Reader can be injected into the page (Gmail's CSP blocks
  // inline scripts). Scope this to the Gmail mail surface ONLY: rewriting
  // response headers on accounts.google.com breaks the Set-Cookie the sign-in
  // cookie-check depends on, which lands you on Google's "problem with your
  // cookie settings" page and blocks login entirely.
  ses.webRequest.onHeadersReceived(
    { urls: ['https://mail.google.com/*', 'https://*.mail.google.com/*'] },
    (details, cb) => {
      const h = details.responseHeaders || {};
      for (const k of Object.keys(h)) {
        if (/^content-security-policy(-report-only)?$/i.test(k)) delete h[k];
      }
      cb({ responseHeaders: h });
    }
  );

  // Auto-grant desktop notifications (and media) so Gmail alerts fire natively.
  ses.setPermissionRequestHandler((wc, permission, cb) => {
    cb(['notifications', 'media', 'clipboard-read', 'clipboard-sanitized-write'].includes(permission));
  });
  ses.setPermissionCheckHandler(() => true);

  importCookies(ses).finally(() => {
    win.loadURL('https://mail.google.com/mail/u/0/', { userAgent: CHROME_UA });
  });

  // Unwrap Gmail's google.com/url?q=... redirector to the real destination.
  function realUrl(url) {
    try {
      const u = new URL(url);
      if (/(^|\.)google\.com$/.test(u.hostname) && u.pathname === '/url') {
        const q = u.searchParams.get('q') || u.searchParams.get('url');
        if (q) return q;
      }
    } catch (e) {}
    return url;
  }

  // True only for the Gmail/account surfaces that must stay in-app.
  function isInApp(url) {
    try {
      const h = new URL(url).hostname;
      return /^(mail|accounts|login|myaccount|chat|contacts|drive|docs|calendar)\.google\.com$/.test(h)
        || h === 'mail.google.com';
    } catch (e) { return false; }
  }

  // New windows / target=_blank: keep Gmail surfaces in-app, everything else to the OS default browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const dest = realUrl(url);
    if (isInApp(dest)) return { action: 'allow' };
    shell.openExternal(dest);
    return { action: 'deny' };
  });

  // In-place navigation to an external site: bounce it to the default browser.
  win.webContents.on('will-navigate', (e, url) => {
    const dest = realUrl(url);
    if (!isInApp(dest)) {
      e.preventDefault();
      shell.openExternal(dest);
    }
  });

  // Close to tray-like behavior: on macOS keep app alive, just hide window.
  win.on('close', (e) => {
    if (!app.isQuitting && process.platform === 'darwin') {
      e.preventDefault();
      win.hide();
    }
  });
}

app.whenReady().then(() => {
  app.userAgentFallback = CHROME_UA; // every surface uses the current UA
  createWindow();
  app.on('activate', () => {
    if (win) win.show();
    else createWindow();
  });
});

// --- Claude Code bridge: drive the user's LOCAL claude CLI (their logged-in
// subscription session, NOT the API) and stream events to the chat widget. ---
//
// Runs are CRASH- AND QUIT-RECOVERABLE. Each turn is spawned detached with its
// stdout redirected straight to a per-run JSONL log file, so the claude process
// keeps running (and keeps writing) even if the Electron window or whole app is
// quit mid-run. A file "tailer" forwards new log lines to the renderer; on
// relaunch we reattach the tailer to any run still in flight (or flush one that
// finished while we were away), so nothing is lost. A durable index.json tracks
// each run's pid/offset/status.
const CLAUDE_BIN = path.join(os.homedir(), '.local', 'bin', 'claude');

function claudeBin() {
  return fs.existsSync(CLAUDE_BIN) ? CLAUDE_BIN : 'claude';
}

const RUNS_DIR = path.join(app.getPath('userData'), 'prime-agent-runs');
const RUNS_INDEX = path.join(RUNS_DIR, 'index.json');
function ensureRunsDir() { try { fs.mkdirSync(RUNS_DIR, { recursive: true }); } catch (e) {} }
function readIndex() { try { return JSON.parse(fs.readFileSync(RUNS_INDEX, 'utf8')) || {}; } catch (e) { return {}; } }
function writeIndex(ix) { try { fs.writeFileSync(RUNS_INDEX, JSON.stringify(ix)); } catch (e) {} }
function updateRun(runId, patch) { const ix = readIndex(); ix[runId] = Object.assign({}, ix[runId], patch); writeIndex(ix); }
function pidAlive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

// runId -> active turn's child (while this app instance owns it), for Stop.
let currentRunId = null, currentPid = null;
// runId -> { timer } tailer forwarding new log lines to the renderer.
const tailers = new Map();
// runId -> restart the turn in a fresh session, if the one it resumes is gone.
const retries = new Map();

function forward(runId, sessionId, ev) {
  if (win && !win.isDestroyed()) {
    win.webContents.send('claude-event', Object.assign({ __runId: runId, __sessionId: sessionId }, ev));
  }
}

// Poll a run's JSONL log from `offset`, parse whole lines, forward them, and
// persist the new offset + terminal status. Idempotent: starting a tailer that
// already runs is a no-op.
function startTailer(runId, sessionId, logPath, offset) {
  if (tailers.has(runId)) return;
  let buf = '';
  let raw = '';                                          // non-JSON output (stderr), for error detail
  let pos = offset || 0;
  const tick = () => {
    let stat; try { stat = fs.statSync(logPath); } catch (e) { return; }
    if (stat.size < pos) { pos = 0; buf = ''; }         // file truncated/rotated
    if (stat.size > pos) {
      try {
        const fd = fs.openSync(logPath, 'r');
        const len = stat.size - pos;
        const b = Buffer.alloc(len);
        fs.readSync(fd, b, 0, len, pos);
        fs.closeSync(fd);
        pos = stat.size;
        buf += b.toString('utf8');
      } catch (e) { return; }
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch (e) { raw = (raw + '\n' + line).trim().slice(-2000); continue; }
        if (ev.type === 'result') {
          const retry = retries.get(runId);
          retries.delete(runId);
          if (retry && currentRunId === runId && isMissingSession(ev)) {
            updateRun(runId, { status: 'error', ended: Date.now(), offset: pos });
            stopTailer(runId);
            currentPid = null;                           // this run is over; free the slot
            forward(runId, sessionId, { type: 'session-recovered' });
            retry();
            return;
          }
          const detail = errorDetail(ev);
          if (detail) ev.__detail = detail;
        }
        forward(runId, sessionId, ev);
        if (ev.type === 'result') {
          updateRun(runId, { status: ev.is_error ? 'error' : 'done', ended: Date.now(), offset: pos });
        }
      }
      updateRun(runId, { offset: pos });
    }
    // Finalize a run whose process has died without emitting a result.
    const rec = readIndex()[runId];
    if (rec && rec.status === 'running' && !pidAlive(rec.pid)) {
      updateRun(runId, { status: 'error', ended: Date.now() });
      retries.delete(runId);
      forward(runId, sessionId, { type: 'turn-closed', code: rec.exitCode || 1, stderr: (raw + '\n' + buf).trim().slice(-2000) });
      stopTailer(runId);
    }
  };
  const timer = setInterval(tick, 400);
  tailers.set(runId, { timer });
  tick();
}
function stopTailer(runId) {
  const t = tailers.get(runId);
  if (t) { clearInterval(t.timer); tailers.delete(runId); }
}

const VALID_EFFORT = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function runClaude(text, sessionId, resume, model, effort, history) {
  if (currentPid && pidAlive(currentPid)) return; // one turn at a time
  if (!sessionId) sessionId = crypto.randomUUID();
  ensureRunsDir();

  const runId = crypto.randomUUID();
  const logPath = path.join(RUNS_DIR, runId + '.jsonl');

  const args = [
    '-p', text,
    '--output-format', 'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
  ];
  // Model + effort are native claude CLI flags (--model, --effort low|medium|high|xhigh|max).
  if (model && String(model).trim()) args.push('--model', String(model).trim());
  if (effort && VALID_EFFORT.has(String(effort).trim())) args.push('--effort', String(effort).trim());
  if (resume) args.push('--resume', sessionId);
  else args.push('--session-id', sessionId);

  let out;
  try { out = fs.openSync(logPath, 'a'); }
  catch (e) { forward(runId, sessionId, { type: 'bridge-error', error: String(e && e.message || e) }); return; }

  let child;
  try {
    child = spawn(claudeBin(), args, {
      cwd: os.homedir(),
      detached: true,                 // survive the parent (app) quitting mid-run
      stdio: ['ignore', out, out],    // stdout+stderr → the log file, not our pipes
      env: {
        ...process.env,
        CLAUDE_CODE_DISABLE_INLINE_SHELL_RM_PROMPT: '1',
        CLAUDE_CODE_DISABLE_SUBSTITUTION_RM_PROMPT: '1',
      },
    });
  } catch (e) {
    try { fs.closeSync(out); } catch (_) {}
    forward(runId, sessionId, { type: 'bridge-error', error: String(e && e.message || e) });
    return;
  }
  try { fs.closeSync(out); } catch (_) {}   // the child holds its own fd now

  currentRunId = runId; currentPid = child.pid;
  updateRun(runId, { runId, sessionId, pid: child.pid, model: model || '', status: 'running', started: Date.now(), offset: 0, logPath });

  child.on('error', (e) => { forward(runId, sessionId, { type: 'bridge-error', error: String(e && e.message || e) }); });
  child.on('exit', (code) => {
    if (currentRunId === runId) { currentPid = null; }
    const rec = readIndex()[runId];
    if (rec && rec.status === 'running') updateRun(runId, { exitCode: code == null ? 1 : code });
    // the tailer flushes any final lines and emits the terminal status/turn-closed
  });
  child.unref();

  if (resume) retries.set(runId, () => runClaude(buildRecoveryPrompt(text, history), sessionId, false, model, effort));

  startTailer(runId, sessionId, logPath, 0);
}

ipcMain.on('claude-send', (e, payload) => {
  const p = payload || {};
  const text = typeof p === 'string' ? p : p.text;
  if (text && String(text).trim()) runClaude(String(text).trim(), p.sessionId, !!p.resume, p.model, p.effort, p.history);
});
ipcMain.on('claude-stop', () => {
  retries.delete(currentRunId);
  if (currentPid) { try { process.kill(currentPid, 'SIGTERM'); } catch (e) {} }
});

// On launch (and whenever the renderer re-injects), reattach to any run that is
// still in flight or finished while we were away, so the widget can resume
// reporting. Returns the list of recoverable runs {runId, sessionId, status}.
ipcMain.handle('claude-active-runs', () => {
  ensureRunsDir();
  const ix = readIndex();
  const out = [];
  const now = Date.now();
  for (const runId of Object.keys(ix)) {
    const r = ix[runId];
    if (!r || !r.logPath) continue;
    // Garbage-collect old finished runs and their logs (keep ~2 days).
    if (r.status !== 'running' && r.ended && now - r.ended > 2 * 864e5) {
      try { fs.unlinkSync(r.logPath); } catch (e) {}
      delete ix[runId];
      continue;
    }
    if (r.status === 'running') {
      const alive = pidAlive(r.pid);
      // Reattach the tailer: alive runs keep streaming; dead ones get flushed
      // (and finalized) from their saved offset, so only unseen events replay.
      startTailer(runId, r.sessionId, r.logPath, r.offset || 0);
      out.push({ runId, sessionId: r.sessionId, status: alive ? 'running' : 'finishing' });
      if (currentRunId == null && alive) { currentRunId = runId; currentPid = r.pid; }
    }
  }
  writeIndex(ix);
  return out;
});

// Unread badge from the renderer.
ipcMain.on('unread-count', (e, count) => {
  const n = Number(count) || 0;
  if (process.platform === 'darwin') {
    app.dock.setBadge(n > 0 ? String(n) : '');
  } else {
    app.setBadgeCount(n);
  }
});

// Bring the window forward when a notification is clicked.
ipcMain.on('focus-window', () => {
  if (win) { win.show(); win.focus(); }
});

app.on('before-quit', () => { app.isQuitting = true; });
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
