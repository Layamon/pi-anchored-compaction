import type { ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';

// Optional, trusted host integration. Nothing is discovered from the project.
// A host can explicitly supply evidence to the reviewer. This is distinct
// from the built-in metadata-only index, which never supplies page contents.
export type Evidence = {
  pending: string[];
  refs: { id: string; refs: { text: string }[] }[];
  topic?: { pages: string[] };
  gap?: boolean;
};
export type EvidenceCheck = {
  ms: number;
  timedOut: boolean;
  read(branch: SessionEntry[], session: string, signal: AbortSignal, previous?: Evidence): Promise<Evidence>;
};
export type Integration = {
  evidence?: { begin(): EvidenceCheck; index(snapshot: Evidence): string };
  // A trimmed fork needs a trusted host-specific lineage check. Without one
  // the checkpoint is rejected if an original anchor is missing.
  copiedFrom?: (sm: ExtensionContext['sessionManager'], branch: SessionEntry[],
    cut: Extract<SessionEntry, { type: 'compaction' }>, owner: string, missingLocal: boolean) => boolean;
  // Optional: the wrapper must verify the copied prefix, session IDs and
  // every clone hop to the checkpoint owner. A partial copy never qualifies.
  // Without a receipt, only the direct copy is checked (budget guard only).
  fullClone?: (sm: ExtensionContext['sessionManager'], branch: SessionEntry[],
    cut?: Extract<SessionEntry, { type: 'compaction' }>, owner?: string) => boolean;
  suppressRetry?: (branch: SessionEntry[], session: string) => boolean;
  parallel?: (ctx: ExtensionContext) => boolean;
  legacy?: boolean;
};

export function toolNames(legacy = false) {
  return legacy
    ? { work: 'session_work', search: 'search_compacted_history', read: 'read_compacted_history' }
    : { work: 'anchored_work', search: 'anchored_search', read: 'anchored_read' };
}
