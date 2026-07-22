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
 * Deviation from the spec's ASCII diagram, flagged deliberately: the diagram draws `rejected`
 * only off `progressing`, but rejections routinely arrive straight after applying with no
 * interview in between, so `applied -> rejected` is legal here. Without it the classifier
 * would be structurally unable to record the single most common outcome.
 */
export const LEGAL: Record<State, readonly State[]> = {
  none: ['applied'],
  applied: ['progressing', 'rejected', 'ghosted'],
  progressing: ['offer', 'rejected', 'ghosted'],
  offer: ['done', 'rejected'], // offers do get rescinded
  ghosted: ['progressing', 'rejected', 'done'], // a ghosted thread can wake up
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
