/**
 * Popup dashboard.
 *
 * Reads what the content script left in `chrome.storage.local`; talks to the worker directly
 * via `runtime.sendMessage`. Never uses `chrome.tabs` — that would need a permission the spec's
 * manifest doesn't grant.
 *
 * Layout note: applications lead, diagnostics are buried in Setup. Status is always colour
 * *plus* a text label — a coloured dot alone fails for colourblind users and in screenshots.
 */

import { send } from '@/lib/messages';
import * as storage from '@/lib/storage';
import { PROVIDERS, PROVIDER_IDS, isDefaultModel, type ProviderId } from '@/lib/providers';
import { COLOURS, COLOURS_LIGHT } from '@/lib/paint';
import type { State } from '@/lib/state';

/**
 * The popup follows the OS theme, so pick the palette that is legible against the background it
 * will actually render on. The spec's dark hexes measure 1.85:1 on white for `applied` —
 * unreadable as chip text.
 */
const PALETTE: Record<string, string> = matchMedia('(prefers-color-scheme: dark)').matches
  ? COLOURS
  : COLOURS_LIGHT;

const $ = (id: string) => document.getElementById(id)!;

type Live = { rows: number; rate: number; demo: boolean; view: string; sampleId: string | null };
type SpikeReport = { pass: boolean; identified: number; tailFires: number; failed: string[] };

// --- tabs -------------------------------------------------------------------

const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

function selectTab(tab: HTMLButtonElement) {
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute('aria-selected', String(selected));
    $(t.getAttribute('aria-controls')!).hidden = !selected;
  }
}
tabs.forEach((t) => t.addEventListener('click', () => selectTab(t)));

