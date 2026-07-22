/**
 * Validation self-check. Run: `npm test`
 *
 * The gate requires that illegal or unparseable model output NEVER transitions state, so these
 * are the cases that matter most — a model that invents a state must be refused, not believed.
 */
import assert from 'node:assert/strict';
import { parseVerdict, buildPrompt, MIN_CONFIDENCE } from './llm.ts';
import type { MessageMeta } from './classify.ts';

// --- Refusals ----------------------------------------------------------------
const bad = (raw: string, from = 'applied' as const) => {
  const r = parseVerdict(raw, from);
  assert.equal(r.ok, false, `should have been refused: ${raw}`);
};

bad('not json at all');
bad('{');
bad('{"alert":false,"confidence":0.9}'); // no state
bad('{"state":"hired","confidence":0.9}'); // invented state
bad('{"state":"offer","confidence":0.9}'); // illegal from `applied`: must pass progressing
bad('{"state":"applied","confidence":0.9}'); // backwards from `applied`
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

// Only legal next states are ever offered to the model.
assert.ok(prompt.includes('progressing'));
assert.ok(prompt.includes('no_change'));
assert.ok(!prompt.includes('offer |'), 'offer is not legal from applied and must not be offered');

// Oversized text is truncated — cost control, and a body can never sneak through whole.
// The cap was widened from 600 to 1400 chars deliberately: rejections bury the verdict past
// Gmail's snippet, so a tighter window made them unclassifiable. ~1800 chars is roughly 450
// tokens, still comfortably inside the spec's ~1k token budget.
assert.ok(prompt.length < 2000, `prompt too long: ${prompt.length}`);
assert.ok(!prompt.includes('x'.repeat(1500)), 'body must be truncated, not passed whole');

assert.equal(MIN_CONFIDENCE, 0.6);

console.log('llm validation: all checks passed');
