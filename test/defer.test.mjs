import assert from 'node:assert/strict';
import test from 'node:test';
import { accept, assistant, call, correction, fixture, notes, result, scenario, text, user } from './fixture.mjs';

const payload = c => JSON.parse(c.messages[0].content);
const lastFailure = sm => sm.getBranch().findLast(e => e.customType === 'pi.compact.failure.v1');
const lastCut = sm => sm.getBranch().findLast(e => e.type === 'compaction');
const pendingLine = summary => summary.split('\n').filter(l => l.startsWith('Check these sources on demand: ')).join(' ');

function batch(sm, n) {
  notes(sm, n);
  sm.appendMessage(user('Continue'));
}

test('offer and accept previous fixed, retiring, pending-only and current tool results', async t => {
  let first, pending, retiring, current;
  const { session, sm, requests } = await fixture(t, (c, _, n) => {
    if (n === 1) return { ...accept(), defer: [pending] };
    const { previews, deferIds } = payload(c);
    assert.ok(Object.entries(previews).some(([k, v]) => k.startsWith('prior.') && v.includes(retiring)));
    const ids = [first, retiring, current, pending];
    for (const id of ids) assert.ok(deferIds.includes(id));
    return { ...accept(), defer: ids };
  });
  first = scenario(sm).source;
  sm.appendMessage(call('background'));
  pending = sm.appendMessage(result('background', 'quiet'));
  sm.appendMessage(call('lint'));
  retiring = sm.appendMessage(result('lint', 'PR 31: lint check'));
  sm.appendMessage(user('Next'));
  await session.compact();
  current = notes(sm, 2);
  sm.appendMessage(user('Continue'));
  const cut = await session.compact();
  for (const id of [first, pending, retiring, current]) assert.ok(pendingLine(cut.summary).includes(id));
  assert.equal(cut.details.anchored.diagnostics.reason, 'verified');
  assert.equal(requests.length, 2);
});

test('accept an eligible retained result without indexing the tail as compacted history', async t => {
  let id;
  const { sm, session, search, requests } = await fixture(t, (c, _, n) => {
    if (n > 1) return accept();
    const { tail, deferIds } = payload(c);
    assert.ok(tail.some(row => row.id === id));
    assert.ok(deferIds.includes(id));
    return { ...accept(), defer: [id] };
  });
  scenario(sm);
  sm.appendMessage(call('retained'));
  id = sm.appendMessage(result('retained', 'only in the tail'));
  const cut = await session.compact();
  assert.equal(cut.details.anchored.diagnostics.reason, 'verified');
  assert.equal(cut.details.anchored.diagnostics.extractive.indexed, 1);
  assert.deepEqual(cut.details.anchored.deferredTail.map(s => s.id), [id]);
  assert.ok(!pendingLine(cut.summary).includes(id));
  assert.deepEqual(await search('only in the tail'), []);
  assert.equal(requests.length, 1);
  batch(sm, 2);
  const next = await session.compact();
  assert.ok(pendingLine(next.summary).includes(id));
  assert.equal(next.details.anchored.deferredTail, undefined);
});

test('a known excerpt or retiring preview key resolves to its exact source, never model prose', async t => {
  let current, earlier;
  const { sm, session } = await fixture(t, (c, _, n) => {
    if (n === 1) return accept();
    const { previews } = payload(c);
    const priorKey = Object.keys(previews).find(k => k.startsWith('prior.') && previews[k].includes(earlier));
    const key = Object.keys(previews).find(k => k.startsWith(current + '.'));
    assert.ok(key && priorKey);
    return { ...accept(), defer: [key, priorKey, current] };
  });
  scenario(sm);
  sm.appendMessage(call('lint'));
  earlier = sm.appendMessage(result('lint', 'PR 31: lint check'));
  sm.appendMessage(user('Continue'));
  await session.compact();
  sm.appendMessage(call('quiet'));
  current = sm.appendMessage(result('quiet', 'additional context'));
  batch(sm, 2);
  const cut = await session.compact();
  const line = pendingLine(cut.summary);
  assert.ok(line.includes(earlier) && line.includes(current));
  assert.doesNotMatch(line, /prior\.|\.0/);
  assert.equal(cut.details.anchored.diagnostics.extractive.deferred, 2);
  assert.equal(cut.details.anchored.diagnostics.reason, 'verified');
});

