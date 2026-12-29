import type { Usage } from '@earendil-works/pi-ai';
import type { Audit } from './review.ts';

export const failureType = 'pi.compact.failure.v1';
export const modelWaitMs = 90_000;
export const preparationMs = 10_000;
export const publicationMs = modelWaitMs + preparationMs + 5_000;
export type Stage = 'history' | 'prefix' | 'verify' | 'repair' | 'recheck';
type Issue = 'model-gap' | 'identifier' | 'invalid-json' | 'coverage';
// Never persist a free-form model explanation. These are diagnostic hints,
// not evidence that a particular action is authorized or a claim is correct.
function category(reason: string) {
  if (/授权|权限|禁止|推送|permission|authoriz|forbid|prohibit/i.test(reason)) return 'authority';
  if (/作业|重启|状态|任务号|job|restart|running/i.test(reason)) return 'job';
  if (/版本|提交号|revision|version|commit/i.test(reason)) return 'version';
  if (/证据|归档|实测|实验|回退|evidence|archive|measurement|regression/i.test(reason)) return 'evidence';
  if (/纠正|否决|矛盾|纠错|contradic|rejected|supersede|correction/i.test(reason)) return 'correction';
  if (/假设|未核|不确定|assumption|hypothesis|uncertain/i.test(reason)) return 'uncertainty';
  return 'other';
}
type Step = { stage: Stage; window?: number; startMs: number; ms: number; cached: boolean;
  input?: number; output?: number; reasoning?: number; cacheRead?: number; total?: number; status: string };

// A single, bounded, volatile workspace per extension instance. Never put
// proposed text, model verdicts or user/tool content in session metadata.
export class Progress {
  scope: string;
  drafts = new Map<string, string>();
  verified = new Map<string, Audit[]>();
  resume?: { key: string; body: string; gaps?: { id: string; reason: string }[] };
  constructor(scope: string) { this.scope = scope; }
}

export class Attempt {
  started = performance.now();
  steps: Step[] = [];
  issues: { stage: Stage; window: number; kind: Issue; count: number; ids: string[]; categories: string[] }[] = [];
  progress?: Progress;
  knowledge?: { ms: number; timedOut: boolean; topicPages: number; verified: number; pending: number };
  legacy = false;
  parallel = false;
  ledger = false;
  // Self-issued appendix detached before the next draft, never persisted here.
  previous?: string;
  deadline?: number;
  recovery = false;
  transportFailure = false;
  legacyDeferral = false;
  ordinaryRecovery?: 'draft' | 'review' | 'persisted';
  deferredIssues?: { count: number; kinds: string[]; fingerprints: string[] };
  extractive?: { restored: number; deferred: number; indexed: number; recovery: boolean };
  // Only valid while this proposal still owns the original session and leaf.
  failure?: () => { episode: string; prefix: string; recoverable: boolean } | undefined;

  start(stage: Stage, window?: number, cached = false) {
    const start = performance.now();
    const step: Step = { stage, window, cached, startMs: Math.round(start - this.started), ms: 0, status: cached ? 'hit' : 'failed' };
    this.steps.push(step);
    return (status: string, usage?: Usage) => {
      step.ms = Math.round(performance.now() - start);
      step.status = status;
      if (usage) Object.assign(step, { input: usage.input, output: usage.output, reasoning: usage.reasoning,
        cacheRead: usage.cacheRead, total: usage.totalTokens });
    };
  }

  issue(stage: Stage, window: number, kind: Issue, ids: string[] = [], reasons: string[] = []) {
    this.issues.push({ stage, window, kind, count: ids.length, categories: [...new Set(reasons.map(category))],
      ids: ids.filter(id => /^[a-f0-9]{8,64}$/.test(id)).slice(0, 8) });
  }

  // Reason is an internal code, never provider text or a model's explanation.
  report(reason: string) {
    return { engine: 'pi-anchored-compaction/v1', reason, modelWaitMs, ms: Math.round(performance.now() - this.started),
      steps: this.steps, issues: this.issues, knowledge: this.knowledge, extractive: this.extractive,
      ...(this.deferredIssues ? { deferredIssues: this.deferredIssues } : {}),
      ...(this.ordinaryRecovery ? { ordinaryRecovery: this.ordinaryRecovery } : {}),
      ...(this.legacyDeferral ? { legacyDeferral: true } : {}) };
  }
}
