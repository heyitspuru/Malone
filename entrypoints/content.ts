import { rows, threadIdOf, decodeThreadId, onRowsChanged } from '@/lib/anchors';
import { installStyles, paint, paintStateOf, STATES, type PaintState } from '@/lib/paint';
import { installPalette, type PaletteAction } from '@/lib/palette';
import { send } from '@/lib/messages';
import { hash } from '@/lib/classify';
import type { ThreadState } from '@/lib/state';

/**
 * Phase 2 painter. Colours come from Gmail labels, which are the source of truth — this holds
 * only a render cache, so wiping storage and reloading rebuilds the same colours from scratch.
 *
 * Everything is wrapped: if an anchor breaks, the inbox keeps working and the colours simply
 * stop appearing.
 */
export default defineContentScript({
  matches: ['https://mail.google.com/*'],
  main() {
    /**
     * Observer-fire bookkeeping, split on purpose.
     *
     * `recent` is a bounded window used for the rate readout — it was an unbounded array, which
     * meant an hour-long session accumulated tens of thousands of timestamps and re-filtered all
     * of them on every scan. The gate's 1-hour soak is precisely where that would have shown up.
     *
     * `fireCount` is monotonic, because the spike measures deltas across sleeps and trimming a
     * shared array underneath it would corrupt them (and could go negative).
     */
    const recent: number[] = [];
    let fireCount = 0;

    const noteFire = () => {
      fireCount++;
      const now = Date.now();
      recent.push(now);
      while (recent.length && now - recent[0] > 2000) recent.shift();
    };

    let ids: string[] = [];
    /** Render cache only. Gmail's labels are authoritative; this is never the answer. */
    let states: Record<string, ThreadState> = {};
    let demo = false;
    /** Set by Clear Data. Nothing is classified or painted until the user re-classifies. */
    let paused = false;

    const rate = () => {
      const cutoff = Date.now() - 1000;
      return recent.filter((t) => t >= cutoff).length;
    };

    // --- painting ------------------------------------------------------------

    function repaint() {
      installStyles();
      for (const row of rows()) {
        const id = threadIdOf(row);
        paint(row, id ? paintStateOf(states[id]) : null);
      }
    }

    function paintDemo(on: boolean) {
      installStyles();
      const rs = rows();
      rs.forEach((r, i) => paint(r, on ? STATES[i % STATES.length] : null));
      return rs.length;
    }

    /** Pulls fresh state for the visible threads, then repaints. */
    async function refresh() {
      if (demo || paused || ids.length === 0) return;
      try {
        states = { ...states, ...(await send<Record<string, ThreadState>>({
          type: 'statesFor',
          threadIds: ids,
        })) };
        repaint();
      } catch (e) {
        // No token yet, offline, revoked consent — colours just don't update. Never fatal.
        console.debug('[malone] state refresh skipped:', e);
      }
    }

    /**
     * Fires the classifier over what's on screen.
     *
     * Each row carries a hash of its rendered text so the worker can skip threads that haven't
     * changed without spending a Gmail call to find that out — a new reply rewrites the
     * snippet, which changes the hash.
     */
    let classifying = false;
    let lastClassifyAt = 0;

    async function classifyVisible() {
      // Single-flight. Overlapping passes classify the same threads twice, and stage 3 is
      // billed per call — the console showed three concurrent passes in one second before this.
      if (demo || paused || classifying) return;
      classifying = true;
      try {
        await runClassify();
      } finally {
        classifying = false;
      }
    }

    async function runClassify() {
      const batch = rows()
        .map((row) => {
          const id = threadIdOf(row);
          return id ? { id, rowHash: hash(row.textContent ?? '') } : null;
        })
        .filter((x): x is { id: string; rowHash: string } => x !== null);
      if (batch.length === 0) return;

      try {
        const report = await send<Record<string, number>>({ type: 'classify', threads: batch });
        const acted = (report.heuristic ?? 0) + (report.llm ?? 0);
        if (acted > 0 || (report['needs-review'] ?? 0) > 0) {
          console.log('[malone] classified:', report);
          await refresh();
        }
        await browser.storage.local.set({ lastClassify: { ...report, ts: Date.now() } });
      } catch (e) {
        console.debug('[malone] classify skipped:', e);
      }
    }

    const scan = () => {
      try {
        noteFire();
        const before = ids.join();
        ids = rows().map(threadIdOf).filter((id): id is string => id !== null);

        if (demo) paintDemo(true);
        else {
          repaint(); // cheap: paint what we already know, so recycled rows are never stale
          if (ids.join() !== before) {
            void refresh();
            // Scrolling reveals new rows; without this only the first screenful is ever
            // classified. Throttled, and rowHash makes repeat passes nearly free.
            if (Date.now() - lastClassifyAt > 5000) {
              lastClassifyAt = Date.now();
              void classifyVisible();
            }
          }
        }
        report();
      } catch (e) {
        console.error('[malone] scan failed, degrading to no colours:', e);
        ids = [];
      }
    };

    // --- palette -------------------------------------------------------------

    installPalette(
      (el) => {
        const row = el.closest('tr');
        const id = row ? threadIdOf(row) : null;
        return row && id ? { row: row as HTMLElement, threadId: id } : null;
      },
      (threadId) => states[threadId],
      async (threadId, action: PaletteAction) => {
        // Optimistic paint so the click feels instant; the refetch below is the real answer.
        const prev = states[threadId] ?? { state: 'none', alert: false, unmatched: false };
        if (action.kind === 'state') states[threadId] = { ...prev, state: action.state, unmatched: false };
        if (action.kind === 'alert') states[threadId] = { ...prev, alert: action.on };
        if (action.kind === 'untrack')
          states[threadId] = { state: 'none', alert: false, unmatched: false };
        repaint();

        try {
          if (action.kind === 'alert') await send({ type: 'setAlert', threadId, alert: action.on });
          else
            await send({
              type: 'setState',
              threadId,
              state: action.kind === 'untrack' ? null : action.state,
            });
        } catch (e) {
          console.error('[malone] palette write failed:', e);
        }
        // Re-read from labels: the optimistic guess must never be the last word.
        states[threadId] = (await send<Record<string, ThreadState>>({
          type: 'statesFor',
          threadIds: [threadId],
        }))[threadId] ?? { state: 'none', alert: false, unmatched: false };
        repaint();
      },
    );

    // --- spike harness (phase 0, kept for the gate) ---------------------------

    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    async function spikeAnchors() {
      const found = rows();
      const ok = found.map(threadIdOf).filter((id): id is string => id !== null);

      const checks: Record<string, boolean> = {
        decodesPermalink: decodeThreadId('#thread-f:1871399080160210700') !== null,
        rejectsGarbage: decodeThreadId('garbage') === null,
        foundRows: found.length > 0,
        allIdentified: ok.length === found.length,
        allUnique: new Set(ok).size === ok.length,
        allHex: ok.every((id) => /^[0-9a-f]+$/.test(id)),
        idempotent: String(rows().map(threadIdOf).filter(Boolean)) === String(ok),
      };

      // Infinite-loop guard: a feedback loop keeps firing after we stop writing; ambient Gmail
      // churn does not. Testing for a single stray fire is unmeasurable on a live inbox.
      const idleStart = fireCount;
      await sleep(500);
      const ambient = fireCount - idleStart;

      const wasDemo = demo;
      for (let i = 0; i < 5; i++) {
        paintDemo(true);
        paintDemo(false);
      }
      wasDemo ? paintDemo(true) : repaint();
      await sleep(500);

      const tailStart = fireCount;
      await sleep(1500);
      const tail = fireCount - tailStart;
      checks.noRunaway = tail <= Math.max(ambient, 2) + 3;

      const pass = Object.values(checks).every(Boolean);
      const result = {
        pass,
        view: location.hash || '#inbox',
        rows: found.length,
        identified: ok.length,
        tailFires: tail,
        ambientFires: ambient,
        observerFiresPerSec: rate(),
        failed: Object.entries(checks).filter(([, v]) => !v).map(([k]) => k),
        ts: Date.now(),
      };
      console.log(
        `%c[malone] spike (a) ${pass ? 'PASS' : 'FAIL'} — ${result.identified}/${result.rows} rows in ${result.view}`,
        `color:${pass ? '#2e9e5b' : '#d64545'};font-weight:bold`,
        result,
      );
      await browser.storage.local.set({ spikeReport: result });
      return result;
    }

    // --- popup bridge --------------------------------------------------------

    /**
     * Throttled: this used to write on every observer fire (up to ~7/s), and each write woke
     * `storage.onChanged` in the popup, which then did four storage reads. Scrolling turned into
     * a storm of writes describing a row count nobody was watching.
     */
    let reportedAt = 0;
    let reportTimer: ReturnType<typeof setTimeout> | undefined;

    function report() {
      clearTimeout(reportTimer);
      const wait = Math.max(0, 1000 - (Date.now() - reportedAt));
      // Trailing edge, so the final state after a burst is always the one that lands.
      reportTimer = setTimeout(() => {
        reportedAt = Date.now();
        void writeReport();
      }, wait);
    }

    async function writeReport() {
      await browser.storage.local.set({
        live: {
          rows: ids.length,
          rate: rate(),
          demo,
          view: location.hash || '#inbox',
          sampleId: ids[0] ?? null,
          tracked: ids.filter((id) => paintStateOf(states[id]) !== null).length,
        },
      });
    }

    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.demo) {
        demo = Boolean(changes.demo.newValue);
        if (demo) paintDemo(true);
        else {
          paintDemo(false);
          void refresh();
        }
        report();
      }
      // Popup asked for a rescan. It has no row hashes of its own, so it pings and we scan.
      if (changes.forceClassify) void classifyVisible();

      // Clear Data deleted the labels; drop the render cache so colours vanish immediately
      // instead of lingering for labels that no longer exist.
      if (changes.clearedAt) {
        states = {};
        repaint();
      }
      if (changes.paused) paused = Boolean(changes.paused.newValue);
    });

    // --- lifecycle -----------------------------------------------------------

    let spiking = false;
    let spikedView = '';
    async function maybeSpike() {
      const view = location.hash || '#inbox';
      if (spiking || view === spikedView || rows().length === 0) return;
      spiking = true;
      spikedView = view;
      try {
        await spikeAnchors();
      } finally {
        spiking = false;
      }
    }

    const stop = onRowsChanged(() => {
      scan();
      void maybeSpike();
    });
    scan();

    const waitForRows = setInterval(() => {
      if (rows().length === 0) return;
      clearInterval(waitForRows);
      void refresh().then(classifyVisible);
      void maybeSpike();
    }, 500);
    setTimeout(() => clearInterval(waitForRows), 30_000);

    /**
     * Periodic re-scan. Deliberately not on every observer fire: scrolling a long inbox would
     * otherwise fire the classifier constantly. The rowHash check makes each pass nearly free
     * when nothing has changed.
     */
    const rescan = setInterval(() => void classifyVisible(), 60_000);
    addEventListener('beforeunload', () => clearInterval(rescan));

    void browser.storage.local.get(['demo', 'paused']).then(({ demo: d, paused: p }) => {
      demo = Boolean(d);
      paused = Boolean(p);
      if (demo) paintDemo(true);
    });

    Object.assign(window, {
      malone: {
        spikeAnchors,
        refresh,
        repaint,
        demo: (on = true) => {
          void browser.storage.local.set({ demo: on });
          return paintDemo(on);
        },
        scan,
        classify: classifyVisible,
        rows,
        rate,
        stop,
        get ids() {
          return ids;
        },
        get states() {
          return states;
        },
      },
    });
    console.log('[malone] painter ready — right-click a row to set status');
  },
});
