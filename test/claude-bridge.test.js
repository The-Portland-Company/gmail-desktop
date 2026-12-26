const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { bridge } = require('./helpers/bridge');

const SID = '11111111-1111-4111-8111-111111111111';
const types = (r) => r.events.map((e) => e.type);
const RESULT = { type: 'result', subtype: 'success', result: 'OK' };

// Saved state of a run that was in flight when the app quit.
function savedRun(lines, rec) {
  return (home, runs) => {
    const logPath = path.join(runs, 'r1.jsonl');
    fs.writeFileSync(logPath, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l) + '\n')).join(''));
    fs.writeFileSync(path.join(runs, 'index.json'), JSON.stringify({
      r1: { runId: 'r1', sessionId: SID, pid: 0, status: 'running', started: Date.now(), offset: 0, logPath, ...rec },
    }));
  };
}
async function withSleeper(fn) {
  const p = spawn('/bin/sleep', ['60']);
  try { return await fn(p); } finally { p.kill('SIGKILL'); }
}

describe('claude bridge', { concurrency: true }, () => {
  test('a pruned session is restarted once under the same id with the chat history', async () => {
    const r = await bridge(async (b) => {
      b.send('missing message', '11111111-1111-4111-8111-111111111111', { model: 'm', effort: 'medium', history: [{ cls: 'user', text: 'codeword PELICAN' }] });
      await b.closed();
    });
    assert.equal(r.launches.length, 2);
    assert.deepEqual(r.launches[0].slice(-2), ['--resume', SID]);
    assert.deepEqual(r.launches[1].slice(-2), ['--session-id', SID]);
    assert.ok(r.launches[1].includes('m') && r.launches[1].includes('medium'));
    assert.match(r.launches[1][1], /codeword PELICAN[\s\S]*New message:\nmissing message$/);
    assert.deepEqual(types(r), ['session-recovered', 'result', 'turn-closed']);
    assert.equal(r.events[1].result, 'OK');
  });

  test('a healthy resume is launched once with the message unchanged', async () => {
    const r = await bridge(async (b) => { b.send('new message', 'a'); await b.closed(); });
    assert.equal(r.launches.length, 1);
    assert.equal(r.launches[0][1], 'new message');
    assert.equal(r.events.at(-1).status, 'done');
  });

  test('other failures are not retried and carry their detail', async () => {
    const r = await bridge(async (b) => { b.send('other', 'a'); await b.closed(); });
    assert.equal(r.launches.length, 1);
    assert.equal(r.events[0].__detail, 'disk full');
    assert.equal(r.events.at(-1).status, 'error');
  });

  test('a process that dies without a result reports its exit code and stderr', async () => {
    const r = await bridge(async (b) => { b.send('crash', 'a'); await b.closed(); });
    const end = r.events.at(-1);
    assert.equal(end.hadResult, false);
    assert.equal(end.code, 2);
    assert.match(end.stderr, /unknown option --nope/);
  });

  test('Stop cancels the automatic restart', async () => {
    const r = await bridge(async (b) => { b.send('missing', 'a'); b.stop('a'); await b.closed(); await b.sleep(600); });
    assert.ok(r.launches.length <= 1);
    assert.equal(r.events.at(-1).stopped, true);
  });

  test('a finished run stops its tailer, but only after late results are delivered', async () => {
    const r = await bridge(async (b) => { b.send('late', 'a'); await b.closed(); return b.timers(); });
    assert.deepEqual(r.events.filter((e) => e.type === 'result').map((e) => e.result), ['first', 'second']);
    assert.equal(r.events.filter((e) => e.type === 'turn-closed').length, 1);
    assert.equal(r.value, 0);
  });

  test('a second chat is refused while a run is active, and its Stop leaves that run alone', async () => {
    const r = await bridge(async (b) => {
      const first = b.send('hang', 'a');
      await b.until(() => b.events.length);
      const second = b.send('hello', 'b');
      b.stop('b'); b.stop(''); await b.sleep(600);
      const still = b.activeRuns();
      b.stop('a'); await b.closed();
      const third = b.send('hello', 'b'); await b.closed(2);
      return { first, second, still, third };
    });
    assert.deepEqual(r.value.first, { ok: true });
    assert.deepEqual(r.value.second, { ok: false, busy: 'a' });
    assert.deepEqual(r.value.still.map((x) => x.sessionId), ['a']);
    assert.deepEqual(r.value.third, { ok: true });
    assert.equal(r.launches.length, 2);
    const end = r.events.find((e) => e.type === 'turn-closed');
    assert.equal(end.stopped, true);
  });

  test('a run that succeeded while the app was closed is replayed once and stays finished', async () => {
    const r = await bridge(async (b) => {
      const live = b.activeRuns(); await b.sleep(900);
      return [live, b.activeRuns(), b.timers()];
    }, { setup: savedRun([{ type: 'system' }, RESULT]) });
    assert.deepEqual(r.value, [[], [], 0]);
    assert.deepEqual(types(r), ['system', 'result', 'turn-closed']);
    assert.equal(r.events.at(-1).status, 'done');
    assert.equal(r.index.r1.status, 'done');
  });

  test('a run that died while the app was closed is closed once, not on every launch', async () => {
    const r = await bridge(async (b) => {
      const live = b.activeRuns(); await b.sleep(900);
      return [live, b.activeRuns()];
    }, { setup: savedRun([{ type: 'system' }]) });
    assert.deepEqual(r.value, [[], []]);
    assert.deepEqual(types(r), ['system', 'turn-closed']);
    assert.equal(r.index.r1.status, 'error');
  });

  test('a result already seen before quitting is not reported as a crash', async () => {
    const r = await bridge(async (b) => { b.activeRuns(); }, { setup: savedRun([], { result: 'done' }) });
    assert.deepEqual(types(r), ['turn-closed']);
    assert.equal(r.events[0].status, 'done');
    assert.equal(r.events[0].hadResult, true);
  });

  test('the saved offset ends at the last complete line, so a split line survives a restart', () => withSleeper(async (p) => {
    const first = JSON.stringify({ type: 'system' }) + '\n';
    const line = JSON.stringify({ type: 'assistant', text: 'héllo' }) + '\n';
    const cut = Buffer.byteLength(line.slice(0, line.indexOf('é'))) + 1;   // inside the two-byte é
    const r = await bridge(async (b, a) => {
      b.activeRuns();
      const saved = b.index().r1.offset;
      require('fs').appendFileSync(b.index().r1.logPath, Buffer.from(a.rest, 'base64'));
      await b.until(() => b.events.length === 2);
      return saved;
    }, {
      setup: (home, runs) => {
        savedRun([first], { pid: p.pid })(home, runs);
        fs.appendFileSync(path.join(runs, 'r1.jsonl'), Buffer.from(line).subarray(0, cut));
        return { rest: Buffer.from(line).subarray(cut).toString('base64') };
      },
    });
    assert.equal(r.value, Buffer.byteLength(first));
    assert.equal(r.events[1].text, 'héllo');
    assert.equal(r.index.r1.offset, Buffer.byteLength(first + line));
  }));

  test('the offset is saved per line, not per batch', async () => {
    const line = JSON.stringify({ type: 'system' }) + '\n';
    const r = await bridge(async (b) => {
      const seen = []; const push = b.events.push.bind(b.events);
      b.events.push = (ev) => { seen.push(b.index().r1.offset); return push(ev); };
      b.activeRuns();
      return seen;
    }, { setup: savedRun([line, line, line]) });
    assert.deepEqual(r.value.slice(0, 3), [0, line.length, 2 * line.length]);
  });

  test('a reused pid is neither trusted nor signalled', () => withSleeper(async (p) => {
    const r = await bridge(async (b) => { b.stop('11111111-1111-4111-8111-111111111111'); return b.activeRuns(); },
      { setup: savedRun([], { pid: p.pid, started: Date.now() - 3600e3 }) });
    await new Promise((res) => setTimeout(res, 100));
    assert.deepEqual(r.value, []);
    assert.equal(p.signalCode, null);
    assert.equal(p.exitCode, null);
  }));

  test('a reattached run is recognised, holds the slot and can be stopped', () => withSleeper(async (p) => {
    const r = await bridge(async (b) => {
      const live = b.activeRuns(), other = b.send('hello', 'b');
      b.stop('11111111-1111-4111-8111-111111111111'); await b.closed();
      return { live, other };
    }, { setup: savedRun([], { pid: p.pid }) });
    assert.equal(r.value.live.length, 1);
    assert.deepEqual(r.value.other, { ok: false, busy: SID });
    assert.equal(p.signalCode, 'SIGTERM');
    assert.equal(r.events.at(-1).stopped, true);
  }));

  test('a run that cannot be recorded is reported and never launched', async () => {
    const r = await bridge(async (b) => { const v = b.send('hello', 'a'); await b.sleep(500); return [v, b.timers()]; },
      { setup: (home, runs) => fs.mkdirSync(path.join(runs, 'index.json', 'x'), { recursive: true }) });
    assert.deepEqual(r.value, [{ ok: true }, 0]);
    assert.deepEqual(types(r), ['bridge-error']);
    assert.match(r.events[0].error, /Could not start Claude/);
    assert.equal(r.launches.length, 0);
  });

  test('a run whose pid cannot be recorded is killed, reported, and frees the slot', async () => {
    const r = await bridge(async (b) => {
      const fs = require('fs'), real = fs.renameSync; let n = 0;
      fs.renameSync = (...a) => { if (++n === 2) throw new Error('disk full'); return real(...a); };
      b.send('hang', 'a');
      const next = b.send('hello', 'b'); await b.closed();
      return next;
    });
    assert.equal(r.events[0].type, 'bridge-error');
    assert.match(r.events[0].error, /disk full/);
    assert.deepEqual(r.value, { ok: true });
  });

  test('a failed save during a run does not lose its outcome, and the index is never written in place', async () => {
    const r = await bridge(async (b) => {
      const fs = require('fs'), real = fs.renameSync, write = fs.writeFileSync, direct = [];
      fs.writeFileSync = (f, ...a) => { if (String(f).endsWith('index.json')) direct.push(f); return write(f, ...a); };
      b.send('hello', 'a');
      fs.renameSync = () => { throw new Error('disk full'); };
      await b.closed();
      fs.renameSync = real;
      return direct;
    });
    assert.equal(r.events.at(-1).status, 'done');
    assert.deepEqual(r.value, []);
  });
});
