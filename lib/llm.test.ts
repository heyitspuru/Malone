/**
 * Validation self-check. Run: `npm test`
 *
 * The gate requires that illegal or unparseable model output NEVER transitions state, so these
 * are the cases that matter most — a model that invents a state must be refused, not believed.
 */
import assert from 'node:assert/strict';
import { parseVerdict, buildPrompt, MIN_CONFIDENCE } from './llm.ts';
import type { MessageMeta } from './classify.ts';
import { PROVIDERS, modelFor } from './providers.ts';

// --- Refusals ----------------------------------------------------------------
const bad = (raw: string, from = 'applied' as const) => {
  const r = parseVerdict(raw, from);
  assert.equal(r.ok, false, `should have been refused: ${raw}`);
};

bad('not json at all');
bad('{');
bad('{"alert":false,"confidence":0.9}'); // no state
bad('{"state":"hired","confidence":0.9}'); // invented state
bad('{"state":"alert","confidence":0.9}'); // alert is a boolean field, never a state
bad('{"state":"applied","confidence":0.9}'); // backwards from `applied`
bad('{"state":"done","confidence":0.9}'); // not reachable from `applied`

// Forward skips are legal; backward moves are the injection guard and stay refused.
assert.equal(parseVerdict('{"state":"offer","confidence":0.9}', 'applied').ok, true);
assert.equal(parseVerdict('{"state":"progressing","confidence":0.9}', 'offer').ok, false);
assert.equal(parseVerdict('{"state":"applied","confidence":0.9}', 'rejected').ok, false);
bad('{"state":"rejected"}'); // no confidence
bad('{"state":"rejected","confidence":"high"}'); // confidence not a number
bad('{"state":"rejected","confidence":1.5}'); // out of range

// Nothing may escape a terminal state, whatever the model says.
assert.equal(parseVerdict('{"state":"applied","confidence":1}', 'done').ok, false);

// --- Accepted ----------------------------------------------------------------
const good = parseVerdict(
  '{"state":"rejected","alert":false,"confidence":0.92,"reason":"regret wording"}',
  'applied',
);
assert.ok(good.ok);
assert.equal(good.verdict.state, 'rejected');
assert.equal(good.verdict.confidence, 0.92);

// no_change is always legal.
assert.ok(parseVerdict('{"state":"no_change","confidence":0.8}', 'offer').ok);

// Models wrap JSON in fences and prose; that must still parse.
const fenced = parseVerdict(
  'Sure!\n```json\n{"state":"progressing","confidence":0.77}\n```\nHope that helps.',
  'applied',
);
assert.ok(fenced.ok);
assert.equal(fenced.verdict.state, 'progressing');

// --- Prompt hygiene -----------------------------------------------------------
const msg: MessageMeta = {
  id: 'm',
  threadId: 't',
  from: 'careers@stripe.com',
  subject: 'Update on your application',
  snippet: 'x'.repeat(5000),
  ts: 0,
};
const prompt = buildPrompt(msg, 'applied');

// Only legal next states are ever offered to the model. Checked on the offer line alone: the
// definitions block names every state by design.
const offered = (p: string) => /Legal next states: (.*)/.exec(p)?.[1].split(' | ') ?? [];
assert.deepEqual(offered(prompt), ['progressing', 'offer', 'rejected', 'ghosted', 'no_change']);
assert.deepEqual(offered(buildPrompt(msg, 'offer')), ['done', 'rejected', 'no_change']);
assert.ok(!offered(prompt).includes('alert'), 'alert is a field, not a state');

// The model is told what is NOT an application — v1's missing definition.
assert.match(prompt, /verification/);
assert.match(prompt, /talent-community/);

// Oversized text is truncated — cost control, and a body can never sneak through whole.
// The cap was widened from 600 to 1400 chars deliberately: rejections bury the verdict past
// Gmail's snippet, so a tighter window made them unclassifiable. The v2 definitions add ~650
// chars; ~2500 chars is roughly 625 tokens, still inside the spec's ~1k token budget.
assert.ok(prompt.length < 2600, `prompt too long: ${prompt.length}`);
assert.ok(!prompt.includes('x'.repeat(1500)), 'body must be truncated, not passed whole');

assert.equal(MIN_CONFIDENCE, 0.6);

// A stored setting naming a model the provider retired must not 404 every call.
assert.equal(modelFor(PROVIDERS.groq, 'llama-3.3-70b-versatile'), PROVIDERS.groq.defaultModel);
assert.equal(modelFor(PROVIDERS.groq, ''), PROVIDERS.groq.defaultModel);
assert.equal(modelFor(PROVIDERS.groq, 'qwen/qwen3.8-27b'), 'qwen/qwen3.8-27b', 'a deliberate choice is kept');

console.log('llm validation: all checks passed');
