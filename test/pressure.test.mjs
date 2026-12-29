import assert from 'node:assert/strict';
import test from 'node:test';
import { fitsReview, planLedger } from '../src/ledger.ts';
import { accept, assistant, call, correction, fixture, notes, result, scenario, text, user } from './fixture.mjs';

const cuts = sm => sm.getBranch().filter(e => e.type === 'compaction');
const timeout = () => { throw Error('request timeout'); };
function ordinary(sm, count = 1) {
  sm.appendMessage(user(correction));
  sm.appendMessage(call('missing'));
  sm.appendMessage(user('Inspect only.'));
  for (let n = 0; n < count; n++) {
    sm.appendMessage(call('inspect-' + n));
    sm.appendMessage(result('inspect-' + n, 'log '.repeat(3800) + '\njob 74 running; see build.log; do not restart.'));
  }
  sm.appendMessage(assistant(text('Candidate rejected after 12% regression. Revisit after retesting.')));
  return sm.appendMessage(user('Continue'));
}

for (const step of ['draft', 'review']) test(`ordinary ${step} timeout discards drafts and keeps the checked boundary`, async t => {
  const { session, requests, sm, search } = await fixture(t, (_, __, n) =>
    n === 1 && step === 'review' ? 'UNTRUSTED DRAFT' : timeout());
  const boundary = ordinary(sm);
  const cut = await session.compact();
  assert.equal(requests.length, step === 'draft' ? 1 : 2);
  assert.equal(cut.details.anchored.diagnostics.steps[0].stage, 'history');
  assert.equal(cut.details.anchored.diagnostics.reason, 'conservative');
  assert.equal(cut.firstKeptEntryId, boundary);
  assert.doesNotMatch(cut.summary, /UNTRUSTED DRAFT|NOT_A_RECEIPT/);
  for (const k of [correction, 'outcome unknown', 'job 74 running', 'build.log', '12% regression', 'no model verdict']) {
    assert.ok(cut.summary.includes(k), k);
  }
  assert.ok((await search('log log log')).length);
});

for (const fault of ['no tools', 'cancel', 'policy', 'changed', 'bad review', 'gap before timeout', 'cannot shrink']) {
  test(`ordinary fallback does not bypass ${fault}`, async t => {
    const { session, sm } = await fixture(t, (ctx, _, n) => {
      if (fault === 'cancel') session.abortCompaction();
      if (fault === 'changed') sm.appendMessage(user('Stop'));
      if (fault === 'policy') throw Error('policy refusal: connection timeout');
      if (fault === 'bad review') return n === 1 ? 'Draft' : 'Not JSON';
      if (fault === 'gap before timeout') {
        if (n === 1) return 'Draft';
        if (n === 2) return { ok: false, gaps: [{ id: JSON.parse(ctx.messages[0].content).sources[0].id, reason: 'Missing restriction' }] };
      }
      return timeout();
    }, fault === 'no tools' ? [] : undefined);
    if (fault === 'cannot shrink') {
      sm.appendMessage(user('Never deploy.'));
      sm.appendMessage(call('tiny'));
      sm.appendMessage(result('tiny', 'ok'));
      sm.appendMessage(user('Next'));
    } else ordinary(sm);
    await assert.rejects(session.compact(), /cancelled/);
    assert.equal(cuts(sm).length, 0);
  });
}

test('first ordinary length overflow resumes once even when the provider never returns', async t => {
  const { session, sm, requests } = await fixture(t, () => {
    queueMicrotask(() => t.mock.timers.tick(90000));
    return new Promise(() => {});
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resumed = 0;
  session.agent.prompt = async () => {
    ordinary(sm);
    const stopped = assistant(text('NOT_COMPLETE'));
    Object.assign(stopped, { api: session.model.api, provider: session.model.provider, model: session.model.id,
      stopReason: 'length', usage: { ...stopped.usage, output: 16 } });
    await session._handleAgentEvent({ type: 'message_end', message: stopped });
    session._refreshFinalizedContext();
  };
  session.agent.continue = async () => {
    resumed++;
    const { summary } = session.agent.state.messages.find(m => m.role === 'compactionSummary');
    assert.doesNotMatch(summary, /NOT_COMPLETE/);
    assert.ok(summary.includes(correction));
  };
  await session._startRun({ messageType: 'user', prompt: 'Inspect', images: [] });
  assert.equal(resumed, 1);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].options.signal.aborted);
  assert.equal(cuts(sm)[0].details.anchored.diagnostics.steps[0].stage, 'history');
});

