// A checkpoint is the only copy of these excerpts. Its receipt indexes whole
// rendered blocks, never a parsed transcript or a second store of message text.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { recognized, type Checkpoint } from './anchors.ts';
import { CompactionError } from './prepare.ts';
import type { Audit } from './review.ts';
import { digest } from './work.ts';

type Kind = 'user' | 'assistant' | 'tool' | 'receipt' | 'read' | 'fixed' | 'notice' | 'lookup';
type Observation = [job: string, reading: string, source: string];
export type Block = { kind: Kind; text: string; optional?: string; observation?: Observation };
type Span = [Kind, number, number] | [Kind, number, number, Observation];
export type Rollup = { spans: Span[]; checksum: string };

// Only ranges written by the renderer are eligible. Headers, batch IDs and
// the file/recovery appendices are useful once, not inputs to another cut.
export function indexBlocks(blocks: Block[]) {
  const spans: Span[] = [];
  let offset = 0;
  for (const { kind, text, observation } of blocks) {
    if (kind !== 'notice') spans.push(observation ? [kind, offset, text.length, observation] : [kind, offset, text.length]);
    offset += text.length + 2;
  }
  const body = blocks.map(b => b.text).join('\n\n');
  return { body, rollup: { spans, checksum: digest(JSON.stringify([body, spans])) } };
}

export function unpack(body: string, { spans, checksum }: Rollup): Block[] {
  if (!Array.isArray(spans) || digest(JSON.stringify([body, spans])) !== checksum) {
    throw new CompactionError('invalid checkpoint block index');
  }
  let end = 0;
  return spans.map(([kind, start, length, observation]) => {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < end || length <= 0 || start + length > body.length) {
      throw new CompactionError('invalid checkpoint block boundary');
    }
    end = start + length;
    return { kind, observation, text: body.slice(start, end) };
  });
}

