import { fetchMessages, fetchBody, fetchStates, setState, setAlert, setUnmatched } from './gmail';
import {
  classifyLocal,
  isJobRelated,
  companyFrom,
  domainOf,
  hash,
  type MessageMeta,
} from './classify';
import { classifyWithLlm, MIN_CONFIDENCE, PROMPT_VERSION } from './llm';
import { canTransition, type State } from './state';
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

  await storage.set('syncState', { lastFullScanTs: Date.now() });
  return report;
}

async function classifyOne(
  threadId: string,
  labelState: State,
  threads: Record<string, storage.ThreadRecord>,
  settings: storage.Settings,
): Promise<ClassifyOutcome> {
  // A human already ruled on this thread. Never overwrite that.
  if (await storage.isManuallySet(threadId)) return 'skipped-manual';

  const record = threads[threadId];
  const messages = await fetchMessages(threadId);
  const latest = messages[messages.length - 1];
  if (!latest) return 'no-change';

  // Already classified at this message — don't pay to look again.
  if (record?.lastClassifiedMessageId === latest.id) return 'skipped-seen';

  // Stage 1 runs on metadata alone — subject, sender, Gmail's snippet. Unrelated mail must
  // never reach the matcher, the LLM, or the body fetch below.
  if (!isJobRelated(latest)) {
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

  const apps = await storage.get('applications');

  // Phase 4 — attach the thread to an application before deciding anything about state.
  //
  // This has to happen first because an ATS rejection often arrives in a NEW thread: its own
  // label state is `none`, and `none -> rejected` is illegal, so classifying against the thread
  // would refuse the very transition this exists to make. State belongs to the application.
  let appId = record?.appId ?? null;
  let matchedNow = false;

  if (!appId && Object.keys(apps).length > 0) {
    const match = await matchThread(latest, apps, settings);
    if (match.kind === 'matched') {
      appId = match.appId;
      matchedNow = true;
    }
  }

  const current: State = appId ? (apps[appId]?.state ?? labelState) : labelState;
  const local = classifyLocal(latest, current);

  if (local.verdict === 'not-job') {
    threads[threadId] = { appId: null, lastClassifiedMessageId: latest.id };
    return 'not-job';
  }

  // Job-like, says something other than "I applied", but belongs to no known application.
  // Flag rather than invent an application from a rejection — Unmatched is the honest answer.
  if (!appId && local.verdict !== 'ambiguous' && local.state !== 'applied') {
    await setUnmatched(threadId, true);
    await flagForReview(
      threadId,
      latest,
      `unmatched ${local.state} — no application found`,
      '',
      '',
    );
    threads[threadId] = { appId: null, lastClassifiedMessageId: latest.id };
    return 'unmatched';
  }

  if (local.verdict === 'heuristic') {
    if (local.state === current) {
      threads[threadId] = { appId, lastClassifiedMessageId: latest.id };
      if (matchedNow && appId) await attachThread(appId, threadId, latest);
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
    if (matchedNow && appId) await attachThread(appId, threadId, latest);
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
  if (!appId && to === 'applied') appId = await createApplication(threadId, msg, extra);
  else if (appId) {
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
    return appId ? (apps[appId]?.threadIds ?? [threadId]) : [threadId];
  });

  // setState already strips Malone/Unmatched as part of its removeLabelIds, so a follow-up
  // setUnmatched(id, false) was a guaranteed no-op that doubled the Gmail writes per thread.
  for (const id of new Set([...targets, threadId])) await setState(id, to);

  threads[threadId] = { appId, lastClassifiedMessageId: msg.id };

  await storage.appendTransition({
    appId: appId ?? '',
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

async function createApplication(
  threadId: string,
  msg: MessageMeta,
  extra: { company?: string; role?: string },
): Promise<string> {
  return storage.atomic(async () => {
    const apps = await storage.get('applications');
    const appId = `app_${msg.id}`;
    const domain = domainOf(msg.from);

    apps[appId] = {
      company: extra.company || companyFrom(msg.from),
      role: extra.role || msg.subject.slice(0, 80),
      senderDomains: domain ? [domain] : [],
      threadIds: [threadId],
      state: 'applied',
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
    const domain = domainOf(msg.from);
    if (domain && !app.senderDomains.includes(domain)) app.senderDomains.push(domain);

    await storage.set('applications', apps);
  });
}

function touchApplication(appId: string, state: State, msg: MessageMeta) {
  return storage.atomic(async () => {
    const apps = await storage.get('applications');
    const app = apps[appId];
    if (!app) return;

    const domain = domainOf(msg.from);
    if (domain && !app.senderDomains.includes(domain)) app.senderDomains.push(domain);
    app.state = state;
    app.lastInboundTs = msg.ts;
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
