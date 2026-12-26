// Runs the real main.js with a stubbed electron and a fake `claude`, in a child
// process with a temporary HOME so nothing real is touched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// Fake CLI. The prompt's first word picks the behaviour.
const FAKE_CLAUDE = (home) => `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2), sid = args[args.length - 1];
fs.appendFileSync(${JSON.stringify(path.join(home, 'argv'))}, JSON.stringify(args) + '\\n');
const out = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');
const ok = (r) => out({ type: 'result', subtype: 'success', result: r });
const mode = args[1].split(' ')[0];
if (mode === 'crash') { console.error('error: unknown option --nope'); process.exit(2); }
else if (mode === 'missing' && args.includes('--resume')) {
  console.error('No conversation found');
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: ' + sid], startup_failure_reason: 'resume_target_not_found' });
  process.exitCode = 1;
} else if (mode === 'other') { out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['disk full'] }); process.exitCode = 1; }
else if (mode === 'hang') { out({ type: 'system' }); setInterval(() => {}, 1000); }
else if (mode === 'late') { ok('first'); setTimeout(() => ok('second'), 900); }
else ok('OK');
`;

// `script` is an async function run inside the child with:
//   send(text, sid, extra), stop(sid), activeRuns(), events, until(fn), sleep(ms), index(), timers()
// `setup(home, runsDir)` may prepare saved state first. Returns { value, events, launches, index }.
async function bridge(script, { setup, args = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gmail-bridge-'));
  const runs = path.join(home, 'prime-agent-runs');
  try {
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.mkdirSync(runs);
    fs.writeFileSync(path.join(home, '.local', 'bin', 'claude'), FAKE_CLAUDE(home), { mode: 0o755 });
    if (setup) Object.assign(args, setup(home, runs));
    const main = path.join(__dirname, '..', '..', 'main.js');
    const driver = `
      const Module = require('module'), fs = require('fs'), load = Module._load, on = {}, events = [];
      const any = () => new Proxy(function () {}, { get: (t, k) => k === 'then' ? undefined : any(), apply: () => any(), construct: () => any() });
      const reg = (c, f) => { on[c] = f; };
      const electron = {
        app: { getPath: () => ${JSON.stringify(home)}, on() {}, whenReady: () => ({ then() {} }) },
        ipcMain: { on: reg, handle: reg }, BrowserWindow: any(), session: any(), shell: any(), Menu: any(),
      };
      Module._load = function (n) { return n === 'electron' ? electron : load.apply(this, arguments); };
      const file = ${JSON.stringify(main)}, m = new Module(file);
      m.filename = file; m.paths = [];
      m._compile(fs.readFileSync(file, 'utf8') + '\\n;module.exports = { setWin: (w) => { win = w; }, timers: () => tailers.size };', file);
      m.exports.setWin({ isDestroyed: () => false, webContents: { send: (c, ev) => events.push(ev) } });
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const index = () => { try { return JSON.parse(fs.readFileSync(${JSON.stringify(path.join(runs, 'index.json'))}, 'utf8')); } catch (e) { return null; } };
      const api = {
        events, sleep, index, timers: m.exports.timers,
        send: (text, sessionId, extra) => on['claude-send']({}, { text, sessionId, resume: true, ...extra }),
        stop: (sid) => on['claude-stop']({}, sid),
        activeRuns: () => on['claude-active-runs']({}),
        until: async (fn) => { for (let i = 0; i < 400; i++) { if (fn()) return; await sleep(25); } throw new Error('timed out: ' + fn + JSON.stringify(events)); },
        closed: (n = 1) => api.until(() => events.filter((e) => e.type === 'turn-closed').length >= n),
      };
      (${script})(api, ${JSON.stringify(args)}).then((value) => {
        fs.writeSync(1, JSON.stringify({ value, events, index: index() })); process.exit(0);
      }, (e) => { console.error(e); process.exit(1); });
    `;
    const child = spawn(process.execPath, ['-e', driver], { env: { ...process.env, HOME: home } });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const code = await new Promise((r) => child.on('close', r));
    if (code) throw new Error(err);
    const argv = path.join(home, 'argv');
    const launches = fs.existsSync(argv) ? fs.readFileSync(argv, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    return { ...JSON.parse(out), launches };
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

module.exports = { bridge };