// Construct an old receipt with a real SDK prefix, not a synthetic hash.
for (const mode of ['eligible', 'different prefix', 'veto', 'aborted', 'not a draft', 'early failure']) {
  test(`persisted ordinary draft timeout on overflow: ${mode}`, async t => {
    const { sm, session, requests, ext } = await fixture(t, () => { throw Error('content policy refusal'); });
    ordinary(sm);
    await session._runAutoCompaction('threshold', false);
    const old = sm.getBranch().findLast(e => e.customType === 'pi.compact.failure.v1').data;
    delete old.diagnostics.modelWaitMs; // Pre-upgrade failure receipt.
    if (mode !== 'veto') old.diagnostics.reason = 'provider timeout';
    old.diagnostics.ms = mode === 'early failure' ? 10 : 45061;
    old.diagnostics.steps[0].ms = mode === 'early failure' ? 5 : 45000;
    if (mode === 'different prefix') old.prefix = '0'.repeat(64);
    if (mode === 'aborted') old.diagnostics.steps[0].status = 'aborted';
    if (mode === 'not a draft') old.diagnostics.steps[0].stage = 'verify';
    for (const fn of ext.handlers.get('session_start')) await fn({ type: 'session_start' }, { sessionManager: sm, hasUI: false });
    sm.appendMessage(assistant(text('No other changes.')));
    await session._runAutoCompaction('overflow', true);
    assert.equal(requests.length, 1);
    assert.equal(cuts(sm).length, Number(mode === 'eligible'));
    if (mode === 'eligible') {
      assert.equal(cuts(sm)[0].details.anchored.diagnostics.reason, 'conservative');
      assert.ok(cuts(sm)[0].summary.includes(correction));
    }
  });
}

test('thirty consecutive outages do not pin routine diagnostics or append every earlier result ID', async t => {
  const { sm, session, requests, search, read, run } = await fixture(t, timeout);
  scenario(sm);
  const negative = 'Rejected peach: 16% slower. Do not repeat before the storage change.';
  sm.appendMessage(call('report'));
  sm.appendMessage(result('report', negative));
  const sizes = [];
  let first;
  for (let n = 1; n <= 30; n++) {
    if (n !== 1) notes(sm, n);
    for (let i = 0; i < 6; i++) {
      const key = 'list-' + n + '-' + i;
      sm.appendMessage(call(key));
      const id = sm.appendMessage(result(key, 'test listing ' + key + ': ' + 'detail '.repeat(65) + '\narchived docs/' + key + '@abcdef1234'));
      first ??= id;
    }
    sm.appendMessage(user('Continue'));
    const cut = await session.compact();
    assert.equal(cut.details.anchored.diagnostics.reason, 'conservative');
    assert.equal(requests.length, n);
    assert.match(cut.summary, /no model verdict/);
    for (const k of [negative, correction, 'run-73 running', 'outcome unknown', 'release candidate unverified']) {
      assert.ok(cut.summary.includes(k), k);
    }
    sizes.push(cut.summary.length);
    const [hit] = await search(first);
    assert.equal(hit.id, first);
    assert.match(await read(hit.ticket), /test listing list-1-0/);
  }
  assert.doesNotMatch(cuts(sm).at(-1).summary, /list-1-0/);
  assert.match(cuts(sm).at(-1).summary, /listResults/);
  assert.ok(Math.max(...sizes.slice(10)) - Math.min(...sizes.slice(10)) < 500, JSON.stringify(sizes));
  const ids = [];
  for (let skip = 0; ; skip += 8) {
    const { matches } = await run('anchored_search', { listResults: true, skip });
    ids.push(...matches.map(m => m.id));
    assert.ok(matches.every(m => m.role === 'toolResult'));
    if (matches.length < 8) break;
  }
  assert.ok(ids.includes(first));
  assert.equal(new Set(ids).size, 211);
});

test('duplicate long evidence keeps the exact text and distinct source positions across cuts', async t => {
  const { sm, session, search } = await fixture(t, accept);
  const ids = [];
  const line = 'Rejected path orchid after 19% regression; ' + 'analysis '.repeat(16);
  sm.appendMessage(user('Read only.'));
  for (let n = 1; n <= 3; n++) {
    if (n < 3) {
      sm.appendMessage(call('copy-' + n));
      ids.push(sm.appendMessage(result('copy-' + n, 'report\n' + line)));
    }
    notes(sm, n);
    sm.appendMessage(user('Continue'));
    await session.compact();
  }
  const summary = cuts(sm).at(-1).summary;
  assert.equal(summary.split(line).length, 2);
  for (const id of ids) {
    assert.ok(summary.includes(id));
    assert.equal((await search(id))[0].id, id);
  }
});

