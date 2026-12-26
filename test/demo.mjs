import assert from 'node:assert/strict';
import { correction, fixture, notes, scenario, user } from './fixture.mjs';

const cleanup = [];
try {
  const { sm, session, requests, search, read } = await fixture({ after: fn => cleanup.push(fn) });
  const { source } = scenario(sm);
  let summary;
  for (let cycle = 1; cycle <= 10; cycle++) {
    if (cycle > 1) {
      notes(sm, cycle);
      sm.appendMessage(user('Continue'));
    }
    const cut = await session.compact();
    summary = cut.summary;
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
  console.log('10 checkpoints, 10 scripted risk calls, no background model');
  console.log('10/10: correction, running job and unknown operation visible');
  console.log('10/10: omitted detail recovered from its original tool result');
  console.log('0/10: superseded or omitted request in checkpoint');
} finally {
  for (const fn of cleanup.reverse()) await fn();
}
