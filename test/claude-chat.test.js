const { test } = require('node:test');
const assert = require('node:assert');
const { loadPlugin, Ev } = require('./helpers/mini-dom');

const flush = () => new Promise((r) => setImmediate(r));
const chat = (id, messages = [], extra = {}) => ({ id, title: 'Chat ' + id, started: true, created: 1, updated: 1, messages, todos: [], ...extra });

// Widget with chats A (active) and B. `reply(sid)` is what main answers to a send.
function widget({ sessions = [chat('A'), chat('B')], live = [], reply = () => ({ ok: true }) } = {}) {
  const sent = [], stops = []; let listener;
  const page = loadPlugin('claude-chat.js', 'prime-agent-claude-host', {
    storage: { 'prime-agent.sessions': JSON.stringify(sessions), 'prime-agent.activeSession': 'A' },
    globals: { gmailClaude: {
      send: (text, sid, resume, opts) => { sent.push({ text, sid, resume, opts }); return Promise.resolve(reply(sid)); },
      stop: (sid) => stops.push(sid), onEvent: (f) => { listener = f; }, activeRuns: () => Promise.resolve(live),
    } },
  });
  const $ = (s) => page.root.querySelector(s), $$ = (s) => page.root.querySelectorAll(s);
  return {
    ...page, $, $$, sent, stops,
    ev: (sid, e) => listener({ __sessionId: sid, ...e }),
    type: (t) => { $('.input').value = t; $('.send').click(); },
    saved: (id) => JSON.parse(page.store['prime-agent.sessions']).find((s) => s.id === id),
    working: () => !$('.stop').classList.contains('hidden'),
    switchTo: (id) => { $('.sessions').click(); $$('.sitem').find((x) => x.textContent.includes('Chat ' + id)).querySelector('.st').click(); },
    log: () => $('.log').textContent,
  };
}
const ASK = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', input: { question: 'Which?', options: [{ label: 'Red' }, { label: 'Blue' }] } }] } };
const say = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const DONE = { type: 'turn-closed', status: 'done', hadResult: true, code: 0 };

test('a refused message goes back to the input and is not left in the chat', async () => {
  const w = widget({ reply: () => ({ ok: false, busy: 'B' }) });
  await flush();
  w.type('hello'); await flush();
  assert.equal(w.$('.input').value, 'hello');
  assert.equal(w.saved('A').messages.length, 0);
  assert.match(w.log(), /Not sent: Prime Agent is still working in “Chat B”/);
  assert.equal(w.working(), false);
});

test('a refused question card stays open with its answer', async () => {
  const w = widget({ sessions: [chat('A', [{ cls: 'qcard', answered: false, questions: [{ q: 'Ok?', answer: 'yes' }] }]), chat('B')], reply: () => ({ ok: false, busy: 'B' }) });
  await flush();
  w.$('.fab').click(); w.$('.qsend').click(); await flush();
  assert.equal(w.saved('A').messages.length, 1);
  assert.equal(w.saved('A').messages[0].answered, false);
  assert.equal(w.$('.qcard').classList.contains('answered'), false);
  assert.equal(w.$('.qcard input').value, 'yes');
});

test('a blocker is restored when the agent could not be told', async () => {
  const w = widget({ sessions: [chat('A', [], { blockers: ['Need billing'], blockersDone: [] }), chat('B')], reply: () => ({ ok: false, busy: 'B' }) });
  await flush();
  w.window.__primeAgentResolveBlocker('Need billing', true); await flush();
  assert.deepEqual([...w.window.__primeAgent.active().blockers], ['Need billing']);
  assert.deepEqual(w.saved('A').blockersDone, []);
});

test('Stop and switching chats only ever stop the chat on screen', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.$('.stop').click();
  assert.deepEqual(w.stops, ['A']);
  w.window.__primeAgentCompose('tasks');            // new chat; A keeps running
  assert.equal(w.working(), false);
  w.switchTo('B');
  assert.deepEqual(w.stops, ['A']);
});