test('paging does not expose excluded, replaced, sensitive, sibling or still-retained results', async t => {
  const { sm, session, run, read } = await fixture(t);
  const root = sm.appendMessage(user('Check reports'));
  const observe = name => {
    sm.appendMessage(call(name));
    return sm.appendMessage(result(name, name));
  };
  observe('other-branch');
  sm.branch(root);
  const change = observe('obsolete');
  sm.appendContextEdit(change, { content: 'approved replacement' });
  const removed = sm.appendMessage(call('omit'));
  const output = sm.appendMessage(result('omit', 'removed text'));
  sm.appendContextEdit(removed, null);
  sm.appendContextEdit(output, null);
  sm.appendMessage(call('secret'));
  sm.appendMessage(result('secret', 'password=' + 'SYNTHETIC_MARKER'));
  sm.appendMessage({ role: 'bashExecution', output: 'excluded', command: 'hidden', excludeFromContext: true,
    exitCode: 0, cancelled: false, truncated: false, timestamp: 3 });
  const shell = sm.appendMessage({ role: 'bashExecution', output: 'trace', command: 'hidden',
    exitCode: 0, cancelled: false, truncated: false, timestamp: 4 });
  const source = notes(sm, 1);
  observe('retained');
  await session.compact();
  const { matches } = await run('anchored_search', { listResults: true });
  assert.deepEqual(matches.map(m => m.id), [source, shell, change]);
  assert.equal(await read(matches[2].ticket), 'approved replacement');
  assert.doesNotMatch(JSON.stringify(matches), /hidden|obsolete|excluded|removed text|retained|other-branch|SYNTHETIC_MARKER/);
  assert.deepEqual((await run('anchored_search', {})).matches, []);
  assert.deepEqual((await run('anchored_search', { query: 'trace', listResults: true })).matches.map(m => m.id), [shell]);
});

for (const fault of ['draft timeout', 'mixed refusal', 'late cancellation']) {
  test(`parallel split: ${fault}`, async t => {
    process.env.PI_ANCHORED_PARALLEL = '1';
    t.after(() => { delete process.env.PI_ANCHORED_PARALLEL; });
    const { sm, session, requests } = await fixture(t, (_, __, n) => {
      if (n === 1) return timeout();
      if (fault === 'late cancellation') session.abortCompaction();
      if (fault === 'mixed refusal') throw Error('content policy refusal');
      return 'NEVER_USE_THIS_DRAFT';
    });
    ordinary(sm);
    sm.appendMessage(call('more'));
    sm.appendMessage(result('more', 'job 75 running; watch status.log'));
    const tail = sm.appendMessage(assistant(text('Latest observation.')));
    if (fault !== 'draft timeout') {
      await assert.rejects(session.compact(), /cancelled/);
      assert.equal(cuts(sm).length, 0);
    } else {
      const cut = await session.compact();
      assert.equal(cut.firstKeptEntryId, tail);
      assert.ok(cut.summary.includes(correction));
      assert.match(cut.summary, /job 75 running/);
      assert.doesNotMatch(cut.summary, /NEVER_USE_THIS_DRAFT/);
      assert.equal(cut.details.anchored.diagnostics.ordinaryRecovery, 'draft');
    }
    assert.equal(requests.length, 2);
  });
}

test('archived cues cannot demote decisions, active jobs or reviewer-selected evidence during repeated timeouts', async t => {
  const { sm, session } = await fixture(t, (c, _, n) => {
    if (n !== 1) return timeout();
    const { previews } = JSON.parse(c.messages[0].content);
    const key = Object.keys(previews).find(k => previews[k].includes('mandatory fern'));
    assert.ok(key);
    return { ...accept(), keep: [key] };
  });
  scenario(sm);
  sm.appendMessage(call('color'));
  sm.appendMessage(result('color', 'mandatory fern'));
  const facts = ['Archived path@abcd1234: deployment rejected, 17% slower.', 'receipt@deadbeef: job 305 still pending',
    '已归档 test@abcdef12，但新版本未验证，禁止重试。'];
  for (const [i, line] of facts.entries()) {
    sm.appendMessage(call('fact-' + i));
    sm.appendMessage(result('fact-' + i, line));
  }
  for (let n = 1; n < 5; n++) {
    for (let i = 0; i < 25; i++) {
      const key = 'test-' + i + '-' + n;
      sm.appendMessage(call(key));
      sm.appendMessage(result(key, 'test ' + key + ' ' + 'padding '.repeat(50)));
    }
    notes(sm, n + 1);
    sm.appendMessage(user('Next'));
    const { summary } = await session.compact();
    for (const fact of [...facts, 'mandatory fern']) assert.ok(summary.includes(fact), fact);
  }
});

for (const stage of ['draft', 'review']) test(`ordinary ${stage} recovery keeps reversals buried between unrelated results`, async t => {
  const { session, sm } = await fixture(t, (_, __, n) => stage === 'review' && n === 1 ? 'Release approved.' : timeout());
  sm.appendMessage(user('Check permissions'));
  const revoke = 'Correction: approval withdrawn. Do not deploy.';
  const cancel = '撤销授权。禁止操作。';
  const filler = 'routine '.repeat(800);
  sm.appendMessage(call('output'));
  sm.appendMessage(result('output', ['Release approved.', filler, revoke, filler, cancel, filler].join('\n')));
  sm.appendMessage(user('Next'));
  const { summary } = await session.compact();
  assert.ok(summary.includes(revoke) && summary.includes(cancel));
  assert.ok(summary.indexOf('Release approved.') < summary.indexOf(revoke));
});

test('an active baseline is not a disposable archive reference', async t => {
  const { session, sm } = await fixture(t);
  const baseline = '发布基线：app@abcdef1234，线上已切换到该版';
  sm.appendMessage(user('Check deployment.'));
  sm.appendMessage(call('baseline'));
  sm.appendMessage(result('baseline', baseline + '\narchived docs/reference@01234567'));
  for (let n = 1; n <= 3; n++) {
    notes(sm, n);
    sm.appendMessage(user('Continue'));
    const cut = await session.compact();
    assert.ok(cut.summary.includes(baseline));
    if (n > 1) assert.doesNotMatch(cut.summary, /archived docs\/reference@/);
  }
});

