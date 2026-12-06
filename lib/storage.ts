/**
 * chrome.storage.local schema.
 *
 * Gmail labels are the canonical state — everything here is cache, registry and log. Deleting
 * this whole store and reloading must rebuild correct colours from labels alone, so nothing in
 * here may be the only copy of a thread's state.
 */

import type { State } from './state';
import { PROVIDERS, type ProviderId } from './providers.ts';

export type Application = {
  company: string;
  role: string;
  senderDomains: string[]; // grows as the matcher attaches threads
  threadIds: string[]; // 1..n threads per application
  state: State; // mirror of the label — cache only
  alert: boolean; // overlay flag, not a linear state
  lastInboundTs: number; // ghost detection input
  createdAt: number;
};

export type ThreadRecord = {
  appId: string | null; // null = unmatched-joblike
  lastClassifiedMessageId: string;
  /**
   * Hash of the row's rendered text. Gmail's list gives no message count or historyId we can
   * anchor to, so this is the cheap "has this thread changed?" signal: a new reply rewrites the
   * snippet, which changes the hash, which is what triggers a re-look. Costs nothing and needs
   * no API call to evaluate.
   */
  rowHash?: string;
};

export type Transition = {
  appId: string;
  threadId: string;
  messageId: string;
  from: State;
  to: State;
  source: 'heuristic' | 'llm' | 'manual' | 'timer'; // timer = the daily Ghosted sweep
  inputSnapshot: { subject: string; snippetHash: string };
  modelId?: string;
  promptVersion?: string;
  rawOutput?: string;
  ts: number;
};

export type Settings = {
  provider: ProviderId;
  /** BYOK, per provider — switching providers must not silently reuse the wrong key. */
  apiKeys: Partial<Record<ProviderId, string>>;
  modelId: string;
  enabledViews: string[];
};

/** Threads the classifier refused to decide. No transition was applied for any of these. */
export type ReviewItem = {
  subject: string;
  from: string;
  reason: string;
  rawOutput: string;
  modelId: string;
  ts: number;
};

export type Schema = {
  applications: Record<string, Application>;
  threads: Record<string, ThreadRecord>;
  transitions: Transition[];
  needsReview: Record<string, ReviewItem>;
  settings: Settings;
  syncState: { lastFullScanTs: number; lastGhostSweepTs?: number };
};

export const DEFAULTS: Schema = {
  applications: {},
  threads: {},
  transitions: [],
  needsReview: {},
  settings: {
    provider: 'anthropic',
    apiKeys: {},
    modelId: PROVIDERS.anthropic.defaultModel,
    enabledViews: [],
  },
  syncState: { lastFullScanTs: 0 },
};

export async function get<K extends keyof Schema>(key: K): Promise<Schema[K]> {
  const got = await browser.storage.local.get(key);
  return (got[key] as Schema[K]) ?? DEFAULTS[key];
}

export async function set<K extends keyof Schema>(key: K, value: Schema[K]): Promise<void> {
  await browser.storage.local.set({ [key]: value });
}

/**
 * Serialises read-modify-write sequences.
 *
 * `chrome.storage` has no atomic update, so `get` → mutate → `set` loses data whenever two of
 * them interleave — and they do: a palette click can land mid-classify, and two Gmail tabs
 * classify independently. The transitions log is the audit trail the whole gate rests on, so a
 * silently dropped record is the worst possible failure here.
 *
 * ponytail: single in-process queue. Cross-context writes (popup vs worker) still race, but the
 * popup only writes settings, which nothing else touches.
 */
let queue: Promise<unknown> = Promise.resolve();
let running = false;

export function atomic<T>(fn: () => Promise<T>): Promise<T> {
  // Reentrancy guard. A queued operation that calls atomic() again would wait for a slot that
  // cannot open until it returns — a permanent deadlock that would look like classification
  // succeeding while silently writing nothing. Nested calls run inline instead, which is safe
  // because the queue already guarantees only one body executes at a time.
  if (running) return fn();

  const guarded = async () => {
    running = true;
    try {
      return await fn();
    } finally {
      running = false;
    }
  };

  const run = queue.then(guarded, guarded);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * The transitions log is append-only — records are never edited or removed, because the log is
 * the only way to reconstruct why a thread ended up where it did.
 */
export function appendTransition(t: Transition): Promise<void> {
  return atomic(async () => {
    const log = await get('transitions');
    log.push(t);
    await set('transitions', log);
  });
}

/**
 * A manual correction is final for the message it was made at: the classifier never overwrites
 * it. A newer message in the thread is new evidence and is classified forward from the
 * corrected state. Records from before messageIds were stored (`''`) stay final forever — there
 * is no telling which message they were made at.
 */
export function isFinalAt(log: Transition[], threadId: string, latestMessageId: string): boolean {
  return log.some(
    (t) =>
      t.threadId === threadId &&
      t.source === 'manual' &&
      (t.messageId === '' || t.messageId === latestMessageId),
  );
}

export async function isManuallySet(threadId: string, latestMessageId: string): Promise<boolean> {
  return isFinalAt(await get('transitions'), threadId, latestMessageId);
}

/** Wipes every key we own. Labels are handled separately — see clearData in the worker. */
export async function wipe(): Promise<void> {
  await browser.storage.local.remove([
    ...(Object.keys(DEFAULTS) as (keyof Schema)[]),
    // phase 0 harness keys
    'spikeReport',
    'live',
    'demo',
    'lastClassify',
    'forceClassify',
    'paused',
  ]);
}
