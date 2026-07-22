// Explicit .ts extensions on value imports: this module is loaded directly by `npm test` under
// Node's type stripping, which does no extension resolution. Type-only imports are erased, so
// they don't need it. Vite resolves both fine.
import { PROVIDERS, type ProviderId } from './providers.ts';
import { legalNext, type State } from './state.ts';
import type { MessageMeta } from './classify';
import type { Settings } from './storage';

/**
 * Stage 3. Only ambiguous, already-job-filtered mail reaches this file.
 *
 * What crosses the wire is deliberately minimal: sender, subject and Gmail's own snippet,
 * truncated. Message bodies are never fetched in the first place (gmail.ts asks for
 * format=metadata), so there is no full body here to leak by accident.
 */

export const PROMPT_VERSION = 'v1';

const SYSTEM =
  'You classify job-application emails into workflow states. Respond with JSON only, no prose.';

export type LlmVerdict = {
  state: State | 'no_change';
  alert: boolean;
  confidence: number;
  reason: string;
  company?: string;
  role?: string;
};

export type LlmResult =
  | { ok: true; verdict: LlmVerdict; raw: string; modelId: string }
  | { ok: false; error: string; raw: string; modelId: string };

/** Snippets are capped so a pathological email can't blow up cost or leak a whole body. */
const MAX_SNIPPET = 1400;

export function buildPrompt(
  msg: MessageMeta,
  current: State,
  app?: { company: string; role: string },
): string {
  const legal = [...legalNext(current), 'no_change', 'alert'].join(' | ');
  return [
    `Thread state: ${current}.`,
    app ? `Application: ${app.company} — ${app.role}.` : 'Application: not yet identified.',
    '',
    `New email — From: ${msg.from} | Subject: ${msg.subject}`,
    `Body: ${(msg.body || msg.snippet).slice(0, MAX_SNIPPET)}`,
    '',
    `Legal next states: ${legal}`,
    'Return {"state": <one legal value>, "alert": bool, "confidence": 0-1, "reason": "<one line>"' +
      (app ? '' : ', "company": "<employer>", "role": "<job title>"') +
      '}',
  ].join('\n');
}

export async function classifyWithLlm(
  msg: MessageMeta,
  current: State,
  settings: Settings,
  app?: { company: string; role: string },
): Promise<LlmResult> {
  const provider = PROVIDERS[settings.provider as ProviderId] ?? PROVIDERS.anthropic;
  const key = settings.apiKeys[settings.provider];
  const modelId = settings.modelId || provider.defaultModel;

  if (!key) return { ok: false, error: 'no API key set', raw: '', modelId };

  const prompt = buildPrompt(msg, current, app);
  let raw = '';

  try {
    raw =
      provider.shape === 'anthropic'
        ? await callAnthropic(provider.origin + provider.path, key, modelId, prompt)
        : await callOpenAiCompatible(provider.origin + provider.path, key, modelId, prompt);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), raw, modelId };
  }

  const parsed = parseVerdict(raw, current);
  return parsed.ok
    ? { ok: true, verdict: parsed.verdict, raw, modelId }
    : { ok: false, error: parsed.error, raw, modelId };
}

async function callAnthropic(url: string, key: string, model: string, prompt: string) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      // Required for browser-origin requests; without it the call is blocked by CORS.
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model,
      max_tokens: 300,
      temperature: 0,
      system: SYSTEM,
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!res.ok) throw new Error(`anthropic ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return data.content?.map((c: { text?: string }) => c.text ?? '').join('') ?? '';
}

async function callOpenAiCompatible(url: string, key: string, model: string, prompt: string) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: prompt },
      ],
    }),
  });
  if (!res.ok) throw new Error(`llm ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '';
}

/**
 * Parses and validates. Anything the model returns that isn't a legal next state is refused —
 * the model proposes, the transition table disposes. Refusals become needs-review, never a
 * silent no-op and never a guessed transition.
 */
export function parseVerdict(
  raw: string,
  current: State,
): { ok: true; verdict: LlmVerdict } | { ok: false; error: string } {
  // Models wrap JSON in prose or fences often enough to be worth digging it out.
  const json = /\{[\s\S]*\}/.exec(raw)?.[0];
  if (!json) return { ok: false, error: 'no JSON in response' };

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(json);
  } catch (e) {
    return { ok: false, error: `unparseable JSON: ${e instanceof Error ? e.message : e}` };
  }

  const state = data.state;
  if (typeof state !== 'string') return { ok: false, error: 'missing state' };

  const allowed = new Set<string>([...legalNext(current), 'no_change']);
  if (!allowed.has(state))
    return { ok: false, error: `illegal state "${state}" from "${current}"` };

  const confidence = typeof data.confidence === 'number' ? data.confidence : NaN;
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)
    return { ok: false, error: `bad confidence ${String(data.confidence)}` };

  return {
    ok: true,
    verdict: {
      state: state as State | 'no_change',
      alert: data.alert === true,
      confidence,
      reason: typeof data.reason === 'string' ? data.reason.slice(0, 200) : '',
      company: typeof data.company === 'string' ? data.company.slice(0, 80) : undefined,
      role: typeof data.role === 'string' ? data.role.slice(0, 80) : undefined,
    },
  };
}

/** Below this, we do not transition — the thread goes to needs-review instead. */
export const MIN_CONFIDENCE = 0.6;