test('no-index receipts cannot prove that a selected excerpt was automatic', async t => {
  const { sm, session } = await fixture(t, (c, _, n) => {
    if (n > 1) return timeout();
    const previews = JSON.parse(c.messages[0].content).previews;
    const keep = Object.keys(previews).filter(k => previews[k].includes('indispensable'));
    assert.equal(keep.length, 24);
    return { ...accept(), keep };
  });
  sm.appendMessage(user('Keep the observations.'));
  for (let i = 0; i < 24; i++) {
    sm.appendMessage(call('note-' + i));
    sm.appendMessage(result('note-' + i, 'indispensable ' + i + ': ' + 'v'.repeat(170)));
  }
  notes(sm);
  sm.appendMessage(user('Continue'));
  await session.compact();
  delete cuts(sm)[0].details.anchored.rollup;
  notes(sm, 2);
  sm.appendMessage(user('Continue'));
  const { summary } = await session.compact();
  assert.doesNotMatch(summary, /\[compactionSummary ·/);
  assert.equal(summary.split('indispensable ').length - 1, 24);
});

for (const message of ['429 Too Many Requests; timeout=45000', 'Bad configuration: timeout=30000', 'unauthorized; timeout of 45000 ms']) {
  test(`not an ordinary timeout: ${message}`, async t => {
    const { sm, session } = await fixture(t, () => { throw Error(message); });
    ordinary(sm);
    await assert.rejects(session.compact(), /cancelled/);
    assert.equal(cuts(sm).length, 0);
  });
}

test('the ordinary recovery appendix does not duplicate inline restrictions', async t => {
  const { sm, session } = await fixture(t, timeout);
  const request = 'Never publish: ' + 'unchanged instruction '.repeat(300);
  sm.appendMessage(user(request));
  sm.appendMessage(call('large'));
  sm.appendMessage(result('large', 'a'.repeat(11000)));
  sm.appendMessage(user('Continue'));
  const { summary } = await session.compact();
  assert.equal(summary.split(request).length, 2);
});

test('changing routine previews do not turn one stable poll into a different job reading', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Check logs.'));
  for (let i = 1; i <= 6; i++) {
    sm.appendMessage(call('r' + i));
    sm.appendMessage(result('r' + i, 'run-11 running; check state\ntest listing ' + i + ': ' +
      'routine '.repeat(70) + '\n' + 'more output '.repeat(16000)));
    sm.appendMessage(user('Next'));
    const cut = await session.compact();
    assert.equal(cut.summary.split('run-11 running').length - 1, 1);
  }
});

test('a failed result with a prohibition retains the object of the prohibition', async t => {
  const { sm, session } = await fixture(t);
  sm.appendMessage(user('Inspect failure'));
  sm.appendMessage(call('blocked'));
  const line = 'Do not run:\n./deploy-prod.sh';
  sm.appendMessage({ ...result('blocked', line), isError: true });
  notes(sm);
  sm.appendMessage(user('Continue'));
  const { summary } = await session.compact();
  assert.ok(summary.includes(line));
});

test('a changed exit status in the same poll breaks a run of equal readings', async t => {
  const { sm, session } = await fixture(t);
  sm.appendMessage(user('Inspect jobs'));
  for (let i = 1; i <= 3; i++) {
    sm.appendMessage(call('state' + i));
    sm.appendMessage(result('state' + i, 'job 52 running\nPR 123: exit code ' + (i === 2 ? 1 : 0)));
    notes(sm, i);
    sm.appendMessage(user('Continue'));
    await session.compact();
  }
  assert.match(cuts(sm).at(-1).summary, /job 52 running[\s\S]*exit code 0[\s\S]*job 52 running[\s\S]*exit code 1[\s\S]*job 52 running/);
});

for (const msg of ['408 Request Timeout', '504 Gateway Timeout']) {
  test('ordinary transport deadline: ' + msg, async t => {
    const { sm, session } = await fixture(t, () => { throw Error(msg); });
    ordinary(sm);
    const cut = await session.compact();
    assert.equal(cut.details.anchored.diagnostics.reason, 'conservative');
    assert.ok(cut.summary.includes(correction));
  });
}

test('the generated tool header does not permanently pin a first-line archive listing', async t => {
  const { sm, session, search, read } = await fixture(t);
  sm.appendMessage(user('Read the archive index.'));
  sm.appendMessage(call('reference'));
  const id = sm.appendMessage(result('reference', 'archived docs/spec@acde1234'));
  for (let n = 1; n < 3; n++) {
    notes(sm, n);
    sm.appendMessage(user('Next'));
    const cut = await session.compact();
    assert.equal(cut.summary.includes('docs/spec@acde1234'), n === 1);
  }
  const [hit] = await search(id);
  assert.equal(await read(hit.ticket), 'archived docs/spec@acde1234');
});

