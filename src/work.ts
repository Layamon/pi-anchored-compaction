import { createHash } from 'node:crypto';
import type { CustomEntryDraft, ExtensionAPI, ExtensionContext, SessionEntry, TurnEndEvent } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { report } from './history.ts';
import { editsOn, searchableToolText, sensitive, visibleText } from './source.ts';

import { toolNames } from './integration.ts';

const work = 'pi.work.v1';
export const digest = (s: string) => createHash('sha256').update(s).digest('hex');

// Cues index possible work, never determine intent, success, or authorization.
const cues = {
  correction: /改口|否决|撤回|纠正|改为|替代|撤销|instead|revok|supersed|withdraw|retract|correction|reject|cancel/i,
  boundary: /禁止|不要|不得|只读|仅限|允许|不许|必须|不再|未经|先不|别改|暂不|仅分析|不能|不准|never|must|do not|only|forbid|cannot|not allowed|no longer|prohibit|avoid|don['’]t/i,
  hypothesis: /假设|可能|待证|猜测|hypothes|suspect/i,
  pending: /未完成|未验证|未归档|待核|暂停|中断|待办|下一步|阻塞|pending|paused|unverified|blocked|unfinished|unconfirmed|unknown/i,
  job: /后台|进行中|仍在|编译|不要重启|\b(?:pid|job|run)[-=: ]\d+|in progress|running|background|queued/i,
  evidence: /证据|归档|回退|实验|测试|验证|基线|\bV\d+\b|\b[0-9a-f]{7,40}\b|regression|evidence|baseline/i,
  failure: /异常|故障|报错|失败|错误|error|fail|panic|timeout/i,
};
export function tags(s: string) {
  return Object.entries(cues).filter(([, re]) => re.test(s)).map(([key]) => key);
}

type Link = { id: string; role: 'user' | 'assistant' | 'toolResult'; edit?: string; tags: string[]; interactive?: boolean };
type Delta = { session: string; links: Link[] };

// A delta stores typed source links, not a second, independently editable copy
// of the conversation. The whole producing turn is invalid if a dependency was
// edited or dropped. A copied link on a fork is not an interactive event there.
export function workItems(branch: SessionEntry[], session: string, interactiveOnly = false) {
  const edits = editsOn(branch);
  const seen = new Map<string, SessionEntry>();
  const items = new Map<string, Link & { body: string; record: string }>();
  for (const e of branch) {
    if (e.type === 'custom' && e.customType === work) {
      const data = e.data as Delta;
      if (!Array.isArray(data?.links) || !data.links.every(l => {
        const src = seen.get(l?.id);
        return src?.type === 'message' && src.message.role === l.role && Array.isArray(l.tags) &&
          edits.get(l.id)?.id === l.edit && edits.get(l.id)?.replacement !== null;
      })) continue;
      for (const link of data.links) {
        if (interactiveOnly && !link.interactive) continue;
        const src = seen.get(link.id);
        if (src?.type !== 'message' || !['user', 'assistant', 'toolResult'].includes(link.role)) continue;
        const m = src.message;
        if (!('content' in m) || ('excludeFromContext' in m && m.excludeFromContext)) continue;
        const body = visibleText(edits.get(link.id)?.replacement?.content ?? m.content);
        if (!body || sensitive(body)) continue;
        items.set(link.id, { ...link, body, record: e.id, interactive: data.session === session && link.interactive });
      }
    }
    seen.set(e.id, e);
  }
  return items;
}

export function registerWork(pi: ExtensionAPI, legacy = false) {
  let interactive: string | undefined;
  const reset = () => { interactive = undefined; };
  pi.on('session_start', reset);
  pi.on('session_tree', reset);
  pi.on('agent_settled', reset);
  pi.on('input', (event, ctx) => {
    interactive = ctx.mode === 'tui' && event.source === 'interactive' ? digest(event.text.trim()) : undefined;
  });
  function collect(event: TurnEndEvent, ctx: ExtensionContext): CustomEntryDraft | undefined {
    const sm = ctx.sessionManager;
    const links: Link[] = [];
    const sources: SessionEntry[] = [];
    // Walk only the new span, not every message in a multi-month session.
    let e = sm.getEntry(event.messageEntryId);
    while (e && e.type !== 'compaction' && !(e.type === 'custom' && e.customType === work)) {
      if (e.type === 'message') sources.push(e);
      e = e.parentId ? sm.getEntry(e.parentId) : undefined;
    }
    sources.reverse();
    for (const id of event.toolResultEntryIds) {
      const result = sm.getEntry(id);
      if (result) sources.push(result);
    }
    for (const entry of sources) {
      if (entry.type !== 'message') continue;
      const m = entry.message;
      if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'toolResult') continue;
      if ('excludeFromContext' in m && m.excludeFromContext) continue;
      if (m.role === 'toolResult' && !searchableToolText(m.toolName, visibleText(m.content))) continue;
      const body = visibleText(m.content);
      const human = m.role === 'user' && interactive === digest(body.trim());
      if (m.role === 'user') reset();
      if (sensitive(body)) continue;
      const kinds = tags(body);
      if (m.role === 'toolResult' && m.isError) kinds.push('tool-error');
      if (m.role === 'assistant' && m.stopReason !== 'stop') kinds.push(m.stopReason);
      if (m.role === 'toolResult' && !kinds.length) continue;
      links.push({ id: entry.id, role: m.role, tags: kinds, ...(human ? { interactive: true } : {}) });
    }
    if (!links.length) return;
    const data: Delta = { session: sm.getSessionId(), links };
    return { type: 'custom', customType: work, data };
  }
  pi.registerTool({
    name: toolNames(legacy).work, label: 'Session work',
    description: 'Find current-branch work notes by text, source ID or tag (pending, job, correction, hypothesis, evidence, failure, boundary). Newest first; historical candidates only. Check later corrections and live job status before action.',
    parameters: Type.Object({ query: Type.Optional(Type.String({ maxLength: 160 })), skip: Type.Optional(Type.Integer({ minimum: 0 })) }),
    async execute(_, { query = '', skip = 0 }, _signal, _update, ctx) {
      const sm = ctx.sessionManager;
      const q = query.trim().toLowerCase();
      const notes = [...workItems(sm.getBranch(), sm.getSessionId()).values()].reverse();
      const matches = [];
      const corrections = notes.filter(n => n.role === 'user' && n.tags.includes('correction'));
      for (const { id, role, body, tags, record } of notes) {
        const pos = body.toLowerCase().indexOf(q);
        if (pos < 0 && q !== id && !tags.includes(q)) continue;
        if (skip-- > 0) continue;
        const start = Math.max(0, pos - 120);
        matches.push({ id, record, role, tags, excerpt: body.slice(start, start + 560), truncated: start > 0 || body.length > 560 });
        if (matches.length === 8) break;
      }
      return report({ status: 'historical, not approval', matches, correctionCount: corrections.length,
        checkCorrections: corrections.slice(0, 4).map(c => ({ id: c.id, excerpt: c.body.slice(0, 320) })) });
    },
  });
  return collect;
}
