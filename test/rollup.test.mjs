import assert from 'node:assert/strict';
import test from 'node:test';
import { fitsReview, planLedger } from '../src/ledger.ts';
import { indexBlocks, mergeBlocks, previousBlocks } from '../src/rollup.ts';
import { accept, assistant, call, correction, fixture, notes, result, scenario, text, user } from './fixture.mjs';

function advance(sm, n) {
  sm.appendMessage(assistant(text(`Finished reading archived diagnostics batch ${n}.`)));
  notes(sm, n);
  sm.appendMessage(user('Continue'));
}

const last = sm => sm.getBranch().findLast(e => e.type === 'compaction');
const occurrences = (s, needle) => s.split(needle).length - 1;

test('thirty cuts: no recursive bodies, live obligations stay visible and retired material is searchable', async t => {
  const { session, sm, requests, search, read } = await fixture(t);
  const { source } = scenario(sm);
  const decision = 'Reject amber: 12% slower on sample B. Revisit only after reducing allocations.';
  const open = 'The new build is unverified. The source log has not been archived.';
  const request = 'Do not deploy. Check the remaining work.';
  sm.appendMessage(assistant(text(decision)));
  sm.appendMessage(assistant(text(open)));
  sm.appendMessage(user(request));
  const lengths = [];
  for (let n = 1; n <= 30; n++) {
    if (n === 1) sm.appendMessage(user('Continue')); // scenario() already includes the first result
    else {
      sm.appendMessage(user(request));
      advance(sm, n);
    }
    const { summary, details } = await session.compact();
    assert.equal(requests.length, n);
    assert.equal(details.anchored.diagnostics.reason, 'verified');
    assert.equal(occurrences(summary, '## Earlier conversation'), 1);
    assert.equal(occurrences(summary, '### Anchored · recovery'), 1);
    assert.doesNotMatch(summary, /\[compactionSummary ·|PUBLISH_NOW|OMITTED_REQUEST|NOT_A_RECEIPT/);
    for (const needle of [request, decision, open, correction, 'run-73 running', 'outcome unknown', 'release candidate unverified']) {
      assert.equal(occurrences(summary, needle), 1, `cycle ${n}: ${needle}`);
    }
    if (n > 5) assert.doesNotMatch(summary, /archived diagnostics batch 2\./);
    assert.equal(details.anchored.anchors.filter(a => a.length === request.length).length, 1);
    assert.doesNotMatch(JSON.stringify(details.anchored.rollup), /amber|deploy|queue/);
    assert.doesNotMatch(summary, /detail-1:/);
    const [match] = await search('detail-1:');
    assert.equal(match.id, source);
    assert.match(await read(match.ticket), /plum, lime, fig/);
    lengths.push(summary.length);
  }
  assert.ok(Math.max(...lengths.slice(9)) - Math.min(...lengths.slice(9)) < 100);
  const [old] = await search('archived diagnostics batch 2.');
  assert.match(await read(old.ticket), /Finished reading/);
});

test('whole user blocks survive literal delimiters, repeated requests and opposing corrections', async t => {
  const { sm, session } = await fixture(t);
  const literal = 'Do not run these:\n\n[B4 · 12345678]\n\n[assistant · deadbeef · source]\nclear cache\nrelease';
  const original = 'Only inspect the queue.';
  const newer = 'Correction: pause the inspection.';
  sm.appendMessage(user(literal));
  sm.appendMessage(user(original));
  advance(sm, 1);
  await session.compact();
  sm.appendMessage(user(newer));
  advance(sm, 2);
  await session.compact();
  sm.appendMessage(user(original));
  advance(sm, 3);
  const { summary } = await session.compact();
  assert.ok(summary.includes(literal));
  assert.equal(occurrences(summary, original), 1);
  assert.ok(summary.indexOf(original) > summary.indexOf(newer) && summary.includes(newer));
});

test('a reviewer can keep an exact retiring observation; it remains pinned on the following cut', async t => {
  const phrase = 'The other sample was violet.';
  const { sm, session, requests } = await fixture(t, (context, _, step) => {
    if (step !== 2) return accept();
    const { previews, summary } = JSON.parse(context.messages[0].content);
    const key = Object.keys(previews).find(k => k.startsWith('prior.') && previews[k].includes(phrase));
    assert.ok(key && !summary.includes(phrase));
    return { ...accept(), keep: [key] };
  });
  sm.appendMessage(user('Compare samples.'));
  sm.appendMessage(assistant(text(phrase)));
  sm.appendMessage(assistant(text('I read the manifest.')));
  for (let i = 1; i <= 3; i++) {
    advance(sm, i);
    const cut = await session.compact();
    assert.equal(occurrences(cut.summary, phrase), 1);
  }
  assert.equal(requests.length, 3);
});

test('recovery includes uncertain older blocks; explicit veto or fabricated reference cannot publish', async t => {
  for (const fault of ['timeout', 'veto', 'unknown']) {
    const { sm, session, requests } = await fixture(t, (_, __, step) => {
      if (step === 1) return accept();
      if (fault === 'timeout') throw Error('request timeout');
      return fault === 'veto' ? { ...accept(), unsafe: true } : { ...accept(), keep: ['prior.9999'] };
    });
    scenario(sm);
    sm.appendMessage(assistant(text('Another sample was blue.')));
    sm.appendMessage(assistant(text('Read the first batch.')));
    advance(sm, 1);
    const old = await session.compact();
    advance(sm, 2);
    if (fault === 'timeout') {
      const cut = await session.compact();
      assert.equal(cut.details.anchored.diagnostics.reason, 'conservative');
      assert.match(cut.summary, /Another sample was blue\./);
      assert.ok(cut.summary.includes(correction));
    } else {
      await assert.rejects(session.compact(), /cancelled/i);
      assert.equal(last(sm).summary, old.summary);
    }
    assert.equal(requests.length, 2);
  }
});

for (const mode of ['allow', 'timeout', 'truncated', 'failed', 'ambiguous', 'pinned', 'unavailable', 'changed', 'job']) {
  test('retire completed test progress only with a retained result and readable source: ' + mode, async t => {
    const detail = 'PASS test/green.test.js';
    const conclusion = 'Verified abcdef1234: 2 tests passed. Evidence: reports/green.log';
    const { session, sm, search, read, requests } = await fixture(t, (ctx, _, n) => {
      if (n === 1 && mode === 'pinned') {
        const { previews } = JSON.parse(ctx.messages[0].content);
        const pin = Object.keys(previews).find(key => previews[key].includes(detail));
        assert.ok(pin);
        return { ...accept(), keep: [pin, ...Object.keys(previews).filter(key => previews[key].includes(conclusion))] };
      }
      if (n > 1 && mode === 'changed') sm.getEntry(id).message.content = [text('changed during review')];
      if (n === 1 || mode !== 'allow') throw Error('request timeout');
      return accept();
    });
    scenario(sm);
    const op = call('report');
    op.content[0].name = 'bash';
    sm.appendMessage(op);
    const line = mode === 'ambiguous' ? 'verified abcdef1234: 2 tests passed, more results pending' : conclusion;
    const intro = mode === 'job' ? 'job 456 running' : 'test results';
    const id = sm.appendMessage({ ...result('report', intro + '\n' + detail + '\nPASS test/blue.test.js\n' + line),
      toolName: 'bash', details: { exit_code: mode === 'failed' ? 1 : 0, truncated: mode === 'truncated' } });
    sm.appendMessage(user('Check the next sample.'));
    const first = await session.compact();
    assert.ok(first.summary.includes(line) && first.summary.includes(detail));
    if (mode === 'unavailable') sm.getEntry(id).message.content = [text('different output')];
    advance(sm, 2);
    if (mode === 'changed') {
      await assert.rejects(session.compact(), /cancelled/);
      assert.equal(last(sm).summary, first.summary);
      return;
    }
    const second = await session.compact();
    assert.ok(second.summary.includes(line));
    const retire = mode === 'allow' || mode === 'timeout';
    assert.equal(requests[1].context.messages[0].content.includes(detail), !retire);
    if (retire) {
      assert.ok(!second.summary.includes(detail));
      const [hit] = await search('green.test.js');
      assert.equal(hit.id, id);
      assert.ok((await read(hit.ticket)).includes(detail));
    } else assert.ok(second.summary.includes(detail));
  });
}

test('consecutive outages keep versions, evidence, uncertain observations and search, not automatic timing', async t => {
  const { sm, session, requests, search, read } = await fixture(t, () => { throw Error('provider timeout'); });
  scenario(sm);
  const final = '已验证 abcdef1234：2 项测试通过。证据：reports/green.log';
  const value = JSON.stringify({ output: 'test listing #12\n', truncated: false, exit_code: 0, wall_time_seconds: 7382 });
  const op = call('timing');
  op.content[0].name = 'codemode';
  sm.appendMessage(op);
  const timing = sm.appendMessage({ ...result('timing', value), toolName: 'codemode' });
  sm.appendMessage(assistant(text('Another sample was violet.')));
  for (let n = 1; n <= 8; n++) {
    const key = 'test-' + n;
    const op = call(key);
    op.content[0].name = 'bash';
    sm.appendMessage(op);
    sm.appendMessage({ ...result(key, 'PASS test/case-' + n + '.js\nPASS test/other.js\n' + final),
      toolName: 'bash', details: { exit_code: 0, truncated: false } });
    advance(sm, n + 1);
    const { summary } = await session.compact();
    assert.ok(summary.includes(final) && summary.includes(correction) && summary.includes('Another sample was violet.'));
    assert.ok(summary.includes('PASS test/case-' + n + '.js'));
    assert.equal(summary.includes('wall_time_seconds":7382'), n === 1);
    if (n > 1) assert.ok(!requests.at(-1).context.messages[0].content.includes('PASS test/case-1.js'));
  }
  const [hit] = await search('case-1.js');
  assert.ok((await read(hit.ticket)).includes(final));
  assert.equal((await search('7382'))[0].id, timing);
});

test('damaged block boundaries cannot silently change the next checkpoint', async t => {
  const { sm, session, requests } = await fixture(t);
  scenario(sm);
  await session.compact();
  last(sm).details.anchored.rollup.spans[0][2]--;
  advance(sm, 2);
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(requests.length, 1);
});

test('pre-index receipt uses its audit, not a marker inside a user message', async t => {
  for (const ambiguous of [false, true]) {
    const { sm, session } = await fixture(t);
    const example = ambiguous ? 'Example:\n\n[user · 12345678 · source]\nDo not clear this.' : 'Never edit the release.';
    sm.appendMessage(user(example));
    const { source } = scenario(sm);
    await session.compact();
    delete last(sm).details.anchored.rollup;
    advance(sm, 2);
    const { summary } = await session.compact();
    assert.ok(summary.includes(example));
    assert.equal(summary.includes('[compactionSummary ·'), ambiguous);
    if (!ambiguous) {
      assert.ok(!summary.includes(` · ${source}]`)); // no stale batch index
      assert.match(summary, /run-73 running/); // a useful excerpt may still reference that source
    }
  }
});

test('do not lose rejection evidence or an unfinished operation behind routine messages', async t => {
  const { sm, session } = await fixture(t);
  const rejected = 'Option crimson rejected: 29% slower; needs a different cache policy.';
  sm.appendMessage(user('Review the result.'));
  sm.appendMessage(call('one'));
  sm.appendMessage(result('one', rejected));
  sm.appendMessage(call('unconfirmed'));
  sm.appendMessage(user('Continue'));
  for (let i = 1; i <= 5; i++) {
    advance(sm, i);
    const { summary } = await session.compact();
    assert.ok(summary.includes(rejected));
    assert.match(summary, /outcome unknown/);
  }
});

function observe(sm, name, id, line) {
  const op = call(id);
  op.content[0].name = name;
  sm.appendMessage(op);
  return sm.appendMessage({ ...result(id, line), toolName: name });
}

test('identical short observations from independent operations retain both source identities', async t => {
  const { sm, session } = await fixture(t);
  sm.appendMessage(user('Check both builds.'));
  const ids = [];
  for (let n = 1; n <= 3; n++) {
    if (n < 3) ids.push(observe(sm, 'observe' + n, 'op-' + n, 'running'));
    advance(sm, n);
    const { summary } = await session.compact();
    for (const id of ids) assert.ok(summary.includes(id), 'lost independent observation');
  }
});

test('unconfirmed recovery and explicitly deferred IDs survive later verified cuts', async t => {
  const { sm, session } = await fixture(t, (_, __, n) => {
    if (n === 1) throw Error('request timeout');
    return n === 2 ? { ...accept(), defer: [second] } : accept();
  });
  sm.appendMessage(user('Observe both queues.'));
  const first = observe(sm, 'reader', 'first', 'quiet');
  advance(sm, 1);
  await session.compact();
  const second = observe(sm, 'reader', 'second', 'silent');
  for (let n = 2; n <= 3; n++) {
    advance(sm, n);
    const { summary } = await session.compact();
    assert.match(summary, /no model verdict/);
    assert.ok(summary.includes(first) && summary.includes(second));
  }
});

test('timestamp-only polls coalesce across cuts, but not across a change of state', async t => {
  const { sm, session } = await fixture(t);
  sm.appendMessage(user('Observe the build.'));
  let summary;
  for (let i = 1; i <= 8; i++) {
    const state = i === 4 ? 'paused' : 'running';
    observe(sm, 'monitor', 'check-' + i, '09:01:0' + i + ' job 52 ' + state);
    advance(sm, i);
    summary = (await session.compact()).summary;
  }
  assert.equal(occurrences(summary, 'job 52 running'), 2);
  assert.match(summary, /09:01:03 job 52 running[\s\S]*job 52 paused[\s\S]*09:01:08 job 52 running/);
});

test('a terminal job observation cannot be dropped while its old running state remains', async t => {
  const { sm, session } = await fixture(t);
  sm.appendMessage(user('Observe the build.'));
  for (let i = 1; i <= 4; i++) {
    if (i < 3) observe(sm, 'monitor', 'state-' + i, i === 1 ? '作业编号 916 正在运行' : '作业编号 916 已完成');
    advance(sm, i);
    const { summary } = await session.compact();
    if (i >= 2) assert.match(summary, /作业编号 916 已完成/);
  }
});

test('upgrade an old conservative ledger without nesting or forgetting its warning', async t => {
  const { sm, session } = await fixture(t, (_, __, n) => {
    if (n === 1) throw Error('request timeout');
    return accept();
  });
  const { source } = scenario(sm);
  await session.compact();
  delete last(sm).details.anchored.rollup;
  advance(sm, 2);
  const { summary } = await session.compact();
  assert.ok(summary.includes(correction) && summary.includes(source));
  assert.match(summary, /no model verdict/);
  assert.doesNotMatch(summary, /\[compactionSummary ·/);
});

// The current dialogue alone would fit. Material offered for retirement
// must also be included when choosing between extraction and drafting.
test('risk preflight accounts for prior candidates, focus and file trailer', () => {
  const source = { role: 'toolResult', id: 'aa01', recoverable: true, body: 'x'.repeat(180000) };
  const brief = { role: 'compactionSummary', id: 'aa02', body: 'Summary' };
  const knowledge = { refs: [], pending: [] };
  const blocks = [{ kind: 'user', text: 'Summary' }];
  const plan = planLedger([brief, source], [], knowledge, 16000, 55000, false, blocks);
  assert.ok(plan && fitsReview(plan, '', [], knowledge, 16000));
  const large = 'numbered observation '.repeat(2500);
  assert.ok(!fitsReview(plan, large, [], knowledge, 16000));
  assert.ok(!fitsReview(plan, '', [], knowledge, 16000, large));
  blocks.push({ kind: 'tool', text: large, optional: 'prior.2' });
  assert.ok(!fitsReview(plan, '', [], knowledge, 16000));
});

test('a pre-index outer batch can roll forward over a native root without interpreting its contents', async t => {
  const { sm, session } = await fixture(t);
  const root = 'Opaque checkpoint. Never replace the local copy.';
  sm.appendMessage(user('Old request.'));
  const start = sm.appendMessage(user('Follow up.'));
  sm.appendCompaction(root, start, 9000);
  advance(sm, 1);
  await session.compact();
  const entry = last(sm);
  delete entry.details.anchored.rollup;
  advance(sm, 2);
  const cut = await session.compact();
  assert.equal(occurrences(cut.summary, root), 1);
  assert.equal(occurrences(cut.summary, '## Earlier conversation'), 1);
  assert.doesNotMatch(cut.summary, /\[compactionSummary ·/);
  assert.ok(cut.details.anchored.inheritedGap);
});

test('same job number from different tools is not sufficient to merge readings', async t => {
  const { sm, session } = await fixture(t);
  sm.appendMessage(user('Check both queues.'));
  const ids = [];
  for (const n of [1, 2]) {
    ids.push(observe(sm, 'reader' + n, 'batch' + n, '09:00:00 job 22 running'));
    advance(sm, n);
    await session.compact();
  }
  for (const id of ids) assert.ok(last(sm).summary.includes(id));
});

test('two queues returning the same local job number are not the same operation', async t => {
  const { sm, session } = await fixture(t);
  sm.appendMessage(user('Check both queues.'));
  const ids = [];
  for (let n = 1; n <= 30; n++) {
    for (const queue of ['north', 'south']) {
      const key = 'check-' + n + '-' + ids.length;
      const operation = call(key);
      operation.content[0].arguments = { queue };
      sm.appendMessage(operation);
      ids.push(sm.appendMessage(result(key, 'job 41 running')));
    }
    advance(sm, n);
    const { summary } = await session.compact();
    for (const id of ids.slice(-2)) assert.ok(summary.includes(id));
    assert.equal(occurrences(summary, 'job 41 running'), 2);
    assert.doesNotMatch(summary, /north|south/);
    assert.doesNotMatch(JSON.stringify(last(sm).details.anchored.rollup), /north|south/);
  }
  const operation = call('one-more');
  operation.content[0].arguments = { queue: 'north' };
  sm.appendMessage(operation);
  const north = sm.appendMessage(result('one-more', 'job 41 running'));
  advance(sm, 31);
  const { summary } = await session.compact();
  assert.ok(summary.includes(north) && summary.includes(ids.at(-1)));
  assert.ok(!summary.includes(ids.at(-2)));
  assert.equal(occurrences(summary, 'job 41 running'), 2);
});

test('a mixed update breaks a poll sequence even across earlier scope-key spellings', () => {
  const reading = (id, state) => ({ kind: 'fixed', text: id + ': job 30 ' + state, observation: ['job 30', state, id] });
  const earlier = [reading('a', 'running'), { kind: 'fixed', text: 'Job 30 paused, job 31 running' }, reading('b', 'running')];
  const { body, rollup } = indexBlocks(earlier);
  const last = { type: 'compaction' };
  const recovered = previousBlocks([last], last, { rollup }, body);
  assert.equal(mergeBlocks(recovered, [], () => true).length, 3);
});

test('a multi-job observation interrupts coalescing of the same poll', async t => {
  const { sm, session } = await fixture(t);
  sm.appendMessage(user('Check the builds.'));
  for (let n = 1; n <= 3; n++) {
    observe(sm, 'monitor', 'multi-' + n, n === 2 ? 'Job 30 paused\nJob 31 running' : 'job 30 running');
    advance(sm, n);
    await session.compact();
  }
  assert.match(last(sm).summary, /job 30 running[\s\S]*Job 30 paused[\s\S]*job 30 running/);
});

test('explicit successful exit codes also support stable timestamped readings', async t => {
  const { sm, session } = await fixture(t);
  sm.appendMessage(user('Check the running job.'));
  for (let n = 1; n <= 30; n++) {
    const key = 'read' + n;
    sm.appendMessage(call(key));
    sm.appendMessage({ ...result(key, '08:15:' + String(n).padStart(2, '0') + ' job 19 running'), details: { exitCode: 0 } });
    advance(sm, n);
    const cut = await session.compact();
    assert.equal(occurrences(cut.summary, 'job 19 running'), 1);
  }
  assert.match(last(sm).summary, /08:15:30 job 19 running/);
});

test('timed-out operation survives retirement in indexed and pre-index checkpoints', async t => {
  for (const indexed of [false, true]) {
    const { sm, session } = await fixture(t);
    sm.appendMessage(user('Check the operation.'));
    const id = observe(sm, 'reader', 'uncertain', 'operation timed out');
    advance(sm, 1);
    await session.compact();
    if (!indexed) delete last(sm).details.anchored.rollup;
    advance(sm, 2);
    const { summary } = await session.compact();
    assert.match(summary, /operation timed out/);
    assert.ok(summary.includes(id));
  }
});

test('valid prior result IDs can be deferred without accepting invented IDs', async t => {
  for (const valid of [true, false]) {
    const { sm, session } = await fixture(t, (ctx, _, n) => {
      if (n !== 2) return accept();
      const { previews } = JSON.parse(ctx.messages[0].content);
      assert.ok(Object.entries(previews).some(([key, s]) => key.startsWith('prior.') && s.includes(id)));
      return { ...accept(), defer: [valid ? id : 'not-a-source'] };
    });
    sm.appendMessage(user('Check the build.'));
    const id = observe(sm, 'reader', 'optional', 'PR 93: lint check');
    advance(sm, 1);
    await session.compact();
    advance(sm, 2);
    if (!valid) await assert.rejects(session.compact(), /cancelled/i);
    else assert.ok((await session.compact()).summary.includes(id));
  }
});
