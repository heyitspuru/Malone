/**
 * Matcher self-check. Run: `npm test`
 *
 * The scenario under test is the Workday case from the spec: a rejection arrives from a
 * different address in a brand new thread, and must still flip the original application.
 */
import assert from 'node:assert/strict';
import { preFilter, mentionsCompany, parseMatch, jobRefs } from './matcher.ts';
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

// --- Domain match surfaces a candidate, but is NOT sufficient on its own ------
{
  const { candidates, byDomain } = preFilter(msg('noreply@pwc.com', 'Update'), APPS);
  assert.equal(byDomain.length, 1);
  assert.equal(candidates.length, 1);
  assert.equal(byDomain[0].appId, 'a1');
}

// --- Regression: one rejection must not repaint an entire employer ------------
//
// Observed live. Only one JPMorgan application was on file, so EVERY email from
// jpmchase.com matched it by domain — including a different requisition and a
// "your submission is saved as a draft" reminder. A rejection for job 210760016 then
// propagated through commit() and turned all of JPMorgan red.
assert.deepEqual(jobRefs('We received your job application (Job Number: 210760016)'), ['210760016']);
assert.deepEqual(jobRefs('Your job application status (Job number: 210757444)'), ['210757444']);
assert.deepEqual(jobRefs('Reminder: your submission is saved as a draft'), [], 'no ref, no identity claim');
assert.deepEqual(jobRefs('Req #: REQ-4821 for the role'), ['REQ-4821']);

{
  // Two requisitions at one employer. An email naming one must never be viable for the other.
  const jpm = {
    a1: app('JPMorgan Chase', 'We received your job application (Job Number: 210760016)', ['jpmchase.com']),
    a2: app('JPMorgan Chase', 'We received your job application (Job Number: 210757444)', ['jpmchase.com']),
  };
  const { candidates } = preFilter(msg('no-reply@jpmchase.com', 'Your job application status (Job number: 210760016)'), jpm);
  assert.equal(candidates.length, 2, 'both surface on domain');

  const refs = jobRefs('Your job application status (Job number: 210760016)');
  const viable = candidates.filter((c) => {
    const theirs = jobRefs(`${c.app.role} ${c.app.company}`);
    return theirs.length === 0 || theirs.some((r) => refs.includes(r));
  });
  assert.equal(viable.length, 1, 'a conflicting requisition number must exclude the other application');
  assert.equal(viable[0].appId, 'a1');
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

// --- Flaw 3: HR writes directly, in a new thread -----------------------------
{
  // The application was created from Workday mail, so it knows no pearson.com address.
  const apps = { p: app('Pearson', 'Apprentice, Software Engineer', ['pearson.wd3.myworkday.com']) };
  const hr = msg('Priya Sharma <priya@pearson.com>', 'Interview availability - Software Engineer');
  assert.equal(preFilter(hr, apps).candidates[0]?.appId, 'p', 'company name in the sender address surfaces it');

  // Named only in the body.
  const bodyOnly = { ...msg('Recruiter <jane@gmail.com>', 'Next round'), body: 'Hi, following your Pearson application…' };
  assert.equal(preFilter(bodyOnly, apps).candidates[0]?.appId, 'p', 'the body is searched too');
}

// Review I7: invite boilerplate must not make Google/Microsoft applications candidates for
// every calendar invite (which would turn new-thread invites into Unmatched).
{
  const apps = { g: app('Google', 'SWE', ['google.com']), m: app('Microsoft', 'SDE', ['microsoft.com']) };
  const invite = {
    ...msg('Google Calendar <calendar-notification@google.com>', 'Invitation: Interview with Pearson @ Tue'),
    body: 'Join with Google Meet meet.google.com/abc  Or join via Microsoft Teams',
  };
  assert.equal(preFilter(invite, apps).candidates.length, 0);
}

// Legacy junk from before companyOf: an app named after its ATS, holding the ATS root domain,
// must not become a candidate for every email that ATS sends.
{
  const legacy = { j: app('Myworkday', 'Thanks for applying', ['myworkday.com']) };
  const other = msg('stripe@myworkday.com', 'Your application to Stripe');
  assert.equal(preFilter(other, legacy).candidates.length, 0);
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