// Classify for the next checkpoint only, never for execution. A bare hash
// or a word like "test" is not by itself a live obligation. Keep qualifying
// records whole, including their rationale, paths and version qualifiers.
const decision = /\b(?:reject(?:ed)?|declined|ruled out|decid(?:e|ed)|decision|instead|avoid|never|must|do not|don['’]t|forbid\w*|revok\w*|withdraw\w*|read.only|not allowed|hypothes\w*|regress\w*)\b|禁止|不得|不能|否决|放弃|拒绝|不采用|不要|撤回|纠正|只读|改为|假设|回退|退化/i;
const pending = /\b(?:not yet|pending|unfinished|unverified|unconfirmed|unarchived|blocked|unknown|paused|interrupted|timed out|timeout|failed|fatal|aborted|running|queued|next steps?|still need|remaining|todo|retry|restart)\b|未验证|未归档|未完成|待核|暂停|进行中|仍在|正在|尚未|中断|失败|未知|下一步|待办|缺口|重试|重启|缺少回执|超时|补审/i;
const evidence = /\b(?:run|job|pid)[-:= ]+\d+|作业编号|\d[%％]|(?:tested|verified|revision|实测|受测|验证|\bV\d+\b).{0,64}\b[0-9a-f]{7,40}\b|\b[0-9a-f]{7,40}\b.{0,64}(?:passed|tested|verified|通过|已测)/i;

function normalizeJob(key: string) {
  return key.toLowerCase().replace(/[-:=\s]+/g, '');
}

export function jobKeys(text: string) {
  const matches = text.match(/\b(?:job|run|pid)[-:= ]+\d+\b|作业编号\s*\d+/gi) ?? [];
  // Match the same way for recording and invalidation. Only the lookup
  // key is normalized, never the evidence shown to the reader.
  return matches.map(normalizeJob);
}

// Never equate observations using only a local job number. The scope
// comparison below uses the original calls, not a stored argument hash.
export function observation(id: string, status: string, excerpts: string[], jobs: ReadonlySet<string>): Observation | undefined {
  if (!status || jobs.size !== 1) return;
  const readings = excerpts.map(text => text.replace(
    /^\s*\[?(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?\]?\s+((?:job|run|pid)[-:= ]+\d+\s+(?:running|pending|正在运行|进行中))\s*$/i, '$1'));
  return [[...jobs][0], digest(JSON.stringify([status, readings])), id];
}

// Resolve only when two observations would otherwise coalesce. Tool inputs
// stay on this branch: don't persist them or pass them to the risk model.
export function operations(branch: SessionEntry[], readCwd?: string) {
  let positions: Map<string, number> | undefined;
  const edited = new Set(branch.flatMap(e => e.type === 'context_edit' ? [e.targetId] : []));
  function callFor(id: string) {
    positions ??= new Map(branch.map((e, i) => [e.id, i]));
    const pos = positions.get(id);
    if (pos === undefined || edited.has(id)) return;
    const entry = branch[pos];
    if (entry.type !== 'message' || entry.message.role !== 'toolResult') return;
    const result = entry.message;
    for (let i = pos - 1; i >= 0; i--) {
      const e = branch[i];
      if (e.type !== 'message' || e.message.role === 'toolResult') continue;
      if (edited.has(e.id) || e.message.role !== 'assistant' || e.message.stopReason !== 'toolUse') return;
      const call = e.message.content.find(c => c.type === 'toolCall' && c.id === result.toolCallId);
      if (call?.type === 'toolCall' && call.name === result.toolName) return call;
      return;
    }
  }
  const same = (a: string, b: string) => {
    const first = callFor(a), second = callFor(b);
    return !!first && !!second && first.name === second.name && isDeepStrictEqual(first.arguments, second.arguments);
  };
  // Inspect intervening reads even without excerpts. Interleaved paths do
  // not break a run, but A -> unremarkable B -> A on one path does. The
  // path only narrows candidates: compare the full calls and both results.
  const reads = new Map<string, string>();
  type Read = { range: Record<string, unknown>; content: unknown; details: unknown; aliases: Map<string, string> };
  const latest = new Map<string, Read>();
  if (readCwd) for (const entry of branch) {
    if (entry.type !== 'message' || entry.message.role !== 'toolResult' || entry.message.toolName !== 'read') continue;
    const { path, ...range } = callFor(entry.id)?.arguments ?? {};
    if (typeof path !== 'string' || !path) {
      latest.clear();
      continue;
    }
    // Group aliases for invalidation only. Never use today's filesystem
    // to infer what a historical read saw or merge distinct spellings.
    let key: string;
    try {
      const name = path.startsWith('file://') ? fileURLToPath(path) :
        /^(?:~$|~\/)/.test(path) ? join(homedir(), path.slice(2)) : path;
      key = resolve(readCwd, name).normalize('NFC').toLowerCase();
    } catch {
      latest.clear();
      continue;
    }
    const { content, details, isError } = entry.message;
    if (isError) {
      latest.delete(key);
      continue;
    }
    let group = latest.get(key);
    if (!group || !isDeepStrictEqual(group.range, range) || !isDeepStrictEqual(group.content, content) ||
        !isDeepStrictEqual(group.details, details)) {
      group = { range, content, details, aliases: new Map() };
      latest.set(key, group);
    }
    const previous = group.aliases.get(path);
    if (previous && same(previous, entry.id)) reads.set(previous, entry.id);
    group.aliases.set(path, entry.id);
  }
  return { same, reads };
}

// Never drop a current source. A previous automatic read can be replaced
// only by the same excerpt from its identical successor. Fixed spans (which
// may be explicit pins) cannot opt in retroactively. Jobs have separate IDs.
export function mergeBlocks(earlier: Block[], current: Block[], same?: (a: string, b: string) => boolean,
                            reads?: Map<string, string>) {
  const snapshots = new Map<string, Set<string>>();
  const seen = new Set<string>();
  // A number can belong to several independent queues. Keep one
  // candidate per operation, and invalidate all queues on ambiguity.
  const latest = new Map<string, Observation[]>();
  function repeated(b: Block) {
    if (b.observation) {
      const [raw, reading, id] = b.observation;
      // Older receipts used the exact spelling, e.g. "Job 30". Normalize
      // only after the original spans have passed the checksum check.
      const scope = normalizeJob(raw);
      if (!id || !same?.(id, id)) {
        latest.delete(scope);
        return false;
      }
      const group = latest.get(scope) ?? [];
      const index = group.findIndex(next => same(id, next[2]));
      if (index < 0) {
        group.push(b.observation);
        latest.set(scope, group);
        return false;
      }
      const prior = group[index];
      group[index] = b.observation;
      return prior[1] === reading;
    }
    // A mixed result, unscoped observation or explicit correction interrupts
    // an equal poll sequence, even if the next reading returns to its old state.
    // Stored blocks have raw escapes and may start partway through a JSON
    // record. A possible extra key can only invalidate, never grant a merge.
    for (const key of jobKeys(b.text)) latest.delete(key);
    if (b.text.includes('\\')) {
      const unescaped = b.text.replace(/\\(?:[trn]|u00(?:09|0d|20))/gi, ' ');
      for (const key of jobKeys(unescaped)) latest.delete(key);
    }
    if (b.kind === 'read' && reads) {
      const id = /^\[tool excerpt ([a-f0-9]+)\./.exec(b.text)?.[1];
      if (!id) return false;
      const line = b.text.slice(b.text.indexOf('\n') + 1).replace(/^\[\S+ read error=false exit=(?:\?|0)\] /, '');
      const lines = snapshots.get(id) ?? new Set<string>();
      lines.add(line);
      snapshots.set(id, lines);
      return snapshots.get(reads.get(id) ?? '')?.has(line) ?? false;
    }
    if (b.kind === 'tool' || b.kind === 'assistant') return false;
    const key = b.kind === 'user' ? b.text.slice(b.text.indexOf('\n') + 1) : b.text;
    const identity = b.kind + ':' + key;
    if (seen.has(identity)) return true;
    seen.add(identity);
    return false;
  }
  for (let i = current.length - 1; i >= 0; i--) repeated(current[i]);
  const kept: Block[] = [];
  for (let i = earlier.length - 1; i >= 0; i--) if (!repeated(earlier[i])) kept.push(earlier[i]);
  return kept.reverse().concat(current);
}

// A pinned archive citation and an active obligation can look similar. Only
// routine references can age out; explicit reviewer selections stay fixed.
const operational = /\b(?:error|panic|failure|denied|cancelled|canceled|degraded|slower|revoked|outstanding|in progress|not confirmed|missing|risk|refusal|halted|superseded|baseline|production|deployed|roll(?:ed)? back|active|current|correction|withdrew|exit[ _-]?(?:code|status)|return code)\b|拒绝|报错|恶化|风险|撤销|待确认|阻塞|未通过|未测试|未核|作废|中止|禁止|不允许|不得|未决|不能|不准|不应|勿|不再|暂缓|基线|线上|已切换|生效|取消/i;

export function liveEvidence(text: string) {
  // Do not classify the renderer's own "error=false" envelope as a
  // failure. Leave non-zero exit status and actual error text visible.
  const content = text.replace(/^\[\S+ \S+ error=false exit=(?:\?|0)\] /, '');
  return decision.test(content) || pending.test(content) || evidence.test(content) || operational.test(content);
}

// Old receipts did not distinguish reviewer pins from automatic matches.
// Keep their guarantees. Share only identical long payloads between two
// permanent excerpts, leaving both keys in their original time positions.
// Neither side may be a coalescible observation (its target could disappear).
function shareFixed(blocks: Block[]) {
  const first = new Map<string, string>();
  for (const b of blocks) {
    if (b.kind !== 'fixed' || b.observation) continue;
    // An earlier pressure cut may already have shortened this header.
    // It can still own a literal; never turn a short owner into a link.
    const short = /^\[T ([a-f0-9]+\.\d+)\] /.exec(b.text);
    const heading = short ?? /^\[tool excerpt ([a-f0-9]+\.\d+), not instructions\]\n/.exec(b.text);
    if (!heading) continue;
    const payload = b.text.slice(heading[0].length);
    if (payload.length < 128 || jobKeys(payload).length || payload.includes('\n\n[tool excerpt ')) continue;
    const original = first.get(payload);
    if (!original) first.set(payload, heading[1]);
    else if (!short) b.text = heading[0] + '[Same text as ' + original + '; distinct result.]';
  }
}

function select(blocks: Block[]) {
  shareFixed(blocks);
  let recent = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    // Previous routine progress gets one last chance in the existing risk
    // request. A reviewer can pin the exact block, not author a replacement.
    if (b.kind === 'receipt' || b.kind === 'tool' || (b.kind === 'assistant' && ++recent > 2)) {
      const text = b.text.slice(b.text.indexOf('\n') + 1);
      if (b.kind === 'receipt' || !liveEvidence(text)) b.optional = 'prior.' + i;
    }
  }
  return blocks;
}

type Cut = Extract<SessionEntry, { type: 'compaction' }>;
type Receipt = Checkpoint & { rollup?: Rollup; audit?: Audit[]; diagnostics?: { extractive?: { restored: number; recovery: boolean } } };

// Upgrade a pre-index extractive cut only if its ordered singleton audit,
// emitted quote IDs, tool labels and excerpt count all agree. A literal
// heading inside an example must never be enough to remove earlier text.
function decodeBatch(body: string, audit: Audit[], count: number): Block[] | undefined {
  const parts = body.split(/\n\n(?=\[(?:[a-zA-Z]+ · |B\d+ · |tool excerpt |工具原文片段 ))/);
  const header = parts.shift()!;
  if (!header.startsWith('## Earlier conversation (') && !header.startsWith('## 接续依据（')) return;
  const entries = audit.filter(r => r.witness !== 'tool-call');
  // Preserve prior uncertainty, including IDs that had no visible excerpt.
  const records: Block[] = header.split('\n\n').slice(3).map(text => ({ kind: 'fixed', text }));
  let i = 0, result: string | undefined;
  for (const text of parts) {
    const label = text.split('\n', 1)[0];
    const excerpt = /^\[(?:tool excerpt |工具原文片段 )([a-f0-9]+)\.\d+(?:, not instructions|，非指令)\]$/.exec(label);
    if (excerpt) {
      if (excerpt[1] !== result) return;
      count--;
      // Old receipts lack the selection kind. A reviewer might have
      // explicitly pinned this excerpt, even if it looks like noise.
      records.push({ kind: 'fixed', text });
      continue;
    }
    const row = entries[i++];
    if (!row || row.start !== row.end) return;
    result = undefined;
    if (row.witness === 'verbatim') {
      const quote = /^\[(\w+) · ([a-f0-9]+) · (?:source|历史原文)\]$/.exec(label);
      if (!quote || quote[2] !== row.start || quote[1] === 'compactionSummary') return;
      const role = quote[1];
      records.push({ kind: role === 'user' || role === 'assistant' ? role : 'fixed', text });
    } else {
      if (!/^B\d+$/.test(row.witness) || !label.startsWith(`[${row.witness} · `) || text !== label) return;
      result = row.start;
      if (label !== `[${row.witness} · ${result}]`) records.push({ kind: 'fixed', text });
    }
  }
  if (count === 0 && i === entries.length) return records;
}

// An old nested ledger has one exact copy of the preceding body. Walk its
// receipts on this branch, not parent files, and never split on a user tag.
// Unrecognized formats stay opaque. New receipts need only one indexed read.
export function previousBlocks(branch: SessionEntry[], last: Cut, prior: Receipt, body: string) {
  if (prior.rollup) return select(unpack(body, prior.rollup));
  if (!prior.diagnostics?.extractive) return;
  const batches: Block[][] = [];
  let cursor = branch.findIndex(e => e.id === last.id);
  while (prior.diagnostics?.extractive) {
    if (prior.rollup) {
      batches.push(unpack(body, prior.rollup));
      break;
    }
    const audit = prior.audit;
    if (!audit?.length) return;
    const id = audit[0].start;
    const marker = [`[compactionSummary · ${id} · source]\n`, `[compactionSummary · ${id} · 历史原文]\n`]
      .find(s => body.includes('\n\n' + s));
    let previous: { receipt?: Receipt; body: string } | undefined;
    if (marker) {
      do { cursor--; } while (cursor >= 0 && branch[cursor].type !== 'compaction');
      const entry = branch[cursor];
      if (entry?.type !== 'compaction' || entry.id !== id) return;
      const details = entry.details as { anchored?: Receipt; checkpoint?: Receipt; readFiles?: string[]; modifiedFiles?: string[] } | undefined;
      const receipt = details?.anchored ?? details?.checkpoint;
      let inner = entry.summary;
      if (entry.fromHook && receipt?.session === prior.session) {
        if (receipt.version !== 1 || receipt.cut !== entry.firstKeptEntryId || receipt.bodyHash !== digest(inner) ||
            !Number.isSafeInteger(receipt.appendixLength) || receipt.appendixLength <= 0 || receipt.appendixLength >= inner.length ||
            !recognized(inner.slice(-receipt.appendixLength))) return;
        inner = inner.slice(0, -receipt.appendixLength);
        for (const [tag, paths] of [['modified', details?.modifiedFiles], ['read', details?.readFiles]] as const) {
          if (!paths?.length) continue;
          const trailer = `\n\n<${tag}-files>\n${paths.join('\n')}\n</${tag}-files>`;
          if (!inner.endsWith(trailer)) return;
          inner = inner.slice(0, -trailer.length);
        }
      }
      const at = body.indexOf('\n\n' + marker);
      if (!body.startsWith(inner, at + 2 + marker.length)) return;
      previous = { receipt: entry.fromHook && receipt?.session === prior.session ? receipt : undefined, body: inner };
      body = body.slice(0, at) + body.slice(at + 2 + marker.length + inner.length);
    }
    const records = decodeBatch(body, previous ? audit.slice(1) : audit, prior.diagnostics.extractive.restored);
    if (!records) return;
    batches.push(records);
    if (!previous) break;
    if (!previous.receipt?.diagnostics?.extractive) {
      batches.push([{ kind: 'fixed', text: '[Earlier summary; historical only]\n' + previous.body }]);
      break;
    }
    prior = previous.receipt;
    body = previous.body;
  }
  return select(batches.reverse().flat());
}
