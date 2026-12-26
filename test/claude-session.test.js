const { test } = require('node:test');
const assert = require('node:assert');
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

test('an oversized newest message is truncated with a marker, not dropped', () => {
  for (const ch of ['x', '\u0001', '😀']) {
    const p = buildRecoveryPrompt('new', [{ cls: 'user', text: 'older' }, { cls: 'assistant', text: 'START' + ch.repeat(MAX_HISTORY_CHARS * 2) }]);
    assert.match(p, /START/);
    assert.match(p, /\[message truncated\]/);
    assert.ok(p.length < MAX_HISTORY_CHARS + 2000);
    assert.ok(p.endsWith('New message:\nnew'));
  }
});
