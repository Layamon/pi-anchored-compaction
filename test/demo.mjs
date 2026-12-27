import assert from 'node:assert/strict';
import { correction, fixture, notes, scenario, user } from './fixture.mjs';

const cleanup = [];
try {
  const { sm, session, requests, search, read } = await fixture({ after: fn => cleanup.push(fn) });
  const { source } = scenario(sm);
  const lengths = [];
  for (let cycle = 1; cycle <= 30; cycle++) {
    if (cycle > 1) {
      notes(sm, cycle);
      sm.appendMessage(user('Continue'));
    }
    const cut = await session.compact();
    const summary = cut.summary;
    lengths.push(summary.length);
    assert.doesNotMatch(summary, /\[compactionSummary ·/);
    assert.equal(summary.split('run-73 running').length, 2);
    assert.equal(cut.details.anchored.diagnostics.reason, 'verified');
    assert.equal(cut.details.anchored.diagnostics.extractive.indexed, 1);
    assert.equal(requests.length, cycle);
    for (const needle of [correction, 'run-73 running', 'outcome unknown']) assert.ok(summary.includes(needle));
    assert.doesNotMatch(summary, /PUBLISH_NOW|OMITTED_REQUEST|detail-1:/);
    assert.equal(summary.split('### Anchored · recovery').length - 1, 1);
    const [hit] = await search('detail-1:');
    assert.equal(hit.id, source);
    assert.match(await read(hit.ticket), /detail-1: plum, lime, fig/);
  }
  const stable = lengths.slice(9);
  assert.ok(Math.max(...stable) - Math.min(...stable) < 100);
  console.log('30 checkpoints, 30 scripted risk calls, no background model');
  console.log('30/30: correction, running job and unknown operation visible');
  console.log('30/30: omitted detail recovered from its original tool result');
  console.log('0/30: superseded or omitted request in checkpoint');
  console.log('Checkpoint lengths at cuts 1, 10 and 30:', lengths[0], lengths[9], lengths[29]);
} finally {
  for (const fn of cleanup.reverse()) await fn();
}
