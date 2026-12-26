const { test } = require('node:test');
const assert = require('node:assert');
const { loadPlugin } = require('./helpers/mini-dom');

const row = (id) => `<tr class="zA" id="r${id}"><span class="bog"${id ? ` data-legacy-thread-id="${id}"` : ''}>Subject ${id}</span><li class="brq"></li><li class="bru"></li></tr>`;
function panel(...ids) {
  const p = loadPlugin('prime-tasks.js', 'prime-tasks-host', { body: `<div role="main">${ids.map(row).join('')}</div>` });
  const clicked = [];
  const rows = p.document.querySelectorAll('tr.zA');
  rows.forEach((r) => ['brq', 'bru'].forEach((c) => r.querySelector('.' + c).addEventListener('click', () => clicked.push([c, r.querySelector('.bog').getAttribute('data-legacy-thread-id')]))));
  p.root.querySelector('.tab').click();
  const task = (n) => p.root.querySelectorAll('.t')[n];
  return { ...p, clicked, rows, task, act: (n, title) => task(n).querySelector(`button[title="${title}"]`) || task(n).querySelectorAll('button').find((b) => b.title === title) };
}
const setId = (r, id) => r.querySelector('.bog').setAttribute('data-legacy-thread-id', id);

test('delete and archive act on the matching thread', () => {
  const p = panel('t1', 't2');
  p.act(1, 'Delete now').click();
  p.act(0, 'Archive now').click();
  assert.deepEqual(p.clicked, [['bru', 't2'], ['brq', 't1']]);
});

test('when Gmail reuses rows, the thread is found in its new row', () => {
  const p = panel('t1', 't2');
  setId(p.rows[0], 't2'); setId(p.rows[1], 't1');
  p.act(0, 'Delete now').click();
  assert.deepEqual(p.clicked, [['bru', 't1']]);
});

test('delete is refused visibly when the thread is no longer listed', () => {
  const p = panel('t1');
  setId(p.rows[0], 't9');
  p.act(0, 'Delete now').click();
  assert.deepEqual(p.clicked, []);
  assert.match(p.task(0).querySelector('.note').textContent, /Not deleted/);
});

test('a row recycled between hover and click is not clicked', () => {
  const p = panel('t1');
  p.rows[0].querySelector('.bru').addEventListener('mouseover', () => setId(p.rows[0], 't9'));
  p.act(0, 'Delete now').click();
  assert.deepEqual(p.clicked, []);
  assert.match(p.task(0).querySelector('.note').textContent, /Not deleted/);
});

test('a row without a thread id is refused', () => {
  const p = panel('');
  p.act(0, 'Archive now').click();
  assert.deepEqual(p.clicked, []);
  assert.match(p.task(0).querySelector('.note').textContent, /Not archived/);
});
