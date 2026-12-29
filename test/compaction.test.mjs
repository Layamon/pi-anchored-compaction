import assert from 'node:assert/strict';
import test from 'node:test';
import { accept, assistant, call, correction, fixture, notes, result, scenario, text, user } from './fixture.mjs';

const cuts = sm => sm.getBranch().filter(e => e.type === 'compaction');

test('Pi package discovery, exact evidence selection and original boundary', async t => {
  const { sm, session, requests, search, read } = await fixture(t, context => {
    const { previews } = JSON.parse(context.messages[0].content);
    const key = Object.keys(previews).find(k => previews[k].includes('annotation'));
    assert.ok(key);
    return { ...accept(), keep: [key] };
  });
  const { source } = scenario(sm);
  sm.appendMessage(call('annotation'));
  sm.appendMessage(result('annotation', 'annotation: glacier'));
  const tail = sm.appendMessage(user('Continue'));
  const cut = await session.compact('Keep open operations');
  assert.equal(cut.firstKeptEntryId, tail);
  assert.equal(cuts(sm).length, 1);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].options.timeoutMs > 45000 && requests[0].options.timeoutMs <= 90000);
  assert.match(cut.summary, /annotation: glacier/);
  assert.ok(cut.summary.includes(correction));
  assert.match(cut.summary, /queue has no recorded result; outcome unknown/);
  assert.doesNotMatch(cut.summary, /PUBLISH_NOW|OMITTED_REQUEST|NOT_A_RECEIPT|detail-1:/);
  assert.equal(cut.details.anchored.diagnostics.extractive.indexed, 2);
  assert.equal((await search('PUBLISH_NOW')).length, 0);
  assert.equal((await search('OMITTED_REQUEST')).length, 0);
  assert.equal((await search('outcome unknown')).length, 1);
  const [hit] = await search('detail-1:');
  assert.equal(hit.id, source);
  assert.match(await read(hit.ticket), /plum, lime, fig/);
  assert.equal((await read(hit.ticket, 0)).length, 4096);
  const earlier = await search('Continue');
  assert.equal(earlier.length, 2);
  assert.ok(earlier.every(hit => hit.id !== tail)); // never the retained suffix
});

test('a ticket cannot cross an edit, and an old checkpoint cannot validate an edited prefix', async t => {
  const { sm, session, search, read, requests } = await fixture(t);
  const { source } = scenario(sm);
  await session.compact();
  const [hit] = await search(source);
  sm.appendContextEdit(source, { content: 'new observation' });
  await assert.rejects(read(hit.ticket), /unavailable/);
  assert.deepEqual(await search('plum'), []);
  assert.equal((await search('new observation')).length, 1);
  notes(sm, 2);
  sm.appendMessage(user('Continue'));
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(cuts(sm).length, 1);
  assert.equal(requests.length, 1);
});

test('sibling history and previously issued tickets stay out of a new branch', async t => {
  const { sm, session, search, read } = await fixture(t);
  const root = sm.appendMessage(user('Start'));
  scenario(sm);
  await session.compact();
  const [hit] = await search('detail-1:');
  sm.branch(root);
  notes(sm, 2);
  sm.appendMessage(user('Continue'));
  await session.compact();
  assert.deepEqual(await search('detail-1:'), []);
  assert.equal((await search('detail-2:')).length, 1);
  await assert.rejects(read(hit.ticket), /unavailable/);
});

