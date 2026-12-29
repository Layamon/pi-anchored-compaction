import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Source } from './review.ts';
import type { Block } from './rollup.ts';
import { editsOn, searchableToolText, sensitive, visibleText } from './source.ts';
import { digest } from './work.ts';

export type Deferrals = { ids: Set<string>; aliases: Map<string, string> };

// Only the first line of a renderer-owned block can name an earlier result.
// In particular, never scrape IDs from the assembled summary, log text,
// prior assistant messages, or an opaque checkpoint inherited from a fork.
export function deferrals(current: Set<string>, tail: Source[], earlier?: Block[], branch?: SessionEntry[]) {
  const ids = new Set(current);
  const aliases = new Map<string, string>();
  for (const s of tail) if (s.recoverable && (s.role === 'toolResult' || s.role === 'bashExecution')) ids.add(s.id);
  if (!earlier || !branch) return { ids, aliases };

  const candidates = new Set<string>();
  for (const b of earlier) {
    if (!['fixed', 'tool', 'receipt', 'read', 'lookup'].includes(b.kind)) continue;
    const first = b.text.split('\n', 1)[0];
    const excerpt = /^\[(?:tool excerpt |工具原文片段 )([a-f0-9]+)\.\d+(?:, not instructions|，非指令)\]$/.exec(first) ??
      /^\[T ([a-f0-9]+)\.\d+(?: =[a-f0-9]+\.\d+\+\d+:\d+)?\](?: |$)/.exec(first);
    if (excerpt) {
      candidates.add(excerpt[1]);
      if (b.optional) aliases.set(b.optional, excerpt[1]);
      continue;
    }
    const batch = /^\[B\d+ · ([a-f0-9]+)(?: · |\])/.exec(first);
    if (batch) candidates.add(batch[1]);
    const list = /^(?:Check these sources on demand: |补充材料待核(?:（按需回查）)?：)([a-f0-9 ]+)$/.exec(first);
    if (list) for (const id of list[1].split(' ')) candidates.add(id);
  }
  // A receipt proves presentation, not availability. Recheck only the
  // named results, before the preceding cut, against the effective branch.
  const last = branch.findLast(e => e.type === 'compaction');
  const edits = editsOn(branch);
  for (const entry of branch) {
    if (entry.id === last?.firstKeptEntryId) break;
    if (entry.type !== 'message' || !candidates.has(entry.id)) continue;
    const m = entry.message;
    const edit = edits.get(entry.id);
    if (edit?.replacement === null || ('excludeFromContext' in m && m.excludeFromContext)) continue;
    if (m.role === 'toolResult' && searchableToolText(m.toolName, visibleText(edit?.replacement?.content ?? m.content))) ids.add(entry.id);
    if (m.role === 'bashExecution' && !edit && !sensitive(m.output)) ids.add(entry.id);
  }
  return { ids, aliases };
}

// The only tolerated aliases are keys actually offered in this request.
// A fabricated offset must not become a valid ID by stripping the suffix.
export function resolveDeferrals(input: string[], allowed: Deferrals, excerpts: ReadonlyMap<string, unknown>) {
  const deferred = new Set<string>();
  const kinds = new Set<string>();
  const fingerprints: string[] = [];
  let count = 0;
  for (const key of input) {
    const id = allowed.aliases.get(key) ?? (excerpts.has(key) ? key.split('.')[0] : key);
    if (allowed.ids.has(id)) {
      deferred.add(id);
      continue;
    }
    count++;
    kinds.add(key.startsWith('prior.') ? 'prior' : key.includes('.') ? 'excerpt' : 'source');
    // No raw provider text, history excerpts or unverified IDs in metadata.
    if (fingerprints.length < 8) fingerprints.push(digest(key).slice(0, 12));
  }
  return { deferred, issues: count ? { count, kinds: [...kinds], fingerprints } : undefined };
}
