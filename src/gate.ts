import { isDeepStrictEqual } from 'node:util';
import { buildSessionProjection, estimateTokens, findCutPoint, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { CompactionError, isTimeout, prepareInput } from './prepare.ts';
import { fileSection, type Begin, type Generate } from './pipeline.ts';
import { failureType, modelWaitMs, preparationMs, Progress, publicationMs, type Attempt } from './attempt.ts';
import { fitsReview, includePreviousPreviews, planLedger, retireProgress, verifyLedger } from './ledger.ts';
import { notesHint } from './notes.ts';
import { appendixTitle, inheritedQuotes, recognized, type Anchor, type Checkpoint } from './anchors.ts';
import { toolNames, type Integration, type Evidence } from './integration.ts';
import { estimate, verify, type Audit, type Source } from './review.ts';
import { editsOn, missingResult, searchableToolText, sensitive, shellOutput, shellStatus, toolEnvelope, visibleText } from './source.ts';
import { digest, tags, workItems } from './work.ts';
import { previousBlocks, type Block, type Rollup } from './rollup.ts';
import { cloneBlocks, isCloneDiagnostic, shortenHistory } from './clone.ts';

type Message = SessionBeforeCompactEvent['preparation']['messagesToSummarize'][number];
function checkpoint(details: unknown) {
  type Receipt = Checkpoint & { rollup?: Rollup; audit?: Audit[] };
  const record = details as { anchored?: Receipt; checkpoint?: Receipt } | undefined;
  return record?.anchored ?? record?.checkpoint;
}
const hash = (data: unknown) => digest(JSON.stringify(data));
function requireSafe(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new CompactionError(reason);
}

// Serialize the pre-excerpt projection. Do not serialize raw SessionEntries:
// they contain omitted originals, hidden reasoning and provider metadata.
function inventory(rows: { sourceEntry: SessionEntry; messages: Message[] }[], human: Set<string>, legacy?: boolean) {
  const records: Source[] = [];
  // Match within this effective projection only. prepareInput separately
  // rejects in-flight/cross-cut pairs; never treat a lost receipt as success.
  const pending = new Map<string, { source: Source; name: string }>();
  let group = '';
  for (const { sourceEntry: { id }, messages } of rows) for (const m of messages) {
    if (m.role === 'system' || isCloneDiagnostic(m) || ('excludeFromContext' in m && m.excludeFromContext)) continue;
    if (m.role !== 'toolResult') group = id;
    let body: string;
    if (m.role === 'compactionSummary' || m.role === 'branchSummary') body = m.summary;
    else if (m.role === 'bashExecution') body = sensitive(m.output) ? '[shell output withheld; verify outcome]' : shellOutput(m);
    else {
      body = visibleText(m.content);
      if (Array.isArray(m.content) && m.content.some(c => c.type === 'image')) body += '\n[image not inspected; retain uncertainty]';
      if (m.role === 'assistant') {
        const interrupted = m.stopReason === 'error' || m.stopReason === 'aborted';
        const calls = m.content.filter(c => c.type === 'toolCall').map(c =>
          interrupted ? [c.id, c.name, 'interrupted; verify dispatch'] : [c.id, c.name, c.arguments]);
        body += `\n[${m.stopReason}; calls are not results] ` + JSON.stringify(calls);
      }
      if (m.role === 'toolResult') {
        pending.delete(m.toolCallId);
        body = toolEnvelope(m) + body;
      }
      if (m.role === 'custom') body = `[relay: ${m.customType}] ` + body;
    }
    const cues = tags(body);
    if (m.role === 'toolResult' && m.isError) cues.push('tool-error');
    records.push({ id, role: m.role, body, cues, group: group || id,
      ...(m.role === 'assistant' ? { calls: m.content.some(c => c.type === 'toolCall'), spoken: visibleText(m.content),
        ...(['aborted', 'error', 'length'].includes(m.stopReason) ? { interrupted: m.stopReason } : {}) } : {}),
      ...(m.role === 'toolResult' ? { recoverable: searchableToolText(m.toolName, visibleText(m.content)), failed: m.isError } : {}),
      ...(m.role === 'bashExecution' ? { shell: shellStatus(m), recoverable: !sensitive(m.output),
        failed: !m.cancelled && m.exitCode !== undefined && m.exitCode !== 0 } : {}),
      ...(m.role === 'user' ? { interactive: human.has(id) } : {}) });
    if (m.role === 'assistant' && (m.stopReason === 'toolUse' || m.stopReason === 'length')) {
      for (const c of m.content) if (c.type === 'toolCall') {
        pending.set(c.id, { source: records.at(-1)!, name: c.name });
      }
    }
  }
  for (const { source, name } of pending.values()) {
    source.unresolved = (source.unresolved ?? '') + missingResult(source.id, name, legacy);
  }
  return records;
}

// A heading can introduce a list of prohibitions. Keep the whole message
// rather than just the sentence containing the cue.
function constraintParts(body: string) {
  return tags(body).some(k => ['boundary', 'correction', 'pending', 'job'].includes(k)) ? [body] : [];
}

function anchors(branch: SessionEntry[], previous: Anchor[], sources: Source[], verbatimPrior?: string) {
  const edits = editsOn(branch);
  const byId = new Map(branch.map(e => [e.id, e]));
  const active = new Map<string, { anchor: Anchor; quote?: string }>();
  const missing: Anchor[] = [];
  function add(id: string, body: string, expected?: Anchor) {
    const anchor = { id, edit: edits.get(id)?.id, hash: digest(body), length: body.length };
    requireSafe(!expected || (expected.edit === anchor.edit && expected.hash === anchor.hash), 'previous constraint changed');
    const parts = constraintParts(body);
    if (!parts.length) return;
    requireSafe(!sensitive(body), 'check sensitive user text manually');
    // Verify every old dependency above, even when the very same user
    // message was repeated. Its last occurrence is the inline witness.
    const inline = verbatimPrior !== undefined && (!expected || ['source', '历史原文'].some(label =>
      verbatimPrior.includes(`[user · ${id} · ${label}]\n${body}`)));
    active.delete(anchor.hash);
    active.set(anchor.hash, { anchor, quote: inline ? undefined : `${id}: ${JSON.stringify(parts)}` });
  }
  for (const a of previous) {
    const e = byId.get(a.id);
    const edit = edits.get(a.id);
    if (!e && !edit) { missing.push(a); continue; }
    requireSafe(e?.type === 'message' && e.message.role === 'user' && edit?.replacement !== null, 'previous constraint missing or omitted');
    add(a.id, visibleText(edit?.replacement?.content ?? e.message.content), a);
  }
  for (const s of sources) if (s.role === 'user') add(s.id, s.body);
  const values = [...active.values()];
  return { refs: values.map(v => v.anchor), quotes: values.flatMap(v => v.quote ? [v.quote] : []), missing };
}

function branchKey(ctx: ExtensionContext, branch: SessionEntry[]) {
  // Publication identity includes the live tail. It is deliberately NOT the
  // retry key: a new tool batch must not buy another full verification.
  return hash([ctx.sessionManager.getSessionId(), branch.map(e => e.id)]);
}

function surface(pi: ExtensionAPI, ctx: ExtensionContext) {
  const active = pi.getActiveTools();
  const tools = pi.getAllTools().filter(t => active.includes(t.name)).map(t => [t.name, t.description, t.parameters]);
  return { prompt: ctx.getSystemPrompt(), tools, active, model: ctx.model?.id, provider: ctx.model?.provider, thinking: ctx.thinkingLevel };
}

// Compatibility for the old writer only. That reason was emitted *after*
// a successful extractive verdict and validation of every required key.
// No other failure, missing receipt or cancelled attempt is eligible.
function optionalFailure(data: unknown) {
  const saved = data as { recoverable?: boolean; diagnostics?: ReturnType<Attempt['report']> } | undefined;
  const d = saved?.diagnostics;
  const first = d?.steps?.[0];
  return saved?.recoverable === false && d?.engine === 'pi-anchored-compaction/v1' &&
    d.reason === 'unknown deferred source' && d.extractive?.recovery === false &&
    d.steps?.length === 1 && first?.stage === 'verify' && first.window === 1 && first.status === 'ok';
}

// A pre-upgrade draft timeout has no reviewer decision to supersede. Only
// the old draft path could report the original timeout when extraction
// found no plan. Never reinterpret a repair, veto or mixed failure.
function draftTimeout(data: unknown) {
  const saved = data as { recoverable?: boolean; diagnostics?: ReturnType<Attempt['report']> } | undefined;
  const d = saved?.diagnostics;
  // Only older receipts lack a budget. A transport failure halfway
  // through a new attempt is not proof that its deadline expired.
  const wait = d?.modelWaitMs === undefined ? 45_000 : d.modelWaitMs;
  if ((wait !== 45_000 && wait !== modelWaitMs) ||
      saved?.recoverable !== false || d?.engine !== 'pi-anchored-compaction/v1' ||
      d.reason !== 'provider timeout' || !(d.ms >= wait - 10) || d.extractive || d.issues?.length !== 0 ||
      !Array.isArray(d.steps) || d.steps.length > 2 ||
      !d.steps.every(s => (s.stage === 'history' || s.stage === 'prefix') && ['ok', 'hit', 'failed'].includes(s.status))) return false;
  const failed = d.steps.filter(s => s.status === 'failed');
  if (failed.length !== 1) return false;
  if (d.ordinaryRecovery === undefined) return d.modelWaitMs === undefined;
  // A serial prefix spends what is left of the first uncached request's
  // deadline. Do not mistake an early error or a cached draft for a wait.
  const first = d.steps.find(s => !s.cached && s.status !== 'hit');
  const stop = failed[0];
  if (d.ordinaryRecovery !== 'draft' || !first || stop.cached ||
      ![first.startMs, stop.startMs, stop.ms].every(n => Number.isSafeInteger(n) && n >= 0)) return false;
  const end = stop.startMs + stop.ms;
  return stop.startMs >= first.startMs && end <= d.ms + 1 && end >= Math.min(first.startMs, preparationMs) + wait - 10;
}

export function gate(pi: ExtensionAPI, integration: Integration = {}) {
  const names = toolNames(integration.legacy);
  let failed: { episode: string; prefix: string; parent: string; recoverable?: boolean } | undefined;
  let progress: Progress | undefined;
  let proposed: Checkpoint | undefined;
  let generation = 0;
  const rejected = new Set<string>();
  const warn = (ctx: ExtensionContext, msg: string) => { if (ctx.hasUI) ctx.ui.notify(msg, 'warning'); };
  function reset(ctx: ExtensionContext) {
    generation++;
    proposed = undefined;
    failed = undefined;
    progress = undefined;
    const last = ctx.sessionManager.getBranch().findLast(e => e.type === 'compaction');
    if (last?.type !== 'compaction') return;
    const cp = checkpoint(last.details);
    if (cp && (cp.session !== ctx.sessionManager.getSessionId() || cp.bodyHash !== digest(last.summary))) {
      warn(ctx, 'Foreign or changed checkpoint. Confirm current scope and permissions independently.');
    }
  }
  pi.on('session_start', (_, ctx) => reset(ctx));
  pi.on('session_tree', (_, ctx) => reset(ctx));
  pi.on('session_shutdown', () => { generation++; progress = undefined; proposed = undefined; });
  pi.on('session_compact_failed', () => {
    // An approved result that failed to append is not a publication receipt.
    if (proposed) progress = undefined;
    proposed = undefined;
  });
  function reconcile(ctx: ExtensionContext) {
    // Pi can report the FIRST matching summary. Reconcile the latest real
    // branch entry and effective retained projection, not the callback ID.
    const expected = proposed;
    proposed = undefined;
    progress = undefined;
    failed = undefined;
    const sm = ctx.sessionManager;
    const last = sm.getBranch().findLast(e => e.type === 'compaction');
    const rows = sm.buildSessionProjection().entries;
    const tail = inventory(rows.slice(1), new Set(), integration.legacy);
    if (!expected || last?.type !== 'compaction' || !last.fromHook || rows[0]?.sourceEntry.id !== last.id ||
        last.firstKeptEntryId !== expected.cut || expected.session !== sm.getSessionId() || last.parentId !== expected.parent ||
        !isDeepStrictEqual(checkpoint(last.details), expected) || digest(last.summary) !== expected.bodyHash || hash(tail) !== expected.tailHash) {
      warn(ctx, integration.legacy ? '实际压缩记录与校验结果不符，请核对分支和其他压缩处理器。' :
        'Unexpected checkpoint. Check the branch and disable other compaction providers.');
      if (last) rejected.add(last.id);
      return false;
    }
    return true;
  }
  pi.on('session_compact', (_, ctx) => { reconcile(ctx); });

  const begin: Begin = async (event, ctx, trace) => {
    const sm = ctx.sessionManager;
    const branch = sm.getBranch();
    const session = sm.getSessionId();
    const parent = branch.at(-1)?.id;
    const key = branchKey(ctx, branch);
    const priorGeneration = generation;
    const p = event.preparation;
    const cut = p.firstKeptEntryId;
    const window = ctx.model!.contextWindow;
    const budget = window - p.settings.reserveTokens;
    const runtime = surface(pi, ctx);
    const queued = ctx.hasPendingMessages();
    requireSafe(parent && budget > 0 && !queued && branch.length === event.branchEntries.length &&
      branch.every((e, i) => e.id === event.branchEntries[i].id), 'branch or queue changed');
    const projection = sm.buildSessionProjection();
    const pos = projection.entries.findIndex(r => r.sourceEntry.id === cut);
    requireSafe(pos > 0, 'invalid keep boundary');
    const older = projection.entries.slice(0, pos);
    const last = older[0]?.sourceEntry;
    const prior = last?.type === 'compaction' ? checkpoint(last.details) : undefined;
    const original = older.flatMap(r => r.sourceEntry.type === 'compaction' ? [] : r.messages.filter(m => m.role !== 'system'));
    requireSafe(isDeepStrictEqual(original, [...p.messagesToSummarize, ...p.turnPrefixMessages]) &&
      (last?.type === 'compaction' ? last.summary : undefined) === p.previousSummary, 'input does not match the active projection');
    if (last?.type === 'compaction') {
      requireSafe(!rejected.has(last.id), 'previous checkpoint mismatch');
      const start = branch.findIndex(e => e.id === last.firstKeptEntryId);
      requireSafe(start >= 0, 'invalid previous boundary');
      const past = new Set(branch.slice(0, start).map(e => e.id));
      requireSafe(!branch.slice(branch.findIndex(e => e.id === last.id) + 1).some(e => e.type === 'context_edit' && past.has(e.targetId)), 'a previously compacted source has been edited');
      if (prior) requireSafe(prior.version === 1 && prior.bodyHash === digest(last.summary) && prior.cut === last.firstKeptEntryId,
        'previous checkpoint is inconsistent');
    }
    // Foreign receipts need a separate, positive proof from the host. A
    // detached quotation (copiedFrom) is not a full copy of the branch.
    const cloned = last?.type === 'compaction' && prior && prior.session !== session &&
      integration.fullClone?.(sm, branch, last, prior.session);
    if (last?.type === 'compaction' && last.fromHook && prior?.session === session &&
        Number.isSafeInteger(prior.appendixLength) && prior.appendixLength > 0 && prior.appendixLength < last.summary.length &&
        recognized(last.summary.slice(-prior.appendixLength))) {
      trace.previous = last.summary.slice(0, -prior.appendixLength);
    }
    const human = new Set([...workItems(branch, session, true).values()].filter(x => x.interactive).map(x => x.id));
    const sources = inventory(older, human, integration.legacy);
    const tail = inventory(projection.entries.slice(pos), new Set(), integration.legacy);
    const checks = integration.evidence?.begin();
    const knowledge: Evidence = checks ? await checks.read(branch, session, event.signal) : { refs: [], pending: [] };
    const hint = integration.evidence ? integration.evidence.index(knowledge) : await notesHint(branch);
    if (checks) trace.knowledge = { ms: Math.round(checks.ms), timedOut: checks.timedOut,
      topicPages: knowledge.topic?.pages.length ?? 0, verified: knowledge.refs.length, pending: knowledge.pending.length };
    event.signal.throwIfAborted();
    requireSafe(priorGeneration === generation && session === sm.getSessionId() && parent === sm.getLeafId() &&
      !ctx.hasPendingMessages(), 'branch or queue changed during preparation');

    // A moving keep boundary is routine during a long tool loop. Suppress
    // repeats of either the same prefix or the same failed user turn. Release
    // on reviewed manual retry, real corrections/edits, or a model change.
    const priorCut = last?.type === 'compaction' ? last.id : null;
    const users = [...sources, ...tail].filter(s => s.role === 'user');
    const visibleEdits = [...editsOn(branch).values()].filter(edit => {
      // Pi appends and then omits an unsuccessful attempt during overflow
      // recovery. Its new bookkeeping ID must not reset the cost guard.
      const target = sm.getEntry(edit.targetId);
      return !(edit.replacement === null && target?.type === 'message' && target.message.role === 'assistant' &&
        ['error', 'aborted', 'length'].includes(target.message.stopReason));
    });
    const policy = hash([session, priorCut, runtime.provider, runtime.model, runtime.thinking, p.settings,
      visibleEdits.map(e => e.id), knowledge.pending, knowledge.refs.map(r => r.id),
      users.filter(s => s.cues.includes('correction')).map(s => s.id)]);
    const episode = hash([policy, users.at(-1)?.id]);
    const prefix = hash([policy, cut, sources]);
    const marker = branch.findLast(e => e.type === 'custom' && e.customType === failureType);
    const saved = marker?.type === 'custom' ? marker.data as { episode?: string; prefix?: string; recoverable?: boolean } : undefined;
    const local = failed && branch.some(e => e.id === failed?.parent) ? failed : undefined;
    const blocked = local ?? saved;
    // prepareInput merges our previous file trailer into the current one.
    // Keep the original sources for identity and publication checks.
    const available = Object.values(names).filter(k => runtime.active.includes(k));
    let earlier: Block[] | undefined;
    let indexedTrailerLength: number | undefined;
    let history = sources, reviewSources = sources;
    if (cloned && prior?.rollup && last?.type === 'compaction' && sources[0]?.id === last.id) {
      const parts = cloneBlocks(branch, last, prior);
      indexedTrailerLength = parts.trailerLength;
      // The checked trailer must end the input to prepareInput. Pi does
      // not carry file operations from extension-generated cuts for us.
      trace.previous = parts.cleaned.slice(0, -prior.appendixLength);
      if (parts.cleaned !== last.summary) {
        history = reviewSources = [{ ...sources[0], body: parts.cleaned, cues: tags(parts.cleaned) }, ...sources.slice(1)];
      }
      if (available.length === 3) {
        earlier = parts.blocks;
        history = [{ ...sources[0], body: earlier.filter(b => !b.optional).map(b => b.text).join('\n\n') }, ...sources.slice(1)];
      }
    } else if (trace.previous && last?.type === 'compaction' && sources[0]?.id === last.id) {
      const files = last.details as { readFiles?: string[]; modifiedFiles?: string[] };
      const trailer = fileSection('read-files', files.readFiles ?? []) + fileSection('modified-files', files.modifiedFiles ?? []);
      if (prior?.rollup) {
        requireSafe(trace.previous.endsWith(trailer), 'invalid indexed file trailer');
        indexedTrailerLength = trailer.length;
      }
      const body = trailer && trace.previous.endsWith(trailer) ? trace.previous.slice(0, -trailer.length) : trace.previous;
      // Do not retire observations without a working route to their sources.
      if (prior && available.length === 3) {
        earlier = previousBlocks(branch, last, prior, body);
        if (earlier && prior.rollup) shortenHistory(branch, last, earlier, estimate(body) > budget / 2);
      }
      const carry = earlier?.filter(b => !b.optional).map(b => b.text).join('\n\n') ?? body;
      history = [{ ...sources[0], body: carry }, ...sources.slice(1)];
    }
    // An old failed verdict may have selected any preview. Its recovery
    // must still offer every possible selection, including routine ones.
    const retired = new Map<string, string>();
    const replaying = event.reason !== 'manual' && saved?.episode === episode && optionalFailure(saved);
    if (earlier && prior?.rollup && !replaying) {
      earlier = retireProgress(earlier, branch, retired);
    }
    // Compare the *same* replaced prefix in each unit. Pi's projected
    // message estimate and our UTF-8 request allowance can be very far
    // apart. Neither the retained tail nor a replayed prompt is savings.
    const bytesEstimate = (rows: Source[]) => rows.reduce((n, s) => n + estimate(s.body), 0);
    const prefixTokens = bytesEstimate(sources);
    const projectedPrefix = older.flatMap(r => r.messages).reduce((n, m) => n + (m.role === 'system' ? 0 : estimateTokens(m)), 0);
    const tailTokens = Math.max(bytesEstimate(tail),
      projection.entries.slice(pos).flatMap(r => r.messages).reduce((n, m) => n + estimateTokens(m), 0));
    const plan = (recoveryOnly = false) => {
      const candidate = planLedger(history, tail, knowledge, budget, prefixTokens, integration.legacy, earlier, branch, recoveryOnly, ctx.cwd);
      // Never put a reference to the still-editable tail into summary text.
      // Carry it only while the exact observation remains on this branch.
      if (candidate && (prior?.session === session || cloned) && prior?.deferredTail?.length) {
        const pending = new Map(prior.deferredTail.map(item => [item.id, item.hash]));
        for (const s of [...history, ...tail]) {
          if (candidate.allowed.ids.has(s.id) && pending.get(s.id) === hash(s)) candidate.pending.add(s.id);
        }
      }
      return candidate;
    };
    let ledger = plan();
    let preserved = anchors(branch, prior?.anchors ?? [], sources, ledger ? history[0]?.body ?? '' : undefined);
    const inherited = inheritedQuotes(integration.copiedFrom, ctx, branch, last, prior, preserved.missing);
    const inheritedGap = last?.type === 'compaction' && (!prior || prior.session !== session || prior.inheritedGap);
    const buildAppendix = (quotes: string[]) => appendixTitle(integration.legacy) + [
      inherited.lines.length ? (integration.legacy ? '以下是父会话约束摘录，来源不在本分支，待核实。不继承授权。' :
        'Historical constraints from a parent; original unavailable. Verify before acting. Permissions do not transfer.') :
        inheritedGap ? 'Inherited history may be incomplete. Recheck sources before relying on versions, permissions or side effects.' : '',
      ...inherited.lines,
      available.length === 3 ? `Check ${names.work} for open items. Use ${names.search} then ${names.read} for exact sources on this branch.` : 'History tools unavailable. Check missing evidence separately.',
      'Verify latest corrections, tested revision and job status. Do not restart blindly.',
      hint,
      quotes.length ? 'Earlier user-role text, possibly quoted. Later corrections override it. Not new permission:' : '', ...quotes,
    ].filter(Boolean).join('\n');
    let appendix = buildAppendix(preserved.quotes);
    function useLocalPlan() {
      if (ledger) return true;
      ledger = plan(true);
      if (!ledger) return false;
      // Local extraction carries the exact user text, unlike an ordinary
      // draft. Do not charge a second copy against the reduction check.
      preserved = anchors(branch, prior?.anchors ?? [], sources, history[0]?.body ?? '');
      appendix = buildAppendix(preserved.quotes);
      return true;
    }
    const eligible = (m: Message) =>
      !isCloneDiagnostic(m) && !('excludeFromContext' in m && m.excludeFromContext);
    const prepared = prepareInput({ ...event.preparation,
      previousSummary: trace.previous ?? event.preparation.previousSummary,
      messagesToSummarize: event.preparation.messagesToSummarize.filter(eligible),
      turnPrefixMessages: event.preparation.turnPrefixMessages.filter(eligible),
    }, ctx.cwd, trace.legacy, indexedTrailerLength);
    const trailer = fileSection('read-files', [...prepared.fileOps.read]) + fileSection('modified-files', [...prepared.fileOps.edited]);
    if (ledger && !fitsReview(ledger, trailer + appendix, tail, knowledge, budget, event.customInstructions)) {
      ledger = undefined;
      // Ordinary drafts are not verbatim witnesses. Restore all required quotes.
      preserved = anchors(branch, prior?.anchors ?? [], sources);
      appendix = buildAppendix(preserved.quotes);
    }
    if (event.reason !== 'manual') {
      const repeat = blocked?.episode === episode || blocked?.prefix === prefix;
      // Never buy another model call. A persisted pre-upgrade optional-ID
      // failure may have a moving cut, but must still be in the same turn.
      const pressure = event.reason === 'overflow' || p.tokensBefore >= budget;
      const oldTimeout = draftTimeout(saved);
      if (pressure && !local && saved?.episode === episode && marker && (oldTimeout || (ledger && optionalFailure(saved)))) {
        // Reconstruct the failed cut, not today's preview ranking. The raw
        // cut helper can disagree on edited inputs, so require the original
        // prefix fingerprint AND its presence in today's effective prefix.
        const rows = buildSessionProjection(branch.slice(0, branch.indexOf(marker))).entries;
        const entries = rows.map(r => r.sourceEntry);
        const start = rows.findIndex(e => e.sourceEntry.type === 'compaction' && e.messages.length) + 1;
        const { firstKeptEntryIndex: at } = findCutPoint(entries, start, entries.length, p.settings.keepRecentTokens);
        const previous = inventory(rows.slice(0, at), human, integration.legacy);
        requireSafe(entries[at] && hash([policy, entries[at].id, previous]) === saved.prefix &&
          isDeepStrictEqual(previous, sources.slice(0, previous.length)), 'cannot verify the previous deferred cut');
        if (oldTimeout) {
          requireSafe(useLocalPlan(), 'no safe recovery for previous timeout');
          trace.ordinaryRecovery = 'persisted';
        } else if (ledger) {
          includePreviousPreviews(ledger, history.slice(0, previous.length));
          trace.legacyDeferral = true;
        }
      }
      trace.recovery = trace.legacyDeferral || !!trace.ordinaryRecovery || !!(ledger && pressure && repeat && blocked?.recoverable);
      requireSafe(!repeat || trace.recovery, 'automatic retry suppressed for this failed turn or prefix');
      requireSafe(!integration.suppressRetry?.(branch, session), 'automatic retry suppressed for a previous failure');
    }
    const epoch = ++generation;
    proposed = undefined;
    failed = { episode, prefix, parent };
    trace.failure = () => {
      if (epoch !== generation || session !== sm.getSessionId() || !sm.getBranch().some(e => e.id === parent)) return;
      const recoverable = !!(ledger && !trace.recovery && !event.signal.aborted && trace.transportFailure);
      failed = { episode, prefix, parent, recoverable };
      return { episode, prefix, recoverable };
    };
    // Reuse drafts only for identical source material and model surface.
    // Exact verifier payloads additionally bind the *current* tail and draft.
    const scope = hash([prefix, runtime, knowledge, hint, p.isSplitTurn, event.customInstructions ?? '']);
    if (progress?.scope !== scope) progress = new Progress(scope);
    trace.progress = progress;
    trace.ledger = !!ledger;
    if (trace.recovery) requireSafe(available.length === 3, 'history tools required for conservative recovery');
    const attempt = hash([1, session, parent, cut, key, sources, tail, knowledge, runtime, event.reason, p.isSplitTurn]);
    const overhead = estimate(JSON.stringify(runtime));
    const request = p.turnPrefixMessages[0];
    const unresolved = sources.flatMap(s => s.unresolved ? [s.unresolved] : []);
    const check = (summary: string) => {
      requireSafe(unresolved.every(note => summary.includes(note)), 'missing unconfirmed tool status');
      requireSafe(summary.trim() && !sensitive(summary), 'empty or potentially sensitive checkpoint');
      if (p.isSplitTurn && request?.role === 'user') requireSafe(summary.includes(visibleText(request.content)), 'missing split request');
      const projected = estimateTokens({ role: 'compactionSummary', summary, timestamp: 0, tokensBefore: p.tokensBefore });
      const cost = estimate(summary);
      requireSafe(projected < projectedPrefix && cost < prefixTokens && cost + tailTokens + overhead < budget,
        'no safe reduction for this window');
    };
    const finish = async (draft: string, generate: Generate) => {
      if (!ledger && unresolved.length) draft += '\n' + unresolved.join('\n');
      const extract = () => verifyLedger(ledger!, trailer, appendix, tail, knowledge, budget, generate, check, trace, event.customInstructions, available.length === 3);
      // Pi gets only one overflow attempt. A timeout before a verdict can
      // use the same deterministic extractor, never a model draft. Do not
      // recover across a negative or malformed review, even in a sibling.
      let result: { summary: string; audit: Audit[]; rollup?: Rollup; tailPending?: Source[] };
      try {
        if (trace.ordinaryRecovery === 'draft') throw new CompactionError('provider timeout');
        result = ledger ? await extract() : await verify(draft, appendix, reviewSources, tail, knowledge, budget, generate, check, trace);
      } catch (error) {
        if (trace.recovery || event.signal.aborted || available.length !== 3 || trace.issues.length) throw error;
        if (ledger) {
          if (!trace.transportFailure) throw error;
        } else {
          if (!isTimeout(error) || trace.steps.some(s => s.stage === 'repair' || s.stage === 'recheck')) throw error;
          requireSafe(useLocalPlan(), 'no safe reduction after timeout');
          trace.ordinaryRecovery ??= 'review';
        }
        trace.recovery = true;
        result = await extract();
      }
      const { summary, audit } = result;
      if (ledger) {
        const covered = new Set(audit.map(item => item.start));
        requireSafe(audit.length === sources.length && sources.every(s => covered.has(s.id)), 'incomplete source coverage');
      }
      if (checks) {
        const current = await checks.read(sm.getBranch(), session, event.signal, knowledge);
        trace.knowledge!.ms = Math.round(checks.ms);
        trace.knowledge!.timedOut = checks.timedOut;
        requireSafe(isDeepStrictEqual(current, knowledge), 'reviewed evidence changed');
      }
      if (cloned && prior) {
        const current = sm.getBranch();
        const inheritedCut = current.find(e => e.id === last.id);
        requireSafe(inheritedCut?.type === 'compaction' && integration.fullClone?.(sm, current, inheritedCut, prior.session),
          'clone changed during review');
      }
      // These results predate the projection. Recheck the originals after
      // asynchronous review, not just the text of the latest checkpoint.
      if (ledger) for (const [id, fingerprint] of retired) {
        const entry = sm.getEntry(id);
        requireSafe(entry?.type === 'message' && hash(entry.message) === fingerprint, 'retired result changed');
      }
      const latest = sm.buildSessionProjection().entries;
      const boundary = latest.findIndex(r => r.sourceEntry.id === cut);
      requireSafe(boundary === pos && hash(inventory(latest.slice(0, pos), human, integration.legacy)) === hash(sources) &&
        hash(inventory(latest.slice(pos), new Set(), integration.legacy)) === hash(tail), 'source or tail changed');
      event.signal.throwIfAborted();
      requireSafe(epoch === generation && session === sm.getSessionId() && parent === sm.getLeafId() && !ctx.hasPendingMessages() &&
        isDeepStrictEqual(runtime, surface(pi, ctx)) &&
        key === branchKey(ctx, sm.getBranch()) && p.firstKeptEntryId === cut, 'session, model, tools or queue changed during review');
      requireSafe(performance.now() - trace.started < publicationMs, 'compaction exceeded time budget');
      const cp = { version: 1 as const, session, parent, cut, attempt, inheritedGap, bodyHash: digest(summary), appendixLength: appendix.length,
        ...(result.rollup ? { rollup: result.rollup } : {}),
        ...(result.tailPending?.length ? {
          deferredTail: result.tailPending.map(s => ({ id: s.id, hash: hash(s) })),
        } : {}),
        anchors: preserved.refs, ...(inherited.ids.length ? { detached: inherited.ids } : {}), tailHash: hash(tail), audit,
        pending: knowledge.pending, proofs: knowledge.refs.map(p => p.id), ...(knowledge.topic ? { topic: knowledge.topic } : {}),
        diagnostics: trace.report(trace.recovery ? 'conservative' : 'verified') };
      proposed = structuredClone(cp);
      return { summary, details: integration.legacy ? { checkpoint: cp } : { anchored: cp } };
    };
    return { finish, prepared, trailer };
  };
  // A turn_end draft is committed by Pi without a session_compact event.
  // Validate the actual entry, not the preview (whose IDs are temporary).
  return { begin, rejected, checkPublication: (ctx: ExtensionContext) => proposed && reconcile(ctx) };
}
