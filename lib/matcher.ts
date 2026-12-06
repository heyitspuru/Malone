import { domainOf, isCalendarSender, isSharedDomain, type MessageMeta } from './classify.ts';
import { PROVIDERS, modelFor, type ProviderId } from './providers.ts';
import type { Application, Settings } from './storage';

/**
 * Cross-thread matcher.
 *
 * ATS platforms routinely send the rejection from a different address, in a brand new thread,
 * with no reference to the original. Without this, that rejection looks like an orphan and the
 * original application sits on "applied" forever — the single most damaging failure mode for a
 * status board, because the one email you must not miss is the one that silently doesn't land.
 *
 * Free registry pre-filter first; the LLM is consulted only when the pre-filter is genuinely
 * ambiguous. Never guesses: no confident match means Malone/Unmatched and a review queue entry.
 */

export type Candidate = { appId: string; app: Application };

const MEETING_BOILERPLATE =
  /\b(google\s+(meet|calendar)|calendar-notification@google\.com|[\w.-]*meet\.google\.com\S*|calendar\.google\.com\S*|[\w.-]*teams\.microsoft\.com\S*|microsoft\s+teams|[\w.-]*zoom\.us\S*|zoom\s+(meeting|link|call)|join\s+with\s+\w+(\s+meet)?|webex)/gi;

/** Tokens shorter than this are too collision-prone to match a company by name ("GE", "AI"). */
const MIN_TOKEN = 3;

/**
 * Names that identify no employer: the placeholder companyOf returns, and the ATS names that
 * applications created before companyOf still carry ("Myworkday" matched every Workday email).
 */
const NOT_A_NAME = new Set([
  'unknown', 'myworkday', 'workday', 'greenhouse', 'lever', 'ashbyhq', 'icims', 'smartrecruiters',
  'taleo', 'successfactors', 'jobvite', 'workable', 'oraclecloud', 'brassring', 'avature',
  'eightfold', 'phenompeople', 'bamboohr', 'recruitee', 'teamtailor', 'breezy', 'mail', 'careers',
]);

/**
 * Registry pre-filter. Returns candidate applications by sender domain or company-name hit.
 * `byDomain` is reported separately for diagnostics — it is deliberately NOT sufficient on its
 * own to accept a match; see matchThread.
 */
export function preFilter(
  msg: MessageMeta,
  apps: Record<string, Application>,
): { candidates: Candidate[]; byDomain: Candidate[] } {
  // A calendar notification's domain is the calendar provider's (google.com), not the employer's.
  const domain = isCalendarSender(msg.from) ? null : domainOf(msg.from);
  // The body too: an HR email from a personal-looking address often names the employer only in
  // its opening line or signature. Meeting boilerplate is stripped first — "Join with Google
  // Meet" in every invite would otherwise make a Google or Microsoft application a candidate for
  // all of them, turning new-thread invites into Unmatched.
  const text = `${msg.from}\n${msg.subject}\n${msg.snippet}\n${msg.body ?? ''}`.replace(
    MEETING_BOILERPLATE,
    ' ',
  );

  const byDomain: Candidate[] = [];
  const byName: Candidate[] = [];

  for (const [appId, app] of Object.entries(apps)) {
    // Shared domains are skipped even when already stored: applications created before
    // isSharedDomain existed hold `myworkday.com`, which would make them a candidate for every
    // Workday email. Ignoring them here repairs that without a migration.
    const own = app.senderDomains.filter((d) => !isSharedDomain(d));
    if (domain && own.some((d) => d === domain || domain.endsWith(`.${d}`))) {
      byDomain.push({ appId, app });
      continue;
    }
    if (mentionsCompany(text, app.company)) byName.push({ appId, app });
  }

  return { candidates: [...byDomain, ...byName], byDomain };
}

/** Word-boundary match on the company name, so "GE" can't match "generic". */
export function mentionsCompany(text: string, company: string): boolean {
  const tokens = company
    .split(/[^A-Za-z0-9]+/)
    .filter((t) => t.length >= MIN_TOKEN && !NOT_A_NAME.has(t.toLowerCase()))
    .map((t) => t.toLowerCase());
  if (tokens.length === 0) return false;

  const hay = text.toLowerCase();
  return tokens.some((t) => new RegExp(`\\b${escapeRe(t)}\\b`).test(hay));
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `none`: no application could plausibly own this mail, so it starts a new one.
 * `unmatched`: there were candidates but none could be confirmed. Never guessed — that is what
 * Malone/Unmatched and the review queue are for.
 */
export type MatchResult =
  | { kind: 'matched'; appId: string; source: 'ref' | 'llm'; confidence: number }
  | { kind: 'none'; reason: string }
  | { kind: 'unmatched'; reason: string; raw?: string };

export const MIN_MATCH_CONFIDENCE = 0.6;

/** Requisition / job numbers, e.g. "Job Number: 210760016" or "(REQ-4821)". */
export function jobRefs(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(?:job|req(?:uisition)?|position|vacancy)\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z]{0,4}-?\d{4,})/gi))
    out.add(m[1].toUpperCase());
  return [...out];
}

