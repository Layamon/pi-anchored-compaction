import { resolve } from "node:path";
import { sensitive, shellOutput } from './source.ts';
import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

type Preparation = SessionBeforeCompactEvent["preparation"];
type Messages = Preparation["messagesToSummarize"];
type Call = Pick<ToolCall, "name" | "arguments">;

const changes = new Set(["write", "edit", "replace", "replace_match", "insert", "copy", "move", "undo_last_change"]);
const ephemeral = /(?:^|\/)(?:tmp|temp|proc|sys|dev|\.cache|snapshots?|__snapshots__)\//i;
const artifact = /\.(?:log(?:\.\d+)?|diff|patch|out|err|core|snap|jsonl|trace|tmp|bak)$/i;
const diagnostic = /\b(?:error|fatal|panic|exception|failed|failure|assertion|timeout|denied|aborted|segfault|warning|evidence|exit[_ ]?(?:code|status))\b|失败|报错|异常|证据|未完成/i;

// Only local diagnostics may reach the UI or summary. Provider errors can quote request data.
export class CompactionError extends Error {}

export function isTimeout(error: unknown) {
  return error instanceof CompactionError && error.message === 'provider timeout';
}

export function modelFailure(message = "") {
  if (/flagged for possible|content.policy|content.filter|refusal|^WebSocket closed 1008\b/i.test(message)) return "provider policy refusal";
  if (/context (?:window|length)|context_length_exceeded|^WebSocket closed 1009\b/i.test(message)) return "provider context limit";
  // Pi may translate a 429 or WebSocket close before returning stopReason=error.
  if (/request (?:was )?aborted|user cancel(?:led|ed)/i.test(message)) return "summary aborted";
  if (/\b429\b|rate.limit|too many requests|^You have hit your ChatGPT usage limit\b/i.test(message)) return "provider rate limit";
  if (/\b(?:401|403|unauthorized|forbidden|permission denied)\b/i.test(message)) return "provider failure";
  // Provider messages can quote settings (e.g. timeout=45000) on unrelated
  // failures. Only recognize a timeout event, not an arbitrary substring.
  if (/^(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?(?:408\s+Request|504\s+Gateway)\s+Timeout\b/i.test(message.trim()) ||
      /\bETIMEDOUT\b|\btimed out\b|^(?:(?:request|provider|network|connection) )?timeout[.!]?$/i.test(message.trim())) return "provider timeout";
  if (/^WebSocket (?:error|closed(?: 1006)?|stream closed before response\.completed)$|^Codex stream ended without a stop reason$|\bECONNRESET\b/i.test(message)) return "provider connection error";
  if (/network|connection|fetch failed/i.test(message)) return "provider connection error";
  return "provider failure";
}

export function extensionLabel(type: string) {
  return /^[\w.:-]{1,80}$/.test(type) ? `Extension: ${type}` : "Extension";
}

function sourcePath(call: Call) {
  const path = call.arguments.path;
  if (typeof path !== "string" || !path || ephemeral.test(path) || artifact.test(path)) return;
  if (["read", "grep", "find", "ls"].includes(call.name)) return path;
}

function replayablePaths(call: Call, result: ToolResultMessage) {
  const direct = sourcePath(call);
  if (direct) return [direct];
  const nested = result.nestedCalls;
  if (call.name !== "codemode" || !nested?.complete || !nested.calls.length) return;
  const paths: string[] = [];
  for (const child of nested.calls) {
    if (child.status !== "ok" || !child.arguments) return;
    const path = sourcePath({ name: child.name, arguments: child.arguments });
    if (!path) return;
    paths.push(path);
  }
  return paths;
}

// If the protected budget is exhausted, improve on Pi's head-only 2,000
// characters by also retaining a diagnostic and the tail (often the exit status).
function excerpt(output: string) {
  if (output.length <= 2000) return output;
  const middle = output.slice(640, -640);
  const hit = middle.search(diagnostic);
  const evidence = hit < 0 ? "" : middle.slice(Math.max(0, hit - 120), hit + 480) + "\n[…]\n";
  return output.slice(0, 640) + "\n[…]\n" + evidence + output.slice(-640);
}

function reduceResult(call: Call, result: ToolResultMessage, old: boolean, budget: { extra: number }): ToolResultMessage {
  const output = result.content.map(c => c.type === "text" ? c.text : "").join("");
  const details = result.details as { exitCode?: number; exit_code?: number } | undefined;
  const exit = details?.exitCode ?? details?.exit_code;
  const failed = result.isError || (typeof exit === "number" && exit !== 0);
  const status = (failed ? "error" : "ok") + (typeof exit === "number" ? " exit=" + exit : "");
  const paths = !failed && output.length > 480 && !diagnostic.test(output)
    ? replayablePaths(call, result) : undefined;
  // The original command and call ID stay on the matching assistant message.
  const body = old && paths
    ? "[source output omitted; re-read " + paths.join(", ") + "]\n" + output.slice(0, 100) + "\n[…]\n" + output.slice(-100)
    : output;
  const labeled = "[" + result.toolName + " " + status + "] " + body;
  const extra = Math.max(0, labeled.length - 2000);
  // Leave room for volatile results: a single recent source dump must not
  // consume the whole allowance. Keep smaller pending reads intact.
  const protect = extra <= budget.extra && (!paths || (!old && extra <= 4000));
  if (protect) budget.extra -= extra;
  return { ...result, content: [{ type: "text", text: protect ? labeled : excerpt(labeled) }] };
}

export function prepareInput(p: Preparation, cwd: string, legacy = false, indexedTrailerLength?: number): Preparation {
  const files = new Map<string, { path: string; modified: boolean; recent: boolean }>();
  function track(path: unknown, modified: boolean, recent: boolean) {
    if (typeof path !== "string" || !path || /[\r\n<>]/.test(path)) return;
    const key = resolve(cwd, path);
    const prev = files.get(key);
    if (recent) files.delete(key); // Map insertion order gives the last use within each priority.
    files.set(key, { path, modified: modified || !!prev?.modified, recent: recent || !!prev?.recent });
  }

  // Pi skips fromHook.details on the next compaction. Consume the projected
  // summary's own trailer, never raw entries from a different branch or omission.
  // Native prefix-only splits can leave the previous trailer *before* a turn
  // separator. Consume those too, not arbitrary tags quoted in conversation.
  const trailer = /\n\n<(read|modified)-files>\n([^<>]+)\n<\/\1-files>(?=\s*$|\n\n(?:<(?:read|modified)-files>|\-\-\-\n\n\*\*Turn Context \(split turn))/g;
  const previousSummary = p.previousSummary?.replace(trailer, (tag, kind: string, paths: string, at: number, input: string) => {
    // For an indexed checkpoint the renderer owns only its checked suffix.
    // A matching tag in the preceding user or tool text is a literal.
    if (indexedTrailerLength !== undefined && at < input.length - indexedTrailerLength) return tag;
    for (const path of paths.split("\n")) track(path, kind === "modified", false);
    return "";
  });
  // Pi extracts fileOps from calls before checking whether they ran. Keep
  // inherited paths, but only count new operations with a successful result.
  const attemptedReads = new Set<string>();
  const attemptedWrites = new Set<string>();
  function record(name: string, path: unknown, success: boolean) {
    if (typeof path !== "string") return;
    if (name === "read") attemptedReads.add(resolve(cwd, path));
    if (changes.has(name)) attemptedWrites.add(resolve(cwd, path));
    if (success) track(path, changes.has(name), true);
  }

  const references = [previousSummary ?? ""];
  function reduce(messages: Messages, hasLaterUser = false) {
    const pending = new Map<string, ToolCall>();
    // Do not mask unprocessed results at a cut, even after a long tool batch.
    const processed = messages.findLastIndex(m => m.role === "assistant" && m.stopReason !== "error" &&
      m.stopReason !== "aborted" && m.content.some(c => c.type === "text" && c.text.trim()));
    const calls = new Map<number, ToolCall>();
    messages.forEach((message, i) => {
      if (message.role === "user") {
        references.push(typeof message.content === "string" ? message.content :
          message.content.map(c => c.type === "text" ? c.text : "").join(""));
      }
      if (message.role === "assistant") {
        for (const block of message.content) {
          if (block.type === "toolCall") {
            if (pending.has(block.id)) throw new CompactionError("duplicate tool call ID");
            pending.set(block.id, block);
          }
          if (block.type === "text") references.push(block.text);
        }
      }
      if (message.role !== "toolResult") return;
      const call = pending.get(message.toolCallId);
      if (!call || call.name !== message.toolName) throw new CompactionError("mismatched tool result");
      pending.delete(message.toolCallId);
      calls.set(i, call);
      record(call.name, call.arguments.path, !message.isError);
      for (const child of message.nestedCalls?.calls ?? []) {
        record(child.name, child.arguments?.path, child.status === "ok");
      }
    });

    // Spend a shared character allowance newest-first, not once per large log.
    const budget = { extra: 24000 };
    const copy = messages.slice();
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      // A restart can leave toolUse persisted without its result. Only a later
      // user turn closes that gap; a call at the cut may still be in flight.
      if (message.role === "user") hasLaterUser = true;
      if (pending.size && message.role === "assistant" &&
          (message.stopReason === "error" || message.stopReason === "aborted" ||
           ((message.stopReason === "length" || message.stopReason === "toolUse") && hasLaterUser))) {
        const missing: string[] = [];
        const content = message.content.filter(block => {
          if (block.type !== "toolCall" || pending.get(block.id) !== block) return true;
          pending.delete(block.id);
          record(block.name, block.arguments?.path, false);
          missing.push(block.name);
          return false;
        });
        if (missing.length) {
          // Pi stops before dispatch on error/abort. A lost result, in contrast,
          // is not evidence that a side effect did or did not happen.
          const reason = message.stopReason === "toolUse" || message.stopReason === "length" ? "missing result; outcome unknown; verify before retrying" :
            message.stopReason === "error" ? `error: ${legacy && modelFailure(message.errorMessage) === "provider policy refusal" ? "模型请求被内容策略拒绝" : modelFailure(message.errorMessage)}; not executed` : "aborted; not executed";
          content.push({ type: "text", text: `[${reason}: ${missing.join(", ")}]` });
          copy[i] = { ...message, content };
        }
      }
      if (message.role !== "toolResult") continue;
      const result = reduceResult(calls.get(i)!, message, i < processed && i < messages.length - 6, budget);
      if (message.isError) references.push(result.content.map(c => c.type === "text" ? c.text : "").join(""));
      copy[i] = result;
    }
    if (pending.size) throw new CompactionError("missing tool result");
    return copy;
  }
  const messagesToSummarize = reduce(p.messagesToSummarize, p.turnPrefixMessages[0]?.role === "user");
  const turnPrefixMessages = reduce(p.turnPrefixMessages);
  for (const path of p.fileOps.read) {
    if (!attemptedReads.has(resolve(cwd, path))) track(path, false, false);
  }
  for (const path of [...p.fileOps.written, ...p.fileOps.edited]) {
    if (!attemptedWrites.has(resolve(cwd, path))) track(path, true, false);
  }

  const mentions = references.join("\n");
  const ranked = [];
  for (const [key, file] of [...files].reverse()) {
    const named = mentions.includes(file.path) || mentions.includes(key);
    if (!named && !file.modified && (artifact.test(file.path) || /\/(?:__snapshots__|snapshots)\//.test(key))) continue;
    const score = (file.recent && file.modified ? 8 : 0) + (named ? 4 : 0) + (file.modified ? 2 : 0) + Number(file.recent);
    ranked.push({ ...file, score });
  }
  const fileOps = { read: new Set<string>(), edited: new Set<string>(), written: new Set<string>() };
  let remaining = 1800;
  for (const file of ranked.sort((a, b) => b.score - a.score)) {
    if (fileOps.read.size + fileOps.edited.size >= 24) break;
    if (file.path.length + 1 > remaining) continue;
    remaining -= file.path.length + 1;
    (file.modified ? fileOps.edited : fileOps.read).add(file.path);
  }
  return { ...p, previousSummary, messagesToSummarize, turnPrefixMessages, fileOps };
}

type Serializer = Pick<typeof import("@earendil-works/pi-coding-agent"), "convertToLlm" | "serializeConversation">;

// Preserve the source before Pi turns custom messages into user messages.
// Tool results already have a budget; avoid Pi's second, head-only truncation.
export function serializePrepared(messages: Messages, sdk: Serializer) {
  return messages.map(message => {
    if (message.role === 'bashExecution') {
      return sensitive(message.output) ? '[shell output withheld; verify outcome]' : shellOutput(message);
    }
    if (message.role === "custom") {
      const text = typeof message.content === "string" ? message.content :
        message.content.map(c => c.type === "text" ? c.text : "").join("\n");
      return `[${extensionLabel(message.customType)}]: ${text}`;
    }
    if (message.role === "toolResult") {
      return "[Tool result]: " + message.content.map(c => c.type === "text" ? c.text : "").join("");
    }
    return sdk.serializeConversation(sdk.convertToLlm([message]));
  }).filter(Boolean).join("\n\n");
}
