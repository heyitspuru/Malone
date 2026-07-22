import {
  connect,
  ensureLabels,
  setLabel,
  readLabels,
  deleteLabels,
  fetchStates,
  setState,
  setAlert,
} from '@/lib/gmail';
import type { Request, Response } from '@/lib/messages';
import { appendTransition, wipe, get, set } from '@/lib/storage';
import { classifyThreads } from '@/lib/pipeline';
import type { State } from '@/lib/state';

/**
 * The worker holds OAuth + Gmail API calls and nothing else — MV3 kills it after ~30s idle,
 * so it owns no state worth losing. All UI logic lives in the content script.
 */
export default defineBackground(() => {
  browser.runtime.onMessage.addListener(
    (req: Request, _sender: unknown, sendResponse: (r: Response) => void) => {
      handle(req)
        .then((data) => sendResponse({ ok: true, data }))
        .catch((e: unknown) => sendResponse({ ok: false, error: String(e) }));
      return true; // keeps the channel open for the async reply
    },
  );
});

function handle(req: Request): Promise<unknown> {
  switch (req.type) {
    case 'connect':
      return connect();
    case 'ensureLabels':
      return ensureLabels().then((m) => Object.fromEntries(m));
    case 'setLabel':
      return setLabel(req.threadId, req.label);
    case 'readLabels':
      return readLabels(req.threadIds);
    case 'clearData':
      return clearData(req.deleteLabels);
    case 'statesFor':
      return statesFor(req.threadIds);
    case 'setState':
      return manualSetState(req.threadId, req.state);
    case 'setAlert':
      return setAlert(req.threadId, req.alert);
    case 'classify':
      return classifyThreads(req.threads);
    case 'resetClassification':
      return resetClassification();
  }
}

/**
 * Clears the "already looked at this" markers so the next scan reclassifies everything.
 * Deliberately keeps `applications` (so the matcher's registry survives) and `transitions`
 * (the append-only log, which is also where manual corrections live and therefore how they
 * stay permanent).
 */
async function resetClassification(): Promise<{ cleared: number }> {
  const threads = await get('threads');
  const count = Object.keys(threads).length;
  await set('threads', {});
  await set('needsReview', {});
  // Re-classifying is an explicit instruction to start working again.
  await browser.storage.local.set({ paused: false });
  return { cleared: count };
}

/**
 * States for the threads on screen. Labels are canonical, so this refetches from Gmail and
 * narrows to what was asked for — the cache exists to avoid repainting flicker, never to be
 * the answer.
 */
async function statesFor(threadIds: string[]) {
  const all = await fetchStates();
  const want = new Set(threadIds);
  return Object.fromEntries(Object.entries(all).filter(([id]) => want.has(id)));
}

/**
 * A palette correction. Recorded with source:'manual', which Phase 3's classifier must treat as
 * final — `isManuallySet` excludes the thread from re-classification.
 */
async function manualSetState(threadId: string, state: State | null) {
  const before = (await fetchStates())[threadId];
  await setState(threadId, state);

  await appendTransition({
    appId: '',
    threadId,
    messageId: '',
    from: before?.state ?? 'none',
    to: state ?? 'none',
    source: 'manual',
    inputSnapshot: { subject: '', snippetHash: '' },
    ts: Date.now(),
  });
}

/**
 * Clear Data. Storage always goes; labels only when asked, since deleting them is destructive
 * to state that lives in the user's Gmail rather than in this extension.
 */
async function clearData(withLabels: boolean): Promise<{ storage: true; labels: string[] }> {
  const labels = withLabels ? await deleteLabels() : [];
  await wipe();
  // Written after the wipe so open Gmail tabs can drop their render cache and unpaint at once,
  // rather than showing colours for labels that no longer exist.
  // Pause as well as clear. Read paths no longer recreate labels, but a classify pass writes
  // one the moment it decides anything — so without this the seven labels reappear within
  // seconds and Clear Data looks like it silently failed.
  await browser.storage.local.set({ clearedAt: Date.now(), paused: true });
  return { storage: true, labels };
}
