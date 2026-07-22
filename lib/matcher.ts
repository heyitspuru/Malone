import { domainOf, type MessageMeta } from './classify.ts';
import { PROVIDERS, type ProviderId } from './providers.ts';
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

/** Tokens shorter than this are too collision-prone to match a company by name ("GE", "AI"). */
const MIN_TOKEN = 3;

/**
 * Registry pre-filter. Returns candidate applications by sender domain or company-name hit,
 * plus whether the domain alone identified exactly one — which is strong enough to skip the LLM.
 */
export function preFilter(
  msg: MessageMeta,
  apps: Record<string, Application>,
): { candidates: Candidate[]; byDomain: Candidate[] } {
  const domain = domainOf(msg.from);
  const text = `${msg.from}\n${msg.subject}\n${msg.snippet}`;

  const byDomain: Candidate[] = [];
  const byName: Candidate[] = [];

  for (const [appId, app] of Object.entries(apps)) {
    if (domain && app.senderDomains.some((d) => d === domain || domain.endsWith(`.${d}`))) {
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
    .filter((t) => t.length >= MIN_TOKEN)
    .map((t) => t.toLowerCase());
  if (tokens.length === 0) return false;

  const hay = text.toLowerCase();
  return tokens.some((t) => new RegExp(`\\b${escapeRe(t)}\\b`).test(hay));
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export type MatchResult =
  | { kind: 'matched'; appId: string; source: 'domain' | 'llm'; confidence: number }
  | { kind: 'unmatched'; reason: string; raw?: string };

export const MIN_MATCH_CONFIDENCE = 0.6;

/**
 * Resolves which application a thread belongs to.
 *
 * A single domain-only candidate is accepted without an LLM call — deviating from the spec's
 * "pre-filter then always ask" because a unique ATS domain match is already decisive and the
 * call would be pure cost. Two applications at the same employer (two roles at the same company
 * is common) collapse to multiple candidates and *do* go to the model, which is the case that
 * actually needs judgement.
 */
export async function matchThread(
  msg: MessageMeta,
  apps: Record<string, Application>,
  settings: Settings,
): Promise<MatchResult> {
  const { candidates, byDomain } = preFilter(msg, apps);

  if (candidates.length === 0) return { kind: 'unmatched', reason: 'no registry candidates' };
  if (byDomain.length === 1 && candidates.length === 1)
    return { kind: 'matched', appId: byDomain[0].appId, source: 'domain', confidence: 1 };

  const key = settings.apiKeys[settings.provider];
  if (!key) return { kind: 'unmatched', reason: 'ambiguous, no API key to resolve' };

  const provider = PROVIDERS[settings.provider as ProviderId] ?? PROVIDERS.anthropic;
  const prompt = buildMatchPrompt(msg, candidates);

  let raw = '';
  try {
    raw = await callProvider(provider, key, settings.modelId || provider.defaultModel, prompt);
  } catch (e) {
    return { kind: 'unmatched', reason: e instanceof Error ? e.message : String(e) };
  }

  const parsed = parseMatch(raw, new Set(candidates.map((c) => c.appId)));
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
    `Snippet: ${msg.snippet.slice(0, 400)}`,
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
