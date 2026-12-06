/** Typed content <-> worker bridge. One request type per worker capability. */

import type { LabelName } from './gmail';
import type { State } from './state';

export type Request =
  | { type: 'connect' }
  | { type: 'ensureLabels' }
  | { type: 'setLabel'; threadId: string; label: LabelName | null }
  | { type: 'readLabels'; threadIds: string[] }
  | { type: 'clearData'; deleteLabels: boolean }
  /** Bulk state for the threads currently on screen — the painter's only input. */
  | { type: 'statesFor'; threadIds: string[] }
  /** Manual correction from the palette. Wins over any classifier verdict. */
  | { type: 'setState'; threadId: string; state: State | null }
  | { type: 'setAlert'; threadId: string; alert: boolean }
  /**
   * Runs the funnel. `rowHash` lets the worker skip unchanged threads without spending an API
   * call to discover there was nothing new.
   */
  | { type: 'classify'; threads: { id: string; rowHash: string }[] }
  /**
   * Forgets what has been classified so the next scan redoes it. Needed whenever the rules
   * improve: without it, a thread already marked seen keeps its old (possibly wrong) label
   * forever. Manual corrections survive — they live in the transitions log, not here.
   */
  | { type: 'resetClassification' }
  /** Popup: fold a duplicate application into another. */
  | { type: 'mergeApps'; from: string; into: string };

export type Response<T = unknown> = { ok: true; data: T } | { ok: false; error: string };

/** Send from the content script. Rejects on worker-side failure so callers can try/catch. */
export async function send<T = unknown>(req: Request): Promise<T> {
  const res = (await browser.runtime.sendMessage(req)) as Response<T> | undefined;
  if (!res) throw new Error('no response from worker');
  if (!res.ok) throw new Error(res.error);
  return res.data;
}
