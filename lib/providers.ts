/**
 * LLM providers. One table, and the single source of truth for both the runtime config and the
 * manifest's host_permissions (wxt.config.ts imports HOST_PERMISSIONS from here) — so the
 * origins we're allowed to reach can never drift from the ones we offer.
 *
 * The classifier itself lands in Phase 3; this is only the config it will read. Nothing calls
 * these endpoints yet.
 */

export const PROVIDERS = {
  anthropic: {
    label: 'Anthropic',
    origin: 'https://api.anthropic.com',
    path: '/v1/messages',
    defaultModel: 'claude-haiku-4-5-20251001',
    shape: 'anthropic',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    note: 'Does not train on API data.',
  },
  groq: {
    label: 'Groq',
    origin: 'https://api.groq.com',
    path: '/openai/v1/chat/completions',
    // Validated live 2026-12-06: 7/7 on the ambiguous set, ~0.7s per call.
    defaultModel: 'openai/gpt-oss-120b',
    shape: 'openai',
    keyUrl: 'https://console.groq.com/keys',
    note: 'OpenAI-compatible. Fast and cheap for this workload.',
  },
  // Gemini deliberately omitted: its free tier may use prompts for training, and this tool
  // ships real email subjects and snippets. Re-add here if a paid key is ever used — the
  // manifest host permission follows automatically.
} as const;

export type ProviderId = keyof typeof PROVIDERS;
export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

/** Manifest host_permissions. Imported by wxt.config.ts — keep this the only list. */
export const HOST_PERMISSIONS = Object.values(PROVIDERS).map((p) => `${p.origin}/*`);

export function providerOf(id: string) {
  return PROVIDERS[id as ProviderId] ?? PROVIDERS.anthropic;
}

/**
 * Former defaults the provider has since retired. A stored setting still naming one would make
 * every call 404 — and every thread land in review — so it resolves to the current default.
 */
const RETIRED = new Set(['llama-3.3-70b-versatile']);

/** True when `model` is just some (current or former) default, i.e. safe to auto-replace. */
export function isDefaultModel(model: string): boolean {
  return RETIRED.has(model) || Object.values(PROVIDERS).some((p) => p.defaultModel === model);
}

/** The model to actually call: the user's choice, unless it is empty or retired. */
export function modelFor(provider: { defaultModel: string }, chosen: string): string {
  return !chosen || RETIRED.has(chosen) ? provider.defaultModel : chosen;
}
