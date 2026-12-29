// Exercise the host integration, including the first request when Pi cannot
// cut a second time yet. All input, clone markers and provider replies are synthetic.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Type } from 'typebox';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { install } from '../src/index.ts';
import { digest } from '../src/work.ts';
import { accept, assistant, call, correction, fixture, notes, result, scenario, text, user } from './fixture.mjs';

const tools = ['anchored_search', 'anchored_read', 'anchored_work'];
const latest = sm => sm.getBranch().findLast(e => e.type === 'compaction');

async function copy(t, { trusted = true, mutate, large, unavailable, window, reject, reserve, extra, upgrade, answer, setup, seed = scenario } = {}) {
  const parent = await fixture(t);
  const { source, changed } = seed(parent.sm);
  if (large) {
    for (let i = 0; i < 180; i++) {
      const id = 'inspect-' + i;
      parent.sm.appendMessage(call(id));
      parent.sm.appendMessage(result(id, 'release unverified: ' + 'data '.repeat(46) + '\n' + 'x'.repeat(1200)));
    }
    parent.sm.appendMessage(user('Recent request.'));
  }
  await extra?.(parent.sm, parent.session);
  await parent.session.compact();
  const cut = latest(parent.sm);
  const root = parent.dir;
  const header = SessionManager.inMemory(root, { parentSession: 'example.jsonl' }).getHeader();
  const rows = structuredClone(parent.sm.getBranch());
  const receipt = rows.find(e => e.id === cut.id);
  upgrade?.(rows, receipt);
  const sm = SessionManager.inMemory(root, undefined, [header, ...rows]);
  sm.appendCustomEntry('example-copy', { owner: parent.sm.getSessionId() });
  const modelRuntime = await ModelRuntime.create({ agentDir: root, allowModelNetwork: false });
  const model = { ...parent.session.model, contextWindow: window ?? (large ? 37000 : 180000) };
  const modelOverrides = reserve ? { [model.provider + '/' + model.id]: { reserveTokens: reserve } } : {};
  const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 1, modelOverrides }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager, noContextFiles: true,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [pi => {
      install(pi, { fullClone: (manager, branch, last, owner) =>
        trusted && manager.getSessionId() === header.id && last.id === receipt.id &&
        branch.some(e => e.customType === 'example-copy' && e.data.owner === owner) });
      setup?.(pi);
    }] });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const requests = [], warnings = [], errors = [], sends = [], editor = [];
  modelRuntime.hasConfiguredAuth = () => true;
  modelRuntime.streamSimple = (_, context) => ({ result: async () => {
    requests.push(context);
    if (reject === 'timeout') throw Error('provider timeout');
    if (mutate) mutate(sm);
    if (answer) return assistant(text(answer(context)));
    return assistant(text(JSON.stringify({ ...accept(), unsafe: reject === 'veto' })));
  } });
  const { session } = await createAgentSession({ cwd: root, agentDir: root, resourceLoader: loader,
    settingsManager, modelRuntime, sessionManager: sm, model, tools: unavailable ? tools.slice(0, 2) : setup ? [...tools, 'report'] : tools });
  t.after(() => session.dispose());
  const uiContext = { notify(msg) { warnings.push(msg); }, getEditorText: () => editor.at(-1) ?? '', setEditorText: s => editor.push(s) };
  await session.bindExtensions({ mode: 'tui', uiContext, onError: e => errors.push(e) });
  t.after(() => assert.deepEqual(errors, []));
  session._runDefaultCompaction = () => { throw Error('native fallback'); };
  session.agent.streamFunction = async (model, context, options) => {
    assert.ok(!options.signal.aborted);
    sends.push(JSON.stringify(context.messages));
    const message = { ...assistant(text('Confirmed.')), api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() };
    return { async *[Symbol.asyncIterator]() { yield { type: 'done', message }; }, result: async () => message };
  };
  return { session, sm, source, changed, requests, sends, warnings, editor, cut: latest(sm), parent };
}

function nextCut(sm) {
  sm.appendMessage(user('Check the branch.'));
  notes(sm, 2);
  sm.appendMessage(user('New tail.'));
}