/**
 * Resolves which application a thread belongs to.
 *
 * A domain match alone is NOT accepted, and that is a correction rather than a preference.
 * Auto-accepting a single domain-only candidate looked safe — a unique ATS domain seems
 * decisive — but on a real inbox every email from a large employer matched the one application
 * on file for them, including mail about an entirely different requisition. One rejection then
 * propagated through `commit()` and turned that employer's whole history red.
 *
 * So: an explicit requisition number that disagrees is a hard no, and everything else goes to
 * the model. The registry pre-filter still keeps the model out of it entirely when nothing
 * plausibly matches, which is the common case.
 */
export async function matchThread(
  msg: MessageMeta,
  apps: Record<string, Application>,
  settings: Settings,
): Promise<MatchResult> {
  const { candidates } = preFilter(msg, apps);
  if (candidates.length === 0) return { kind: 'none', reason: 'no registry candidates' };

  // A requisition number is an exact identity claim. If both sides carry one and they differ,
  // this is a different application at the same employer — never merge them.
  const refs = jobRefs(`${msg.subject} ${msg.body ?? msg.snippet}`);
  const viable = refs.length
    ? candidates.filter((c) => {
        const theirs = jobRefs(`${c.app.role} ${c.app.company}`);
        return theirs.length === 0 || theirs.some((r) => refs.includes(r));
      })
    : candidates;

  // A different requisition at a known employer is a different application.
  if (viable.length === 0)
    return { kind: 'none', reason: `job ref ${refs.join(',')} matches no known application` };

  // The same requisition number on exactly one candidate is an identity match — free.
  const sameRef = viable.filter((c) =>
    jobRefs(`${c.app.role} ${c.app.company}`).some((r) => refs.includes(r)),
  );
  if (sameRef.length === 1)
    return { kind: 'matched', appId: sameRef[0].appId, source: 'ref', confidence: 1 };

  const key = settings.apiKeys[settings.provider];
  // No key means no way to confirm. Leaving it unmatched is right: an unattached thread
  // shows as Unmatched, whereas a wrong attach silently corrupts an application's history.
  if (!key) return { kind: 'unmatched', reason: 'no API key to confirm the match' };

  const provider = PROVIDERS[settings.provider as ProviderId] ?? PROVIDERS.anthropic;
  const prompt = buildMatchPrompt(msg, viable);

  let raw = '';
  try {
    raw = await callProvider(provider, key, modelFor(provider, settings.modelId), prompt);
  } catch (e) {
    return { kind: 'unmatched', reason: e instanceof Error ? e.message : String(e) };
  }

  const parsed = parseMatch(raw, new Set(viable.map((c) => c.appId)));
  if (!parsed.ok) return { kind: 'unmatched', reason: parsed.error, raw };
  if (!parsed.appId) return { kind: 'unmatched', reason: 'model found no match', raw };
  if (parsed.confidence < MIN_MATCH_CONFIDENCE)
    return { kind: 'unmatched', reason: `low match confidence ${parsed.confidence}`, raw };

  return { kind: 'matched', appId: parsed.appId, source: 'llm', confidence: parsed.confidence };
}

export function buildMatchPrompt(msg: MessageMeta, candidates: Candidate[]): string {
  const list = candidates.map((c) => ({
    appId: c.appId,
    company: c.app.company,
    role: c.app.role,
    domains: c.app.senderDomains,
  }));
  return [
    'Does this email relate to one of these job applications?',
    JSON.stringify(list),
    '',
    `Email — From: ${msg.from} | Subject: ${msg.subject}`,
    `Body: ${(msg.body || msg.snippet).slice(0, 600)}`,
    '',
    'Return {"appId": <one appId from the list, or null>, "confidence": 0-1, "reason": "<one line>"}',
    'Return null unless you are confident. A wrong match corrupts an application\'s history.',
  ].join('\n');
}

/** Validates the model named an application we actually offered, not one it invented. */
export function parseMatch(
  raw: string,
  validIds: Set<string>,
): { ok: true; appId: string | null; confidence: number } | { ok: false; error: string } {
  const json = /\{[\s\S]*\}/.exec(raw)?.[0];
  if (!json) return { ok: false, error: 'no JSON in match response' };

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(json);
  } catch {
    return { ok: false, error: 'unparseable match JSON' };
  }

  const appId = data.appId;
  if (appId !== null && typeof appId !== 'string')
    return { ok: false, error: 'appId must be a string or null' };
  if (typeof appId === 'string' && !validIds.has(appId))
    return { ok: false, error: `invented appId "${appId}"` };

  const confidence = typeof data.confidence === 'number' ? data.confidence : NaN;
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)
    return { ok: false, error: `bad match confidence ${String(data.confidence)}` };

  return { ok: true, appId: appId ?? null, confidence };
}

async function callProvider(
  provider: (typeof PROVIDERS)[ProviderId],
  key: string,
  model: string,
  prompt: string,
): Promise<string> {
  const url = provider.origin + provider.path;

  if (provider.shape === 'anthropic') {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model,
        max_tokens: 200,
        temperature: 0,
        system: 'You match emails to job applications. Respond with JSON only.',
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (!res.ok) throw new Error(`anthropic ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    return data.content?.map((c: { text?: string }) => c.text ?? '').join('') ?? '';
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'You match emails to job applications. Respond with JSON only.' },
        { role: 'user', content: prompt },
      ],
    }),
  });
  if (!res.ok) throw new Error(`llm ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '';
}
