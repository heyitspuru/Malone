import { MARK } from './anchors';
import { COLOURS } from './paint';
import type { LabelledState, State, ThreadState } from './state';

/**
 * The right-click palette.
 *
 * Injected DOM, not `chrome.contextMenus`. Measured on a real inbox: Gmail calls
 * preventDefault AND stopPropagation on `contextmenu` over a row, so the native menu never
 * appears there and extension menu items are unreachable. The capture phase is the only place
 * the event can still be seen, so that is where this binds.
 */

export type PaletteAction =
  | { kind: 'state'; state: State }
  | { kind: 'alert'; on: boolean }
  | { kind: 'untrack' };

// LabelledState, not State: `none` and `done` have no colour and no label, so they can't be
// offered as palette choices. Untrack covers "stop tracking this".
const ITEMS: { label: string; state: LabelledState }[] = [
  { label: 'Applied', state: 'applied' },
  { label: 'Progressing', state: 'progressing' },
  { label: 'Offer', state: 'offer' },
  { label: 'Rejected', state: 'rejected' },
  { label: 'Ghosted', state: 'ghosted' },
];

export function installPalette(
  threadIdAt: (el: Element) => { row: HTMLElement; threadId: string } | null,
  stateOf: (threadId: string) => ThreadState | undefined,
  onAction: (threadId: string, action: PaletteAction) => void,
): () => void {
  let menu: HTMLElement | null = null;

  const close = () => {
    menu?.remove();
    menu = null;
  };

  function build(threadId: string, x: number, y: number) {
    close();
    const current = stateOf(threadId);

    const el = document.createElement('div');
    el.setAttribute(MARK, ''); // observer must ignore our own insertion
    el.className = 'malone-palette';
    el.style.cssText = `position:fixed;left:${x}px;top:${y}px;z-index:2147483647`;

    const add = (html: string, onClick: () => void, extraClass = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `malone-item ${extraClass}`;
      b.innerHTML = html;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        close();
        onClick();
      });
      el.appendChild(b);
    };

    for (const item of ITEMS) {
      const active = current?.state === item.state;
      add(
        `<i style="background:${COLOURS[item.state]}"></i>${item.label}${active ? ' <b>✓</b>' : ''}`,
        () => onAction(threadId, { kind: 'state', state: item.state }),
      );
    }

    const sep = document.createElement('hr');
    el.appendChild(sep);

    const alerted = current?.alert ?? false;
    add(
      `<i style="background:${COLOURS.alert}"></i>${alerted ? 'Clear alert' : 'Flag as alert'}`,
      () => onAction(threadId, { kind: 'alert', on: !alerted }),
    );
    add(`<i style="background:transparent;border:1px solid currentColor"></i>Untrack`, () =>
      onAction(threadId, { kind: 'untrack' }),
    );

    document.body.appendChild(el);

    // Keep it on screen when right-clicking near an edge.
    const box = el.getBoundingClientRect();
    if (box.right > innerWidth) el.style.left = `${Math.max(4, innerWidth - box.width - 4)}px`;
    if (box.bottom > innerHeight) el.style.top = `${Math.max(4, innerHeight - box.height - 4)}px`;

    menu = el;
  }

  const onContextMenu = (e: MouseEvent) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (target.closest('.malone-palette')) return;

    const hit = threadIdAt(target);
    if (!hit) return; // not a thread row — let Gmail keep its own menu

    // Gmail would otherwise swallow this before it bubbles anywhere useful.
    e.preventDefault();
    e.stopPropagation();
    build(hit.threadId, e.clientX, e.clientY);
  };

  // Capture phase, on window: Gmail's handlers stop propagation before document is reached.
  window.addEventListener('contextmenu', onContextMenu, true);
  window.addEventListener('click', close, true);
  window.addEventListener('scroll', close, true);
  window.addEventListener('keydown', (e) => e.key === 'Escape' && close(), true);

  installPaletteStyles();

  return () => {
    close();
    window.removeEventListener('contextmenu', onContextMenu, true);
    window.removeEventListener('click', close, true);
    window.removeEventListener('scroll', close, true);
  };
}

function installPaletteStyles() {
  if (document.getElementById('malone-palette-styles')) return;
  const style = document.createElement('style');
  style.id = 'malone-palette-styles';
  style.setAttribute(MARK, '');
  style.textContent = `
.malone-palette{
  color-scheme:light dark;
  min-width:180px;padding:5px;border-radius:9px;
  background:Canvas;color:CanvasText;
  border:1px solid color-mix(in srgb,CanvasText 18%,transparent);
  box-shadow:0 8px 28px rgba(0,0,0,.32);
  font:13px/1.4 system-ui,sans-serif;
}
.malone-palette .malone-item{
  display:flex;align-items:center;gap:9px;width:100%;
  padding:7px 9px;border:0;border-radius:6px;
  background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;
}
.malone-palette .malone-item:hover{background:color-mix(in srgb,CanvasText 10%,transparent)}
.malone-palette .malone-item i{width:10px;height:10px;border-radius:3px;flex:0 0 auto}
.malone-palette .malone-item b{margin-left:auto;opacity:.6;font-weight:400}
.malone-palette hr{border:0;border-top:1px solid color-mix(in srgb,CanvasText 15%,transparent);margin:4px 2px}
`;
  document.head.appendChild(style);
}
