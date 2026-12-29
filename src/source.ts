import type { ToolResultMessage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';

export function visibleText(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(c => c?.type === 'text' && typeof c.text === 'string')
    .map(c => c.text).join('\n') : '';
}

// Reject the entire value, not just a matching line. This is a precaution, not
// a secret detector. Never index arguments, provider metadata, or reasoning.
export function sensitive(s: string) {
  return /-----BEGIN [\w ]*PRIVATE KEY|\b(?:bearer\s+\S+|(?:authorization|password|passwd|cookie|api[_-]?key|[\w-]*token|secret|凭据|密码|密钥)\s*["']?\s*[:=]\s*\S+)|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{10,}|:\/\/[^\s/]+:[^\s/]+@/i.test(s);
}

// Offsets in historical tool excerpts include this exact envelope.
export function toolEnvelope(m: ToolResultMessage) {
  const d = m.details as { exit_code?: number; exitCode?: number } | undefined;
  return `[${m.toolCallId} ${m.toolName} error=${m.isError} exit=${d?.exit_code ?? d?.exitCode ?? '?'}] `;
}

export function searchableToolText(name: string, body: string) {
  return !!body && !/^(?:anchored_search|anchored_read|anchored_work|search_compacted_history|read_compacted_history|session_work)$/.test(name) && !sensitive(body);
}

// Shell shortcuts are observations, not user messages. Neither the checkpoint
// nor the history tool needs the command, its arguments or the spill path.
type Shell = { output: string; exitCode: number | undefined; cancelled: boolean; truncated: boolean };
export function shellStatus(m: Shell) {
  return '[shell exit=' + (m.exitCode ?? '?') + ' cancelled=' + m.cancelled + ' truncated=' + m.truncated + ']';
}
export function shellOutput(m: Shell) {
  return shellStatus(m) + '\n' + m.output;
}

// A call without a result may have taken effect. Report only its name and
// source ID, never its arguments or a guessed status.
export function missingResult(id: string, tool: string, legacy = false) {
  const name = /^[\w.-]{1,100}$/.test(tool) ? tool : 'tool';
  return legacy ? `[${id} · ${name} 缺少回执，结果未知；先只读核实，不得重复执行]` :
    `[${id} · ${name} has no recorded result; outcome unknown. Check before retrying.]`;
}

export function editsOn(branch: SessionEntry[]) {
  const edits = new Map<string, Extract<SessionEntry, { type: 'context_edit' }>>();
  for (const entry of branch) if (entry.type === 'context_edit') edits.set(entry.targetId, entry);
  return edits;
}
