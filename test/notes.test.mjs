import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { localPages, registerNotes } from '../src/notes.ts';
import { fixture, scenario, user } from './fixture.mjs';

async function setup(t) {
  const env = await fixture(t);
  const { dir, sm } = env;
  const index = join(dir, 'mock-index.json');
  const page = 'manuals/citrus.md';
  const terms = ['inspection', 'box-20', '柑橘'];
  mkdirSync(join(dir, 'manuals'));
  writeFileSync(join(dir, page), 'PRIVATE_SYNTHETIC_BODY');
  const write = topics => writeFileSync(index, JSON.stringify({ topics }));
  write([{ terms, pages: [page] }]);
  const lookup = () => localPages(sm.getBranch(), index);
  t.after(() => { delete process.env.PI_ANCHORED_INDEX; });
  return { ...env, index, page, terms, lookup, write };
}

test('no index by default; explicit local index gives a generic hint only', async t => {
  const { sm, session, index, page, requests, dir } = await setup(t);
  scenario(sm);
  assert.deepEqual(await localPages(sm.getBranch()), []);
  process.env.PI_ANCHORED_INDEX = index;
  const cut = await session.compact();
  assert.equal(requests.length, 1);
  assert.match(cut.summary, /\/anchored-notes/);
  const serialized = JSON.stringify([requests, cut, sm.getBranch()]);
  for (const privateValue of ['PRIVATE_SYNTHETIC_BODY', 'mock-index.json', page, 'box-20', dir]) {
    assert.ok(!serialized.includes(privateValue));
  }
  let command;
  registerNotes({ registerCommand(name, spec) { assert.equal(name, 'anchored-notes'); command = spec; } });
  const notifications = [];
  const ctx = { mode: 'tui', hasUI: true, sessionManager: sm, ui: { notify: s => notifications.push(s) } };
  await command.handler('', { ...ctx, mode: 'rpc' });
  assert.deepEqual(notifications, []);
  await command.handler('', ctx);
  assert.ok(notifications[0].includes(page));
  assert.ok(!notifications[0].includes(dir));
  unlinkSync(join(dir, page));
  await command.handler('', ctx);
  assert.ok(!notifications[1].includes(page));
  assert.equal(requests.length, 1);
});

test('match current task only, honoring replacements, omissions and branch changes', async t => {
  const { sm, lookup, page } = await setup(t);
  const start = sm.appendMessage(user('inspect box-20'));
  assert.deepEqual(await lookup(), [page]);
  sm.appendMessage(user('continue'));
  assert.deepEqual(await lookup(), [page]);
  const last = sm.appendMessage(user('inspect box-200'));
  assert.deepEqual(await lookup(), []);
  sm.appendContextEdit(last, { content: '只读检查柑橘计划' });
  assert.deepEqual(await lookup(), [page]);
  sm.appendContextEdit(last, null);
  assert.deepEqual(await lookup(), []);
  sm.branch(start);
  sm.appendMessage(user('Different topic'));
  assert.deepEqual(await lookup(), []);
});

test('ignore malformed, ambiguous, oversized or missing indexes and out-of-root pages', async t => {
  const { sm, index, page, lookup, write, terms, dir } = await setup(t);
  sm.appendMessage(user('inspection'));
  const row = { terms, pages: [page] };
  write([row, row]);
  assert.deepEqual(await lookup(), []);
  for (const invalid of ['../manual.md', '/absolute.md', 'missing.md', 'manuals/../citrus.md', 'not.txt', 'escape\n.md']) {
    write([{ terms, pages: [invalid] }]);
    assert.deepEqual(await lookup(), []);
  }
  if (process.platform !== 'win32') {
    symlinkSync(join(dir, page), join(dir, 'link.md'));
    write([{ terms, pages: ['link.md'] }]);
    assert.deepEqual(await lookup(), []);
  }
  writeFileSync(index, ' '.repeat(65536) + JSON.stringify({ topics: [row] }));
  assert.deepEqual(await lookup(), []);
  writeFileSync(index, '{');
  assert.deepEqual(await lookup(), []);
  unlinkSync(index);
  assert.deepEqual(await lookup(), []);
});

test('a broken optional index does not block a checkpoint or authorize omission', async t => {
  const { sm, session, index } = await setup(t);
  scenario(sm);
  process.env.PI_ANCHORED_INDEX = index;
  writeFileSync(index, '{}');
  const cut = await session.compact();
  assert.doesNotMatch(cut.summary, /anchored-notes/);
  assert.match(cut.summary, /outcome unknown/);
  assert.match(cut.summary, /publishing is revoked/);
});
