const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { MAX_HISTORY_CHARS, isMissingSession, errorDetail, buildRecoveryPrompt } = require('../claude-session');

const SID = '11111111-1111-4111-8111-111111111111';
const NOT_FOUND = {
  type: 'result', subtype: 'error_during_execution', is_error: true,
  errors: ['No conversation found with session ID: ' + SID], startup_failure_reason: 'resume_target_not_found',
};

test('isMissingSession matches only a missing resume target', () => {
  assert.equal(isMissingSession(NOT_FOUND), true);
  assert.equal(isMissingSession({ ...NOT_FOUND, startup_failure_reason: undefined }), true);
  assert.equal(isMissingSession({ ...NOT_FOUND, startup_failure_reason: 'other' }), false);
  assert.equal(isMissingSession({ ...NOT_FOUND, startup_failure_reason: undefined, errors: ['boom'] }), false);
  assert.equal(isMissingSession({ type: 'result', subtype: 'success', result: 'OK' }), false);
});

test('errorDetail prefers the real message over the subtype', () => {
  assert.equal(errorDetail(NOT_FOUND), NOT_FOUND.errors[0]);
  assert.equal(errorDetail({ subtype: 'success', is_error: true, result: 'API Error: 529' }), 'API Error: 529');
  assert.equal(errorDetail({ subtype: 'error_max_turns', is_error: true }), 'error_max_turns');
  assert.equal(errorDetail({ subtype: 'success', result: 'OK' }), '');
});

test('buildRecoveryPrompt keeps the newest history within the cap and ends with the new message', () => {
  assert.equal(buildRecoveryPrompt('hi', []), 'hi');
  const p = buildRecoveryPrompt('new', [
    { cls: 'user', text: 'OLDEST' + 'x'.repeat(MAX_HISTORY_CHARS) },
    { cls: 'qcard', questions: [{ q: 'UI-ONLY' }] },
    { cls: 'decision', dec: { questions: [{ question: 'Which one?' }] } },
    { cls: 'assistant', text: 'NEWEST' },
  ]);
  assert.ok(p.includes('NEWEST') && p.includes('Which one?') && p.includes('1 older messages omitted'));
  assert.ok(!p.includes('OLDEST') && !p.includes('UI-ONLY'));
  assert.ok(p.endsWith('New message:\nnew'));
});

// Drive the real main.js with a stubbed electron and a fake `claude` in a
// temporary HOME. Returns the events the widget would receive + argv per launch.
function runBridge(mode, { stop = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gmail-bridge-'));
  try {
    const bin = path.join(home, '.local', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
      const fs = require('fs'), args = process.argv.slice(2);
      fs.appendFileSync(${JSON.stringify(path.join(home, 'argv'))}, JSON.stringify(args) + '\\n');
      const mode = ${JSON.stringify(mode)};
      if (mode === 'crash') { console.error('error: unknown option --nope'); process.exit(2); }
      if (mode === 'missing' && args.includes('--resume')) {
        console.error('No conversation found'); console.log(${JSON.stringify(JSON.stringify(NOT_FOUND))}); process.exitCode = 1;
      } else if (mode === 'other') {
        console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['disk full'] })); process.exitCode = 1;
      } else console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'OK' }));
    `, { mode: 0o755 });
    const driver = `
      const Module = require('module'), load = Module._load, on = {}, events = [];
      const { EventEmitter } = require('events');
      const wc = Object.assign(new EventEmitter(), { send: (c, ev) => {
        events.push(ev);
        if (ev.type === 'result' || ev.type === 'turn-closed') setTimeout(() => { console.log(JSON.stringify(events)); process.exit(0); }, 600);
      } });
      const any = () => new Proxy(function () {}, { get: (t, k) => k === 'then' ? undefined : any(), apply: () => any(), construct: () => any() });
      const electron = {
        app: { getPath: () => ${JSON.stringify(home)}, on() {}, setName() {}, requestSingleInstanceLock: () => true, quit() {}, whenReady: () => ({ then() {} }) },
        ipcMain: { on: (c, f) => { on[c] = f; }, handle() {} },
        BrowserWindow: any(), session: any(), shell: any(), Menu: any(),
      };
      Module._load = function (n) { return n === 'electron' ? electron : load.apply(this, arguments); };
      const fs = require('fs'), file = ${JSON.stringify(path.join(__dirname, '..', 'main.js'))};
      const m = new Module(file); m.filename = file; m.paths = Module._nodeModulePaths(require('path').dirname(file));
      m._compile(fs.readFileSync(file, 'utf8') + '\\n;module.exports.setWin = (w) => { win = w; };', file);
      m.exports.setWin({ isDestroyed: () => false, webContents: wc });
      on['claude-send']({}, { text: 'new message', sessionId: ${JSON.stringify(SID)}, resume: true, model: 'm', effort: 'medium',
        history: [{ cls: 'user', text: 'codeword PELICAN' }] });
      if (${stop}) on['claude-stop']();
      setTimeout(() => { console.log(JSON.stringify(events)); process.exit(0); }, 15000);
    `;
    const r = spawnSync(process.execPath, ['-e', driver], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const argvFile = path.join(home, 'argv');
    const launches = fs.existsSync(argvFile) ? fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    return { events: JSON.parse(r.stdout), launches };
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

test('a pruned session is restarted under the same id with the chat history', () => {
  const { events, launches } = runBridge('missing');
  assert.equal(launches.length, 2);
  assert.deepEqual(launches[0].slice(-2), ['--resume', SID]);
  assert.deepEqual(launches[1].slice(-2), ['--session-id', SID]);
  assert.ok(launches[1].includes('m') && launches[1].includes('medium'));
  assert.match(launches[1][1], /codeword PELICAN[\s\S]*New message:\nnew message$/);
  assert.deepEqual(events.map((e) => e.type), ['session-recovered', 'result']);
  assert.equal(events[1].result, 'OK');
});

test('a healthy resume is launched once with the message unchanged', () => {
  const { launches } = runBridge('ok');
  assert.equal(launches.length, 1);
  assert.equal(launches[0][1], 'new message');
});

test('other failures are not retried and carry their detail', () => {
  const { events, launches } = runBridge('other');
  assert.equal(launches.length, 1);
  assert.equal(events.at(-1).__detail, 'disk full');
});

test('a process that dies without a result reports its stderr', () => {
  const { events } = runBridge('crash');
  assert.equal(events.at(-1).type, 'turn-closed');
  assert.match(events.at(-1).stderr, /unknown option --nope/);
});

test('Stop cancels the automatic restart', () => {
  const { launches } = runBridge('missing', { stop: true });
  assert.ok(launches.length <= 1);
});
