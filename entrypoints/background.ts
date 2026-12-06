import {
  connect,
  ensureLabels,
  setLabel,
  readLabels,
  deleteLabels,
  fetchStates,
  setState,
  setAlert,
  fetchMessages,
  latestInbound,
} from '@/lib/gmail';
import type { Request, Response } from '@/lib/messages';
import { appendTransition, atomic, wipe, get, set } from '@/lib/storage';
import { classifyThreads } from '@/lib/pipeline';
import { canTransition, type State } from '@/lib/state';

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
    case 'mergeApps':
      return mergeApps(req.from, req.into);
  }
}

/**
 * Clears the "already looked at this" markers so the next scan reclassifies everything.
 * Deliberately keeps `applications` (so the matcher's registry survives), `transitions` (the
 * append-only log, which is also where manual corrections live) and each thread's `appId`.
 * Wiping the links sent every attached thread back through stage 1 and the matcher, and any
 * missed match now starts a new application — so one click duplicated the inbox.
 */
async function resetClassification(): Promise<{ cleared: number }> {
  const count = await atomic(async () => {
    const threads = await get('threads');
    for (const id of Object.keys(threads))
      threads[id] = { appId: threads[id].appId, lastClassifiedMessageId: '' };
    await set('threads', threads);
    return Object.keys(threads).length;
  });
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
 * A palette correction. Recorded with source:'manual' at the thread's latest message, which the
 * classifier treats as final for that message (`isManuallySet`). A newer message moves forward
 * from here, so the application's state is updated too — otherwise the next classification
 * would start from the old, wrong state.
 */
async function manualSetState(threadId: string, state: State | null) {
  const before = (await fetchStates())[threadId];
  // Read before writing the label: if this throws, nothing has changed. The other order left a
  // relabelled thread with no manual record, which the classifier could then overwrite.
  // The same message the classifier keys on — the newest one the user did not send.
  const messageId = latestInbound(await fetchMessages(threadId))?.id ?? '';
  await setState(threadId, state);

  const appId = await atomic(async () => {
    const [apps, threads] = await Promise.all([get('applications'), get('threads')]);
    const id =
      threads[threadId]?.appId ??
      Object.keys(apps).find((a) => apps[a].threadIds.includes(threadId)) ??
      '';
    if (!id || !apps[id]) return '';

    if (state) {
      apps[id].state = state;
      // The user just vouched for this state, so the 14-day Ghosted clock restarts. Without
      // this, correcting a ghosted app back to Progressing is undone by the next daily sweep.
      apps[id].lastInboundTs = Date.now();
    } else {
      // Untrack means "this thread is not part of that application". Left attached, the next
      // commit or ghost sweep would repaint the thread the user just cleared, and its next
      // message would skip stage 1 as known job mail.
      apps[id].threadIds = apps[id].threadIds.filter((t) => t !== threadId);
      if (threads[threadId]) threads[threadId].appId = null;
      await set('threads', threads);
    }
    await set('applications', apps);
    return id;
  });

  await appendTransition({
    appId,
    threadId,
    messageId,
    from: before?.state ?? 'none',
    to: state ?? 'none',
    source: 'manual',
    inputSnapshot: { subject: '', snippetHash: '' },
    ts: Date.now(),
  });
}

/**
 * Folds one application into another — the fix for a duplicate, which creating applications at
 * any state can occasionally produce. Worker-side because the popup writing `applications`
 * would race the classifier.
 *
 * The merged application takes whichever state is further along. The common case is a
 * rejection that landed in a new thread, wasn't matched, and started its own app: merging it
 * into the original Applied app must keep Rejected, not silently drop it.
 */
async function mergeApps(from: string, into: string) {
  if (from === into) return;
  const merged = await atomic(async () => {
    const apps = await get('applications');
    const a = apps[from];
    const b = apps[into];
    if (!a || !b) return null;

    const before = b.state;
    if (canTransition(b.state, a.state)) b.state = a.state;
    for (const t of a.threadIds) if (!b.threadIds.includes(t)) b.threadIds.push(t);
    for (const d of a.senderDomains) if (!b.senderDomains.includes(d)) b.senderDomains.push(d);
    b.lastInboundTs = Math.max(a.lastInboundTs, b.lastInboundTs);
    delete apps[from];
    await set('applications', apps);

    const threads = await get('threads');
    for (const t of a.threadIds) if (threads[t]) threads[t].appId = into;
    await set('threads', threads);
    return { threadIds: [...b.threadIds], from: before, to: b.state };
  });
  if (!merged) return;

  // Every thread of the merged app, not only the moved ones: if the state advanced, the
  // original threads must turn too.
  for (const t of merged.threadIds) await setState(t, merged.to);
  await appendTransition({
    appId: into,
    threadId: '', // not a per-thread correction: must not freeze any thread
    messageId: '',
    from: merged.from,
    to: merged.to,
    source: 'manual',
    inputSnapshot: { subject: `merged ${from} into ${into}`, snippetHash: '' },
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
