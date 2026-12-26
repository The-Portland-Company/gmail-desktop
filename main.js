const { app, BrowserWindow, session, ipcMain, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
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
// The index is kept in memory, so a failed save can't lose track of a live run,
// and is replaced atomically on disk, so a crash mid-write can't corrupt it.
let index = null;
function readIndex() {
  if (!index) { try { index = JSON.parse(fs.readFileSync(RUNS_INDEX, 'utf8')) || {}; } catch (e) { index = {}; } }
  return index;
}
function writeIndex(ix) {                                // throws if it can't be saved
  index = ix;
  fs.writeFileSync(RUNS_INDEX + '.tmp', JSON.stringify(ix));
  fs.renameSync(RUNS_INDEX + '.tmp', RUNS_INDEX);
}
function saveIndex(ix) { try { writeIndex(ix); } catch (e) { console.error('run index not saved', e); } }
function patched(runId, patch) { const ix = readIndex(); return { ...ix, [runId]: { ...ix[runId], ...patch } }; }
function updateRun(runId, patch) { saveIndex(patched(runId, patch)); }

// runId -> child process, for runs this app instance launched.
const children = new Map();

// When process `pid` started (ms), or null if there is no such process.
function processStart(pid) {
  if (!pid) return null;
  try {
    const out = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, env: { LC_ALL: 'C', TZ: 'UTC' } });
    return Date.parse(out.trim() + ' UTC') || null;
  } catch (e) { return null; }
}
// Is this run's own process still going? A pid from the index may since have been
// reused, so a reattached run also has to match the time we launched it
// (ps reports whole seconds).
function runAlive(runId, rec) {
  const child = children.get(runId);
  if (child) return child.exitCode === null && child.signalCode === null;
  const start = processStart(rec.pid);
  return start !== null && rec.started - start > -1000 && rec.started - start < 5000;
}
function killRun(runId, rec) {
  if (!runAlive(runId, rec)) return;
  const child = children.get(runId);
  try { if (child) child.kill('SIGTERM'); else process.kill(rec.pid, 'SIGTERM'); } catch (e) {}
}
// The run currently holding the single slot: [runId, record], or undefined. It
// keeps the slot until its tailer has closed it, so its restart can't be blocked.
function activeRun() {
  return Object.entries(readIndex()).find(([id, r]) => r && r.status === 'running' && (tailers.has(id) || runAlive(id, r)));
}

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
// persist the offset after each one, so a restart never replays or splits a line.
// A run ends when its process exits, not at its first result: background work can
// make the CLI write further results. The end is announced once, as `turn-closed`.
// Idempotent: starting a tailer that already runs is a no-op.
function startTailer(runId, sessionId, logPath, offset) {
  if (tailers.has(runId)) return;
  let buf = Buffer.alloc(0);                             // bytes after the last complete line
  let raw = '';                                          // non-JSON output (stderr), for error detail
  let done = offset || 0;                                // end of the last complete line
  const readNew = () => {
    const size = fs.statSync(logPath).size;
    if (size < done + buf.length) { done = 0; buf = Buffer.alloc(0); }   // file truncated/rotated
    const pos = done + buf.length;
    if (size === pos) return;
    const fd = fs.openSync(logPath, 'r');
    try {
      const b = Buffer.alloc(size - pos);
      buf = Buffer.concat([buf, b.subarray(0, fs.readSync(fd, b, 0, b.length, pos))]);
    } finally { fs.closeSync(fd); }
  };
  const tick = () => {
    const rec = readIndex()[runId];
    if (!rec || rec.status !== 'running') { stopTailer(runId); return; }
    const alive = runAlive(runId, rec);                  // checked before reading, so last words aren't missed
    try { readNew(); } catch (e) {}
    let nl;
    while ((nl = buf.indexOf(10)) >= 0) {
      const line = buf.toString('utf8', 0, nl).trim();
      buf = buf.subarray(nl + 1);
      done += nl + 1;
      let ev = null;
      if (line) { try { ev = JSON.parse(line); } catch (e) { raw = (raw + '\n' + line).trim().slice(-2000); } }
      const patch = { offset: done };
      if (ev && ev.type === 'result') {
        const retry = retries.get(runId);
        retries.delete(runId);
        if (retry && isMissingSession(ev)) {
          endRun(runId, { status: 'error', offset: done });
          forward(runId, sessionId, { type: 'session-recovered' });
          retry();
          return;
        }
        const detail = errorDetail(ev);
        if (detail) ev.__detail = detail;
        if (readIndex()[runId].stopped) ev.__stopped = true;
        patch.result = detail ? 'error' : 'done';
      }
      if (ev) forward(runId, sessionId, ev);
      updateRun(runId, patch);
    }
    if (alive) return;
    const last = readIndex()[runId];
    const status = last.result || 'error';
    endRun(runId, { status });
    forward(runId, sessionId, {
      type: 'turn-closed', status, stopped: !!last.stopped, hadResult: !!last.result,
      code: last.result ? 0 : last.exitCode || 1, stderr: (raw + '\n' + buf.toString('utf8')).trim().slice(-2000),
    });
  };
  const timer = setInterval(tick, 400);
  tailers.set(runId, { timer });
  tick();
}
function stopTailer(runId) {
  const t = tailers.get(runId);
  if (t) { clearInterval(t.timer); tailers.delete(runId); }
}
function endRun(runId, patch) {
  updateRun(runId, Object.assign({ ended: Date.now() }, patch));
  retries.delete(runId);
  children.delete(runId);
  stopTailer(runId);
}