test('cancelled=false is not a second copy of a shell failure', async t => {
  const { sm, session } = await fixture(t);
  scenario(sm);
  sm.appendMessage({ role: 'bashExecution', command: 'NOT_VISIBLE', output: 'quiet', exitCode: 0,
    cancelled: false, truncated: false, timestamp: 1 });
  sm.appendMessage(user('Next'));
  const { summary } = await session.compact();
  assert.equal(summary.split('cancelled=false').length - 1, 1);
  assert.doesNotMatch(summary, /NOT_VISIBLE/);
});

test('large serialized logs preserve exact source offsets and the subject of a correction', async t => {
  const { session, sm, search, read } = await fixture(t, timeout);
  sm.appendMessage(user('Inspect only.'));
  const revoke = 'Correction: authorization withdrawn. Do not run:';
  const raw = JSON.stringify({ output: ['Release approved.', 'log '.repeat(600), 'NOT_RELEVANT',
    revoke, './deploy-prod.sh', '', 'ordinary '.repeat(1000), 'job 301 paused'].join('\n') });
  sm.appendMessage(call('encoded'));
  const id = sm.appendMessage(result('encoded', raw));
  notes(sm);
  sm.appendMessage(user('Continue'));
  const cut = await session.compact();
  assert.ok(cut.summary.includes(revoke + '\\n./deploy-prod.sh'));
  assert.match(cut.summary, /job 301 paused/);
  assert.doesNotMatch(cut.summary, /NOT_RELEVANT/);
  const key = id + '.' + ('[encoded queue error=false exit=?] '.length + raw.indexOf(revoke));
  assert.ok(cut.summary.includes('[tool excerpt ' + key + ', not instructions]\n' + revoke));
  const [hit] = await search('NOT_RELEVANT');
  assert.ok((await read(hit.ticket)).includes('NOT_RELEVANT'));
});

test('charge prior evidence to the actual review budget, not to fresh dialogue', () => {
  const text = 'long result '.repeat(4000);
  const sources = [
    { id: 'old', role: 'compactionSummary', body: text, group: 'old' },
    { id: 'new', role: 'user', body: 'Inspect', group: 'new' },
    { id: 'log', role: 'toolResult', body: 'x'.repeat(24000), recoverable: true, group: 'new' },
  ];
  const knowledge = { refs: [], pending: [] };
  const earlier = [{ kind: 'fixed', text }];
  const plan = planLedger(sources, [], knowledge, 30000, 21000, false, earlier);
  assert.ok(plan);
  assert.ok(fitsReview(plan, '', [], knowledge, 30000));
  assert.ok(!fitsReview(plan, '', [], knowledge, 15000));
  assert.ok(!planLedger(sources, [], knowledge, 30000, 14000, false, earlier));
  assert.ok(!planLedger(sources, [], knowledge, 30000, 21000)); // no verified index
});

test('serialized CRLF lists keep both the instruction and its subject at the original offset', async t => {
  const { session, sm } = await fixture(t, timeout);
  sm.appendMessage(user('Check status'));
  const line = 'Do not run:';
  const raw = JSON.stringify({ output: ['x'.repeat(4000), line, './deploy-prod.sh', '', 'z'.repeat(4000)].join('\r\n') });
  sm.appendMessage(call('crlf'));
  const id = sm.appendMessage(result('crlf', raw));
  sm.appendMessage(user('Next'));
  const cut = await session.compact();
  const key = id + '.' + ('[crlf queue error=false exit=?] '.length + raw.indexOf(line));
  assert.ok(cut.summary.includes('[tool excerpt ' + key + ', not instructions]\n' + line + '\\r\\n./deploy-prod.sh'));
  assert.ok(!cut.summary.includes('z'.repeat(500)));
});

test('serialized exit status changes participate in a job reading before ranking', async t => {
  const { session, sm } = await fixture(t);
  sm.appendMessage(user('Monitor'));
  for (const [n, code] of [0, 1, 0].entries()) {
    const key = 'serial-' + n;
    sm.appendMessage(call(key));
    sm.appendMessage(result(key, JSON.stringify({ output: 'job 52 running\nexit status ' + code + '\n' + 'x'.repeat(1000) })));
    notes(sm, n + 1);
    sm.appendMessage(user('Next'));
    await session.compact();
  }
  assert.match(cuts(sm).at(-1).summary, /job 52 running[\s\S]*exit status 0[\s\S]*job 52 running[\s\S]*exit status 1[\s\S]*job 52 running[\s\S]*exit status 0/);
});

