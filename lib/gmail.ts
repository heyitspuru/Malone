/**
 * Gmail API access. Worker-side only — the content script never holds a token.
 * Scope is gmail.modify and nothing else.
 */

import { labelFor, stateFromLabel, type State, type ThreadState } from './state';
import type { MessageMeta } from './classify';

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

/** The label set Malone owns. Gmail labels are the source of truth for state. */
export const LABELS = [
  'Malone/Applied',
  'Malone/Progressing',
  'Malone/Offer',
  'Malone/Rejected',
  'Malone/Ghosted',
  'Malone/Alert',
  'Malone/Unmatched',
] as const;

export type LabelName = (typeof LABELS)[number];

async function getToken(interactive: boolean): Promise<string> {
  const { token } = await browser.identity.getAuthToken({ interactive });
  if (!token)
    throw new Error(
      'no token — check WXT_GOOGLE_CLIENT_ID in .env and that this extension id is registered ' +
        'as the Item ID on the OAuth client (SPIKES.md step 4)',
    );
  return token;
}

/** Prompts for consent. Call once from a user gesture; everything else runs silent. */
export async function connect(): Promise<string> {
  return getToken(true);
}

/**
 * Authenticated Gmail API call. A cached token that Google expired server-side still looks
 * valid to chrome.identity, so a 401 means "drop it and get a fresh one" — this is the path
 * a cold-started service worker takes, and the thing spike (b) has to prove.
 */
export async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const token = await getToken(false);
    const res = await fetch(BASE + path, {
      ...init,
      headers: {
        ...init.headers,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });

    if (res.status === 401 && attempt === 0) {
      await browser.identity.removeCachedAuthToken({ token });
      continue;
    }
    if (!res.ok) throw new Error(`gmail ${res.status}: ${await res.text()}`);
    return res.status === 204 ? (undefined as T) : res.json();
  }
}

/**
 * Single-flight cache for ensureLabels.
 *
 * Nearly every write path calls ensureLabels, and a classify pass runs several concurrently.
 * Without this they each read the label list, each see the same label missing, and each try to
 * create it — Gmail answers the losers with `409 Label name exists or conflicts`, which was
 * surfacing as spurious "state refresh skipped" errors on a live inbox.
 */
let labelsPromise: Promise<Map<string, string>> | null = null;

/**
 * Creates any missing Malone/* labels. Returns name -> labelId for **our seven only** —
 * never the account's other labels, or callers would treat the user's own labels as ours.
 */
export function ensureLabels(): Promise<Map<string, string>> {
  labelsPromise ??= resolveLabels(true).catch((e) => {
    labelsPromise = null; // a failure must not be cached, or we'd never recover
    throw e;
  });
  return labelsPromise;
}

/**
 * Label ids for reading only — never creates anything.
 *
 * Read paths must not resurrect labels. `deleteLabels()` removes all seven, and the very next
 * scan calls a read path; when that read path created missing labels, all seven reappeared in
 * the sidebar within seconds and Clear Data looked like it had silently failed.
 */
export async function readableLabels(): Promise<Map<string, string>> {
  return resolveLabels(false);
}

/**
 * How our labels look in Gmail itself.
 *
 * Hidden from the sidebar: they are Malone's state store, not folders anyone browses, and seven
 * entries under "Malone" were pure clutter. Still shown as a tag on each row, coloured to match
 * the stripe, so the phone app (which never runs the extension) shows the status at a glance.
 * Still searchable: `label:Malone-Rejected`.
 *
 * Gmail accepts only colours from its fixed label palette, so these are the nearest legible
 * palette entries to paint.ts's stripe colours, not the stripe hexes themselves.
 */
const VISIBILITY = { labelListVisibility: 'labelHide', messageListVisibility: 'show' } as const;
const COLOUR: Record<LabelName, { backgroundColor: string; textColor: string }> = {
  'Malone/Applied': { backgroundColor: '#fad165', textColor: '#000000' },
  'Malone/Progressing': { backgroundColor: '#0b804b', textColor: '#ffffff' },
  'Malone/Offer': { backgroundColor: '#8e63ce', textColor: '#ffffff' },
  'Malone/Rejected': { backgroundColor: '#cc3a21', textColor: '#ffffff' },
  'Malone/Ghosted': { backgroundColor: '#3c78d8', textColor: '#ffffff' },
  'Malone/Alert': { backgroundColor: '#ffad47', textColor: '#000000' },
  'Malone/Unmatched': { backgroundColor: '#cccccc', textColor: '#000000' },
};