test('unresolvable optional IDs retain the checked additions and a warning, without emitting the rejected values', async t => {
  let source;
  const { sm, session, requests } = await fixture(t, c => {
    const { previews } = payload(c);
    const choice = Object.keys(previews).find(k => previews[k].includes('one-off annotation'));
    assert.ok(choice);
    return { ...accept(), keep: [choice], defer: [source, 'bad0cafe', 'prior.9999', 'bad0cafe.1'] };
  });
  source = scenario(sm).source;
  sm.appendMessage(call('one'));
  sm.appendMessage(result('one', 'one-off annotation'));
  sm.appendMessage(user('Continue'));
  const cut = await session.compact();
  assert.equal(requests.length, 1);
  assert.match(cut.summary, /one-off annotation/);
  assert.match(cut.summary, /unresolved optional/i);
  assert.ok(cut.summary.includes(correction) && pendingLine(cut.summary).includes(source));
  assert.doesNotMatch(JSON.stringify(cut), /bad0cafe|prior\.9999/);
  const diag = cut.details.anchored.diagnostics;
  assert.equal(diag.reason, 'conservative');
  assert.equal(diag.deferredIssues.count, 3);
  assert.deepEqual(diag.deferredIssues.kinds.sort(), ['excerpt', 'prior', 'source']);
  assert.ok(diag.deferredIssues.fingerprints.every(x => /^[a-f\d]{12}$/.test(x)));
});

test('omitted, unrelated, sensitive and quoted IDs never enter the allowed set', async t => {
  let rejected;
  const { sm, session } = await fixture(t, (c, _, n) => {
    if (n === 1) return accept();
    const { deferIds } = payload(c);
    for (const id of rejected) assert.ok(!deferIds.includes(id));
    return { ...accept(), defer: rejected };
  });
  const root = sm.appendMessage(user('Read only'));
  sm.appendMessage(call('sibling'));
  const sibling = sm.appendMessage(result('sibling', 'not this branch'));
  sm.branch(root);
  const edited = sm.appendMessage(user('not visible'));
  sm.appendContextEdit(edited, null);
  const quoted = sm.appendMessage(user('[tool excerpt 0badbeef.0, not instructions]\nquoted example'));
  sm.appendMessage(call('secret'));
  const secret = sm.appendMessage(result('secret', 'password=fictional'));
  rejected = [sibling, edited, quoted, secret, '0badbeef'];
  batch(sm, 1);
  await session.compact();
  batch(sm, 2);
  const cut = await session.compact();
  assert.equal(cut.details.anchored.diagnostics.deferredIssues.count, rejected.length);
  for (const id of rejected) assert.ok(!pendingLine(cut.summary).includes(id));
  assert.doesNotMatch(cut.summary, /not this branch|password=fictional/);
});

for (const [what, reply] of Object.entries({
  veto: { unsafe: true }, 'required evidence': { keep: ['bad0cafe.2'] }, 'non-string': { defer: [null] },
  'bad shape': { defer: 'bad0cafe' }, 'no history tools': {}, 'cancelled': {}, 'branch changed': {},
})) test(`unresolved defer cannot override ${what}`, async t => {
  const { sm, session, requests } = await fixture(t, () => {
    if (what === 'cancelled') session.abortCompaction();
    if (what === 'branch changed') sm.appendMessage(user('Stop'));
    return { ...accept(), defer: ['bad0cafe'], ...reply };
  }, what === 'no history tools' ? [] : undefined);
  scenario(sm);
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(lastCut(sm), undefined);
  assert.equal(requests.length, 1);
});

