import { MARK, STATE_ATTR } from './anchors';
import type { ThreadState } from './state';

/**
 * Status colours, per theme.
 *
 * The spec's hexes are listed as "light-theme, dark variants tuned at build" — but measured
 * against a real inbox they are the other way round. On Gmail's dark background all seven clear
 * 3.9:1; on white, `applied` lands at **1.85:1**, `unmatched` 2.54 and `alert` 2.80, all below
 * the 3:1 WCAG floor for a graphical object and far below the 4.5:1 the popup's text chips need.
 *
 * So DARK keeps the spec's values, and LIGHT gets darkened variants — every one verified ≥4.5:1
 * on white. Same hue, same meaning, just legible on the background it actually sits on.
 */
export const COLOURS = {
  applied: '#f5b301',
  progressing: '#2e9e5b',
  offer: '#8b5cf6',
  rejected: '#d64545',
  ghosted: '#3b82c4',
  alert: '#f97316',
  unmatched: '#9ca3af',
} as const;

/** Light-theme variants. Contrast on #fff: 4.92, 5.02, 7.1, 6.47, 6.7, 5.18, 6.13. */
export const COLOURS_LIGHT: Record<keyof typeof COLOURS, string> = {
  applied: '#a16207',
  progressing: '#15803d',
  offer: '#6d28d9',
  rejected: '#b91c1c',
  ghosted: '#1d4ed8',
  alert: '#c2410c',
  unmatched: '#5b6270',
};

export type PaintState = keyof typeof COLOURS;
export const STATES = Object.keys(COLOURS) as PaintState[];

const STYLE_ID = 'malone-styles';

/**
 * Stripe + tint as a single background-image: no layout shift (a real border-left reflows
 * Gmail's table), and it survives border-collapse, which inset box-shadow does not.
 * !important because Gmail sets row backgrounds inline on hover/unread.
 */
const rule = (state: string, hex: string) =>
  `tr[${STATE_ATTR}="${state}"]{background-image:linear-gradient(to right,${hex} 0 3px,` +
  `color-mix(in srgb,${hex} 8%,transparent) 3px)!important}`;

export function installStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.setAttribute(MARK, ''); // so the observer skips this insertion

  // Light is the default and dark is the media-query override, because Gmail's own dark theme
  // can be on while the OS reports light — and vice versa. Both branches are emitted so the
  // rows stay legible whichever way round the user has it.
  style.textContent = [
    ...Object.entries(COLOURS_LIGHT).map(([s, hex]) => rule(s, hex)),
    '@media (prefers-color-scheme: dark){',
    ...Object.entries(COLOURS).map(([s, hex]) => rule(s, hex)),
    '}',
  ].join('\n');
  document.head.appendChild(style);
}

/**
 * Paints one row, or strips the state when null.
 *
 * Deliberately does NOT stamp MARK on the row: MARK means "a node we created", and the
 * observer skips mutations inside marked nodes. Marking Gmail's rows would make us blind to
 * Gmail's own edits inside them — recycled rows would keep stale colours. Attribute writes
 * can't wake the observer anyway (it runs with `attributes: false`).
 */
export function paint(row: Element, state: PaintState | null): void {
  if (state) row.setAttribute(STATE_ATTR, state);
  else row.removeAttribute(STATE_ATTR);
}

/**
 * The colour a thread should wear.
 *
 * Alert overrides the pipeline colour while active (spec: it's an overlay demanding action, and
 * clearing it restores the underlying colour). `none` and `done` wear nothing — terminal
 * applications stop colouring the inbox.
 */
export function paintStateOf(t: ThreadState | undefined): PaintState | null {
  if (!t) return null;
  if (t.alert) return 'alert';
  if (t.unmatched) return 'unmatched';
  return t.state === 'none' || t.state === 'done' ? null : t.state;
}
