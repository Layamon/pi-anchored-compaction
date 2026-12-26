import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { Attempt } from '../src/attempt.ts';
import { boundedModel } from '../src/pipeline.ts';
import { assistant, fixture, notes, text, user } from './fixture.mjs';

test('a work record survives disk reopen but is invalidated with its source', async t => {
  const { ext, dir } = await fixture(t);
  const sm = SessionManager.create(dir, dir);
  const ctx = { mode: 'tui', sessionManager: sm };
  const prompt = 'Correction: do not send the request.';
  for (const fn of ext.handlers.get('input')) fn({ source: 'interactive', text: prompt }, ctx);
  const source = sm.appendMessage(user(prompt));
  const answer = sm.appendMessage(assistant(text('The mailbox is only a hypothesis.')));
  const res = await ext.handlers.get('turn_end')[0]({ entries: [], messageEntryId: answer, toolResultEntryIds: [] }, ctx);
  const [entry] = res.entries;
  assert.doesNotMatch(JSON.stringify(entry.data), /mailbox|send the request/);
  sm.appendCustomEntry(entry.customType, entry.data);
  sm.appendCompaction('Notes', null, 10000);
  const reopened = SessionManager.open(sm.getSessionFile());
  const query = async tag => {
    const out = await ext.tools.get('anchored_work').definition.execute('demo', { query: tag }, undefined, undefined, { sessionManager: reopened });
    return JSON.parse(out.content[0].text).matches;
  };
  assert.equal((await query('hypothesis'))[0].id, answer);
  assert.equal((await query('correction'))[0].id, source);
  const leaf = reopened.getLeafId();
  reopened.appendContextEdit(source, null);
  assert.deepEqual(await query(''), []);
  reopened.branch(leaf);
  assert.equal((await query('')).length, 2);
});

test('later model calls share the original deadline', async t => {
  const attempt = new Attempt();
  let now = attempt.started;
  t.mock.method(performance, 'now', () => now);
  const step = () => boundedModel(attempt, new AbortController().signal, async (_, ms) => ms);
  assert.equal(await step(), 45000);
  now += 40000;
  assert.equal(await step(), 5000);
  now += 5000;
  await assert.rejects(step(), /timeout/);
});

// The SDK drives the real first-overflow decision. Substitute the interrupted
// answer, risk provider and continuation, not Pi's compaction state machine.
for (const fault of ['timeout', 'network', 'unsafe', 'cancel']) {
  test(`first overflow: ${fault}`, async t => {
    const { sm, session, requests } = await fixture(t, async () => {
      if (fault === 'timeout') {
        queueMicrotask(() => t.mock.timers.tick(45000));
        return new Promise(() => {});
      }
      if (fault === 'unsafe') return { unsafe: true, keep: [], defer: [] };
      if (fault === 'cancel') session.abortCompaction();
      throw Error('network unavailable');
    });
    if (fault === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    let resumed = 0;
    const outcomes = [];
    session.subscribe(event => {
      if (event.type === 'compaction_end') outcomes.push([event.reason, event.willRetry]);
    });
    session.agent.prompt = async () => {
      sm.appendMessage(user('Do not publish.'));
      notes(sm);
      sm.appendMessage(user('Inspect only.'));
      const partial = assistant(text('UNFINISHED_ANSWER'));
      // Pi ignores length errors from a model other than the selected one.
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
      assert.match(summary, /no model verdict/);
      assert.match(summary, /Do not publish/);
      assert.doesNotMatch(summary, /UNFINISHED_ANSWER/);
    };
    await session._startRun({ messageType: 'user', prompt: 'example', images: [] });
    const retry = ['network', 'timeout'].includes(fault);
    assert.deepEqual(outcomes, [['overflow', retry]]);
    assert.equal(requests.length, 1);
    assert.equal(resumed, Number(retry));
    assert.equal(sm.getBranch().filter(e => e.type === 'compaction').length, Number(retry));
  });
}
