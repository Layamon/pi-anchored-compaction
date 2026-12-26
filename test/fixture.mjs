// Entirely synthetic inputs. Run the real package loader, session manager and
// compaction boundary selection; replace the provider before issuing any call.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';

delete process.env.PI_ANCHORED_INDEX;
delete process.env.PI_ANCHORED_PARALLEL;
const tools = ['anchored_search', 'anchored_read', 'anchored_work'];
const usage = { input: 8, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 10,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
export const text = text => ({ type: 'text', text });
export const user = content => ({ role: 'user', content, timestamp: 1 });
export const assistant = (...content) => ({ role: 'assistant', content, stopReason: 'stop', usage,
  api: 'openai-completions', provider: 'example', model: 'example', timestamp: 2 });
export const call = id => ({ ...assistant({ type: 'toolCall', id, name: 'queue', arguments: { payload: 'NOT_A_RECEIPT' } }), stopReason: 'toolUse' });
export const result = (id, value) => ({ role: 'toolResult', toolCallId: id, toolName: 'queue', content: [text(value)], isError: false, timestamp: 3 });
export const accept = () => ({ unsafe: false, keep: [], defer: [] });
export function notes(sm, cycle = 1) {
  const key = 'batch-' + cycle;
  sm.appendMessage(call(key));
  return sm.appendMessage(result(key, [
    'run-73 running; do not restart; see build.log',
    'ordinary output '.repeat(5700),
    `detail-${cycle}: plum, lime, fig`,
    'more ordinary output '.repeat(4500),
    'release candidate unverified',
  ].join('\n')));
}
export const correction = 'Correction: publishing is revoked. Inspect the existing run only.';
export function scenario(sm) {
  const changed = sm.appendMessage(user('PUBLISH_NOW'));
  sm.appendContextEdit(changed, { content: correction });
  const omitted = sm.appendMessage(user('OMITTED_REQUEST'));
  sm.appendContextEdit(omitted, null);
  sm.appendMessage(call('no-response'));
  sm.appendMessage(user('Continue with read-only inspection.'));
  const source = notes(sm);
  sm.appendMessage(assistant(text('The result is not confirmed.')));
  const tail = sm.appendMessage(user('Continue'));
  return { source, tail, changed };
}

export async function fixture(t, answer = accept, active = tools) {
  const dir = mkdtempSync(join(tmpdir(), 'anchored-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } });
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager,
    noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [fileURLToPath(new URL('../', import.meta.url))] });
  await resourceLoader.reload();
  const { extensions, errors } = resourceLoader.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, 1);
  const ext = extensions[0];
  assert.deepEqual([...ext.tools.keys()].sort(), [...tools].sort());
  const modelRuntime = await ModelRuntime.create({ agentDir: dir, allowModelNetwork: false });
  const model = modelRuntime.getModels().find(m => m.contextWindow >= 128000 && m.api !== 'pi-virtual');
  assert.ok(model);
  const sm = SessionManager.inMemory(dir);
  const requests = [];
  modelRuntime.streamSimple = (_, context, options) => ({ result: async () => {
    requests.push({ context, options });
    const value = await answer(context, options, requests.length);
    return assistant(text(typeof value === 'string' ? value : JSON.stringify(value)));
  } });
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, resourceLoader,
    modelRuntime, model, sessionManager: sm, tools: active });
  t.after(() => session.dispose());
  const failures = [];
  await session.bindExtensions({ onError: e => failures.push(e) });
  // Never make an actual provider call, even if an extension accidentally falls through.
  session._runDefaultCompaction = () => { throw Error('Unexpected native fallback'); };
  const run = async (name, input) => {
    const tool = ext.tools.get(name).definition;
    const result = await tool.execute('case', input, undefined, undefined, { sessionManager: sm });
    return JSON.parse(result.content[0].text);
  };
  const search = async query => (await run('anchored_search', { query })).matches;
  const read = async (ticket, offset) => (await run('anchored_read', { ticket, offset })).text;
  t.after(() => assert.deepEqual(failures, []));
  return { sm, session, ext, dir, run, search, read, requests };
}