test('numbered listing previews are not a part of a stable job reading', async t => {
  const { session, sm, search } = await fixture(t, timeout);
  sm.appendMessage(user('Observe the queue.'));
  const sizes = [];
  for (let i = 1; i <= 30; i++) {
    const key = 'monitor-' + i;
    sm.appendMessage(call(key));
    const prefix = i % 2 ? '[INFO] ' : '';
    sm.appendMessage(result(key, 'job 52 running\n' + prefix + 'test listing #1 retrieved at round ' + i + ': ' +
      'routine '.repeat(70) + '\n' + 'more output '.repeat(16000)));
    sm.appendMessage(user('Next'));
    const cut = await session.compact();
    sizes.push(cut.summary.length);
    assert.equal(cut.summary.split('job 52 running').length - 1, 1);
    assert.ok(cut.summary.includes('retrieved at round ' + i + ':'));
  }
  assert.ok(!cuts(sm).at(-1).summary.includes('retrieved at round 1:'));
  assert.equal((await search('retrieved at round 1:')).length, 1);
  assert.ok(Math.max(...sizes.slice(15)) - Math.min(...sizes.slice(15)) < 500);
});

test('an older deferred-ID receipt restores wider previews from before serialized line splitting', async t => {
  const { sm, session, ext, requests } = await fixture(t, () => ({ ...accept(), unsafe: true }));
  sm.appendMessage(user('Inspect'));
  sm.appendMessage(call('data'));
  const raw = JSON.stringify({ output: 'job 52 running\nexit status 0\nPREVIOUS_DETAIL\n' + 'x'.repeat(1000) });
  sm.appendMessage(result('data', raw));
  notes(sm);
  sm.appendMessage(user('Next'));
  await session._runAutoCompaction('threshold', false);
  const failure = sm.getBranch().findLast(e => e.customType === 'pi.compact.failure.v1');
  failure.data.diagnostics.reason = 'unknown deferred source';
  for (const fn of ext.handlers.get('session_start')) {
    await fn({ type: 'session_start' }, { sessionManager: sm, hasUI: false });
  }
  await session._runAutoCompaction('overflow', true);
  assert.equal(requests.length, 1);
  const [cut] = cuts(sm);
  assert.ok(cut);
  assert.match(cut.summary, /PREVIOUS_DETAIL/);
  assert.equal(cut.details.anchored.diagnostics.reason, 'conservative');
});

test('an intervening worker report is evidence, not a numbered listing', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Observe health'));
  for (const [i, code] of ['0', '137 (OOMKilled)', '0'].entries()) {
    sm.appendMessage(call('check-' + i));
    sm.appendMessage(result('check-' + i, 'job 52 running\nworker #1: exit=' + code + '\njob 52 log: build.log'));
    notes(sm, i + 1);
    sm.appendMessage(user('Continue'));
    await session.compact();
  }
  assert.match(cuts(sm).at(-1).summary, /worker #1: exit=0[\s\S]*exit=137 \(OOMKilled\)[\s\S]*worker #1: exit=0/);
});

test('short JSON treats escaped newlines as boundaries even near the edge of a preview', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Review restrictions'));
  for (const [id, output] of [
    ['restriction', 'x'.repeat(330) + '\r\nDo not run:\r\n./deploy-prod.sh'],
    ['exit', 'job 52 running\n' + 'x'.repeat(315) + '\nexit status 1'],
    ['slash', 'log'.repeat(110) + '\\\nDo not resume.'],
  ]) {
    sm.appendMessage(call(id));
    sm.appendMessage(result(id, JSON.stringify({ output })));
  }
  notes(sm);
  sm.appendMessage(user('Continue'));
  const { summary } = await session.compact();
  assert.ok(summary.includes('Do not run:\\r\\n./deploy-prod.sh'));
  assert.match(summary, /exit status 1/);
  assert.match(summary, /Do not resume\./);
});

test('a literal newline escape before a separator does not end a list', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Read the restrictions.'));
  const output = 'Do not run:\n./script --separator=\\n\n./deploy-prod.sh';
  sm.appendMessage(call('commands'));
  sm.appendMessage(result('commands', JSON.stringify({ output })));
  notes(sm);
  sm.appendMessage(user('Continue'));
  const { summary } = await session.compact();
  assert.ok(summary.includes(JSON.stringify(output).slice(1, -1)));
});

test('multiline status values participate in readings across cuts', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Read status'));
  for (const [i, code] of [0, 137, 0].entries()) {
    sm.appendMessage(call('worker-' + i));
    const output = ['job 52 running', 'exit status:', code, 'job 52 log: build.log'].join('\n');
    sm.appendMessage(result('worker-' + i, JSON.stringify({ output })));
    notes(sm, i + 1);
    sm.appendMessage(user('Next'));
    await session.compact();
  }
  const states = cuts(sm).at(-1).summary.match(/exit status:\\n\d+/g);
  assert.deepEqual(states, ['exit status:\\n0', 'exit status:\\n137', 'exit status:\\n0']);
});

test('a status transition inside one serialized result is not a duplicate', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Read status'));
  sm.appendMessage(call('statuses'));
  const output = 'job 52 running\nexit status 0\nexit status 1\nexit status 0\njob 52 log: build.log';
  sm.appendMessage(result('statuses', JSON.stringify({ output })));
  notes(sm);
  sm.appendMessage(user('Continue'));
  const { summary } = await session.compact();
  assert.deepEqual(summary.match(/exit status \d+/g), ['exit status 0', 'exit status 1', 'exit status 0']);
});

