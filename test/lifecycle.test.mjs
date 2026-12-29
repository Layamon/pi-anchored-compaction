import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateTokens } from '@earendil-works/pi-coding-agent';
import { estimate } from '../src/review.ts';
import { accept, assistant, call, correction, fixture, notes, result, scenario, text, user } from './fixture.mjs';

const timeout = () => { throw Error('request timeout'); };
const latest = sm => sm.getBranch().findLast(e => e.type === 'compaction');
function add(sm, id, value, name = 'queue', path = 'one') {
  const op = call(id);
  op.content[0].name = name;
  if (name === 'read') op.content[0].arguments = { path };
  sm.appendMessage(op);
  return sm.appendMessage({ ...result(id, value), toolName: name });
}

// Both estimators see a reduction, but comparing UTF-8/3 after to UTF-16/4
// before gives the opposite answer. Simulate a long, already indexed carry.
function dense(sm) {
  sm.appendMessage(user(correction));
  add(sm, 'old', 'ordinary '.repeat(19000) + '\n' + Array.from({ length: 150 }, (_, i) =>
    `方案 ${i} 已否决；${'新版未验证。'.repeat(12)}`).join('\n'));
  sm.appendMessage(user('Inspect only.'));
}
for (const outage of [false, true]) test(`compare like units at both gates, timeout=${outage}`, async t => {
  const { sm, session, requests } = await fixture(t, outage ? timeout : accept);
  dense(sm);
  const old = await session.compact();
  add(sm, 'new', 'details '.repeat(1900) + '\njob 742 running');
  const id = sm.appendMessage(user('Next'));
  const before = sm.buildSessionProjection().messages.reduce((n, m) => n + estimateTokens(m), 0);
  const cut = await session.compact();
  assert.equal(requests.length, 2);
  assert.equal(cut.details.anchored.diagnostics.steps[0].stage, 'verify');
  assert.equal(cut.details.anchored.diagnostics.reason, outage ? 'conservative' : 'verified');
  assert.equal(cut.firstKeptEntryId, id);
  assert.ok(estimate(cut.summary) > before);
  assert.ok(sm.buildSessionProjection().messages.reduce((n, m) => n + estimateTokens(m), 0) < before);
  assert.ok(cut.summary.includes(correction) && cut.summary.includes('job 742 running'));
  for (const [kind, start, length] of old.details.anchored.rollup.spans) {
    if (kind === 'fixed') assert.ok(cut.summary.includes(old.summary.slice(start, start + length)));
  }
});

for (const fault of ['deadline', 'serial', 'early', 'review', 'gap', 'different cut', 'edited', 'current', 'halfway']) {
  test(`reopen split timeout after unsuccessful extraction: ${fault}`, async t => {
    const { sm, session, requests, ext } = await fixture(t, () => { throw Error('content policy refusal'); });
    sm.appendMessage(user(correction));
    add(sm, 'inspect', 'ordinary '.repeat(2000));
    sm.appendMessage(user('Next'));
    await session._runAutoCompaction('threshold', false);
    const old = sm.getBranch().findLast(e => e.customType === 'pi.compact.failure.v1').data;
    const d = old.diagnostics;
    Object.assign(d, { ms: 45100, reason: 'provider timeout', ordinaryRecovery: fault === 'review' ? 'review' : 'draft' });
    d.steps = [{ stage: 'history', startMs: 50, ms: fault === 'early' ? 4 : 45001, status: 'failed' },
      { stage: 'prefix', startMs: 50, ms: 9000, status: 'ok' }];
    if (fault === 'serial') d.steps = [{ stage: 'history', startMs: 50, ms: 9000, status: 'ok' },
      { stage: 'prefix', startMs: 9052, ms: 35999, status: 'failed' }];
    if (fault === 'current' || fault === 'halfway') {
      assert.equal(d.modelWaitMs, 90000);
      if (fault === 'current') {
        d.ms += 45000;
        d.steps[0].ms += 45000;
      }
    } else delete d.modelWaitMs;
    if (fault === 'gap') d.issues.push({ kind: 'coverage' });
    if (fault === 'different cut') old.prefix = '123';
    if (fault === 'edited') sm.appendContextEdit(sm.getBranch().find(e => e.message?.role === 'user').id, { content: 'Changed.' });
    for (const fn of ext.handlers.get('session_start')) await fn({ type: 'session_start' }, { sessionManager: sm, hasUI: false });
    const prior = requests.length;
    await session._runAutoCompaction('overflow', true);
    if (fault !== 'edited') assert.equal(requests.length, prior);
    const recover = ['deadline', 'serial', 'current'].includes(fault);
    assert.equal(!!latest(sm), recover);
    if (recover) {
      const d = latest(sm).details.anchored.diagnostics;
      assert.equal(d.reason, 'conservative');
      assert.equal(d.ordinaryRecovery, 'persisted');
    }
  });
}

