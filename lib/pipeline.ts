import {
  fetchMessages,
  fetchBody,
  fetchStates,
  latestInbound,
  setState,
  setAlert,
  setUnmatched,
} from './gmail';
import {
  classifyLocal,
  isJobRelated,
  isSharedDomain,
  isCalendarSender,
  companyOf,
  domainOf,
  hash,
  type MessageMeta,
} from './classify';
import { classifyWithLlm, MIN_CONFIDENCE, PROMPT_VERSION } from './llm';
import { canTransition, dueForGhost, GHOST_AFTER_MS, type State } from './state';
import { matchThread } from './matcher';
import * as storage from './storage';

/**
 * The classification pipeline, worker-side.
 *
 * Order is the whole point: stage 1 (free) decides job-or-not, stage 2 (free) handles the
 * unambiguous majority, and only what's left costs an LLM call. Manual corrections short-circuit
 * everything — the spec makes them final, and re-classifying over a human decision is the one
 * failure that would destroy trust in the colours.
 */

export type ClassifyOutcome =
  | 'skipped-unchanged'
  | 'skipped-manual'
  | 'skipped-seen'
  | 'skipped-no-key'
  | 'not-job'
  | 'heuristic'
  | 'llm'
  | 'needs-review'
  | 'unmatched'
  | 'no-change'
  | 'error';

export type ClassifyReport = Record<ClassifyOutcome, number>;

const EMPTY: ClassifyReport = {
  'skipped-unchanged': 0,
  'skipped-manual': 0,
  'skipped-seen': 0,
  'skipped-no-key': 0,
  'not-job': 0,
  heuristic: 0,
  llm: 0,
  'needs-review': 0,
  unmatched: 0,
  'no-change': 0,
  error: 0,
};

