/**
 * Matcher self-check. Run: `npm test`
 *
 * The scenario under test is the Workday case from the spec: a rejection arrives from a
 * different address in a brand new thread, and must still flip the original application.
 */
import assert from 'node:assert/strict';
import { preFilter, mentionsCompany, parseMatch } from './matcher.ts';
import type { MessageMeta } from './classify.ts';

const app = (company: string, role: string, domains: string[]) => ({
  company,
  role,
  senderDomains: domains,
  threadIds: ['t1'],
  state: 'applied' as const,
  alert: false,
  lastInboundTs: 0,
  createdAt: 0,
});

const msg = (from: string, subject: string, snippet = ''): MessageMeta => ({
  id: 'm',
  threadId: 't2',
  from,
  subject,
  snippet,
  ts: 0,
});

const APPS = {
  a1: app('PwC', 'DevOps Engineer', ['pwc.com']),
  a2: app('JPMorgan Chase', 'Software Engineer', ['jpmchase.com']),
  a3: app('Stripe', 'Backend Engineer', ['stripe.com']),
};

// --- Domain match: decisive, and must skip the LLM ---------------------------
{
  const { candidates, byDomain } = preFilter(msg('noreply@pwc.com', 'Update'), APPS);
  assert.equal(byDomain.length, 1);
  assert.equal(candidates.length, 1);
  assert.equal(byDomain[0].appId, 'a1');
}

// Subdomains of a known sender domain still match.
{
  const { byDomain } = preFilter(msg('careers@mail.pwc.com', 'Update'), APPS);
  assert.equal(byDomain[0]?.appId, 'a1');
}

// --- The Workday case: new thread, unknown ATS address, company named in text -
{
  const { candidates, byDomain } = preFilter(
    msg('no-reply@myworkday.com', 'Your application to PwC', 'Thank you for your interest in PwC'),
    APPS,
  );
  assert.equal(byDomain.length, 0, 'unknown ATS domain must not domain-match');
  assert.equal(candidates.length, 1, 'but the company name must surface the candidate');
  assert.equal(candidates[0].appId, 'a1');
}

// --- Genuinely ambiguous: two roles at one employer must reach the model ------
{
  const twoAtOne = {
    a1: app('JPMorgan Chase', 'Software Engineer', ['jpmchase.com']),
    a2: app('JPMorgan Chase', 'Data Engineer', ['jpmchase.com']),
  };
  const { candidates, byDomain } = preFilter(msg('hr@jpmchase.com', 'Update on your application'), twoAtOne);
  assert.equal(byDomain.length, 2);
  assert.equal(candidates.length, 2, 'two candidates must NOT be auto-accepted by domain');
}

// --- No candidates: stays unmatched, never guessed ---------------------------
{
  const { candidates } = preFilter(msg('careers@unknown-corp.com', 'Regarding your interest'), APPS);
  assert.equal(candidates.length, 0);
}

// --- Company-name matching is word-boundary, not substring -------------------
assert.equal(mentionsCompany('we use a generic approach', 'GE Healthcare'), false, '"GE" must not match "generic"');
assert.equal(mentionsCompany('update from GE Healthcare', 'GE Healthcare'), true);
assert.equal(mentionsCompany('your stripe application', 'Stripe'), true);
assert.equal(mentionsCompany('pinstripe suits on sale', 'Stripe'), false, 'substring match would be wrong');
assert.equal(mentionsCompany('anything at all', 'GE'), false, 'tokens under 3 chars are too collision-prone');

// --- Model output validation --------------------------------------------------
const valid = new Set(['a1', 'a2']);

assert.equal(parseMatch('{"appId":"a1","confidence":0.9}', valid).ok, true);
assert.equal(parseMatch('{"appId":null,"confidence":0.9}', valid).ok, true);

// An invented appId must be refused, not attached — a wrong match corrupts history.
assert.equal(parseMatch('{"appId":"a9","confidence":0.99}', valid).ok, false);
assert.equal(parseMatch('{"appId":42,"confidence":0.9}', valid).ok, false);
assert.equal(parseMatch('{"appId":"a1"}', valid).ok, false);
assert.equal(parseMatch('{"appId":"a1","confidence":2}', valid).ok, false);
assert.equal(parseMatch('no json here', valid).ok, false);

{
  const r = parseMatch('```json\n{"appId":"a2","confidence":0.75}\n```', valid);
  assert.ok(r.ok);
  assert.equal(r.appId, 'a2');
}

console.log('cross-thread matcher: all checks passed');