test('a decision keeps the run active and its answer is sent when the run ends', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.ev('A', ASK);
  assert.equal(w.working(), true);
  w.$$('.dopt')[1].click(); await flush();
  assert.equal(w.sent.length, 1);
  assert.equal(w.saved('A').messages.at(-1).dec.held, 'Blue');
  w.ev('A', { type: 'result', subtype: 'success' }); await flush();
  assert.equal(w.sent.length, 1);
  w.ev('A', DONE); await flush();
  assert.equal(w.sent.length, 2);
  assert.equal(w.sent[1].text, 'Blue');
  assert.equal(w.saved('A').messages.find((m) => m.dec).dec.answered, true);
});

test('a held answer is not sent after a stop; the card reopens', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.ev('A', ASK); w.$$('.dopt')[0].click();
  w.ev('A', { type: 'turn-closed', stopped: true, status: 'error', hadResult: false, code: 1 }); await flush();
  assert.equal(w.sent.length, 1);
  assert.equal(w.$('.decision').classList.contains('answered'), false);
});

test('an answer held by a run that no longer exists reopens its card at launch', async () => {
  const w = widget({ sessions: [chat('A', [{ cls: 'decision', dec: { questions: [{ question: 'Which?', options: [{ label: 'Red' }] }], answered: false, held: 'Red' } }]), chat('B')] });
  await flush();
  assert.equal(w.sent.length, 0);
  assert.equal(w.saved('A').messages[0].dec.held, undefined);
});

test('a background crash is saved to its own chat only', async () => {
  const w = widget(); await flush();
  w.ev('B', { type: 'system' });
  w.ev('B', { type: 'turn-closed', status: 'error', hadResult: false, code: 2, stderr: 'boom' });
  assert.match(w.saved('B').messages.at(-1).text, /Claude exited \(code 2\): boom/);
  assert.equal(w.saved('A').messages.length, 0);
  assert.equal(w.log(), '');
});

test('reopening the panel keeps a running chat working and still shows its crash', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.$('.min').click(); w.$('.fab').click();
  assert.equal(w.working(), true);
  w.ev('A', { type: 'turn-closed', status: 'error', hadResult: false, code: 2 });
  assert.match(w.log(), /Claude exited \(code 2\)/);
  assert.equal(w.working(), false);
});

test('a user stop is not shown as an error', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.ev('A', { type: 'result', subtype: 'error_during_execution', is_error: true, __stopped: true });
  w.ev('A', { type: 'turn-closed', stopped: true, status: 'error', hadResult: false, code: 1 });
  assert.deepEqual(w.saved('A').messages.map((m) => m.cls), ['user']);
  assert.ok(w.$('.dot').classList.contains('idle'));
});

test('a real failure shows its detail once', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.ev('A', say('API Error: 529'));
  w.ev('A', { type: 'result', subtype: 'success', is_error: true, __detail: 'API Error: 529' });
  w.ev('A', { type: 'turn-closed', status: 'error', hadResult: true, code: 0 });
  assert.deepEqual(w.saved('A').messages.slice(1).map((m) => m.text), ['Stopped: API Error: 529']);
  assert.ok(w.$('.dot').classList.contains('error'));
});

test('each Thinking accordion toggles itself, including after it finished', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.ev('A', say('one')); w.ev('A', { type: 'result', subtype: 'success' });
  w.$$('.think')[0].querySelector('.th').click();
  assert.equal(w.$$('.think')[0].classList.contains('open'), true);
  w.ev('A', say('two'));
  w.$$('.think')[0].querySelector('.th').click();
  assert.deepEqual(w.$$('.think').map((t) => t.classList.contains('open')), [false, false]);
});

test('deleting a running chat stops it and drops its remaining output', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.$('.sessions').click();
  w.$$('.sitem').find((x) => x.textContent.includes('Chat A')).querySelector('.del').click();
  assert.deepEqual(w.stops, ['A']);
  w.ev('A', say('leftover')); w.ev('A', { type: 'result', subtype: 'success' }); w.ev('A', DONE);
  assert.equal(w.saved('B').messages.length, 0);
  assert.equal(w.log(), '');
  assert.equal(w.working(), false);
});

test('only chats with a live run are marked working at launch', async () => {
  const idle = widget(); await flush();
  assert.equal(idle.working(), false);
  const busy = widget({ live: [{ runId: 'r', sessionId: 'A', status: 'running' }] }); await flush();
  assert.equal(busy.working(), true);
});