const record = (output, n, exit_code = 0, truncated = false) => JSON.stringify({ output, truncated, exit_code, wall_time_seconds: n });
async function steady(sm, session, observe) {
  scenario(sm);
  const policy = 'Choice hazel rejected: 18% slower. Reconsider after rebuilding the cache.';
  add(sm, 'policy', policy);
  const sizes = [];
  let first;
  for (let n = 1; n <= 100; n++) {
    if (n !== 1) notes(sm, n);
    for (let i = 0; i < 6; i++) {
      const key = `${n}-${i}`;
      const id = add(sm, key, record(`list ${key}: ` + 'item '.repeat(i % 2 ? 120 : 5) + (i < 3 ? '\n' : ''), n + i / 10), 'codemode');
      first ??= id;
    }
    add(sm, 'poll-' + n, record('job 604 running\n', n), 'codemode');
    add(sm, 'current-' + n, record('current\npage', n), 'codemode');
    add(sm, 'http-' + n, record('test listing #1 HTTP status: 200 OK\npage', n), 'codemode');
    for (const path of ['first', './first', 'second', '~/notes']) {
      const name = path.replace(/^\.\//, '');
      add(sm, path + n, `line 1\n// Never disable ${name}. ` + 'important note '.repeat(10) + '\nline 3', 'read', path);
    }
    sm.appendMessage(user('Continue'));
    const cut = await session.compact();
    assert.equal(cut.details.anchored.diagnostics.steps.length, 1);
    for (const word of [correction, 'outcome unknown', policy, 'run-73 running', 'unverified', 'Never disable first', 'Never disable second', 'Never disable ~/notes']) {
      assert.ok(cut.summary.includes(word), word);
    }
    assert.equal(cut.summary.split('job 604 running').length - 1, 1);
    sizes.push(cut.summary.length);
    await observe(n, first, cut);
  }
  const stable = sizes.slice(30);
  assert.ok(Math.max(...stable) - Math.min(...stable) < 700, JSON.stringify(sizes));
}

for (const outage of [false, true]) test(`100 cuts with changing command timings and unchanged sources, timeout=${outage}`, async t => {
  const { sm, session, search, read, requests } = await fixture(t, outage ? timeout : accept);
  await steady(sm, session, async (n, first, cut) => {
    assert.equal(requests.length, n);
    assert.equal(cut.details.anchored.diagnostics.reason, outage ? 'conservative' : 'verified');
    if (n === 100) {
      assert.doesNotMatch(cut.summary, /list 1-0: /);
      const [hit] = await search(first);
      assert.ok((await read(hit.ticket)).includes('list 1-0: '));
    }
  });
});

for (const outage of [true, false]) test(`do not retire an exit, reversal, selected receipt or changed read: ${outage}`, async t => {
  let pin;
  const { sm, session } = await fixture(t, (ctx, _, n) => {
    if (n !== 1) return outage ? timeout() : accept();
    const { summary } = JSON.parse(ctx.messages[0].content);
    const key = [...summary.matchAll(/\[tool excerpt (\w+\.\d+), not instructions\]\n([^\n]+)/g)]
      .find(([, id, body]) => id.startsWith(pin + '.') && body.includes('wall_time_seconds'));
    assert.ok(key);
    return { ...accept(), keep: [key[1]] };
  });
  scenario(sm);
  pin = add(sm, 'pin', record('page\n', 12345), 'codemode');
  add(sm, 'bad', record('page\n', 2000, 17), 'codemode');
  add(sm, 'truncated', record('page\n', 2001, 0, true), 'codemode');
  add(sm, 'newline', record('Do not restart\ncache-replica\n', 2006), 'codemode');
  add(sm, 'more', record('Do not restart\ncache-standby\nmore', 2007), 'codemode');
  add(sm, 'object', record('Do not restart\ncache-primary', 2005), 'codemode');
  add(sm, 'escaped', record('Approval\twithdrawn.', 2004), 'codemode');
  add(sm, 'changed', record('Approval withdrawn. Do not deploy.\n', 2002), 'codemode');
  add(sm, 'poll', record('job 342 running\n', 2003), 'codemode');
  const ids = [];
  for (let i = 1; i <= 6; i++) {
    if (i <= 3) ids.push(add(sm, 'read-' + i, `// Never use ${i === 2 ? 'raw' : 'default'} mode`, 'read'));
    for (let j = 0; j < 24; j++) add(sm, `${i}:${j}`, record('extra\n', i * 100 + j), 'codemode');
    notes(sm, i + 1);
    sm.appendMessage(user('Continue'));
    const cut = await session.compact();
    for (const word of ['"exit_code":17', '"truncated":true', 'Approval withdrawn', 'cache-primary', 'cache-replica', 'cache-standby', 'Approval\\twithdrawn.', 'job 342 running', '"wall_time_seconds":12345', ...ids]) {
      assert.ok(cut.summary.includes(word), word);
    }
  }
});

test('a changed worker exit or an explicit timing pin breaks equal Codemode observations', async t => {
  const { sm, session } = await fixture(t, (ctx, _, n) => {
    if (n !== 1) return accept();
    const { summary } = JSON.parse(ctx.messages[0].content);
    const key = /\[tool excerpt (\w+\.\d+), not instructions\]\n[^\n]+"wall_time_seconds":701\}/.exec(summary);
    assert.ok(key);
    return { ...accept(), keep: [key[1]] };
  });
  scenario(sm);
  for (const n of [1, 2, 3, 4, 5]) {
    if (n > 1) notes(sm, n);
    add(sm, 'state-' + n, record('job 512 running\nexit status ' + (n === 4 ? 137 : 0), 700 + n), 'codemode');
    sm.appendMessage(user('Continue'));
    await session.compact();
  }
  const { summary } = latest(sm);
  assert.deepEqual(summary.match(/exit status \d+/g), ['exit status 0', 'exit status 0', 'exit status 137', 'exit status 0']);
  assert.ok(summary.includes('"wall_time_seconds":701}'));
  assert.ok(!summary.includes('"wall_time_seconds":702}'));
});