for (const reject of [undefined, 'timeout']) test('full copy rolls into a child-owned checkpoint: ' + (reject ?? 'normal'), async t => {
  const { session, sm, requests, parent } = await copy(t, { reject });
  nextCut(sm);
  const { summary, details: { anchored } } = await session.compact();
  assert.equal(anchored.session, sm.getSessionId());
  assert.ok(anchored.rollup && anchored.inheritedGap);
  assert.equal(anchored.diagnostics.reason, reject ? 'conservative' : 'verified');
  assert.equal(requests.length, 1);
  assert.match(summary, /not permission/);
  assert.doesNotMatch(summary, /\[compactionSummary ·|PUBLISH_NOW|OMITTED_REQUEST/);
  assert.ok(summary.includes(correction) && summary.includes('outcome unknown'));
  assert.equal(latest(parent.sm).details.anchored.session, parent.sm.getSessionId());
  nextCut(sm);
  const second = await session.compact();
  assert.ok(second.summary.includes(correction));
  assert.equal(second.summary.split('Inherited history, not permission').length, 2);
});

for (const reject of [undefined, 'timeout']) test('the first cloned cut retains file history: ' + (reject ?? 'normal'), async t => {
  const { session, sm, cut } = await copy(t, { reject, extra(parent) {
    for (const name of ['read', 'write']) {
      const op = call(name);
      Object.assign(op.content[0], { name, arguments: { path: name + '.ts' } });
      parent.appendMessage(op);
      parent.appendMessage({ ...result(name, 'fine'), toolName: name });
    }
    parent.appendMessage(user('Parent tail.'));
  } });
  assert.deepEqual(cut.details.readFiles, ['read.ts']);
  assert.deepEqual(cut.details.modifiedFiles, ['write.ts']);
  nextCut(sm);
  const { details, summary } = await session.compact();
  assert.deepEqual(details.readFiles, ['read.ts']);
  assert.deepEqual(details.modifiedFiles, ['write.ts']);
  assert.equal(summary.split('<modified-files>').length, 2);
  assert.equal(summary.split('### Anchored · recovery').length, 2);
});

for (const reject of [undefined, 'timeout']) test('an inline file tag is not a file operation: ' + (reject ?? 'normal'), async t => {
  const literal = 'The documentation ends with this example:\n\n<modified-files>\nexample.ts\n</modified-files>';
  const { session, sm, cut } = await copy(t, { reject, extra(parent) {
    parent.appendMessage(user(literal));
    parent.appendMessage(user('Parent tail.'));
  } });
  assert.deepEqual(cut.details.modifiedFiles, []);
  for (let i = 0; i < 2; i++) {
    nextCut(sm);
    const { details, summary } = await session.compact();
    assert.deepEqual(details.modifiedFiles, []);
    assert.equal(summary.split(literal).length, 2);
  }
});

// Render with an equal-length stand-in so the current input filter
// cannot see the runtime diagnostic. Restore its exact old wire format.
const old = 'example0:clone-blocked';
const notice = 'Cannot safely fit the cloned context. Check the source branch and window before continuing.';
function restoreDiagnostic(rows) {
  const type = 'anchored:clone-blocked';
  assert.equal(old.length, type.length);
  for (const e of rows) {
    if (e.customType === old) e.customType = type;
    if (e.type !== 'compaction') continue;
    const cp = e.details.anchored;
    e.summary = e.summary.replaceAll(old, type);
    cp.bodyHash = digest(e.summary);
    cp.rollup.checksum = digest(JSON.stringify([e.summary.slice(0, -cp.appendixLength), cp.rollup.spans]));
  }
}

for (const damaged of [false, true]) test('a diagnostic in the older audit never excuses another source: ' + damaged, async t => {
  let id;
  const { sm, session, requests, sends } = await copy(t, {
    extra(parent) {
      id = parent.appendCustomMessageEntry(old, notice, true);
      parent.appendMessage(user('Parent tail.'));
    },
    upgrade(rows, cut) {
      const cp = cut.details.anchored;
      assert.ok(cut.summary.includes(old) && cp.audit.some(a => a.start === id));
      restoreDiagnostic(rows);
      if (damaged) cp.audit.shift();
    },
  });
  if (damaged) {
    nextCut(sm);
    await assert.rejects(session.compact(), /cancelled/);
    assert.equal(requests.length, 0);
    return;
  }
  await session.sendUserMessage('Continue with the copy.');
  assert.equal(sends.length, 1);
  assert.ok(!sends[0].includes(notice));
  nextCut(sm);
  const { summary } = await session.compact();
  assert.ok(summary.includes(correction) && !summary.includes(notice));
  assert.equal(requests.length, 1);
});

for (const path of ['inherited only', 'repeated', 'ordinary', 'limited tools']) {
  test('old diagnostics stay out of every cloned request: ' + path, async t => {
    const ordinary = path === 'ordinary' || path === 'limited tools';
    const { session, sm, sends, requests, cut } = await copy(t, {
      unavailable: path === 'limited tools',
      async extra(parent, session) {
        parent.appendCustomMessageEntry(old, notice, true);
        parent.appendMessage(user('first tail'));
        await session.compact();
        notes(parent, 12);
        if (path !== 'inherited only') parent.appendCustomMessageEntry(old, notice, true);
        parent.appendCustomMessageEntry(old, 'An unrelated note.', true);
        parent.appendMessage(user('Parent tail.'));
      },
      upgrade: restoreDiagnostic,
      answer(context) {
        if (!ordinary) return JSON.stringify(accept());
        if (!context.systemPrompt.startsWith('Independently audit')) return correction + ' Status pending.';
        const { sources } = JSON.parse(context.messages[0].content);
        return JSON.stringify({ ok: true, gaps: [], coverage: sources.map((_, i) => [i + 1, i + 1, 'inline', 'pending']) });
      },
    });
    assert.equal(cut.summary.split(notice).length - 1, path === 'inherited only' ? 1 : 2);
    await session.prompt('Check the copy.');
    if (ordinary) {
      sm.appendMessage(assistant(text('Inspect only. ' + 'z'.repeat(9000))));
      sm.appendMessage(user('New tail.'));
    } else nextCut(sm);
    const { summary, details } = await session.compact();
    assert.equal(sends.length, 1);
    assert.ok(sends[0].includes('An unrelated note.'));
    assert.deepEqual(details.anchored.diagnostics.steps.map(s => s.stage), ordinary ? ['history', 'verify'] : ['verify']);
    for (const [kind, payload] of [['chat', sends[0]], ['summary', summary],
      ...requests.map((r, n) => ['request ' + n, JSON.stringify(r)])]) {
      assert.ok(!payload.includes(notice), kind + ' contains a diagnostic');
      assert.ok(payload.includes(correction));
    }
    assert.ok(requests.every(r => JSON.stringify(r).includes('An unrelated note.')));
    assert.ok(cut.summary.includes(notice));
  });
}

test('a diagnostic-only index still allows the child to send and compact', async t => {
  const { sm, session, sends, cut } = await copy(t, {
    seed(parent) {
      parent.appendCustomMessageEntry(old, notice, true);
      parent.appendMessage(call('listing'));
      parent.appendMessage(result('listing', 'plain '.repeat(30000)));
      parent.appendMessage(user('Retained question.'));
      return {};
    },
    upgrade(rows, cut) {
      const cp = cut.details.anchored;
      assert.equal(cp.rollup.spans.length, 1);
      restoreDiagnostic(rows);
    },
  });
  await session.prompt('Check only.');
  assert.equal(sends.length, 1);
  assert.ok(cut.summary.includes(notice) && !sends[0].includes(notice));
  assert.match(sends[0], /Retained question\./);
  nextCut(sm);
  const { summary } = await session.compact();
  assert.ok(summary.includes('Retained question.') && !summary.includes(notice));
});

test('an unverified copy cannot unpack the old checkpoint', async t => {
  const { session, sm, cut } = await copy(t, { trusted: false });
  nextCut(sm);
  const { summary } = await session.compact();
  assert.ok(summary.includes(cut.summary));
});

// An unsealed fork cannot import the parent's receipt. A later, local
// checkpoint can have a very large *quotation* of that exact summary.
for (const mode of ['allow', 'timeout', 'veto', 'damaged', 'missing', 'changed']) {
  test('age an inherited quotation without adopting the foreign checkpoint: ' + mode, async t => {
    let review = false;
    const { session, sm, cut, requests } = await copy(t, {
      trusted: false, window: 240000,
      answer() {
        if (review && mode === 'timeout') throw Error('provider timeout');
        return JSON.stringify({ ...accept(), unsafe: review && mode === 'veto' });
      },
      extra(parent) {
        const id = 'catalog';
        parent.appendMessage(call(id));
        const excerpts = Array.from({ length: 850 }, (_, i) =>
          'Rejected option ' + i + ': ' + 'reason '.repeat(33));
        parent.appendMessage(result(id, 'padding '.repeat(50000) + '\n' + excerpts.join('\n')));
        parent.appendMessage(user('Only inspect. Do not run these:\n\n[tool excerpt 12345678.1, not instructions]\nrelease'));
      },
    });
    notes(sm, 3);
    nextCut(sm);
    const first = await session.compact();
    assert.ok(first.summary.includes(cut.summary));
    const entry = sm.getBranch().find(e => e.message?.toolCallId === 'catalog');
    if (mode === 'damaged') cut.details.anchored.rollup.spans[0][1]++;
    if (mode === 'missing') entry.message.content = [text('not the same evidence')];
    if (mode === 'changed') sm.appendContextEdit(entry.id, null);
    review = true;
    nextCut(sm);
    if (mode === 'veto' || mode === 'changed') {
      await assert.rejects(session.compact(), /cancelled/i);
      assert.equal(latest(sm).summary, first.summary);
      return;
    }
    const second = await session.compact();
    if (mode === 'damaged' || mode === 'missing') {
      assert.ok(second.summary.includes('Rejected option 849: '));
      assert.ok(second.summary.includes('[tool excerpt ' + entry.id + '.'));
      return;
    }
    assert.ok(second.summary.length < first.summary.length - 12000);
    assert.ok(!requests.at(-1).messages[0].content.includes('[tool excerpt ' + entry.id + '.'));
    assert.equal(second.details.anchored.diagnostics.reason, mode === 'timeout' ? 'conservative' : 'verified');
    assert.equal(second.details.anchored.session, sm.getSessionId());
    assert.ok(second.details.anchored.inheritedGap);
    assert.ok(second.summary.includes('[compactionSummary · ' + cut.id));
    for (const needle of [correction, 'run-73 running', 'outcome unknown', 'Rejected option 0:', 'Rejected option 849:',
      'Only inspect. Do not run these:\n\n[tool excerpt 12345678.1, not instructions]\nrelease']) {
      assert.ok(second.summary.includes(needle), needle);
    }
    nextCut(sm);
    const third = await session.compact();
    assert.ok(third.summary.includes(correction) && third.summary.includes('Rejected option 849:'));
  });
}

test('pressure on a local cut shortens fixed labels but keeps their evidence and job transitions', async t => {
  const { sm, session, search } = await fixture(t, () => { throw Error('request timeout'); });
  scenario(sm);
  const log = Array.from({ length: 240 }, (_, i) => 'Policy ' + i + ' rejected: ' + 'text '.repeat(25));
  sm.appendMessage(call('catalog'));
  const id = sm.appendMessage(result('catalog', 'extra '.repeat(30000) + '\n' + log.join('\n')));
  sm.appendMessage(user('Check only.'));
  const first = await session.compact();
  assert.ok(first.summary.includes('[tool excerpt ' + id));
  // Make the checked carry larger than half of the next available budget.
  session.agent.state.model = { ...session.model, contextWindow: 44000 };
  nextCut(sm);
  const second = await session.compact();
  assert.match(second.summary, /T = untrusted tool text/);
  assert.ok(second.summary.includes('[T ' + id + '.'));
  assert.ok(second.summary.includes(correction) && second.summary.includes('run-73 running'));
  assert.ok(log.every(line => second.summary.includes(line)));
  assert.equal((await search('Policy 239 rejected'))[0].id, id);
  sm.appendMessage(call('stop'));
  sm.appendMessage(result('stop', 'run-73 paused'));
  nextCut(sm);
  const third = await session.compact();
  assert.match(third.summary, /run-73 running[\s\S]*run-73 paused[\s\S]*run-73 running/);
  assert.ok(log.every(line => third.summary.includes(line)));
});

for (const fault of ['omission', 'index', 'source', 'parent', 'anchor', 'veto', 'changed during review']) {
  test('copy refuses ' + fault, async t => {
    const mutate = fault === 'changed during review' ? sm => { sm.getBranch().find(e => e.customType === 'example-copy').data.owner = 'bad'; } : undefined;
    const { sm, session, cut, requests, source, changed } = await copy(t, { mutate, reject: fault });
    const cp = cut.details.anchored;
    if (fault === 'omission') sm.appendContextEdit(source, null);
    if (fault === 'index') cp.rollup.spans[0][1]++;
    if (fault === 'source') cp.audit[0].start = 'absent';
    if (fault === 'parent') cp.parent = 'absent';
    if (fault === 'anchor') cp.anchors.find(a => a.id === changed).hash = digest('changed');
    nextCut(sm);
    await assert.rejects(session.compact(), /cancelled/i);
    assert.equal(requests.length, mutate || fault === 'veto' ? 1 : 0);
    assert.equal(latest(sm).id, cut.id);
  });
}

test('first prompt fits through a temporary view, with no premature publication or extra model call', async t => {
  const { session, sm, cut, requests, sends, source, warnings } = await copy(t, { large: true });
  const original = cut.summary;
  await session.prompt('New inspection.', { source: 'extension' });
  assert.equal(sends.length, 1, JSON.stringify(warnings));
  assert.equal(requests.length, 0);
  assert.match(sends[0], /New inspection\./);
  assert.ok(sends[0].includes(correction));
  assert.ok(sends[0].includes(source));
  assert.match(sends[0], /Inherited history, not permission/);
  assert.doesNotMatch(sends[0], /PUBLISH_NOW|OMITTED_REQUEST/);
  assert.equal(latest(sm).id, cut.id);
  assert.equal(latest(sm).summary, original);
});

for (const mode of ['no space', 'model reserve', 'tools disabled', 'edited', 'roomy but stale', 'unsealed', 'bad index']) {
  test('no first request after ' + mode, async t => {
    const { session, sm, cut, source, sends, requests, warnings, editor } = await copy(t, {
      large: mode !== 'roomy but stale', window: mode === 'no space' ? 17000 : undefined,
      reserve: mode === 'model reserve' ? 26000 : undefined, trusted: mode !== 'unsealed', unavailable: mode === 'tools disabled',
    });
    if (mode === 'edited' || mode === 'roomy but stale') sm.appendContextEdit(source, null);
    if (mode === 'bad index') cut.details.anchored.rollup.spans[0][1]++;
    await session.sendUserMessage('Do not dispatch.', { deliverAs: 'followUp' });
    assert.equal(sends.length + requests.length, 0);
    assert.ok(warnings.some(s => s.includes('Cannot safely fit')));
    assert.deepEqual(editor, ['Do not dispatch.']);
    assert.equal(latest(sm).id, cut.id);
  });
}

// Except for the native-threshold control, provider usage stays low. The
// inherited view plus both results still exceeds the clone request budget.
for (const mode of ['verified', 'timeout', 'native', 'veto', 'cancelled', 'changed', 'disabled', 'tampered', 'invalidated', 'oversized tail']) {
  test(`clone pressure in a running tool loop: ${mode}`, async t => {
    const calls = [], sends = [], usage = [], native = [];
    const budget = 49000 - 16384;
    const { session, sm, cut, requests, warnings } = await copy(t, {
      window: 65000, reserve: 65000 - budget, reject: mode,
      mutate(manager) {
        if (mode === 'cancelled') session.agent.abort();
        if (mode === 'changed') manager.getBranch().find(e => e.customType === 'example-copy').data.owner = 'changed';
      },
      setup(pi) {
        pi.registerTool({ name: 'report', label: 'Report', description: 'Read report', parameters: Type.Object({}),
          async execute(id) {
            calls.push(id);
            if (calls.length === 2 && mode === 'invalidated') sm.getBranch().find(e => e.customType === 'example-copy').data.owner = 'changed';
            const last = 'last receipt ' + '界'.repeat(mode === 'oversized tail' ? 35000 : 16000);
            return { content: [text(calls.length === 1 ? 'report '.repeat(8500) : last)] };
          } });
        pi.on('session_compact', event => { native.push(event.reason); });
        pi.on('turn_end', (event, ctx) => {
          if (event.toolResults.length) usage.push(ctx.getContextUsage().tokens);
          if (mode === 'tampered') {
            const draft = event.entries.find(e => e.type === 'compaction');
            if (draft) draft.summary += 'bad replacement';
          }
        });
      },
    });
    if (mode === 'disabled') session.settingsManager.setCompactionEnabled(false);
    const edited = sm.appendMessage(user('ORIGINAL_BEFORE_EDIT'));
    sm.appendContextEdit(edited, { content: 'Use the revised report.' });
    sm.appendContextEdit(sm.appendMessage(user('OMIT_THIS_CHILD_REQUEST')), null);
    session.agent.streamFunction = async (model, context, options) => {
      if (!options.signal.aborted) sends.push(JSON.stringify(context.messages));
      const message = assistant(text('Done.'));
      if (options.signal.aborted) message.stopReason = 'aborted';
      else if (sends.length <= 2) {
        message.stopReason = 'toolUse';
        if (mode === 'native' && sends.length === 2) message.usage = { ...message.usage, input: budget, totalTokens: budget + 2 };
        message.content = [{ type: 'toolCall', id: 'check-' + sends.length, name: 'report', arguments: {} }];
      }
      Object.assign(message, { api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() });
      return { async *[Symbol.asyncIterator]() { yield { type: 'done', message }; }, result: async () => message };
    };
    await session.prompt('Check both reports once.');
    assert.deepEqual(calls, ['check-1', 'check-2']);
    assert.equal(usage.length, 2);
    assert.equal(usage[1] > budget, mode === 'native');
    assert.deepEqual(native, mode === 'native' ? ['threshold'] : []);
    const blocked = ['disabled', 'invalidated', 'oversized tail'].includes(mode);
    assert.equal(requests.length, blocked ? 0 : 1, JSON.stringify(warnings));
    if (!['verified', 'timeout', 'native'].includes(mode)) {
      assert.equal(sends.length, 2);
      if (mode !== 'tampered') assert.equal(latest(sm).id, cut.id);
      return;
    }
    assert.equal(sends.length, 3, JSON.stringify(warnings));
    const next = latest(sm), cp = next.details.anchored;
    assert.equal(cp.session, sm.getSessionId());
    assert.equal(cp.parent, next.parentId);
    assert.equal(cp.diagnostics.reason, mode === 'timeout' ? 'conservative' : 'verified');
    assert.equal(next.tokensBefore, usage[1]);
    assert.ok(sends[2].includes(correction) && sends[2].includes('Check both reports once.'));
    assert.ok(sends[2].includes('last receipt') && !sends[2].includes('report '.repeat(8500)));
    assert.match(sends[2], /Use the revised report/);
    for (const payload of [sends[2], JSON.stringify(requests)]) {
      assert.doesNotMatch(payload, /PUBLISH_NOW|OMITTED_REQUEST|ORIGINAL_BEFORE_EDIT|OMIT_THIS_CHILD_REQUEST/);
    }
    const links = sm.getBranch().filter(e => e.customType === 'pi.work.v1').flatMap(e => e.data.links);
    assert.ok(links.some(l => sm.getEntry(l.id)?.message?.content?.[0]?.id === 'check-2'));
    assert.ok(!warnings.some(w => w.includes('Cannot safely fit') || w.includes('Unexpected checkpoint')));
    nextCut(sm);
    assert.ok((await session.compact()).summary.includes(correction));
  });
}

test('only exact permanent literals are shared and remain addressable after another cut', async t => {
  const subject = 'Rejected: ' + 'long explanation '.repeat(6);
  const ids = [];
  const { session, sm } = await copy(t, { extra(parent) {
    for (const value of [subject, 'Detail: ' + subject + '; recheck later.']) {
      const key = 'report-' + ids.length;
      parent.appendMessage(call(key));
      ids.push(parent.appendMessage(result(key, 'Report\n' + value)));
    }
    parent.appendMessage(user('Next question.'));
  } });
  for (let i = 0; i < 2; i++) {
    nextCut(sm);
    const { summary } = await session.compact();
    const link = /^\[T (\w+)\.\d+ =(\w+\.\d+)\+(\d+):(\d+)\]$/m.exec(summary);
    assert.ok(link);
    assert.equal(link[1], ids[0]);
    assert.equal(link[2].split('.')[0], ids[1]);
    const tag = '[T ' + link[2] + '] ';
    const start = summary.indexOf(tag);
    assert.ok(start !== -1);
    const at = start + tag.length + Number(link[3]);
    assert.equal(summary.slice(at, at + Number(link[4])), subject);
  }
});