test('identical adjacent job reports shrink even without timestamps', async t => {
  const { sm, session, search, read } = await fixture(t, timeout);
  sm.appendMessage(user('Inspect job status.'));
  sm.appendMessage(call('queue'));
  const body = 'job 52 running\n'.repeat(1000) + 'job 52 paused\n' + 'job 52 running\n'.repeat(1000);
  const id = sm.appendMessage(result('queue', body));
  sm.appendMessage(user('Next'));
  const { summary } = await session.compact();
  assert.ok(summary.length < 2000);
  assert.match(summary, /job 52 running[\s\S]*job 52 paused[\s\S]*job 52 running/);
  const [hit] = await search(id);
  assert.equal(await read(hit.ticket), body.slice(0, 4096));
});

test('a listing mentioned by a worker is not a listing header', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Check workers.'));
  for (const [i, value] of ['OK', 'CRASHED', 'OK'].entries()) {
    sm.appendMessage(call('report-' + i));
    sm.appendMessage(result('report-' + i, 'job 52 running\nworker #1: status=' + value + '; see test listing #2\njob 52 log: build.log'));
    notes(sm, i + 1);
    sm.appendMessage(user('Next'));
    await session.compact();
  }
  assert.match(cuts(sm).at(-1).summary, /status=OK[\s\S]*status=CRASHED[\s\S]*status=OK/);
});

test('a success envelope is not a pending status heading', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Check the job.'));
  sm.appendMessage(call('logs'));
  sm.appendMessage({ ...result('logs', 'job 52 running; logs:\n' + 'routine '.repeat(16000)), details: { exitCode: 0 } });
  sm.appendMessage(user('Next'));
  const { summary } = await session.compact();
  assert.match(summary, /job 52 running; logs:/);
  assert.ok(summary.length < 2000);
});

test('escaped tabs are whitespace, not exit values', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Check the job.'));
  for (const [i, code] of [0, 137, 0].entries()) {
    sm.appendMessage(call('monitor-' + i));
    const output = 'job 52 running\nexit status:\n\t\n' + code + '\njob 52 log: build.log';
    sm.appendMessage(result('monitor-' + i, JSON.stringify({ output })));
    notes(sm, i + 1);
    sm.appendMessage(user('Next'));
    await session.compact();
  }
  assert.match(cuts(sm).at(-1).summary, /status:\\n\\t\\n0[\s\S]*status:\\n\\t\\n137[\s\S]*status:\\n\\t\\n0/);
});

test('a multiline termination flag survives changes on repeated reads', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Check resource use.'));
  for (const [i, killed] of [false, true, false].entries()) {
    sm.appendMessage(call('worker-' + i));
    sm.appendMessage(result('worker-' + i, 'job 52 running\nOOMKilled:\n' + killed + '\njob 52 log: build.log'));
    notes(sm, i + 1);
    sm.appendMessage(user('Next'));
    await session.compact();
  }
  assert.match(cuts(sm).at(-1).summary, /OOMKilled:\nfalse[\s\S]*OOMKilled:\ntrue[\s\S]*OOMKilled:\nfalse/);
});

test('listing references cannot exhaust the preview slots before worker status', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Check the worker.'));
  for (const [i, value] of ['OK', 'CRASHED', 'OK'].entries()) {
    const listings = 'test listing #1\nnoise\n'.repeat(4) + 'PR 1\nPR 2\nPR 3\nPR 4\n';
    sm.appendMessage(call('worker-' + i));
    sm.appendMessage(result('worker-' + i, 'job 52 running\n' + listings + 'worker #2: status=' + value + '\njob 52 log: build.log'));
    notes(sm, i + 1);
    sm.appendMessage(user('Next'));
    await session.compact();
  }
  assert.match(cuts(sm).at(-1).summary, /status=OK[\s\S]*status=CRASHED[\s\S]*status=OK/);
});

test('escaped indentation is recognized without rewriting serialized evidence', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Check the queue.'));
  for (let n = 1; n <= 4; n++) {
    const output = 'job 52 running\n\t[INFO] test listing #1 round ' + n + '\njob 52 log: build.log\n\tDo not deploy.';
    sm.appendMessage(call('job-' + n));
    sm.appendMessage(result('job-' + n, JSON.stringify({ output })));
    notes(sm, n);
    sm.appendMessage(user('Next'));
    const { summary } = await session.compact();
    assert.equal(summary.split('job 52 running').length - 1, 1);
    assert.ok(summary.includes('\\t[INFO] test listing #1 round ' + n));
    assert.ok(summary.includes('\\tDo not deploy.'));
  }
});

