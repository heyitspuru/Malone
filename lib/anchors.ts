/**
 * Every Gmail DOM selector in the project lives in this file. Nothing else touches Gmail's tree.
 *
 * Gmail ships obfuscated class names that change without notice, so we anchor only to
 * ARIA roles and data-* attributes. Every lookup returns empty/null rather than throwing:
 * a broken anchor must degrade to "no colours", never to a broken inbox.
 */

/**
 * Marks nodes **we created** (currently just the injected stylesheet) so the observer skips
 * our own insertions. Never stamp this on Gmail's elements — the observer ignores mutations
 * inside marked nodes, so marking a row would hide Gmail's own edits to that row.
 */
export const MARK = 'data-malone';
/** Per-row status attribute the injected stylesheet keys on. */
export const STATE_ATTR = 'data-malone-state';

/** The thread-list container for the current view, or null (e.g. an opened conversation). */
export function list(root: ParentNode = document): HTMLElement | null {
  return root.querySelector<HTMLElement>('div[role="main"] table[role="grid"]')
    ?? root.querySelector<HTMLElement>('div[role="main"]');
}

/**
 * Thread rows in the current view. Anchored via the thread-id attributes rather than the
 * row element itself — the id carriers have outlived several Gmail row rewrites.
 */
export function rows(root: ParentNode = document): HTMLElement[] {
  const main = list(root);
  if (!main) return [];
  const found = new Set<HTMLElement>();
  for (const el of main.querySelectorAll('[data-legacy-thread-id], [data-thread-id]')) {
    const tr = el.closest<HTMLElement>('tr');
    if (tr) found.add(tr);
  }
  return [...found];
}

/**
 * Gmail API thread id (hex) for a row, or null if this row can't be identified.
 * Fallback chain, ordered most-durable first.
 */
export function threadIdOf(row: Element): string | null {
  // 1. data-legacy-thread-id is already the hex id the Gmail API uses.
  const legacy =
    row.getAttribute('data-legacy-thread-id') ??
    row.querySelector('[data-legacy-thread-id]')?.getAttribute('data-legacy-thread-id');
  if (legacy) return legacy;

  // 2. data-thread-id is the "#thread-f:<decimal>" permalink form; convert it.
  const perm =
    row.getAttribute('data-thread-id') ??
    row.querySelector('[data-thread-id]')?.getAttribute('data-thread-id');
  return perm ? decodeThreadId(perm) : null;
}

/** "#thread-f:1798123456789012345" -> "18f0..." (Gmail API hex form). Null if unparseable. */
export function decodeThreadId(raw: string): string | null {
  const m = /(\d+)\s*$/.exec(raw);
  if (!m) return null;
  try {
    return BigInt(m[1]).toString(16);
  } catch {
    return null;
  }
}

/** The row currently showing a given thread, if it is on screen. */
export function rowFor(threadId: string, root: ParentNode = document): HTMLElement | null {
  return rows(root).find((r) => threadIdOf(r) === threadId) ?? null;
}

/**
 * Fires `fn` when the thread list may have changed.
 *
 * childList/subtree only — `attributes: true` on Gmail's tree is the documented way to
 * infinite-loop this extension, since the painter writes attributes. Debounced 150ms, and
 * mutations originating inside our own marked nodes are ignored.
 */
export function onRowsChanged(fn: () => void, debounceMs = 150, maxWaitMs = 1000): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queuedAt = 0;

  const ours = (n: Node) =>
    n instanceof Element && (n.hasAttribute(MARK) || n.closest(`[${MARK}]`) !== null);

  // A record is ours if it happened inside a marked node, or if everything it added was ours
  // (the injected stylesheet lands in <head>, which is Gmail's node, not ours).
  const ourRecord = (r: MutationRecord) =>
    ours(r.target) || (r.addedNodes.length > 0 && [...r.addedNodes].every(ours));

  const run = () => {
    clearTimeout(timer);
    timer = undefined;
    queuedAt = 0;
    fn();
  };

  const observer = new MutationObserver((records) => {
    if (records.every(ourRecord)) return;

    // Gmail mutates continuously while switching views, and a pure trailing debounce is
    // *starved* by that: every mutation resets the timer, so it can go seconds without firing
    // and rows stay unpainted. maxWait forces a run during sustained churn. Measured on a real
    // inbox: a plain 150ms debounce recorded zero fires across an entire view change.
    if (!queuedAt) queuedAt = Date.now();
    if (Date.now() - queuedAt >= maxWaitMs) return run();

    clearTimeout(timer);
    timer = setTimeout(run, debounceMs);
  });

  observer.observe(document.body, { childList: true, subtree: true });
  return () => {
    clearTimeout(timer);
    observer.disconnect();
  };
}