export async function classifyThreads(
  input: { id: string; rowHash: string }[],
): Promise<ClassifyReport> {
  const report = { ...EMPTY };
  if (input.length === 0) return report;

  // Not awaited, and isolated: the first sweep over months of applications makes a Gmail call
  // per thread, and visible rows must not wait for it. A failed sweep never blocks classification.
  void ghostSweep().catch((e) => console.error('[malone] ghost sweep failed', e));

  const [states, threads, settings] = await Promise.all([
    fetchStates(),
    storage.get('threads'),
    storage.get('settings'),
  ]);

  /** Only the threads this pass actually decided something about — see the merge below. */
  const touched = new Set<string>();

  for (const { id, rowHash } of input) {
    try {
      // Cheapest possible skip: the row looks exactly as it did last time we looked, so there
      // is nothing new to classify and no reason to spend a Gmail call finding that out.
      if (threads[id]?.rowHash === rowHash) {
        report['skipped-unchanged']++;
        continue;
      }
      const outcome = await classifyOne(id, states[id]?.state ?? 'none', threads, settings);

      // Record the hash for everything we actually reached a conclusion about. Not for
      // skipped-no-key: that thread still needs classifying once a key exists, and stamping it
      // here would make it look unchanged forever.
      if (outcome !== 'skipped-no-key') {
        threads[id] = {
          appId: threads[id]?.appId ?? null,
          lastClassifiedMessageId: threads[id]?.lastClassifiedMessageId ?? '',
          rowHash,
        };
        touched.add(id);
      }
      report[outcome]++;
    } catch (e) {
      report.error++;
      console.error('[malone] classify failed for', id, e);
    }
  }

  /**
   * Merge, never overwrite.
   *
   * `threads` was read before a loop that spends minutes in Gmail and LLM calls, so by now it is
   * a stale snapshot of everything except the keys this pass touched. Writing it wholesale
   * discarded any work another tab finished in the meantime — those threads lost their
   * `lastClassifiedMessageId` and got re-sent to the LLM, billing twice for the same verdict.
   */
  if (touched.size > 0)
    await storage.atomic(async () => {
      const latest = await storage.get('threads');
      for (const id of touched) latest[id] = threads[id];
      await storage.set('threads', latest);
    });

  // Queued, so it can't overwrite the sweep's lastGhostSweepTs with a stale read.
  await storage.atomic(async () => {
    const sync = await storage.get('syncState');
    await storage.set('syncState', { ...sync, lastFullScanTs: Date.now() });
  });
  return report;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Ghosting is the absence of mail, so no email can ever trigger it — it needs a timer. Runs at
 * most once a day, piggybacking on a classify pass (the MV3 worker has no other heartbeat).
 *
 * `lastInboundTs` is only as good as what Malone happened to see, so each candidate's threads
 * are re-read before anything is painted: a reply Malone never classified still counts as
 * contact. A few Gmail calls a day, in exchange for never ghosting a live application.
 */
async function ghostSweep() {
  const now = Date.now();
  // Check-and-set in one queued step, so two tabs can't both start a sweep.
  const due = await storage.atomic(async () => {
    const sync = await storage.get('syncState');
    if (now - (sync.lastGhostSweepTs ?? 0) < DAY_MS) return false;
    await storage.set('syncState', { ...sync, lastGhostSweepTs: now });
    return true;
  });
  if (!due) return;

  const [apps, labels] = await Promise.all([storage.get('applications'), fetchStates()]);
  for (const appId of dueForGhost(apps, now)) {
    // Per application: one deleted thread must not end the sweep for every app after it — the
    // order is stable, so it would fail at the same place every day.
    try {
      await ghostOne(appId, apps[appId], labels, now);
    } catch (e) {
      console.error('[malone] ghost sweep skipped', appId, e);
    }
  }
}

async function ghostOne(
  appId: string,
  app: storage.Application,
  labels: Record<string, { state: State }>,
  now: number,
) {
  // Labels are authoritative. If any thread no longer wears the application's state, a human
  // (or something Malone didn't record) has ruled on it — corrections made before they updated
  // the application left exactly this. Ghosting would paint over them, so leave the app alone.
  if (app.threadIds.some((t) => (labels[t]?.state ?? 'none') !== app.state)) return;

  let newest = app.lastInboundTs;
  for (const t of app.threadIds) {
    const inbound = latestInbound(await fetchMessages(t));
    newest = Math.max(newest, inbound?.ts ?? 0);
  }
  const stillDue = now - newest > GHOST_AFTER_MS;

  // Labels first, then storage: a failure part-way leaves storage un-ghosted, so tomorrow's
  // sweep retries instead of believing a half-painted application is done.
  if (stillDue) for (const t of app.threadIds) await setState(t, 'ghosted');

  const changed = await storage.atomic(async () => {
    const latest = await storage.get('applications');
    const a = latest[appId];
    if (!a || a.state !== app.state) return false; // moved on while we were reading
    a.lastInboundTs = newest;
    if (stillDue) a.state = 'ghosted';
    await storage.set('applications', latest);
    return stillDue;
  });
  if (!changed) return;

  await storage.appendTransition({
    appId,
    threadId: app.threadIds[0] ?? '',
    messageId: '',
    from: app.state,
    to: 'ghosted',
    source: 'timer',
    inputSnapshot: { subject: `no mail for ${Math.floor((now - newest) / DAY_MS)} days`, snippetHash: '' },
    ts: now,
  });
}

async function classifyOne(
  threadId: string,
  labelState: State,
  threads: Record<string, storage.ThreadRecord>,
  settings: storage.Settings,
): Promise<ClassifyOutcome> {
  const record = threads[threadId];
  // The newest message from someone other than the user. A thread whose latest message is the
  // user's own reply has nothing new to classify — it lands on skipped-seen below.
  const latest = latestInbound(await fetchMessages(threadId));
  if (!latest) return 'no-change';

  // A human ruled on this thread at this message. Never overwrite that — but a NEWER message
  // is new evidence, and freezing the thread forever is what left corrected applications stuck
  // when the next-round reply landed in the same thread.
  if (await storage.isManuallySet(threadId, latest.id)) return 'skipped-manual';

  // Already classified at this message — don't pay to look again.
  if (record?.lastClassifiedMessageId === latest.id) return 'skipped-seen';

  const apps = await storage.get('applications');

  // The application that owns this thread, if any. Usually `record.appId`; if that app was
  // merged away (a classify pass running during the merge writes its stale `appId` back), the
  // app that lists the thread now. Finding it here, before any matching, is what stops a re-match
  // that came back `none` from recreating the merged duplicate.
  let appId =
    record?.appId && apps[record.appId]
      ? record.appId
      : (Object.keys(apps).find((id) => apps[id].threadIds.includes(threadId)) ?? null);

  // A thread already attached to an application is job mail by definition: its latest reply
  // ("Are you free Tuesday?") often carries no application phrase at all. Only unattached
  // threads face stage 1, and an attachment is never dropped because a reply failed it.
  const known = appId !== null;

  // Stage 1 runs on metadata alone — subject, sender, Gmail's snippet. Unrelated mail must
  // never reach the matcher, the LLM, or the body fetch below.
  if (!known && !isJobRelated(latest)) {
    threads[threadId] = { appId: null, lastClassifiedMessageId: latest.id };
    return 'not-job';
  }

  // Job-related, so now read enough text to actually judge it. This ordering is the privacy
  // control: bodies are only ever fetched for mail stage 1 already cleared. Without it,
  // rejections are unclassifiable — the snippet stops before the verdict.
  // Deliberately NOT caught. Falling back to an empty body would classify on subject + snippet
  // alone — the exact degraded input that read a Pearson rejection as progress — and then mark
  // the thread seen, so the wrong verdict would never be revisited. Letting this throw counts
  // an `error` and leaves the rowHash unstamped, so the thread is retried on the next pass.
  latest.body = await fetchBody(latest.id);

  // Phase 4 — attach the thread to an application before deciding anything about state.
  //
  // This has to happen first because an ATS rejection often arrives in a NEW thread: its own
  // label state is `none`, so classifying against the thread would start a duplicate
  // application instead of moving the original. State belongs to the application.
  let matchedNow = false;
  let undecided = '';

  if (!appId && Object.keys(apps).length > 0) {
    const match = await matchThread(latest, apps, settings);
    if (match.kind === 'matched') {
      appId = match.appId;
      matchedNow = true;
    } else if (match.kind === 'unmatched') undecided = match.reason;
  }

  const current: State = appId ? (apps[appId]?.state ?? labelState) : labelState;
  const local = classifyLocal(latest, current, known);

  if (local.verdict === 'not-job') {
    threads[threadId] = { appId: record?.appId ?? null, lastClassifiedMessageId: latest.id };
    return 'not-job';
  }

  // Candidates existed but none could be confirmed: guessing could corrupt one application, and
  // starting a fresh one could duplicate it. Unmatched is the honest answer. A new confirmation
  // is exempt — "thanks for applying" is a new application even at a known employer.
  // With NO candidates at all, nothing is flagged: commit() starts a new application at
  // whatever state the mail shows (Easy Apply and referrals send no confirmation first).
  if (undecided && !(local.verdict === 'heuristic' && local.state === 'applied')) {
    await setUnmatched(threadId, true);
    await flagForReview(threadId, latest, `unmatched — ${undecided}`, '', '');
    threads[threadId] = { appId: null, lastClassifiedMessageId: latest.id };
    return 'unmatched';
  }

  if (local.verdict === 'heuristic') {
    if (local.state === current) {
      threads[threadId] = { appId, lastClassifiedMessageId: latest.id };
      if (appId) await attachThread(appId, threadId, latest);
      return 'no-change';
    }
    await commit(threadId, current, local.state, latest, 'heuristic', threads, appId, matchedNow);
    return 'heuristic';
  }

  // Stage 3 — the only path that costs money.
  //
  // With no key configured, leave the thread *unmarked* rather than flagging it for review:
  // it isn't a classification failure, and marking it seen would mean it never gets classified
  // once a key is added.
  if (!settings.apiKeys[settings.provider]) return 'skipped-no-key';

  const result = await classifyWithLlm(latest, current, settings, appId ? apps[appId] : undefined);

  if (!result.ok) {
    await flagForReview(threadId, latest, result.error, result.raw, result.modelId);
    return 'needs-review';
  }

  const { verdict } = result;
  if (verdict.confidence < MIN_CONFIDENCE) {
    await flagForReview(
      threadId,
      latest,
      `low confidence ${verdict.confidence}`,
      result.raw,
      result.modelId,
    );
    return 'needs-review';
  }

  if (verdict.alert) await setAlert(threadId, true);

  if (verdict.state === 'no_change') {
    threads[threadId] = { appId, lastClassifiedMessageId: latest.id };
    // Also for already-attached threads: it bumps lastInboundTs, so an application that is
    // still corresponding is never swept to Ghosted.
    if (appId) await attachThread(appId, threadId, latest);
    return 'no-change';
  }

  // Belt and braces: parseVerdict already refused illegal states, but the table is the
  // authority and it gets the last word before anything is written to Gmail.
  if (!canTransition(current, verdict.state)) {
    await flagForReview(
      threadId,
      latest,
      `illegal ${current}->${verdict.state}`,
      result.raw,
      result.modelId,
    );
    return 'needs-review';
  }

  await commit(threadId, current, verdict.state, latest, 'llm', threads, appId, matchedNow, {
    modelId: result.modelId,
    rawOutput: result.raw,
    company: verdict.company,
    role: verdict.role,
  });
  return 'llm';
}

/** Applies the label, records the transition, and creates the application if this is a new one. */
async function commit(
  threadId: string,
  from: State,
  to: State,
  msg: MessageMeta,
  source: 'heuristic' | 'llm',
  threads: Record<string, storage.ThreadRecord>,
  existingAppId: string | null,
  matchedNow: boolean,
  extra: {
    modelId?: string;
    rawOutput?: string;
    company?: string;
    role?: string;
  } = {},
) {
  let appId = existingAppId;
  // Any state, not just `applied`: the first mail Malone sees for an application is often
  // already an interview invite or a rejection.
  if (!appId) appId = await createApplication(threadId, msg, to, extra);
  else {
    if (matchedNow) await attachThread(appId, threadId, msg);
    await touchApplication(appId, to, msg);
  }

  // Paint every thread the application owns, not just the one that carried the news. This is
  // what makes the Workday case work end to end: the rejection lands in a new thread, and the
  // ORIGINAL application's threads turn red too, which is the whole point of matching.
  // Read inside the queue: attachThread/touchApplication write from within it, so an unqueued
  // read here can miss a thread that was just attached and leave it wearing the old colour.
  const targets = await storage.atomic(async () => {
    const apps = await storage.get('applications');
    return apps[appId]?.threadIds ?? [threadId];
  });

  // setState already strips Malone/Unmatched as part of its removeLabelIds, so a follow-up
  // setUnmatched(id, false) was a guaranteed no-op that doubled the Gmail writes per thread.
  for (const id of new Set([...targets, threadId])) await setState(id, to);

  threads[threadId] = { appId, lastClassifiedMessageId: msg.id };

  await storage.appendTransition({
    appId,
    threadId,
    messageId: msg.id,
    from,
    to,
    source,
    inputSnapshot: { subject: msg.subject, snippetHash: hash(msg.snippet) },
    modelId: extra.modelId,
    promptVersion: extra.modelId ? PROMPT_VERSION : undefined,
    rawOutput: extra.rawOutput,
    ts: Date.now(),
  });
}

/** A sender domain worth remembering: specific to one employer, not an ATS root or webmail. */
const learnable = (msg: MessageMeta) => {
  const d = domainOf(msg.from);
  // A calendar invite's domain (google.com) belongs to the calendar, not the employer.
  return d && !isSharedDomain(d) && !isCalendarSender(msg.from) ? d : null;
};

async function createApplication(
  threadId: string,
  msg: MessageMeta,
  state: State,
  extra: { company?: string; role?: string },
): Promise<string> {
  return storage.atomic(async () => {
    const apps = await storage.get('applications');
    const appId = `app_${msg.id}`;
    const domain = learnable(msg);

    apps[appId] = {
      company: extra.company || companyOf(msg),
      role: extra.role || msg.subject.slice(0, 80),
      senderDomains: domain ? [domain] : [],
      threadIds: [threadId],
      state,
      alert: false,
      lastInboundTs: msg.ts,
      createdAt: Date.now(),
    };
    await storage.set('applications', apps);
    return appId;
  });
}

/** Records that a thread belongs to an application, and learns its sender domain for next time. */
function attachThread(appId: string, threadId: string, msg: MessageMeta) {
  return storage.atomic(async () => {
    const apps = await storage.get('applications');
    const app = apps[appId];
    if (!app) return;

    if (!app.threadIds.includes(threadId)) app.threadIds.push(threadId);
    // The registry grows: a domain that needed the LLM once is decisive for free next time.
    const domain = learnable(msg);
    if (domain && !app.senderDomains.includes(domain)) app.senderDomains.push(domain);
    app.lastInboundTs = Math.max(app.lastInboundTs, msg.ts);

    await storage.set('applications', apps);
  });
}

function touchApplication(appId: string, state: State, msg: MessageMeta) {
  return storage.atomic(async () => {
    const apps = await storage.get('applications');
    const app = apps[appId];
    if (!app) return;

    const domain = learnable(msg);
    if (domain && !app.senderDomains.includes(domain)) app.senderDomains.push(domain);
    app.state = state;
    app.lastInboundTs = Math.max(app.lastInboundTs, msg.ts);
    await storage.set('applications', apps);
  });
}

/**
 * No transition happens here — that is the point. Unparseable output, an invented state, or
 * low confidence all land in a queue for a human instead of becoming a wrong colour.
 */
function flagForReview(
  threadId: string,
  msg: MessageMeta,
  reason: string,
  raw: string,
  modelId: string,
) {
  return storage.atomic(async () => {
    const queue = await storage.get('needsReview');
    queue[threadId] = {
      subject: msg.subject,
      from: msg.from,
      reason,
      rawOutput: raw.slice(0, 500),
      modelId,
      ts: Date.now(),
    };
    await storage.set('needsReview', queue);
  });
}