const texts = (w, id) => w.saved(id).messages.filter((m) => m.cls === 'assistant').map((m) => m.text);
const result = (text) => ({ type: 'result', subtype: 'success', result: text });
// A second widget starting from what the first one had saved.
const relaunch = (w, live) => widget({ sessions: JSON.parse(w.store['prime-agent.sessions']), live });

test('the final reply survives a quit between the last text and the result', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.ev('A', say('Final answer'));
  const again = relaunch(w);
  again.ev('A', result('Final answer')); again.ev('A', DONE); await flush();
  assert.deepEqual(texts(again, 'A'), ['Final answer']);
});

test('the final reply is taken from the result when the saved text is missing or older', async () => {
  for (const _pending of [undefined, 'earlier narration']) {
    const w = widget({ sessions: [chat('A', [{ cls: 'user', text: 'go' }], { _pending }), chat('B')] });
    w.ev('A', result('Final answer')); w.ev('A', DONE); await flush();
    assert.deepEqual(texts(w, 'A'), ['Final answer']);
  }
});

test('the last text survives a quit when the run then ends without a result', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.ev('A', say('Halfway there'));
  const closed = relaunch(w);
  closed.ev('A', { type: 'turn-closed', status: 'error', hadResult: false, code: 1 }); await flush();
  assert.deepEqual(texts(closed, 'A'), ['Halfway there']);
  const gone = relaunch(w); await flush();           // the run was already closed
  assert.deepEqual(texts(gone, 'A'), ['Halfway there']);
});

test('each reply is shown once, with one or several results in a run', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.ev('A', say('first')); w.ev('A', result('first'));
  w.ev('A', result('first'));                        // nothing new to say
  w.ev('A', say('second')); w.ev('A', result('second'));
  w.ev('A', DONE); await flush();
  assert.deepEqual(texts(w, 'A'), ['first', 'second']);
  w.type('again'); await flush();
  w.ev('A', result('second')); w.ev('A', DONE); await flush();   // same words, new turn
  assert.deepEqual(texts(w, 'A'), ['first', 'second', 'second']);
});

const Q = (question, ...labels) => ({ question, options: labels.map((label) => ({ label })) });
const askAll = (...questions) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', input: { questions } }] } });

test('a multi-question card is sent once every question has its own answer', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.ev('A', askAll(Q('Deploy?', 'Yes', 'No'), Q('Notify?', 'Yes', 'No')));
  w.$$('.dopt')[0].click();
  assert.deepEqual(w.$$('.dopt').map((b) => b.classList.contains('chosen')), [true, false, false, false]);
  w.$('.multi .qsend').click();
  assert.equal(w.saved('A').messages.at(-1).dec.held, undefined);
  w.$$('.dopt')[3].click(); w.$('.multi .qsend').click();
  w.ev('A', DONE); await flush();
  assert.equal(w.sent.length, 2);
  assert.equal(w.sent[1].text, '• Deploy?\n   → Yes\n• Notify?\n   → No');
});

test('answers held on several cards are each labelled with their own question', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.ev('A', askAll(Q('Color?', 'Red'))); w.ev('A', askAll(Q('Size?', 'S'), Q('Shape?', 'Round')));
  w.$$('.dopt').forEach((b) => b.click()); w.$('.multi .qsend').click();
  w.ev('A', DONE); await flush();
  assert.equal(w.sent[1].text, '• Color?\n   → Red\n• Size?\n   → S\n• Shape?\n   → Round');
});

test('a reopened multi-question card keeps its picks, including typed ones', async () => {
  const w = widget(); await flush();
  w.type('go'); await flush();
  w.ev('A', askAll(Q('Color?', 'Red'), Q('Size?', 'S')));
  w.$$('.dopt')[0].click();
  const other = w.$$('.multi .dother input')[1]; other.value = 'huge'; other.dispatchEvent(new Ev('input'));
  w.$('.multi .qsend').click();
  w.ev('A', { type: 'turn-closed', stopped: true, status: 'error', hadResult: false, code: 1 }); await flush();
  assert.equal(w.sent.length, 1);
  assert.equal(w.$('.multi').classList.contains('answered'), false);
  assert.equal(w.$$('.multi .dother input')[1].value, 'huge');
  w.$('.multi .qsend').click(); await flush();
  assert.equal(w.sent[1].text, '• Color?\n   → Red\n• Size?\n   → huge');
});