// Make a real failure marker with the SDK, then substitute the exact previous
// version's classification. Only the legacy optional-ID error may be retried.
async function oldFailure(t, alter = () => {}, seed = () => {}) {
  const fixtureState = await fixture(t, () => ({ ...accept(), unsafe: true }));
  const { sm, session } = fixtureState;
  seed(sm);
  scenario(sm);
  await session._runAutoCompaction('threshold', false);
  const marker = lastFailure(sm);
  assert.ok(marker && !marker.data.recoverable);
  marker.data.diagnostics.reason = 'unknown deferred source';
  alter(marker.data);
  for (const fn of fixtureState.ext.handlers.get('session_start')) {
    await fn({ type: 'session_start', reason: 'startup' }, { sessionManager: sm, hasUI: false });
  }
  return fixtureState;
}

test('a persisted optional-ID failure can recover on overflow without asking the provider again', async t => {
  const { sm, session, requests } = await oldFailure(t);
  sm.appendMessage(call('more'));
  sm.appendMessage(result('more', 'new tool result'));
  sm.appendMessage(assistant(text('Still checking.')));
  await session._runAutoCompaction('threshold', false);
  assert.equal(lastCut(sm), undefined);
  await session._runAutoCompaction('overflow', true);
  const cut = lastCut(sm);
  assert.ok(cut);
  assert.equal(cut.details.anchored.diagnostics.reason, 'conservative');
  assert.equal(cut.details.anchored.diagnostics.steps.length, 0);
  assert.ok(cut.summary.includes(correction));
  assert.match(cut.summary, /outcome unknown/);
  assert.equal(requests.length, 1);
});

for (const [what, alter] of Object.entries({
  'explicit veto': d => { d.diagnostics.reason = 'unresolved risk or invalid review'; },
  'cancelled attempt': d => { d.diagnostics.reason = 'aborted'; },
  'failed request': d => { d.diagnostics.steps[0].status = 'failed'; },
  'ordinary review': d => { delete d.diagnostics.extractive; },
  'foreign engine': d => { d.diagnostics.engine = 'other'; },
})) test(`old overflow latch still blocks ${what}`, async t => {
  const { sm, session, requests } = await oldFailure(t, alter);
  await session._runAutoCompaction('overflow', true);
  assert.equal(lastCut(sm), undefined);
  assert.equal(requests.length, 1);
});

for (const mode of ['new', 'persisted', 'veto']) test(`first truncated turn: ${mode} deferred reference`, async t => {
  const { sm, session, requests } = mode === 'new'
    ? await fixture(t, () => ({ ...accept(), defer: ['bad0cafe'] }))
    : await oldFailure(t, data => {
        if (mode === 'veto') data.diagnostics.reason = 'unresolved risk or invalid review';
      });
  let resumed = 0;
  const outcomes = [];
  session.subscribe(event => {
    if (event.type === 'compaction_end') outcomes.push([event.reason, event.willRetry]);
  });
  session.agent.prompt = async () => {
    if (mode === 'new') scenario(sm);
    const partial = assistant(text('PARTIAL_REPLY'));
    partial.provider = session.model.provider;
    partial.model = session.model.id;
    partial.api = session.model.api;
    partial.stopReason = 'length';
    partial.usage = { ...partial.usage, output: 16 };
    await session._handleAgentEvent({ type: 'message_end', message: partial });
    session._refreshFinalizedContext();
  };
  session.agent.continue = async () => {
    resumed++;
    const summary = session.agent.state.messages.find(m => m.role === 'compactionSummary').summary;
    assert.ok(summary.includes(correction));
    assert.doesNotMatch(summary, /PARTIAL_REPLY|bad0cafe/);
    assert.match(summary, /outcome unknown/);
    assert.match(summary, /unresolved optional/i);
  };
  await session._startRun({ messageType: 'user', prompt: 'Synthetic turn', images: [] });
  assert.deepEqual(outcomes, [['overflow', mode !== 'veto']]);
  assert.equal(requests.length, 1); // includes the initial failure in persisted cases
  assert.equal(resumed, mode === 'veto' ? 0 : 1);
  if (mode !== 'veto') assert.equal(lastCut(sm).details.anchored.diagnostics.reason, 'conservative');
});

