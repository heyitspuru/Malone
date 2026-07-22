/**
 * Funnel self-check. Run: `npm test`
 *
 * Cases are drawn from real ATS and newsletter mail, with names replaced. The negatives matter
 * most: the daily-drive gate requires that non-job mail is *never* sent to the LLM, and those
 * newsletters are exactly what a naive "contains the word interview" filter would leak.
 */
import assert from 'node:assert/strict';
import { classifyLocal, isJobRelated, companyFrom, hash, type MessageMeta } from './classify.ts';
import type { State } from './state.ts';

const msg = (subject: string, from = 'noreply@example.com', snippet = ''): MessageMeta => ({
  id: 'm',
  threadId: 't',
  from,
  subject,
  snippet,
  ts: 0,
});

// --- Stage 1: what must NEVER reach the LLM ---------------------------------
const NOT_JOB = [
  msg('I Failed 200+ Interviews and Learned This | Sridhar', 'noreply@medium.com'),
  msg('Alex Chen, stand out in a tough job market', 'news@linkedin.com'),
  msg('I Built a $10K AI SaaS While Working a 9-to-5', 'noreply@medium.com'),
  msg('We found something you might like', 'store-news@amazon.in'),
  msg("TVS Motor's profits up 67%, IndiGo-CFM International", 'digest@groww.in'),
  msg('Open roles with the Spotify founder and engineers', 'build@a16z.com'),
  msg('Help shape AI we can all trust', 'no-reply@thalesgroup.com'),
  msg('Incomplete Registration: Adobe University Hackathon 2026', 'events@unstop.com'),
];
for (const m of NOT_JOB)
  assert.equal(isJobRelated(m), false, `stage 1 leaked to LLM: "${m.subject}"`);

// --- Stage 1: what must pass through -----------------------------------------
const JOB = [
  msg('Thanks for applying to Google'),
  msg('We received your job application (Job Number: 210760016)'),
  msg('Thanks for applying to Stripe!'),
  msg('Confirming your PwC job application'),
  msg('GE HealthCare Job Application Update: Position Cancelled'),
  msg('An update on your application for Software Engineer I at Mastercard'),
  msg('Application to Software Engineer (DevOps) position confirmed'),
  msg('CV Reviewed: Apprentice, Software Engineer'),
  msg('PwC Application: You have pending tasks'),
  // ATS domain alone is sufficient, whatever the subject says.
  msg('Your submission', 'no-reply@myworkday.com'),
  msg('Update', 'jobs@greenhouse.io'),
];
for (const m of JOB) assert.equal(isJobRelated(m), true, `stage 1 dropped a job mail: "${m.subject}"`);

// --- Stage 2: unambiguous classifications ------------------------------------
const expect = (subject: string, from: string, current: State, want: string) => {
  const v = classifyLocal(msg(subject, from), current);
  const got = v.verdict === 'heuristic' ? v.state : v.verdict;
  assert.equal(got, want, `"${subject}" from ${current}: expected ${want}, got ${got}`);
};

expect('Thanks for applying to Google', 'a@b.com', 'none', 'applied');
expect('We received your job application', 'a@b.com', 'none', 'applied');
expect('Thanks for applying to Stripe!', 'a@b.com', 'none', 'applied');
expect('Confirming your PwC job application', 'a@b.com', 'none', 'applied');

expect('GE HealthCare Job Application Update: Position Cancelled', 'a@b.com', 'applied', 'rejected');
expect('Your application: unfortunately we will not be moving forward', 'a@b.com', 'applied', 'rejected');
expect('Thank you for applying, but we regret to inform you', 'a@b.com', 'applied', 'rejected');

expect('Interview invitation for your application', 'a@b.com', 'applied', 'progressing');
// "CV Reviewed" alone is NOT progress — Pearson uses it as a rejection subject. It must fall
// through to the model rather than be decided on the subject line.
expect('CV Reviewed: Apprentice, Software Engineer', 'a@b.com', 'applied', 'ambiguous');
// Bare "next steps" is confirmation boilerplate, not an invitation — it must go to the model.
expect('Your application: next steps', 'a@b.com', 'applied', 'ambiguous');
// An actual invitation still resolves for free.
expect('We would like to invite you to an interview', 'a@b.com', 'applied', 'progressing');
expect('Please select a time slot for your availability', 'a@b.com', 'applied', 'progressing');

