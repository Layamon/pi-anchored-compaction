import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { ExtensionAPI, SessionEntry } from '@earendil-works/pi-coding-agent';
import { editsOn, sensitive, visibleText } from './source.ts';

// Navigation only. Never load a page, send a path to the provider, or use a
// successful lookup to remove an obligation from the conversation.
const maxBytes = 64 * 1024;
const continuation = /^(?:continue|go on|please continue|继续|请继续|继续吧)[.!。！\s]*$/i;
function task(branch: SessionEntry[]) {
  const edits = editsOn(branch);
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type !== 'message' || e.message.role !== 'user') continue;
    const edit = edits.get(e.id);
    // A removed or excluded task must not silently select the previous task.
    if (edit?.replacement === null || ('excludeFromContext' in e.message && e.message.excludeFromContext)) return;
    const value = visibleText(edit?.replacement?.content ?? e.message.content).trim();
    if (!value || value.length > 8192 || sensitive(value)) return;
    if (!continuation.test(value)) return value.toLowerCase();
  }
}

function matches(prompt: string, term: string) {
  const word = term.toLowerCase();
  // Keep short ticket IDs distinct, but allow substrings for unsegmented text.
  for (let i = prompt.indexOf(word); i >= 0; i = prompt.indexOf(word, i + 1)) {
    if (/^[a-z0-9_]/.test(word) && /[a-z0-9_]/.test(prompt[i - 1] ?? '')) continue;
    if (/[a-z0-9_]$/.test(word) && /[a-z0-9_]/.test(prompt[i + word.length] ?? '')) continue;
    return true;
  }
  return false;
}

async function readIndex(path: string) {
  if (!isAbsolute(path) || !(await lstat(path)).isFile()) throw Error('Invalid index');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw Error('Invalid index');
    const data = Buffer.alloc(maxBytes + 1);
    let n = 0;
    while (n <= maxBytes) {
      const { bytesRead } = await file.read(data, n, data.length - n, n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n > maxBytes || n !== stat.size) throw Error('Index changed');
    return JSON.parse(data.toString('utf8', 0, n));
  } finally {
    await file.close();
  }
}

async function locate(index: string, prompt: string, signal: AbortSignal): Promise<string[]> {
  const { topics } = await readIndex(index);
  if (!Array.isArray(topics) || topics.length > 128) throw Error('Invalid topics');
  const hits = topics.filter(row => {
    if (!Array.isArray(row?.terms) || !row.terms.length || row.terms.length > 16 ||
        !row.terms.every((s: unknown) => typeof s === 'string' && s.trim() === s && s.length >= 2 && s.length <= 100)) {
      throw Error('Invalid terms');
    }
    return row.terms.some((term: string) => matches(prompt, term));
  });
  if (hits.length !== 1) return [];
  const pages: unknown = hits[0].pages;
  if (!Array.isArray(pages) || !pages.length || pages.length > 6) throw Error('Invalid pages');
  for (const page of pages) {
    if (typeof page !== 'string' || page.length > 200 || !page.endsWith('.md')) throw Error('Invalid page');
    const parts = page.split('/');
    if (parts.length > 8 || !parts.every(p => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(p))) throw Error('Invalid path');
    let path = dirname(index);
    for (const [i, part] of parts.entries()) {
      signal.throwIfAborted();
      path = join(path, part);
      const stat = await lstat(path); // Do not follow symlinks or open page contents.
      if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) throw Error('Missing page');
    }
  }
  return pages;
}

// The configuration comes only from the environment, never from a model
// argument or a file discovered in the working directory.
export async function localPages(branch: SessionEntry[], index = process.env.PI_ANCHORED_INDEX): Promise<string[]> {
  if (!index) return [];
  const prompt = task(branch);
  if (!prompt) return [];
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<string[]>(resolve => {
    timer = setTimeout(() => { stop.abort(); resolve([]); }, 250);
  });
  try {
    return await Promise.race([locate(index, prompt, stop.signal), expiry]);
  } catch { return []; }
  finally { clearTimeout(timer); }
}

export async function notesHint(branch: SessionEntry[]) {
  if (!(await localPages(branch)).length) return '';
  return 'Possible local references: the user can check /anchored-notes. Not evidence or approval.';
}

export function registerNotes(pi: ExtensionAPI) {
  pi.registerCommand('anchored-notes', {
    description: 'Show local reference paths for this task in the terminal only',
    async handler(_args, ctx) {
      if (ctx.mode !== 'tui' || !ctx.hasUI) return;
      const sm = ctx.sessionManager;
      const session = sm.getSessionId(), leaf = sm.getLeafId();
      const pages = await localPages(sm.getBranch());
      if (session !== sm.getSessionId() || leaf !== sm.getLeafId()) return;
      ctx.ui.notify(pages.length ? `Local references (relative to your index; check before use):\n${pages.join('\n')}` :
        'No unique, available reference. Check PI_ANCHORED_INDEX and the latest task.', 'info');
    },
  });
}