type GmailLabel = {
  id: string;
  name: string;
  labelListVisibility?: string;
  messageListVisibility?: string;
  color?: { backgroundColor?: string; textColor?: string };
};

/**
 * Brings existing labels to the look above — labels created before it existed are shown in the
 * sidebar and uncoloured. Patches only what differs, so after the first run this costs nothing.
 *
 * Never throws. This is cosmetic: a colour Gmail refuses must not stop a status being written.
 */
async function styleLabels(labels: GmailLabel[]) {
  for (const l of labels) {
    // The bare "Malone" parent, if Gmail or the user made one, would otherwise sit empty in
    // the sidebar once its children are hidden. Hidden only — never deleted, it isn't ours.
    const want =
      l.name === 'Malone'
        ? { labelListVisibility: 'labelHide' }
        : LABELS.includes(l.name as LabelName)
          ? { ...VISIBILITY, color: COLOUR[l.name as LabelName] }
          : null;
    if (!want) continue;

    const differs =
      l.labelListVisibility !== want.labelListVisibility ||
      ('messageListVisibility' in want && l.messageListVisibility !== want.messageListVisibility) ||
      ('color' in want &&
        (l.color?.backgroundColor !== want.color.backgroundColor ||
          l.color?.textColor !== want.color.textColor));
    if (!differs) continue;

    try {
      await api(`/labels/${l.id}`, { method: 'PATCH', body: JSON.stringify(want) });
    } catch (e) {
      console.warn('[malone] could not style label', l.name, e);
    }
  }
}

async function resolveLabels(create: boolean): Promise<Map<string, string>> {
  const { labels } = await api<{ labels: GmailLabel[] }>('/labels');
  const byName = new Map(labels.map((l) => [l.name, l.id]));

  for (const name of LABELS) {
    if (byName.has(name) || !create) continue;
    try {
      // Created plain (visibility only) and coloured by styleLabels below, so a refused colour
      // can never fail the creation itself.
      const made = await api<GmailLabel>('/labels', {
        method: 'POST',
        body: JSON.stringify({ name, ...VISIBILITY }),
      });
      labels.push(made);
      byName.set(name, made.id);
    } catch (e) {
      // 409 means someone else created it first — that's success, not failure. Re-read to
      // pick up the id rather than treating a benign race as an error.
      if (!String(e).includes('409')) throw e;
      const { labels: again } = await api<{ labels: GmailLabel[] }>('/labels');
      const found = again.find((l) => l.name === name);
      if (!found) throw e;
      labels.push(found);
      byName.set(name, found.id);
    }
  }
  // Write path only: read paths must never change anything in Gmail (see readableLabels). The
  // ensureLabels cache makes this run once per worker lifetime, not once per write.
  if (create) await styleLabels(labels);
  return new Map(
    LABELS.map((name) => [name, byName.get(name)]).filter(
      (e): e is [string, string] => e[1] !== undefined,
    ),
  );
}

/** Drops the cache — call after deleting labels, or the ids go stale. */
export function forgetLabels(): void {
  labelsPromise = null;
}

/** The five pipeline labels. Alert is an overlay; Unmatched is a marker, not a pipeline step. */
const PIPELINE = [
  'Malone/Applied',
  'Malone/Progressing',
  'Malone/Offer',
  'Malone/Rejected',
  'Malone/Ghosted',
] as const satisfies readonly LabelName[];

/**
 * Sets a thread's pipeline state, leaving the alert overlay alone.
 *
 * `null`, `none` and `done` all strip every Malone label — `done` because the spec makes
 * terminal transitions clean up after themselves, so finished applications stop colouring the
 * inbox.
 */
export async function setState(threadId: string, state: State | null): Promise<void> {
  const ids = await ensureLabels();
  const keep = state ? (labelFor(state) as LabelName | null) : null;

  const remove: readonly LabelName[] = keep
    ? ([...PIPELINE, 'Malone/Unmatched'] as LabelName[]).filter((n) => n !== keep)
    : LABELS;

  await api(`/threads/${threadId}/modify`, {
    method: 'POST',
    body: JSON.stringify({
      addLabelIds: keep ? [ids.get(keep)!] : [],
      removeLabelIds: remove.map((n) => ids.get(n)!).filter(Boolean),
    }),
  });
  invalidateStates(); // after the write lands, never before
}