expect('We are pleased to offer you the position', 'a@b.com', 'progressing', 'offer');
expect('Your offer letter is attached', 'a@b.com', 'progressing', 'offer');

// --- Stage 2 refuses to guess -------------------------------------------------
// Genuinely could be either outcome — must cost an LLM call rather than a wrong colour.
expect('An update on your application for Software Engineer I at Mastercard', 'a@b.com', 'applied', 'ambiguous');
expect('PwC job application: Progress update', 'a@b.com', 'applied', 'ambiguous');
expect('PwC Application: You have pending tasks', 'a@b.com', 'applied', 'ambiguous');

// Non-job mail never even reaches stage 2.
expect('I Failed 200+ Interviews and Learned This', 'noreply@medium.com', 'none', 'not-job');

// --- Illegal transitions are downgraded, never applied ------------------------
// A late "application received" auto-reply must not drag an interviewing thread backwards.
expect('Thanks for applying to Google', 'a@b.com', 'progressing', 'ambiguous');
// Nor may anything escape a terminal state.
expect('Interview invitation', 'a@b.com', 'done', 'ambiguous');

// --- Regressions: real misclassifications from live use, 2026-07-22 -----------
//
// Both were labelled `progressing` in production. Both were wrong, and both had the same
// shape: a subject line or piece of boilerplate outranking the body's actual verdict.

{
  // Pearson. Subject says "CV Reviewed", body is a rejection. Gmail's snippet stops at
  // "...the time you have invested", so on snippet alone this is genuinely unclassifiable —
  // which is why the pipeline now fetches trimmed body text for job-related mail.
  const pearson: MessageMeta = {
    id: 'm', threadId: 't',
    from: 'hccz.fa.sender@workflow.mail.em3.oraclecloud.com',
    subject: 'CV Reviewed: Apprentice, Software Engineer',
    snippet: 'View in Browser Hi Alex, Thank you for your interest in Pearson. We truly appreciate the time you have invested to complete your application.',
    body: 'Hi Alex, Thank you for your interest in Pearson. We truly appreciate the time you have invested to complete your application. Please be assured that your profile has been carefully reviewed. We were fortunate to have a high number of strong profiles to consider for this role and unfortunately, on this occasion, have decided to move forward with other applicants.',
    ts: 0,
  };
  const v = classifyLocal(pearson, 'applied');
  assert.equal(v.verdict === 'heuristic' && v.state, 'rejected', 'Pearson rejection must not read as progress');

  // And with only the snippet — no body — it must NOT confidently claim progress.
  const snippetOnly = classifyLocal({ ...pearson, body: '' }, 'applied');
  assert.notEqual(
    snippetOnly.verdict === 'heuristic' && snippetOnly.state,
    'progressing',
    '"CV Reviewed" in a subject must never alone imply progress',
  );
}

{
  // Amex. An application confirmation whose boilerplate mentions next steps. "next steps" was
  // removed from the progressing rules precisely because of this.
  const amex: MessageMeta = {
    id: 'm', threadId: 't',
    from: 'careers@amex.com',
    subject: 'Thank you for applying to Apprentice - 26010146',
    snippet: 'Thank you for exploring new career opportunities with American Express! Your application for the position of Apprentice has been received.',
    body: 'Thank you for exploring new career opportunities with American Express! Your application for the position of Apprentice has been received. We will review it and be in touch regarding next steps.',
    ts: 0,
  };
  const v = classifyLocal(amex, 'none');
  assert.equal(v.verdict === 'heuristic' && v.state, 'applied', 'an acknowledgement is not progress');
}

// --- Helpers ------------------------------------------------------------------
assert.equal(companyFrom('careers@stripe.com'), 'Stripe');
assert.equal(companyFrom('no-reply@myworkday.com'), 'Myworkday');
assert.equal(companyFrom('hr@tcs.co.in'), 'Tcs');
assert.equal(hash('abc'), hash('abc'));
assert.notEqual(hash('abc'), hash('abd'));

console.log('classifier funnel: all checks passed');
