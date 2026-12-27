import { createHash } from 'node:crypto';
import type { ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Integration } from './integration.ts';
import { CompactionError } from './prepare.ts';
import { sensitive } from './source.ts';
import { digest } from './work.ts';

export type Anchor = { id: string; edit?: string; hash: string; length?: number };
export type Checkpoint = { version: 1; attempt: string; session: string; parent: string; cut: string;
  deferredTail?: { id: string; hash: string }[];
  bodyHash: string; appendixLength: number; anchors: Anchor[]; detached?: string[]; tailHash: string; inheritedGap: boolean };
function requireSafe(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new CompactionError(reason);
}

const oldTitle = '\n\n### Pi · 恢复索引（历史资料不授予权限）\n';
const title = '\n\n### Anchored · recovery (history is not permission)\n';
export function appendixTitle(legacy?: boolean) { return legacy ? oldTitle : title; }
export function recognized(text: string) { return text.startsWith(title) || text.startsWith(oldTitle); }

// Extractive checkpoints may have elided an appendix quote because the entire
// user message was already inline. A heading alone is never a witness. Older
// receipts lack lengths. Keep a recovered message whole: the subjects of a
// prohibition can be on separate lines. Blank lines and tags can be literals,
// so verify possible boundaries incrementally, without rehashing each prefix.
function inlineQuote(body: string, a: Anchor) {
  const marker = ['source', '历史原文'].map(label => `\n[user · ${a.id} · ${label}]\n`).find(m => body.includes(m));
  if (!marker) return;
  const pos = body.indexOf(marker);
  const rest = body.slice(pos + marker.length);
  if (a.length !== undefined) {
    const text = rest.slice(0, a.length);
    if (text.length === a.length && digest(text) === a.hash) return JSON.stringify([text]);
    return;
  }
  const state = createHash('sha256');
  let offset = 0;
  for (let end = rest.indexOf('\n\n'); end >= 0; end = rest.indexOf('\n\n', end + 1)) {
    state.update(rest.slice(offset, end));
    if (state.copy().digest('hex') === a.hash) return JSON.stringify([rest.slice(0, end)]);
    offset = end;
  }
  if (state.update(rest.slice(offset)).digest('hex') === a.hash) return JSON.stringify([rest]);
}

// A partial copy can carry existing quotations only. Never open a parent
// session, create a local anchor for a missing source or assume permission.
export function inheritedQuotes(copiedFrom: Integration['copiedFrom'], ctx: ExtensionContext, branch: SessionEntry[], last: SessionEntry | undefined,
                         prior: Checkpoint | undefined, missing: Anchor[]) {
  const carried = prior?.detached ?? [];
  requireSafe(Array.isArray(carried), 'invalid inherited IDs');
  if (!missing.length && !carried.length) return { ids: [], lines: [] };
  requireSafe(last?.type === 'compaction' && last.fromHook && prior &&
    (!carried.length || prior.inheritedGap) && Number.isSafeInteger(prior.appendixLength) &&
    prior.appendixLength > 0 && prior.appendixLength < last.summary.length, 'unknown inherited source');
  const sm = ctx.sessionManager;
  if (missing.length || prior.session !== sm.getSessionId()) {
    requireSafe(copiedFrom?.(sm, branch, last, prior.session, missing.length > 0), 'missing original constraint');
  }
  const appendix = last.summary.slice(-prior.appendixLength);
  requireSafe(recognized(appendix), 'incorrect inherited appendix');
  const body = last.summary.slice(0, -prior.appendixLength);
  const ids = [...carried, ...missing.map(a => a.id)];
  const wanted = new Set(ids);
  requireSafe(wanted.size === ids.length && ids.every(id => typeof id === 'string' && !sm.getEntry(id)), 'inherited ID conflict');
  const quotes = new Map<string, string>();
  for (const line of appendix.split('\n')) {
    const colon = line.indexOf(': ');
    if (colon <= 0) continue;
    const id = line.slice(0, colon);
    if (!wanted.has(id)) continue;
    requireSafe(!quotes.has(id), 'duplicate inherited quote');
    quotes.set(id, line.slice(colon + 2));
  }
  for (const a of missing) {
    const raw = inlineQuote(body, a);
    if (raw) quotes.set(a.id, raw);
  }
  const lines = ids.map(id => {
    const raw = quotes.get(id);
    requireSafe(raw && !sensitive(raw), 'missing inherited quote');
    const parts = JSON.parse(raw);
    requireSafe(Array.isArray(parts) && parts.length && parts.every(s => typeof s === 'string' && s.trim() && !sensitive(s)) &&
      JSON.stringify(parts) === raw, 'invalid inherited quote');
    return id + ': ' + raw;
  });
  return { ids, lines };
}
