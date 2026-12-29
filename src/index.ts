import { convertToLlm, serializeConversation, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Integration } from './integration.ts';
import { registerCloneView } from './clone.ts';
import { gate } from './gate.ts';
import { registerHistory } from './history.ts';
import { registerNotes } from './notes.ts';
import { pipeline } from './pipeline.ts';
import { registerWork } from './work.ts';

export default function anchoredCompaction(pi: ExtensionAPI) {
  install(pi);
}

// For trusted wrappers only. Load the wrapper OR the default entry, never both.
export function install(pi: ExtensionAPI, integration: Integration = {}) {
  registerHistory(pi, integration.legacy);
  const { begin, rejected, checkPublication } = gate(pi, integration);
  const run = pipeline(pi, { convertToLlm, serializeConversation }, begin, integration);
  const collect = registerWork(pi, integration.legacy);
  const cloneCut = integration.fullClone && registerCloneView(pi, integration, rejected, run, checkPublication);
  if (!integration.evidence) registerNotes(pi);
  pi.on('turn_end', async (event, ctx) => {
    const links = collect(event, ctx);
    const cut = await cloneCut?.(event, ctx);
    if (!cut && !links) return;
    // The checkpoint must immediately follow the leaf that was reviewed.
    // Work links are metadata; append them after the cut, not before it.
    const entries = [...event.entries];
    if (cut) entries.push(cut);
    if (links) entries.push(links);
    return { entries };
  });
  pi.on('session_before_compact', async (event, ctx) => {
    // Pi treats an uncaught handler exception like no handler and can then
    // publish its own summary. Even usage/UI failures must explicitly cancel.
    try { return await run(event, ctx); }
    catch { return { cancel: true }; }
  });
}