// Arrow-key navigation, as expected of a tablist.
$('panel-apps').parentElement
  ?.querySelector('[role="tablist"]')
  ?.addEventListener('keydown', (e) => {
    const key = (e as KeyboardEvent).key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight') return;
    const i = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
    const next = tabs[(i + (key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    selectTab(next);
    next.focus();
  });

// --- helpers ----------------------------------------------------------------

const STATE_LABEL: Record<string, string> = {
  applied: 'Applied',
  progressing: 'Progressing',
  offer: 'Offer',
  rejected: 'Rejected',
  ghosted: 'Ghosted',
  none: 'Untracked',
  done: 'Done',
};

function ago(ts: number): string {
  if (!ts) return '';
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 60) return `${Math.max(mins, 0)}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

function empty(message: string): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'empty';
  li.textContent = message;
  return li;
}

/** Gmail deep link. A plain anchor — no `tabs` permission involved. */
const threadUrl = (id: string) => `https://mail.google.com/mail/u/0/#all/${id}`;

// --- applications -----------------------------------------------------------

let filter: State | 'all' = 'all';
const FILTERS: (State | 'all')[] = ['all', 'applied', 'progressing', 'offer', 'rejected', 'ghosted'];

function renderFilters() {
  const box = $('filters');
  box.replaceChildren(
    ...FILTERS.map((f) => {
      const b = document.createElement('button');
      b.textContent = f === 'all' ? 'All' : STATE_LABEL[f];
      b.setAttribute('aria-pressed', String(filter === f));
      b.addEventListener('click', () => {
        filter = f;
        void renderApps();
      });
      return b;
    }),
  );
}

async function renderApps() {
  renderFilters();
  const apps = await storage.get('applications');
  const { paused } = await browser.storage.local.get('paused');
  const list = $('appList');

  const rows = Object.entries(apps)
    .filter(([, a]) => filter === 'all' || a.state === filter)
    .sort((a, b) => b[1].lastInboundTs - a[1].lastInboundTs);

  $('headerCount').textContent = paused ? 'paused' : `${Object.keys(apps).length} tracked`;

  if (rows.length === 0) {
    list.replaceChildren(
      empty(
        paused
          ? 'Paused after Clear Data. Use Re-classify all threads in Setup to start again.'
          : Object.keys(apps).length === 0
            ? 'Nothing tracked yet. Open Gmail — Malone classifies as it scans.'
            : 'No applications in this state.',
      ),
    );
    return;
  }

  list.replaceChildren(
    ...rows.map(([id, app]) => {
      const li = document.createElement('li');
      li.className = 'item';

      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = app.alert ? PALETTE.alert : PALETTE[app.state] ?? 'transparent';

      const who = document.createElement('a');
      who.className = 'who thread';
      who.href = app.threadIds[0] ? threadUrl(app.threadIds[0]) : '#';
      who.target = '_blank';
      who.rel = 'noreferrer';
      who.innerHTML = '<b></b><span></span>';
      who.querySelector('b')!.textContent = app.company;
      const role = who.querySelector('span')!;
      role.textContent = app.role;
      role.title = app.role; // truncated in CSS; full text on hover

      const meta = document.createElement('div');
      meta.className = 'meta';
      const chip = document.createElement('span');
      chip.className = 'chip';
      // Colour AND text: never status by colour alone.
      chip.style.color = app.alert ? PALETTE.alert : PALETTE[app.state] ?? '';
      chip.textContent = app.alert ? 'Alert' : STATE_LABEL[app.state] ?? app.state;
      const when = document.createElement('span');
      when.className = 'when';
      when.textContent = ago(app.lastInboundTs);
      meta.append(chip, when);

      // Duplicate fix: a mail Malone couldn't link starts its own application. Native <select>
      // so it is keyboard- and screen-reader-usable for free.
      const others = Object.entries(apps).filter(([o]) => o !== id);
      if (others.length > 0) {
        const merge = document.createElement('select');
        merge.className = 'merge';
        merge.setAttribute('aria-label', `Merge ${app.company} into another application`);
        merge.append(new Option('Merge into…', ''));
        for (const [o, other] of others)
          merge.append(new Option(`${other.company} — ${other.role}`.slice(0, 60), o));
        merge.addEventListener('change', async () => {
          const into = merge.value;
          if (!into) return;
          if (!confirm(`Merge "${app.company} — ${app.role}" into "${apps[into].company} — ${apps[into].role}"? The merged application keeps whichever status is further along.`)) {
            merge.value = '';
            return;
          }
          await send({ type: 'mergeApps', from: id, into });
          await renderApps();
        });
        meta.append(merge);
      }

      li.append(dot, who, meta);
      return li;
    }),
  );
}

// --- legend -----------------------------------------------------------------
// Its own tab, not a footer: the whole point is answering "what does this stripe mean?" fast,
// and nobody scrolls a list to find that. The swatch is a stripe rather than a dot so it
// mirrors exactly what the Gmail row shows.

const LEGEND: [keyof typeof COLOURS, string][] = [
  ['applied', 'Applied — waiting to hear back'],
  ['progressing', 'Interview or next round'],
  ['offer', 'Offer received'],
  ['rejected', 'Not moving forward'],
  ['ghosted', 'Silent for 14+ days'],
  ['alert', 'Needs an action from you'],
  ['unmatched', "Job mail we couldn't place"],
];

function renderLegend() {
  const dl = $('legend');
  if (dl.childElementCount) return; // static — build once
  for (const [key, text] of LEGEND) {
    const [name, meaning] = text.includes(' — ') ? text.split(' — ') : [STATE_LABEL[key] ?? key, text];

    const dt = document.createElement('dt');
    const dot = document.createElement('i');
    dot.style.background = PALETTE[key];
    const b = document.createElement('b');
    b.textContent = name;
    dt.append(dot, b);

    const dd = document.createElement('dd');
    dd.textContent = meaning;
    dl.append(dt, dd);
  }
}

// --- needs review -----------------------------------------------------------

async function renderReview() {
  const review = await storage.get('needsReview');
  const entries = Object.entries(review).sort((a, b) => b[1].ts - a[1].ts);

  const badge = $('reviewBadge');
  badge.textContent = String(entries.length);
  badge.hidden = entries.length === 0;

  $('reviewList').replaceChildren(
    ...(entries.length === 0
      ? [empty('Nothing needs review. Low-confidence and unmatched mail lands here.')]
      : entries.map(([threadId, r]) => {
          const li = document.createElement('li');
          li.className = 'item';

          const dot = document.createElement('span');
          dot.className = 'dot';
          dot.style.background = PALETTE.unmatched;

          const who = document.createElement('a');
          who.className = 'who thread';
          who.href = threadUrl(threadId);
          who.target = '_blank';
          who.rel = 'noreferrer';
          who.innerHTML = '<b></b><span></span>';
          who.querySelector('b')!.textContent = r.subject || '(no subject)';
          const why = who.querySelector('span')!;
          why.textContent = r.reason;
          why.title = r.rawOutput || r.reason;

          const meta = document.createElement('div');
          meta.className = 'meta';
          meta.innerHTML = '<span class="when"></span>';
          meta.querySelector('.when')!.textContent = ago(r.ts);

          li.append(dot, who, meta);
          return li;
        })),
  );
}

// --- log --------------------------------------------------------------------

async function renderLog() {
  const transitions = await storage.get('transitions');
  const view = $('logView');

  if (transitions.length === 0) {
    view.textContent = '';
    $('logEmpty').hidden = false;
    return;
  }
  $('logEmpty').hidden = true;

  view.textContent = transitions
    .slice(-25)
    .reverse()
    .map(
      (t) =>
        `${new Date(t.ts).toLocaleString()}  [${t.source}${t.modelId ? ' ' + t.modelId : ''}]\n` +
        `  ${t.from} → ${t.to}\n  "${t.inputSnapshot.subject.slice(0, 62)}"`,
    )
    .join('\n\n');
}

// --- diagnostics ------------------------------------------------------------

async function renderDiagnostics() {
  const { spikeReport, live } = (await browser.storage.local.get(['spikeReport', 'live'])) as {
    spikeReport?: SpikeReport;
    live?: Live;
  };
  const transitions = await storage.get('transitions');

  const verdict = $('verdict');
  if (!spikeReport) {
    verdict.textContent = 'not scanned';
    verdict.className = 'verdict';
  } else {
    verdict.textContent = spikeReport.pass ? 'pass' : `fail · ${spikeReport.failed.join(', ')}`;
    verdict.className = `verdict ${spikeReport.pass ? 'pass' : 'fail'}`;
  }

  $('identified').textContent = spikeReport ? `${spikeReport.identified} / ${live?.rows ?? '–'}` : '–';
  $('rate').textContent = String(live?.rate ?? '–');
  $('loop').textContent = spikeReport ? String(spikeReport.tailFires) : '–';
  $('llmCalls').textContent = String(transitions.filter((t) => t.source === 'llm').length);
}

// --- settings ---------------------------------------------------------------
// The key is write-only from the UI's perspective: type=password, never logged, never rendered
// back into the log pane.

const apiKey = $('apiKey') as HTMLInputElement;
const modelId = $('modelId') as HTMLInputElement;
const provider = $('provider') as HTMLSelectElement;

provider.append(...PROVIDER_IDS.map((id) => new Option(PROVIDERS[id].label, id)));

function showProviderNote(id: ProviderId) {
  $('providerNote').textContent = PROVIDERS[id].note;
  apiKey.placeholder = `from ${PROVIDERS[id].keyUrl}`;
}

async function loadSettings() {
  const s = await storage.get('settings');
  provider.value = s.provider;
  // Keys are per provider, so switching shows that provider's key — never a stale one that
  // would fail confusingly against the wrong endpoint.
  apiKey.value = s.apiKeys[s.provider] ?? '';
  modelId.value = s.modelId;
  showProviderNote(s.provider);
}

provider.addEventListener('change', async () => {
  const id = provider.value as ProviderId;
  const s = await storage.get('settings');
  apiKey.value = s.apiKeys[id] ?? '';
  // Only swap an untouched default; never clobber a hand-typed model id.
  if (!modelId.value.trim() || isDefaultModel(modelId.value.trim()))
    modelId.value = PROVIDERS[id].defaultModel;
  showProviderNote(id);
});

$('saveSettings').addEventListener('click', async () => {
  const s = await storage.get('settings');
  const id = provider.value as ProviderId;
  const key = apiKey.value.trim();
  await storage.set('settings', {
    ...s,
    provider: id,
    apiKeys: { ...s.apiKeys, [id]: key || undefined },
    modelId: modelId.value.trim() || PROVIDERS[id].defaultModel,
  });
  $('saved').textContent = 'Saved.';
  setTimeout(() => ($('saved').textContent = ''), 2000);
});

// --- diagnostics actions ----------------------------------------------------

const log = $('log');
const say = (line: string) => {
  log.textContent = `${log.textContent}${log.textContent ? '\n' : ''}${line}`;
  log.scrollTop = log.scrollHeight;
};

$('demo').addEventListener('click', async () => {
  const { demo } = await browser.storage.local.get('demo');
  await browser.storage.local.set({ demo: !demo });
  say(demo ? 'Demo colours off.' : 'Demo colours on — these are fake, not classified.');
});

$('labels').addEventListener('click', async () => {
  log.textContent = '';
  try {
    const { live } = (await browser.storage.local.get('live')) as { live?: Live };
    const threadId = live?.sampleId;
    if (!threadId) return say('No thread id yet — open Gmail and reload it.');

    say('requesting token…');
    await send({ type: 'connect' });
    say('token OK');

    const labels = await send<Record<string, string>>({ type: 'ensureLabels' });
    say(`${Object.keys(labels).length} labels ready`);

    await send({ type: 'setLabel', threadId, label: 'Malone/Applied' });
    const after = await send<Record<string, string[]>>({ type: 'readLabels', threadIds: [threadId] });
    say(after[threadId]?.includes('Malone/Applied') ? 'PASS — check your phone' : 'FAIL — not applied');

    await send({ type: 'setLabel', threadId, label: null });
    say('cleared again');
  } catch (e) {
    say(`FAIL — ${e instanceof Error ? e.message : String(e)}`);
  }
});

$('clearData').addEventListener('click', async () => {
  const btn = $('clearData') as HTMLButtonElement;
  // Two-step: this destroys state living in Gmail, not just in the extension.
  if (btn.dataset.armed !== 'yes') {
    btn.dataset.armed = 'yes';
    btn.textContent = 'Confirm — deletes all Malone/* labels';
    setTimeout(() => {
      btn.dataset.armed = '';
      btn.textContent = 'Clear data & delete Malone labels';
    }, 5000);
    return;
  }
  btn.dataset.armed = '';
  btn.textContent = 'Clear data & delete Malone labels';
  try {
    const res = await send<{ labels: string[] }>({ type: 'clearData', deleteLabels: true });
    say(`Cleared. Deleted ${res.labels.length} labels.`);
    await renderAll();
    await loadSettings();
  } catch (e) {
    say(`FAIL — ${e instanceof Error ? e.message : String(e)}`);
  }
});

// --- boot -------------------------------------------------------------------

$('reclassify').addEventListener('click', async () => {
  const btn = $('reclassify') as HTMLButtonElement;
  btn.disabled = true;
  btn.textContent = 'Re-classifying…';
  try {
    const res = await send<{ cleared: number }>({ type: 'resetClassification' });
    // Nudge any open Gmail tab to scan again now that the markers are gone.
    await browser.storage.local.set({ forceClassify: Date.now() });
    btn.textContent = `Cleared ${res.cleared} — open Gmail to rescan`;
  } catch (e) {
    btn.textContent = `Failed: ${e instanceof Error ? e.message : String(e)}`;
  }
  setTimeout(() => {
    btn.disabled = false;
    btn.textContent = 'Re-classify all threads';
  }, 4000);
});

async function renderAll() {
  renderLegend();
  await Promise.all([renderApps(), renderReview(), renderLog(), renderDiagnostics()]);
}

browser.storage.onChanged.addListener(() => void renderAll());
void renderAll();
void loadSettings();