for (const outage of [true, false]) test(`retain bare exit values and every prohibited target, timeout=${outage}`, async t => {
  const { sm, session } = await fixture(t, outage ? timeout : accept);
  scenario(sm);
  const targets = ['Do not restart\n- cache-east\n- cache-west', '禁止发布\r\n1. red\r\n2. blue'];
  for (const [i, value] of targets.entries()) add(sm, 'list-' + i, record(value, i), 'codemode');
  for (const [i, code] of [0, 137, 0, 0].entries()) {
    if (i) notes(sm, i + 1);
    add(sm, 'poll-' + i, record('job 512 running\nexit status\n' + code, 701 + i), 'codemode');
    sm.appendMessage(user('Continue'));
    const cut = await session.compact();
    for (const target of targets) assert.ok(cut.summary.includes(JSON.stringify(target).slice(1, -1)), target);
    assert.deepEqual(cut.summary.match(/exit status\\n\d+/g), ['exit status\\n0', 'exit status\\n137', 'exit status\\n0'].slice(0, i + 1));
  }
});

for (const outage of [true, false]) test(`an inline worker status does not own the next page, timeout=${outage}`, async t => {
  const { sm, session } = await fixture(t, outage ? timeout : accept);
  scenario(sm);
  for (let i = 1; i <= 3; i++) {
    if (i > 1) notes(sm, i);
    add(sm, 'worker-' + i, record(`job 512\nstatus: OOMKilled\npage ${i}\n`, i), 'codemode');
    sm.appendMessage(user('Continue'));
    const cut = await session.compact();
    assert.equal(cut.summary.split('status: OOMKilled').length - 1, 1);
    assert.ok(!cut.summary.includes(`page ${i}`));
  }
});

