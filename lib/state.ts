/**
 * The deterministic state machine. Plain TS, no I/O, no LLM.
 *
 * The LLM proposes; this module disposes. Every transition the classifier wants must clear
 * `canTransition` or it is refused and the thread goes to needs-review. The model never sees
 * a state that isn't in `legalNext`, and code re-checks the answer anyway — a model that
 * invents a state or walks backwards gets rejected rather than believed.
 */

export type State =
  | 'none'
  | 'applied'
  | 'progressing'
  | 'offer'
  | 'rejected'
  | 'ghosted'
  | 'done';

/** States that own a Malone/* label. `none` and `done` carry no label. */
export type LabelledState = Exclude<State, 'none' | 'done'>;

/**
 * Legal transitions, one table, the only place this is encoded.
 *
 * Forward skips are legal; backward moves are not. The classifier only sees the mail that
 * happens to render as a row, so intermediate steps are routinely missed — an offer after an
 * interview nobody recorded, or a first-ever email that is already an interview invite (Easy
 * Apply and referrals send no confirmation). A strict adjacent-step table left those stuck in
 * review. Backward moves stay illegal, which is what keeps the prompt-injection guard intact: a
 * model talked into "hired" or "applied" from `offer` is still refused.
 */
export const LEGAL: Record<State, readonly State[]> = {
  none: ['applied', 'progressing', 'offer', 'rejected'],
  applied: ['progressing', 'offer', 'rejected', 'ghosted'],
  progressing: ['offer', 'rejected', 'ghosted'],
  offer: ['done', 'rejected'], // offers do get rescinded
  ghosted: ['progressing', 'offer', 'rejected', 'done'], // a ghosted thread can wake up
  rejected: ['done'],
  done: [],
} as const;

/** Terminal states clean up their labels. */
export const TERMINAL: readonly State[] = ['done'];

/**
 * A thread's full status as reconstructed from labels. `alert` is an overlay flag rather than a
 * state — it can sit on any non-terminal state and clearing it restores the pipeline colour.
 */
export type ThreadState = { state: State; alert: boolean; unmatched: boolean };

export function legalNext(from: State): readonly State[] {
  return LEGAL[from] ?? [];
}

export function canTransition(from: State, to: State): boolean {
  return legalNext(from).includes(to);
}

/** Silence after which an open application is Ghosted. Matches the legend's "14+ days". */
export const GHOST_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Applications due to be swept to Ghosted: still waiting (applied/progressing) and silent past
 * the threshold. A zero timestamp means "never recorded", not "silent since 1970".
 */
export function dueForGhost(
  apps: Record<string, { state: State; lastInboundTs: number }>,
  now: number,
): string[] {
  return Object.entries(apps)
    .filter(
      ([, a]) =>
        canTransition(a.state, 'ghosted') &&
        a.lastInboundTs > 0 &&
        now - a.lastInboundTs > GHOST_AFTER_MS,
    )
    .map(([id]) => id);
}

/** The Malone label that represents a state, or null when the state carries none. */
export function labelFor(state: State): string | null {
  return state === 'none' || state === 'done'
    ? null
    : `Malone/${state[0].toUpperCase()}${state.slice(1)}`;
}

/** Inverse of labelFor — used to rebuild state from labels alone (labels are canonical). */
export function stateFromLabel(label: string): State | null {
  const name = label.replace(/^Malone\//, '').toLowerCase();
  return name in LEGAL && name !== 'none' && name !== 'done' ? (name as State) : null;
}