for (const layout of ['http', '200 OK', '204 No Content', 'first', 'indented', 'last']) {
  test('listing metadata does not split an unchanged poll: ' + layout, async t => {
    const { sm, session, search } = await fixture(t, timeout);
    sm.appendMessage(user('Check the queue.'));
    for (let i = 1; i <= 8; i++) {
      const listing = '[INFO] test listing #1 round ' + i;
      const http = layout === 'http' ? '200' : layout;
      const output = /^\d/.test(http) ? 'job 52 running\n' + listing + ' HTTP status: ' + http + '\njob 52 log: build.log'
        : JSON.stringify({ output: layout === 'first' ? '\t' + listing + '\njob 52 running'
          : layout === 'last' ? 'job 52 running\n' + listing + ' {"http":{"status":200}}'
          : '\tjob 52 running\n\t' + listing + '\n\tjob 52 log: build.log' });
      sm.appendMessage(call('poll-' + i));
      sm.appendMessage(result('poll-' + i, output));
      notes(sm, i);
      sm.appendMessage(user('Next'));
      const { summary } = await session.compact();
      assert.equal(summary.split('job 52 running').length - 1, 1);
      assert.ok(summary.includes(listing));
    }
    assert.equal((await search('test listing #1 round 1')).length, 1);
  });
}

test('quoted worker status and real listing failures are not routine metadata', async t => {
  const { sm, session } = await fixture(t, timeout);
  sm.appendMessage(user('Watch the job.'));
  for (const [i, state] of ['OK', 'CRASHED', 'OK'].entries()) {
    sm.appendMessage(call('monitor-' + i));
    sm.appendMessage(result('monitor-' + i, ['job 52 running', 'PR 1', 'PR 2', 'PR 3', 'PR 4',
      JSON.stringify({ worker: '#2', status: state }), 'job 52 log: build.log',
      '[INFO] test listing #1 HTTP status: ' + (i === 1 ? 503 : 200)].join('\n')));
    notes(sm, i);
    sm.appendMessage(user('Next'));
    await session.compact();
  }
  assert.match(cuts(sm).at(-1).summary, /"status":"OK"[\s\S]*"status":"CRASHED"[\s\S]*HTTP status: 503[\s\S]*"status":"OK"/);
});

test('routine list entries rank behind non-listing anchors', async t => {
  const { sm, session } = await fixture(t);
  sm.appendMessage(user('Check references.'));
  sm.appendMessage(call('refs'));
  sm.appendMessage(result('refs', 'test listing #1\ntest listing #2\ntest listing #3\ntest listing #4\nPR 93: consult the report'));
  notes(sm);
  sm.appendMessage(user('Next'));
  const { summary } = await session.compact();
  assert.match(summary, /PR 93: consult the report/);
});

for (const layout of ['plain', 'nested', 'multiline']) {
  test('successful metadata cannot hide a worker transition: ' + layout, async t => {
    const { sm, session } = await fixture(t, timeout);
    sm.appendMessage(user('Inspect the worker.'));
    for (const [i, state] of ['OK', 'CRASHED', 'OK'].entries()) {
      const report = layout === 'nested' ? JSON.stringify({ status: state }) :
        layout === 'multiline' ? '"status":\n"' + state + '"' : state;
      const output = 'job 52 running\n[INFO] test listing #1 HTTP status: 200; worker #2 ' + report +
        '\njob 52 log: build.log';
      sm.appendMessage(call('poll-' + i));
      sm.appendMessage(result('poll-' + i, layout === 'plain' ? output : JSON.stringify({ output })));
      notes(sm, i + 1);
      sm.appendMessage(user('Next'));
      await session.compact();
    }
    const summary = cuts(sm).at(-1).summary;
    assert.match(summary, /OK[\s\S]*CRASHED[\s\S]*OK/);
    assert.equal(summary.split('CRASHED').length - 1, 1);
  });
}

test('a literal backslash in a mixed result cannot remove an invalidation key', async t => {
  const { sm, session } = await fixture(t);
  sm.appendMessage(user('Observe the queue.'));
  for (let n = 1; n <= 3; n++) {
    sm.appendMessage(call('inspect-' + n));
    sm.appendMessage(result('inspect-' + n, n === 2 ? 'team\\run-30 paused\nrun-31 running' : 'run-30 running'));
    notes(sm, n);
    sm.appendMessage(user('Next'));
    await session.compact();
  }
  assert.match(cuts(sm).at(-1).summary, /run-30 running[\s\S]*run-30 paused[\s\S]*run-30 running/);
});

test('successful structured HTTP listings remain pageable while failed reports stay visible', async t => {
  const { sm, session, search } = await fixture(t, timeout);
  sm.appendMessage(user('Check listings.'));
  const sizes = [];
  for (let n = 1; n <= 30; n++) {
    const output = Array.from({ length: 40 }, (_, i) =>
      '[INFO] test listing #' + (n * 100 + i) + ' {"http":{"status":200}}').join('\n');
    sm.appendMessage(call('listings-' + n));
    sm.appendMessage(result('listings-' + n, output + (n === 1 ? '\n[INFO] test listing #3 {"http":{"status":503}}' : '')));
    notes(sm, n);
    sm.appendMessage(user('Next'));
    const { summary } = await session.compact();
    assert.ok(summary.includes('"status":503'));
    sizes.push(summary.length);
  }
  assert.ok(Math.max(...sizes.slice(15)) - Math.min(...sizes.slice(15)) < 500, JSON.stringify(sizes));
  assert.equal((await search('listing #100 {')).length, 1);
});