test('shell truncation is not failure; command text and hidden reasoning are not indexed', async t => {
  const { sm, session, search } = await fixture(t);
  scenario(sm);
  sm.appendMessage({ role: 'bashExecution', command: 'NEVER_SHOW_COMMAND', output: 'run-54 running',
    exitCode: 0, cancelled: false, truncated: true, timestamp: 4 });
  sm.appendMessage(assistant({ type: 'thinking', thinking: 'HIDDEN_BLOCK' }, text('Checking')));
  sm.appendMessage(call('private'));
  sm.appendMessage(result('private', 'password=' + 'SYNTHETIC_MARKER'));
  sm.appendMessage(user('Continue'));
  const { summary } = await session.compact();
  assert.match(summary, /exit=0 cancelled=false truncated=true/);
  assert.doesNotMatch(summary, /tool error|NEVER_SHOW_COMMAND|HIDDEN_BLOCK|SYNTHETIC_MARKER/);
  for (const needle of ['NEVER_SHOW_COMMAND', 'HIDDEN_BLOCK', 'SYNTHETIC_MARKER']) assert.deepEqual(await search(needle), []);
  assert.equal((await search('run-54')).length, 1);
});

for (const [kind, reply] of Object.entries({
  'risk veto': { ...accept(), unsafe: true },
  'unknown excerpt': { ...accept(), keep: ['invented'] },
  'invalid deferred ID': { ...accept(), defer: ['foreign'] },
  'bad JSON': 'not JSON',
})) test(`${kind} cannot become a conservative checkpoint`, async t => {
  const { sm, session, requests } = await fixture(t, () => reply);
  scenario(sm);
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(cuts(sm).length, 0);
  assert.equal(requests.length, 1);
});

test('a branch change during review invalidates the candidate', async t => {
  const { sm, session } = await fixture(t, () => {
    sm.appendMessage(user('Stop'));
    return accept();
  });
  scenario(sm);
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(cuts(sm).length, 0);
});

test('a transport failure can recover in the same call but only with all recovery tools', async t => {
  for (const restricted of [false, true]) {
    const { sm, session, requests } = await fixture(t, () => { throw Error('connection reset'); }, restricted ? [] : undefined);
    scenario(sm);
    if (restricted) await assert.rejects(session.compact(), /cancelled/i);
    else {
      const cut = await session.compact();
      assert.equal(cut.details.anchored.diagnostics.reason, 'conservative');
      assert.match(cut.summary, /no model verdict/);
      assert.match(cut.summary, /run-73 running/);
      assert.match(cut.summary, /outcome unknown/);
    }
    assert.equal(requests.length, 1);
  }
});

test('user cancellation takes precedence over a coincident network failure', async t => {
  const { sm, session } = await fixture(t, () => {
    session.abortCompaction();
    throw Error('network error');
  });
  scenario(sm);
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(cuts(sm).length, 0);
});

test('ordinary review can request one repair, then checks the complete revision', async t => {
  const { sm, session, requests } = await fixture(t, (context, _, step) => {
    if (step === 1) return 'draft';
    const data = JSON.parse(context.messages[0].content);
    if (step === 2) return { ok: false, gaps: [{ id: data.sources[0].id, reason: 'Missing status' }] };
    if (step === 3) return 'The status is pending.';
    assert.match(data.summary, /status is pending/);
    return { ok: true, gaps: [], coverage: data.sources.map((_, i) => [i + 1, i + 1, 'inline', 'pending']) };
  });
  sm.appendMessage(user('Summarize status'));
  sm.appendMessage(assistant(text('Status pending. ' + 'z'.repeat(9000))));
  sm.appendMessage(user('Next'));
  const cut = await session.compact();
  assert.equal(requests.length, 4);
  assert.deepEqual(cut.details.anchored.diagnostics.steps.map(s => s.stage), ['history', 'verify', 'repair', 'recheck']);
});

test('a rejected automatic attempt is not retried on the next tool batch', async t => {
  const { sm, session, requests } = await fixture(t, () => ({ ...accept(), unsafe: true }));
  scenario(sm);
  await session._runAutoCompaction('threshold', false);
  sm.appendMessage(call('more'));
  sm.appendMessage(result('more', 'still waiting'));
  sm.appendMessage(assistant(text('Still waiting')));
  await session._runAutoCompaction('threshold', false);
  assert.equal(requests.length, 1);
  assert.equal(cuts(sm).length, 0);
});