/** Marks a thread as job-like but unattributable. Not a pipeline state — a request for help. */
export async function setUnmatched(threadId: string, on: boolean): Promise<void> {
  const ids = await ensureLabels();
  const unmatched = ids.get('Malone/Unmatched')!;
  await api(`/threads/${threadId}/modify`, {
    method: 'POST',
    body: JSON.stringify({
      addLabelIds: on ? [unmatched] : [],
      removeLabelIds: on ? [] : [unmatched],
    }),
  });
  invalidateStates();
}

/** Toggles the alert overlay without disturbing the underlying pipeline state. */
export async function setAlert(threadId: string, on: boolean): Promise<void> {
  const ids = await ensureLabels();
  const alert = ids.get('Malone/Alert')!;
  await api(`/threads/${threadId}/modify`, {
    method: 'POST',
    body: JSON.stringify({
      addLabelIds: on ? [alert] : [],
      removeLabelIds: on ? [] : [alert],
    }),
  });
  invalidateStates();
}

/** Sets a thread to exactly one Malone label (or none, when `to` is null). */
export async function setLabel(threadId: string, to: LabelName | null): Promise<void> {
  const ids = await ensureLabels();
  const mine = LABELS.map((n) => ids.get(n)!).filter(Boolean);
  const keep = to ? ids.get(to) : undefined;

  await api(`/threads/${threadId}/modify`, {
    method: 'POST',
    body: JSON.stringify({
      addLabelIds: keep ? [keep] : [],
      removeLabelIds: mine.filter((id) => id !== keep),
    }),
  });
  invalidateStates();
}

/**
 * Deletes the Malone/* labels outright. Gmail strips a deleted label from every thread that
 * carried it, so this leaves a stock inbox without enumerating a single thread — the gate's
 * "labels stripped, inbox back to stock Gmail" in seven API calls.
 *
 * Only ever touches names in LABELS; the user's own labels are never candidates.
 */
export async function deleteLabels(): Promise<string[]> {
  const { labels } = await api<{ labels: { id: string; name: string }[] }>('/labels');
  const deleted: string[] = [];

  for (const label of labels) {
    if (!(LABELS as readonly string[]).includes(label.name)) continue;
    await api(`/labels/${label.id}`, { method: 'DELETE' });
    deleted.push(label.name);
  }
  forgetLabels(); // the cached ids now point at labels that no longer exist
  invalidateStates();
  return deleted;
}

/**
 * Every thread Malone tracks, keyed by threadId, rebuilt from labels alone.
 *
 * One list call per Malone label — seven calls total, independent of how many threads are
 * involved — rather than a per-thread read, which was 50+ calls just to paint one screen.
 * This is the function that makes "delete the cache and reload" reconstruct correct colours,
 * so it must never consult storage.
 */
/**
 * Short-lived cache. `fetchStates` costs seven list calls, and it was being run on every scroll
 * that changed the visible rows — one scroll through an inbox could fire dozens of them. The
 * TTL is short and every write invalidates it, so labels stay authoritative and a palette click
 * still reads back its own change immediately.
 */
let statesCache: { at: number; data: Record<string, ThreadState> } | null = null;
const STATES_TTL_MS = 15_000;

export function invalidateStates(): void {
  statesCache = null;
}

export async function fetchStates(): Promise<Record<string, ThreadState>> {
  if (!statesCache || Date.now() - statesCache.at >= STATES_TTL_MS)
    statesCache = { at: Date.now(), data: await readStates() };

  // A copy, not the cache itself. Handing out the live object lets any caller's local tweak
  // become everyone's truth for the rest of the TTL.
  return Object.fromEntries(Object.entries(statesCache.data).map(([id, s]) => [id, { ...s }]));
}