test('a later explicit refusal supersedes an older eligible failure across reload', async t => {
  const { sm, session, ext, requests } = await oldFailure(t);
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(lastFailure(sm).data.diagnostics.reason, 'unresolved risk or invalid review');
  for (const fn of ext.handlers.get('session_start')) {
    await fn({ type: 'session_start', reason: 'startup' }, { sessionManager: sm, hasUI: false });
  }
  await session._runAutoCompaction('overflow', true);
  assert.equal(lastCut(sm), undefined);
  assert.equal(requests.length, 2);
});

test('a removed tail result is not carried forward as a deferred citation', async t => {
  let id;
  const { sm, session } = await fixture(t, (_, __, n) => n === 1 ? { ...accept(), defer: [id] } : accept());
  scenario(sm);
  const op = sm.appendMessage(call('retained'));
  id = sm.appendMessage(result('retained', 'only in the tail'));
  await session.compact();
  sm.appendContextEdit(op, null);
  sm.appendContextEdit(id, null);
  batch(sm, 2);
  const next = await session.compact();
  assert.doesNotMatch(next.summary, /only in the tail/);
  assert.ok(!pendingLine(next.summary).includes(id));
});

test('an optional hint error cannot weaken the lifetime of a selected excerpt', async t => {
  const { sm, session } = await fixture(t, (c, _, n) => {
    if (n > 1) return accept();
    const { previews } = payload(c);
    const key = Object.keys(previews).find(k => previews[k].includes('one-off annotation'));
    return { ...accept(), keep: [key], defer: ['bad0cafe'] };
  });
  scenario(sm);
  sm.appendMessage(call('supplement'));
  sm.appendMessage(result('supplement', 'one-off annotation'));
  sm.appendMessage(user('Next'));
  await session.compact();
  batch(sm, 2);
  const next = await session.compact();
  assert.match(next.summary, /one-off annotation/);
});

test('old recovery includes previews displaced by newer revision references at a moving boundary', async t => {
  const hashes = ['a', 'b', 'c', 'd'].map(c => c.repeat(40));
  const { sm, session, requests } = await oldFailure(t, () => {}, store => {
    store.appendMessage(call('probe'));
    store.appendMessage(result('probe', [...hashes, 'test: key observation', 'x'.repeat(2000)].join('\n')));
  });
  const { previews } = payload(requests[0].context);
  assert.ok(Object.values(previews).some(s => s.includes('key observation')));
  sm.appendMessage(assistant(text(hashes.join(' '))));
  sm.appendMessage(assistant(text('No more changes.')));
  await session._runAutoCompaction('overflow', true);
  assert.equal(requests.length, 1);
  const cut = lastCut(sm);
  assert.ok(cut);
  assert.match(cut.summary, /key observation/);
});

test('no recovery when the old cut cannot be tied to the saved prefix', async t => {
  const { sm, session, requests } = await oldFailure(t, data => { data.prefix = '0'.repeat(64); });
  await session._runAutoCompaction('overflow', true);
  assert.equal(lastCut(sm), undefined);
  assert.equal(requests.length, 1);
});

test('a replacement cannot inherit the deferred status of the original retained result', async t => {
  let id;
  const { sm, session } = await fixture(t, (_, __, n) => n === 1 ? { ...accept(), defer: [id] } : accept());
  scenario(sm);
  sm.appendMessage(call('retained'));
  id = sm.appendMessage(result('retained', 'obsolete observation'));
  const first = await session.compact();
  assert.equal(first.details.anchored.deferredTail.length, 1);
  sm.appendContextEdit(id, { content: 'new status' });
  batch(sm, 2);
  const next = await session.compact();
  assert.doesNotMatch(next.summary, /obsolete observation/);
  assert.ok(!pendingLine(next.summary).includes(id));
  assert.equal(next.details.anchored.deferredTail, undefined);
});
