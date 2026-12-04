// Regression cases from the 0.4.0 C review. Exercise the public planner with synthetic payloads.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
let pruneHistory;
before(async () => { ({ pruneHistory } = await import('../squeeze.prune.js')); });
const on = { triggerBytes: 1024, targetBytes: 0, minFieldBytes: 256 };
const text = '界'.repeat(400);
const protoNames = ['anthropic', 'responses', 'chat', 'gemini'];
const payload = () => ({ ok: true, stdout: text });

function pair(proto, id, result = payload()) {
  const output = typeof result === 'string' ? result : JSON.stringify(result);
  switch (proto) {
    case 'anthropic': return [
      { role: 'assistant', content: [{ type: 'tool_use', id, name: 'read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', is_error: false, tool_use_id: id, content: output }] }];
    case 'responses': return [{ type: 'function_call', call_id: id, name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: id, output }];
    case 'chat': return [{ role: 'assistant', tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: id, content: output }];
    case 'gemini': return [{ role: 'model', parts: [{ functionCall: { id, name: 'read', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { id, name: 'read', response: result } }] }];
    default: throw new Error(proto);
  }
}
function body(proto, first, extra = [], latest = pair(proto, 'latest'), current = pair(proto, 'current')) {
  const key = { gemini: 'contents', responses: 'input' }[proto] || 'messages';
  return { [key]: [...first, ...extra, ...latest, ...current] };
}
function kept(proto, request) {
  const before = JSON.stringify(request);
  assert.equal(pruneHistory(request, proto, on), 0);
  assert.equal(JSON.stringify(request), before);
}

for (const proto of protoNames) {
  test(`${proto}: known success must withstand every signal including errors in nested output`, () => {
    const variants = [
      { status: 'failed', ok: true }, { status: 'unknown', exit_code: 0 }, { ok: true, success: false },
      { success: false, error: false }, { ok: 'true', exitCode: 0 }, { status: 'ok\n', ok: true },
      { exit_code: 0, return_code: 1 }, { exit_code: null, ok: true }, { ok: true, stderr: 'failed' },
      { error: '', ok: true }, { ok: true, timed_out: true }, { is_error: true, ok: true },
    ];
    for (const variant of variants) kept(proto, body(proto, pair(proto, 'a', { ...variant, stdout: text })));
    kept(proto, body(proto, pair(proto, 'a', { ok: true, stdout: JSON.stringify({ ok: false, stdout: text }) })));
    const good = body(proto, pair(proto, 'a', { ok: true, status: 'passed', exit_code: 0, stdout: text }));
    assert.equal(pruneHistory(good, proto, on), 1);
  });
}

test('duplicate/invalid JSON in explicit protocol success is inconclusive; same-result conflict keeps all blocks', () => {
  for (const output of [
    '{"ok":false,"ok":true,"stdout":' + JSON.stringify(text) + '}',
    '{"exit_code":1e-999,"stdout":' + JSON.stringify(text) + '}',
    '{"ok":false, "stdout": "' + text,
  ]) kept('anthropic', body('anthropic', pair('anthropic', 'a', output)));
  for (const proto of ['anthropic', 'chat', 'responses']) {
    const first = pair(proto, 'a');
    const blocks = [{ type: 'text', text: JSON.stringify(payload()) }, { type: 'text', text: '{"success":false}' }];
    if (proto === 'anthropic') first[1].content[0].content = blocks;
    if (proto === 'chat') first[1].content = blocks;
    if (proto === 'responses') first[1].output = blocks;
    kept(proto, body(proto, first));
  }
});

function parallel(proto) {
  const [a, ar] = pair(proto, 'a'), [b, br] = pair(proto, 'b');
  if (proto === 'responses') return [a, b, br, ar];
  if (proto === 'chat') { a.tool_calls.push(...b.tool_calls); return [a, br, ar]; }
  const k = proto === 'anthropic' ? 'content' : 'parts';
  a[k].push(...b[k]); br[k].push(...ar[k]);
  return [a, br];
}
for (const proto of protoNames) {
  test(`${proto}: reordered parallel results, two historical positives and protected latest/current chains`, () => {
    const old = parallel(proto), latest = pair(proto, 'latest'), current = pair(proto, 'current');
    const end = JSON.stringify([latest, current]);
    const request = body(proto, old, [], latest, current);
    assert.equal(pruneHistory(request, proto, on), 2);
    const changed = JSON.stringify(old);
    assert.equal(changed.split('[history pruned:').length - 1, 2);
    assert.equal(JSON.stringify([latest, current]), end);
  });
}
test('pair types and IDs must agree; a second result with the same ID invalidates the old group', () => {
  const r = pair('responses', 'a');
  r[0].type = 'custom_tool_call'; r[0].input = 'cmd'; delete r[0].arguments;
  kept('responses', body('responses', r));
  r[1].type = 'custom_tool_call_output';
  assert.equal(pruneHistory(body('responses', r), 'responses', on), 1);
  const c = pair('chat', 'a'); c[0].tool_calls[0].type = 'custom'; kept('chat', body('chat', c));
  for (const proto of protoNames) {
    const first = pair(proto, 'a');
    const duplicate = pair(proto, 'a')[1];
    kept(proto, body(proto, first, [duplicate]));
    // A reused ID across groups can no longer uniquely identify either source.
    kept(proto, body(proto, first, [], pair(proto, 'a')));
  }
});
test('Gemini: names, singleton fallback, partial IDs, explicit error:false and ambiguous parallel calls', () => {
  const g = () => pair('gemini', 'a', { error: false, stdout: text });
  for (const change of [p => { p[0].parts[0].functionCall.id = 'b'; }, p => { delete p[0].parts[0].functionCall.id; },
    p => { delete p[1].parts[0].functionResponse.id; }, p => { p[1].parts[0].functionResponse.name = 'write'; }]) {
    const p = g(); change(p); kept('gemini', body('gemini', p));
  }
  assert.equal(pruneHistory(body('gemini', g()), 'gemini', on), 1);
  const singleton = g(); delete singleton[0].parts[0].functionCall.id; delete singleton[1].parts[0].functionResponse.id;
  assert.equal(pruneHistory(body('gemini', singleton), 'gemini', on), 1);
  const ambiguous = parallel('gemini');
  for (const p of ambiguous[0].parts) delete p.functionCall.id;
  for (const p of ambiguous[1].parts) delete p.functionResponse.id;
  kept('gemini', body('gemini', ambiguous));
});
test('plain user message closes the pairing window before a delayed result', () => {
  for (const proto of protoNames) {
    const [call, result] = pair(proto, 'a');
    const user = proto === 'gemini' ? { role: 'user', parts: [{ text: 'new request' }] }
      : { role: 'user', content: 'new request' };
    kept(proto, body(proto, [call, user, result]));
  }
});

test('UTF-8 watermark includes kept Anthropic errors, both at trigger and during removal to target', () => {
  const a = (id, s, error = false) => {
    const p = pair('anthropic', id, s); p[1].content[0].is_error = error; return p;
  };
  const boundary = body('anthropic', a('a', '界'.repeat(200)), a('e', 'E'.repeat(700), true), a('l', 'z'), a('c', 'c'));
  assert.equal(pruneHistory(structuredClone(boundary), 'anthropic', { ...on, triggerBytes: 1303 }), 0);
  assert.equal(pruneHistory(boundary, 'anthropic', { ...on, triggerBytes: 1302 }), 1);
  const txt = 'A'.repeat(600), first = a('a', txt), second = a('b', txt), error = a('e', txt, true);
  const full = body('anthropic', first, [...second, ...error], a('l', txt), a('c', 'c'));
  assert.equal(pruneHistory(full, 'anthropic', { ...on, triggerBytes: 1750, targetBytes: 1650 }), 2);
  assert.equal(error[1].content[0].content, txt);
  assert.ok(full.messages.filter(r => r.role === 'user').reduce((sum, r) => sum + Buffer.byteLength(r.content[0].content), 0) <= 1650);
});

test('Gemini: retained error object, stderr and unknown textual results count once at the UTF-8 boundary', () => {
  const source = pair('gemini', 'a', { error: false, stdout: '界'.repeat(200) });
  const retained = pair('gemini', 'b', { error: { message: 'E'.repeat(320) }, stderr: 'e'.repeat(150), log: ['x'.repeat(230)] });
  const request = body('gemini', source, retained, pair('gemini', 'l', { ok: true, stdout: 'z' }), pair('gemini', 'c', { output: 'c' }));
  const snap = JSON.stringify(retained);
  assert.equal(pruneHistory(structuredClone(request), 'gemini', { ...on, triggerBytes: 1303 }), 0);
  assert.equal(pruneHistory(request, 'gemini', { ...on, triggerBytes: 1302 }), 1);
  assert.equal(JSON.stringify(retained), snap);
});