async function readStates(): Promise<Record<string, ThreadState>> {
  const ids = await readableLabels();
  const out: Record<string, ThreadState> = {};

  for (const [name, labelId] of ids) {
    const state = stateFromLabel(name); // null for Alert and Unmatched
    let pageToken: string | undefined;

    do {
      const q = new URLSearchParams({ labelIds: labelId, maxResults: '500' });
      if (pageToken) q.set('pageToken', pageToken);
      const page = await api<{ threads?: { id: string }[]; nextPageToken?: string }>(
        `/threads?${q}`,
      );

      for (const t of page.threads ?? []) {
        const rec = (out[t.id] ??= { state: 'none', alert: false, unmatched: false });
        if (name === 'Malone/Alert') rec.alert = true;
        else if (name === 'Malone/Unmatched') rec.unmatched = true;
        else if (state) rec.state = state;
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
  }
  return out;
}

/**
 * Header + snippet metadata for a thread's messages, newest last.
 *
 * `format=metadata` is a privacy control, not an optimisation: Gmail returns only the named
 * headers and its own snippet, so a message body is never transferred into this extension at
 * all. The spec's "never full bodies" is therefore enforced at the API boundary rather than by
 * remembering to truncate later.
 */
export async function fetchMessages(threadId: string): Promise<MessageMeta[]> {
  const q = 'format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date';
  const thread = await api<{
    messages?: {
      id: string;
      internalDate?: string;
      snippet?: string;
      labelIds?: string[];
      payload?: { headers?: { name: string; value: string }[] };
    }[];
  }>(`/threads/${threadId}?${q}`);

  return (thread.messages ?? []).map((m) => {
    const header = (name: string) =>
      m.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? '';
    return {
      id: m.id,
      threadId,
      from: header('from'),
      subject: header('subject'),
      snippet: m.snippet ?? '',
      ts: Number(m.internalDate ?? 0),
      sent: m.labelIds?.includes('SENT') ?? false,
    };
  });
}

/**
 * The newest message the user did NOT send. The user's own "just following up" is not news
 * from the employer: classified, "Unfortunately I can't make Tuesday" read as a rejection; as a
 * timestamp, it kept resetting the Ghosted clock on companies that never replied.
 */
export function latestInbound(messages: MessageMeta[]): MessageMeta | undefined {
  for (let i = messages.length - 1; i >= 0; i--) if (!messages[i].sent) return messages[i];
  return undefined;
}

/** Hard cap on classified text. ~500 tokens — well inside the spec's ~1k budget. */
export const MAX_BODY = 2000;

function decodeB64Url(data: string): string {
  const bin = atob(data.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

type Part = { mimeType?: string; body?: { data?: string }; parts?: Part[] };

function partText(part: Part | undefined, want: string): string {
  if (!part) return '';
  if (part.mimeType === want && part.body?.data) return decodeB64Url(part.body.data);
  for (const p of part.parts ?? []) {
    const found = partText(p, want);
    if (found) return found;
  }
  return '';
}

/**
 * The opening of one message's text, truncated hard.
 *
 * **Deliberate widening of the spec's "subject + snippet".** Rejections are structurally
 * polite-first — "thank you for your interest… we truly appreciate the time you invested…" —
 * and Gmail's ~200-char snippet stops before the verdict. Measured on real mail: a Pearson
 * rejection reading "unfortunately… decided to move forward with other applicants" was
 * classified as *progress*, because the only text available was the polite preamble. No
 * heuristic or model can fix that; the evidence simply wasn't in the input.
 *
 * Privacy is preserved by *ordering*, not by refusing to look: callers must run stage 1 on
 * metadata first, so this is only ever called for mail already established as job-related.
 * Attachments are never touched, nothing is persisted, and 2000 chars stays inside the spec's
 * token budget.
 */
export async function fetchBody(messageId: string): Promise<string> {
  const m = await api<{ payload?: Part }>(`/messages/${messageId}?format=full`);
  const plain = partText(m.payload, 'text/plain');
  const raw = plain || stripHtml(partText(m.payload, 'text/html'));
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_BODY);
}

/** Crude tag strip for HTML-only mail (most ATS senders). Never parses or fetches sub-resources. */
function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/** The Malone labels currently on each of the given threads. Labels are canonical state. */
export async function readLabels(threadIds: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  const ids = await readableLabels();
  const nameOf = new Map([...ids].map(([name, id]) => [id, name]));

  // ponytail: serial per-thread reads. Batch endpoint or a single list query if this gets slow.
  for (const threadId of threadIds) {
    const t = await api<{ messages?: { labelIds?: string[] }[] }>(
      `/threads/${threadId}?format=minimal`,
    );
    const names = new Set<string>();
    for (const m of t.messages ?? [])
      for (const id of m.labelIds ?? []) {
        const n = nameOf.get(id);
        if (n) names.add(n);
      }
    out[threadId] = [...names];
  }
  return out;
}
