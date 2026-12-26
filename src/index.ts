import { convertToLlm, serializeConversation, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Integration } from './integration.ts';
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
  registerWork(pi, integration.legacy);
  if (!integration.evidence) registerNotes(pi);
  const run = pipeline(pi, { convertToLlm, serializeConversation }, gate(pi, integration), integration);
  pi.on('session_before_compact', async (event, ctx) => {
    // Pi treats an uncaught handler exception like no handler and can then
    // publish its own summary. Even usage/UI failures must explicitly cancel.
    try { return await run(event, ctx); }
    catch { return { cancel: true }; }
  });
}