const VALID_EFFORT = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

// Start a turn. Returns { ok: true }, or { ok: false, busy: <sessionId> } when
// another turn holds the slot, so the widget can hand the message back.
function runClaude(text, sessionId, resume, model, effort, history) {
  const busy = activeRun();
  if (busy) return { ok: false, busy: busy[1].sessionId };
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

  // The message counts as accepted from here on; a failed start is reported as an event.
  const failed = (e) => {
    endRun(runId, { status: 'error' });
    forward(runId, sessionId, { type: 'bridge-error', error: 'Could not start Claude: ' + String(e && e.message || e) });
    return { ok: true };
  };
  // Recorded before launch: a run that isn't in the index couldn't be recovered or stopped.
  let out, child;
  try {
    writeIndex(patched(runId, { runId, sessionId, model: model || '', status: 'running', started: Date.now(), offset: 0, logPath }));
    out = fs.openSync(logPath, 'a');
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
    return failed(e);
  } finally {
    if (out !== undefined) { try { fs.closeSync(out); } catch (_) {} }   // the child holds its own fd now
  }

  children.set(runId, child);
  child.on('error', failed);
  try { writeIndex(patched(runId, { pid: child.pid, started: Date.now() })); }
  catch (e) { child.kill('SIGTERM'); return failed(e); }

  child.on('exit', (code) => {
    const rec = readIndex()[runId];
    if (rec && rec.status === 'running') updateRun(runId, { exitCode: code == null ? 1 : code });
    // the tailer flushes any final lines and emits the terminal status/turn-closed
  });
  child.unref();

  if (resume) retries.set(runId, () => runClaude(buildRecoveryPrompt(text, history), sessionId, false, model, effort));

  startTailer(runId, sessionId, logPath, 0);
  return { ok: true };
}

ipcMain.handle('claude-send', (e, payload) => {
  const p = payload || {};
  const text = typeof p === 'string' ? p : p.text;
  if (!text || !String(text).trim()) return { ok: true };
  return runClaude(String(text).trim(), p.sessionId, !!p.resume, p.model, p.effort, p.history);
});
// Stop the given chat's own run, never another chat's.
ipcMain.on('claude-stop', (e, sessionId) => {
  for (const [runId, r] of Object.entries(readIndex())) {
    if (!r || r.status !== 'running' || !sessionId || r.sessionId !== sessionId) continue;
    retries.delete(runId);
    updateRun(runId, { stopped: true });
    killRun(runId, r);
  }
});

// On launch (and whenever the renderer re-injects), reattach to any run that is
// still in flight or finished while we were away, so the widget can resume
// reporting. Returns the runs still in flight: [{ runId, sessionId, status }].
ipcMain.handle('claude-active-runs', () => {
  ensureRunsDir();
  const ix = { ...readIndex() };
  const now = Date.now();
  // Garbage-collect old finished runs and their logs (keep ~2 days). Saved before
  // any tailer starts: tailers update the index themselves.
  for (const [runId, r] of Object.entries(ix)) {
    if (r && r.logPath && r.status !== 'running' && r.ended && now - r.ended > 2 * 864e5) {
      try { fs.unlinkSync(r.logPath); } catch (e) {}
      delete ix[runId];
    }
  }
  saveIndex(ix);
  // Reattach: alive runs keep streaming; dead ones are flushed from their saved
  // offset and closed right here, so only unseen events replay.
  for (const [runId, r] of Object.entries(ix)) {
    if (r && r.logPath && r.status === 'running') startTailer(runId, r.sessionId, r.logPath, r.offset);
  }
  return Object.entries(readIndex())
    .filter(([, r]) => r && r.logPath && r.status === 'running')
    .map(([runId, r]) => ({ runId, sessionId: r.sessionId, status: r.status }));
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