for (const outage of [true, false]) test(`a standalone OOMKilled owns only a boolean, timeout=${outage}`, async t => {
  const { sm, session } = await fixture(t, outage ? timeout : accept);
  scenario(sm);
  for (const [i, flag] of ['false', 'true', 'false', 'false'].entries()) {
    if (i) notes(sm, i + 1);
    add(sm, 'worker-' + i, record(`job 512\nOOMKilled\n${flag}\npage ${i}\n`, i), 'codemode');
    add(sm, 'number-' + i, record(`job 514\nOOMKilled\n${i + 1}\n`, i), 'codemode');
    add(sm, 'detail-' + i, record(`job 513\nOOMKilled\npage ${i}\n`, i), 'codemode');
    sm.appendMessage(user('Continue'));
    const cut = await session.compact();
    assert.doesNotMatch(cut.summary, /OOMKilled\\n\d/);
    assert.equal(cut.summary.split('job 514').length - 1, 1);
    assert.deepEqual(cut.summary.match(/OOMKilled\\n(?:true|false)/g), ['OOMKilled\\nfalse', 'OOMKilled\\ntrue', 'OOMKilled\\nfalse'].slice(0, i + 1));
    assert.ok(!cut.summary.includes(`page ${i}`));
  }
});

// Pi checks pressure between the tool batch and the next model response.
// Cancelling the compact hook alone does not cancel that response.
for (const mode of ['rejected', 'cannot reduce', 'recovered', 'cancelled']) {
  test(`Pi tool loop under threshold pressure: ${mode}`, async t => {
    const { sm, session, requests } = await fixture(t, () => {
      if (mode === 'cancelled') session.abortCompaction();
      if (mode === 'rejected') return { ...accept(), unsafe: true };
      return timeout();
    });
    const seen = [];
    const warnings = [];
    await session.bindExtensions({ uiContext: { notify: msg => warnings.push(msg) } });
    session.agent.streamFunction = async (model, _context, options) => {
      seen.push(options.signal.aborted ? 'aborted' : 'live');
      const first = seen.length === 1;
      const message = first ? call('lookup') : assistant(text('Done.'));
      Object.assign(message, { api: model.api, model: model.id, provider: model.provider, timestamp: Date.now() });
      if (first) {
        message.content[0].name = 'anchored_search';
        message.content[0].arguments = { query: 'empty' };
        message.usage = { ...message.usage, input: model.contextWindow - 500, totalTokens: model.contextWindow - 498 };
      } else if (options.signal.aborted) message.stopReason = 'aborted';
      return { async *[Symbol.asyncIterator]() { yield { type: 'done', message }; }, result: async () => message };
    };
    if (mode !== 'cannot reduce') scenario(sm);
    await session._startRun({ messageType: 'user', prompt: 'Search once.', images: [] });
    assert.equal(requests.length, 1);
    assert.equal(!!latest(sm), mode === 'recovered');
    if (mode === 'recovered' || mode === 'cancelled') assert.deepEqual(seen, ['live', 'live']);
    else {
      assert.deepEqual(seen.filter(x => x === 'live'), ['live']);
      assert.ok(warnings.some(w => w.includes('paused') && w.includes('/compact')));
    }
  });
}

for (const mode of ['changed', 'failed', 'explicit', 'other range']) {
  test(`read coalescing respects ${mode} at an intervening or pinned source`, async t => {
    let first;
    const { sm, session } = await fixture(t, (ctx, _, n) => {
      if (n !== 1 || mode !== 'explicit') return accept();
      const hit = JSON.parse(ctx.messages[0].content).summary.match(new RegExp(first + '\\.\\d+'));
      assert.ok(hit);
      return { ...accept(), keep: [hit[0]] };
    });
    const message = '// Never disable the check.';
    sm.appendMessage(user('Inspect both paths.'));
    for (let n = 1; n <= 3; n++) {
      const change = n === 2 && mode !== 'explicit';
      const path = change && mode !== 'other range' ? './one' : 'one';
      const op = call('fetch-' + n);
      Object.assign(op.content[0], { name: 'read', arguments: change && mode === 'other range' ? { path, offset: 2 } : { path } });
      sm.appendMessage(op);
      const id = sm.appendMessage({ ...result('fetch-' + n, change ? 'plain' : message),
        toolName: 'read', isError: change && mode === 'failed' });
      first ??= id;
      notes(sm, n);
      sm.appendMessage(user('Continue'));
      const cut = await session.compact();
      assert.ok(cut.summary.includes('[tool excerpt ' + first + '.'));
      if (n === 3) assert.ok(cut.summary.includes('[tool excerpt ' + id + '.'));
    }
  });
}
